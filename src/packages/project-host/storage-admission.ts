/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import type {
  HostStorageAdmissionDecision,
  HostStorageAdmissionMetrics,
  HostStorageAdmissionMode,
  HostStoragePressureState,
} from "@cocalc/conat/hub/api/hosts";
import {
  configureBtrfsBackgroundMutationGuard,
  getBtrfsMutationLockStatus,
} from "@cocalc/file-server/btrfs/operation-cache";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseIoPressure } from "./io-metrics";
import { countProjectsByStates } from "./sqlite/projects";
import {
  getStorageOperationSpec,
  type StorageOperationKind,
  type StorageOperationPriority,
} from "./storage-operation-registry";

const logger = getLogger("project-host:storage-admission");

const PROJECT_POOL_IO_PRESSURE =
  "/sys/fs/cgroup/cocalc-project-pool/io.pressure";
const PROJECT_POOL_IO_MAX = "/sys/fs/cgroup/cocalc-project-pool/io.max";
// io.stat of a parent cgroup includes the I/O of every descendant, so this
// covers each project's own cgroup under the pool.
const PROJECT_POOL_IO_STAT = "/sys/fs/cgroup/cocalc-project-pool/io.stat";
const BEES_IO_PRESSURE = "/sys/fs/cgroup/cocalc-bees/io.pressure";
const MAINTENANCE_IO_PRESSURE = "/sys/fs/cgroup/cocalc-maintenance/io.pressure";
const MAINTENANCE_IO_MAX = "/sys/fs/cgroup/cocalc-maintenance/io.max";
const MAINTENANCE_IO_STAT = "/sys/fs/cgroup/cocalc-maintenance/io.stat";
const DISKSTATS = "/proc/diskstats";
// Busy fraction below which a disk counts as idle for attributing a
// maintenance stall to its own io.max throttle.
const DEFAULT_MAINTENANCE_IDLE_UTILIZATION = 0.5;
const RUNTIME_STORAGE = "/usr/local/sbin/cocalc-runtime-storage";
const DEFAULT_SAMPLE_MS = 5_000;
const DEFAULT_CONTENDED_FULL_AVG10 = 5;
const DEFAULT_EMERGENCY_FULL_AVG10 = 10;
// Recovery ends after RECOVERY_MS below this, by default half the contended
// threshold. It was 1% with no project starting or stopping, which busy hosts
// (1-2% background stall, constant lifecycle) never met: they sat in
// recovery for hours, deferring scheduled snapshots and backups.
const DEFAULT_RECOVERY_FRACTION_OF_CONTENDED = 0.5;
const DEFAULT_RECOVERY_MS = 60_000;
// In recovery, scheduled snapshots (short btrfs metadata operations) are
// admitted at this pace instead of waiting for the next starvation override.
const DEFAULT_RECOVERY_SNAPSHOT_INTERVAL_MS = 20_000;
// ... divided by this while the 60 s average is below the recovery threshold.
const RECOVERY_QUIET_PACE_FACTOR = 4;
// Consecutive samples, at least MIN_STATE_SAMPLE_MS apart, that every
// escalation (to contended, back to contended from recovery, to emergency)
// needs: a single stall burst (a SQLite checkpoint, a btrfs commit) must not
// defer background work for the whole recovery interval.
const DEFAULT_CONTENDED_SAMPLES = 2;
// Admission checks sample too (for fresh lifecycle counts); only samples at
// least this far apart move the pressure state. Below the 5 s timer, for its
// jitter.
const DEFAULT_MIN_STATE_SAMPLE_MS = 4_000;
// And at least this long since the first of those samples: the count alone
// depends on when the samples fall (the timer's phase, admission checks).
const DEFAULT_ESCALATION_MS = 10_000;
// Disk activity is compared over at least this long (maintenance stalls on
// idle disks), not over the milliseconds between two admission checks.
const MIN_DISK_ACTIVITY_INTERVAL_MS = 1_000;
const DEFAULT_BACKGROUND_QUIET_MS = 2_000;

type StorageAdmissionInputs = {
  sampled_at_ms: number;
  host_io_full_avg10?: number;
  project_pool_io_full_avg10?: number;
  bees_io_full_avg10?: number;
  maintenance_io_full_avg10?: number;
  // the same, averaged over 60 s: sustained pressure made of bursts
  host_io_full_avg60?: number;
  project_pool_io_full_avg60?: number;
  bees_io_full_avg60?: number;
  maintenance_io_full_avg60?: number;
  // Whether cocalc-maintenance has a finite io.max. Only then is its stall
  // the throttle's own doing rather than real disk contention.
  maintenance_io_capped?: boolean;
  // Whether every disk maintenance did I/O on during the last interval was
  // mostly idle. cgroup PSI covers all devices and directions, and the cap
  // covers only some (rustic's cache is on the uncapped root disk), so a cap
  // alone does not prove a stall is the throttle's doing; a stall while the
  // disks it uses are idle does.
  maintenance_disks_idle?: boolean;
  // Whether the project pool's stall is our own throttle at work, not device
  // contention (see projectPoolStallOnIdleDisks). Counting that stall as host
  // pressure moved the host to contended/emergency, whose "protect" pool
  // policy lowers the same caps and deepens the stall.
  project_pool_io_capped?: boolean;
  project_pool_disks_idle?: boolean;
  // whether the pool's normal budget for the near-cap check was current
  project_pool_budget_source?: "policy" | "missing";
  project_pool_budget_missing_ms?: number;
  starting_projects: number;
  stopping_projects: number;
  btrfs_mutation_locks: number;
  btrfs_mutation_waiters: number;
  error?: string;
};

export type StorageAdmissionRequest = {
  operation_kind: StorageOperationKind;
  project_id?: string;
  allow_starvation_override?: boolean;
  /** A scheduled snapshot may take the recovery pace slot (default true). */
  allow_recovery_pace?: boolean;
};

export type StorageAdmissionTicket = {
  admitted: boolean;
  would_defer: boolean;
  reason?: string;
  starvation_override: boolean;
  // A scheduled snapshot admitted at the recovery pace.
  recovery_paced: boolean;
  operation_id: string;
  release: () => void;
};

type StorageAdmissionControllerOptions = {
  mode?: HostStorageAdmissionMode;
  now?: () => number;
  readInputs?: () => StorageAdmissionInputs;
  contendedFullAvg10?: number;
  emergencyFullAvg10?: number;
  recoveryFullAvg10?: number;
  recoveryMs?: number;
  // Also require no project starting or stopping to leave recovery (the old
  // behavior). Background work waits for lifecycle separately anyway.
  recoveryRequiresQuietLifecycle?: boolean;
  // 0 disables paced snapshots in recovery.
  recoverySnapshotIntervalMs?: number;
  contendedSamples?: number;
  minStateSampleMs?: number;
  escalationMs?: number;
  backgroundQuietMs?: number;
  onPressureStateChange?: (state: HostStoragePressureState) => void;
};

export interface StorageAdmissionController {
  sample: () => HostStorageAdmissionMetrics;
  admit: (request: StorageAdmissionRequest) => StorageAdmissionTicket;
  backgroundDeferralReason: (request?: {
    allow_starvation_override?: boolean;
  }) => string | undefined;
  /** Why background work would be refused now, from the last sample (no
   * I/O); undefined when it would be admitted. */
  currentBackgroundReason: () => string | undefined;
  getStatus: () => HostStorageAdmissionMetrics;
}

function finiteNonNegative(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function positiveInteger(value: unknown, fallback: number): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function configuredMode(value: unknown): HostStorageAdmissionMode {
  const mode = `${value ?? ""}`.trim().toLowerCase();
  if (mode === "disabled" || mode === "enforce") return mode;
  return "observe";
}

function readIoFull(path: string): { avg10?: number; avg60?: number } {
  try {
    const parsed = parseIoPressure(readFileSync(path, "utf8"));
    return { avg10: parsed.fullPercent, avg60: parsed.fullAvg60Percent };
  } catch {
    return {};
  }
}

// io.max lines are "<major:minor> rbps=<n|max> wbps=... riops=... wiops=...";
// a cleared limit is all "max" (or no line at all).
function ioMaxCapped(text: string): boolean {
  for (const line of text.split("\n")) {
    for (const field of line.trim().split(/\s+/).slice(1)) {
      const value = field.split("=")[1];
      if (value && value !== "max") return true;
    }
  }
  return false;
}

function readIoMaxCapped(path: string): boolean {
  try {
    return ioMaxCapped(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

type DiskActivity = {
  at_ms: number;
  // Per "major:minor": milliseconds the device was busy (diskstats io_ticks).
  busy_ms: Map<string, number>;
  // Per "major:minor": I/Os maintenance completed there (io.stat).
  maintenance_ios: Map<string, number>;
};

function parseDiskstatsBusyMs(text: string): Map<string, number> {
  const busy = new Map<string, number>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 13) continue;
    const ticks = Number(fields[12]);
    if (Number.isFinite(ticks)) busy.set(`${fields[0]}:${fields[1]}`, ticks);
  }
  return busy;
}

function parseIoStatIos(text: string): Map<string, number> {
  const ios = new Map<string, number>();
  for (const line of text.split("\n")) {
    const [device, ...fields] = line.trim().split(/\s+/);
    if (!device || !fields.length) continue;
    let total = 0;
    for (const field of fields) {
      const [key, value] = field.split("=");
      if (key === "rios" || key === "wios" || key === "dios") {
        const n = Number(value);
        if (Number.isFinite(n)) total += n;
      }
    }
    ios.set(device, total);
  }
  return ios;
}

function readDiskActivity(now: number): DiskActivity | undefined {
  try {
    return {
      at_ms: now,
      busy_ms: parseDiskstatsBusyMs(readFileSync(DISKSTATS, "utf8")),
      maintenance_ios: parseIoStatIos(
        readFileSync(MAINTENANCE_IO_STAT, "utf8"),
      ),
    };
  } catch {
    return undefined;
  }
}

// True only when maintenance did I/O in the interval and every device it used
// was busy less than maxUtilization of the time. Unknown means false, so the
// stall keeps counting as host pressure.
function maintenanceStallOnIdleDisks(
  previous: DiskActivity | undefined,
  next: DiskActivity | undefined,
  maxUtilization: number,
): boolean {
  if (!previous || !next) return false;
  const elapsed = next.at_ms - previous.at_ms;
  if (!(elapsed > 0)) return false;
  let used = 0;
  for (const [device, ios] of next.maintenance_ios) {
    if (ios - (previous.maintenance_ios.get(device) ?? 0) <= 0) continue;
    used++;
    const before = previous.busy_ms.get(device);
    const after = next.busy_ms.get(device);
    if (before == null || after == null) return false;
    if ((after - before) / elapsed >= maxUtilization) return false;
  }
  return used > 0;
}

// Time from `since` to `at` for interval checks: a clock set back (`since`
// in the future) counts as the interval having passed, rather than as a
// wait until the clock catches up.
function elapsedMs(since: number, at: number): number {
  return at >= since ? at - since : Infinity;
}

// Per device ("major:minor"): when maintenance last did I/O there, in an
// interval that found every disk it used idle.
type IdleMaintenanceIo = Map<string, number>;

// The gate also reads 60 s PSI averages, which keep a throttled backup's
// stall after its last I/O: between its reads, or once it has finished.
// Intervals without maintenance I/O therefore keep the last idle verdict
// while every disk it recently used stays idle. A busy one of those disks,
// or maintenance I/O on a busy or unknown disk, ends it, so a real outside
// stall is still counted. avg60 decays exponentially (by 1/e every 60 s),
// so the verdict lasts 180 s after a disk's last such I/O: by then under 5%
// of any stall remains, below the contended threshold.
const MAINTENANCE_IDLE_HOLD_MS = 180_000;

function maintenanceDisksIdleHeld(
  previous: DiskActivity | undefined,
  next: DiskActivity | undefined,
  held: IdleMaintenanceIo | undefined,
  maxUtilization: number,
): { idle: boolean; held?: IdleMaintenanceIo } {
  if (!previous || !next) return { idle: false };
  const elapsed = next.at_ms - previous.at_ms;
  if (!(elapsed > 0)) return { idle: false };
  // Disks whose maintenance stall can still be in the averages: one of them
  // busy now makes that stall possibly real contention.
  const recent: IdleMaintenanceIo = new Map(
    [...(held ?? [])].filter(
      ([, at]) => elapsedMs(at, next.at_ms) <= MAINTENANCE_IDLE_HOLD_MS,
    ),
  );
  for (const device of recent.keys()) {
    const before = previous.busy_ms.get(device);
    const after = next.busy_ms.get(device);
    if (before == null || after == null) return { idle: false };
    if ((after - before) / elapsed >= maxUtilization) return { idle: false };
  }
  if (maintenanceStallOnIdleDisks(previous, next, maxUtilization)) {
    for (const [device, ios] of next.maintenance_ios) {
      if (ios > (previous.maintenance_ios.get(device) ?? 0)) {
        recent.set(device, next.at_ms);
      }
    }
    return { idle: true, held: recent };
  }
  if (recent.size === 0) return { idle: false };
  for (const [device, ios] of next.maintenance_ios) {
    if (ios > (previous.maintenance_ios.get(device) ?? 0)) {
      return { idle: false };
    }
  }
  return { idle: true, held: recent };
}

let lastDiskActivity: DiskActivity | undefined;
let lastDisksIdle = false;
let lastIdleMaintenanceIo: IdleMaintenanceIo | undefined;

function readMaintenanceDisksIdle(): boolean {
  const at = Date.now();
  if (
    lastDiskActivity != null &&
    elapsedMs(lastDiskActivity.at_ms, at) < MIN_DISK_ACTIVITY_INTERVAL_MS
  ) {
    return lastDisksIdle;
  }
  const next = readDiskActivity(at);
  const { idle, held } = maintenanceDisksIdleHeld(
    lastDiskActivity,
    next,
    lastIdleMaintenanceIo,
    finiteNonNegative(
      process.env.COCALC_PROJECT_HOST_STORAGE_MAINTENANCE_IDLE_UTILIZATION,
      DEFAULT_MAINTENANCE_IDLE_UTILIZATION,
    ),
  );
  lastDiskActivity = next;
  lastDisksIdle = idle;
  lastIdleMaintenanceIo = held;
  return idle;
}

// The project pool's stall and our own throttle. Per-project and pool io.max
// are enforced by blk-throttle, which holds a cgroup's bios before they reach
// the device: a busy project shows full PSI while the disk is mostly idle
// (prod 2026-12-22: project and pool full avg10 ~37%, the scratch disk 22-41%
// busy with 0.4 ms read await). That stall is the containment working.
//
// "Idle" here means utilization (diskstats busy time), not spare capacity: a
// disk busy less than the threshold over a window was not the bottleneck.
// The verdict is over windows, never one interval: PSI averages integrate
// stall over time, so a disk busy 90% for two intervals and 30% for the
// third is still a contended disk on average, and the stall it caused stays
// in both averages. Anything unexpected fails closed (the stall counts):
//
// - fewer than PROJECT_POOL_LONG_WINDOW_MS of consistent samples, a gap
//   between samples over PROJECT_POOL_MAX_SAMPLE_GAP_MS, or a counter that
//   went backwards (a device reset, a cgroup recreated): unknown history;
// - a device the pool used that diskstats does not report (a stacked dm or
//   loop device whose own busy time is not the disk's), or that has no
//   finite cap in the pool's io.max (the caps are set on the physical project
//   disks, so this also catches an unmapped stacked device);
// - the pool near its OWN cap on a device over the short window: the pool cap
//   is the host-wide budget for that disk, so a binding pool cap is the host
//   at its budget, not one project's per-project cap.
const PROJECT_POOL_SHORT_WINDOW_MS = 10_000;
// 120 s: PSI avg60 decays by 1/e per 60 s, so a stall older than this
// contributes under 14% of its size to avg60.
const PROJECT_POOL_LONG_WINDOW_MS = 120_000;
const PROJECT_POOL_MAX_SAMPLE_GAP_MS = 30_000;
const PROJECT_POOL_SATURATION_FRACTION = 0.9;

type IoCounters = {
  rios: number;
  wios: number;
  rbytes: number;
  wbytes: number;
};

type IoLimits = {
  rbps?: number;
  wbps?: number;
  riops?: number;
  wiops?: number;
};

type PoolDiskSample = {
  at_ms: number;
  // Per "major:minor": milliseconds the device was busy (diskstats io_ticks).
  busy_ms: Map<string, number>;
  // Per "major:minor": the pool's completed I/O there (io.stat).
  pool: Map<string, IoCounters>;
};

// io.stat lines: "<major:minor> rbytes=<n> wbytes=<n> rios=<n> wios=<n> ...".
// A device line without all four counters, with an empty or non-decimal value
// for one of them, or with one of them twice, makes the whole read undefined:
// a partial sample would hide a device the pool uses (and its busy disk).
function parseIoStatCounters(
  text: string,
): Map<string, IoCounters> | undefined {
  const out = new Map<string, IoCounters>();
  for (const line of text.split("\n")) {
    const [device, ...fields] = line.trim().split(/\s+/);
    if (!device) continue;
    if (!/^\d+:\d+$/.test(device)) return undefined;
    // Exactly one non-empty decimal value for each of the four counters: a
    // truncated "wios=" (Number("") is 0) or a duplicate is malformed. Other
    // kernel fields (dbytes, dios, cost.*, ...) are left alone.
    const values: Record<string, number> = {};
    for (const field of fields) {
      const eq = field.indexOf("=");
      const key = eq < 0 ? field : field.slice(0, eq);
      if (
        key !== "rbytes" &&
        key !== "wbytes" &&
        key !== "rios" &&
        key !== "wios"
      ) {
        continue;
      }
      const value = eq < 0 ? "" : field.slice(eq + 1);
      if (!/^\d+$/.test(value) || values[key] != null) return undefined;
      values[key] = Number(value);
    }
    const { rios, wios, rbytes, wbytes } = values;
    if (![rios, wios, rbytes, wbytes].every((n) => n != null)) return undefined;
    out.set(device, { rios, wios, rbytes, wbytes });
  }
  return out;
}

// io.max lines: "<major:minor> rbps=<n|max> wbps=... riops=... wiops=...".
// Only devices with at least one finite limit are returned.
function parseIoMaxLimits(text: string): Map<string, IoLimits> {
  const out = new Map<string, IoLimits>();
  for (const line of text.split("\n")) {
    const [device, ...fields] = line.trim().split(/\s+/);
    if (!device || !/^\d+:\d+$/.test(device)) continue;
    const limits: IoLimits = {};
    for (const field of fields) {
      const [key, value] = field.split("=");
      if (
        key !== "rbps" &&
        key !== "wbps" &&
        key !== "riops" &&
        key !== "wiops"
      ) {
        continue;
      }
      const n = Number(value);
      if (value !== "max" && Number.isFinite(n) && n > 0) limits[key] = n;
    }
    if (Object.keys(limits).length > 0) out.set(device, limits);
  }
  return out;
}

function consistentStep(
  previous: PoolDiskSample,
  next: PoolDiskSample,
  maxGapMs: number,
): boolean {
  const gap = next.at_ms - previous.at_ms;
  if (!(gap > 0) || gap > maxGapMs) return false;
  // Only the pool's devices matter (vanta on #1842: loop/dm devices of other
  // work come and go in diskstats). One of them disappearing (its io.stat
  // line or its diskstats row) or going backwards breaks the history: its
  // activity in between is unknown.
  for (const [device, before] of previous.pool) {
    const ios = next.pool.get(device);
    if (ios == null) return false;
    if (
      ios.rios < before.rios ||
      ios.wios < before.wios ||
      ios.rbytes < before.rbytes ||
      ios.wbytes < before.wbytes
    ) {
      return false;
    }
    const busyBefore = previous.busy_ms.get(device);
    const busy = next.busy_ms.get(device);
    if (busyBefore != null && (busy == null || busy < busyBefore)) {
      return false;
    }
  }
  return true;
}

// samples are in time order; caps = the pool's own io.max (finite devices).
//
// The near-cap check compares the pool's rate with its NORMAL budget, not
// with the caps in force: while the gate's "protect" policy or a start's
// reservation holds the pool at the reduced lifecycle-pool caps, a workload
// pinned at those caps is our own throttle, and judged against them it kept
// the gate in emergency, and so the pool in protect, for good (review on
// #1842). Without a budget the check uses the caps in force: that fails
// closed (the stall counts) and never masks a cap that binds unchanged in
// protect. PoolEvidence below supplies the budget, read-only.
type PoolVerdict = "idle" | "near-cap" | "no";

function projectPoolVerdict(
  samples: PoolDiskSample[],
  caps: Map<string, IoLimits>,
  maxUtilization: number,
  {
    shortMs = PROJECT_POOL_SHORT_WINDOW_MS,
    longMs = PROJECT_POOL_LONG_WINDOW_MS,
    maxGapMs = PROJECT_POOL_MAX_SAMPLE_GAP_MS,
    saturation = PROJECT_POOL_SATURATION_FRACTION,
    budget,
    required = new Set<string>(),
  }: {
    shortMs?: number;
    longMs?: number;
    maxGapMs?: number;
    saturation?: number;
    // the normal budget per device; a device missing from it uses its cap
    budget?: Map<string, IoLimits>;
    // devices the pool used and that are not verified removed: each must be
    // reported by the latest io.stat
    required?: Set<string>;
  } = {},
): PoolVerdict {
  if (samples.length < 2) return "no";
  const last = samples.length - 1;
  for (const device of required) {
    if (!samples[last].pool.has(device)) return "no";
  }
  let start = last;
  while (
    start > 0 &&
    consistentStep(samples[start - 1], samples[start], maxGapMs)
  ) {
    start--;
  }
  const latest = samples[last];
  if (latest.at_ms - samples[start].at_ms < longMs) return "no";
  // The newest sample at or before the window start, within the chain.
  const base = (windowMs: number): PoolDiskSample => {
    let i = start;
    while (i + 1 < last && samples[i + 1].at_ms <= latest.at_ms - windowMs) i++;
    return samples[i];
  };
  const short = base(shortMs);
  const long = base(longMs);
  const used: string[] = [];
  for (const [device, ios] of latest.pool) {
    const before = long.pool.get(device);
    if (before == null) return "no";
    if (ios.rios + ios.wios > before.rios + before.wios) used.push(device);
  }
  if (used.length === 0) return "no";
  let nearCap = false;
  for (const device of used) {
    const cap = caps.get(device);
    if (cap == null) return "no";
    for (const from of [short, long]) {
      const elapsed = latest.at_ms - from.at_ms;
      const before = from.busy_ms.get(device);
      const after = latest.busy_ms.get(device);
      if (!(elapsed > 0) || before == null || after == null) return "no";
      if ((after - before) / elapsed >= maxUtilization) return "no";
    }
    const limits = budget?.get(device) ?? cap;
    const elapsedS = (latest.at_ms - short.at_ms) / 1000;
    const before = short.pool.get(device);
    const after = latest.pool.get(device);
    if (!(elapsedS > 0) || before == null || after == null) return "no";
    const rates: IoLimits = {
      riops: (after.rios - before.rios) / elapsedS,
      wiops: (after.wios - before.wios) / elapsedS,
      rbps: (after.rbytes - before.rbytes) / elapsedS,
      wbps: (after.wbytes - before.wbytes) / elapsedS,
    };
    for (const key of ["rbps", "wbps", "riops", "wiops"] as const) {
      const limit = limits[key];
      if (limit != null && (rates[key] ?? 0) >= saturation * limit) {
        nearCap = true;
      }
    }
  }
  return nearCap ? "near-cap" : "idle";
}

function projectPoolStallOnIdleDisks(
  ...args: Parameters<typeof projectPoolVerdict>
): boolean {
  return projectPoolVerdict(...args) === "idle";
}

// One sampler step, pure for tests: the previous state plus this interval's
// file contents (undefined = unreadable) give the verdict and the next state.
type PoolSamplerState = {
  samples: PoolDiskSample[];
  // Devices the pool's io.stat has reported, required until their removal is
  // verified and SUSTAINED: absent from a readable, well-formed io.max, a
  // readable diskstats and the policy's current device inventory for every
  // sample of POOL_DEVICE_RETIRE_MS. Value: when that absence began.
  required: Map<string, number | undefined>;
  // Retired devices are remembered: one that reappears in io.max, diskstats
  // or the inventory is required again, even while io.stat still omits it.
  retired: Set<string>;
  // when the last step ran: a clock step back, or a gap over
  // PROJECT_POOL_MAX_SAMPLE_GAP_MS, restarts every absence timing
  last_at_ms?: number;
};

const POOL_DEVICE_RETIRE_MS = 10 * 60_000;

function emptyPoolSamplerState(): PoolSamplerState {
  return { samples: [], required: new Map(), retired: new Set() };
}

// "major:minor" of every io.max row (all-"max" rows included).
function ioMaxDevices(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const device = line.trim().split(/\s+/)[0];
    if (device && /^\d+:\d+$/.test(device)) out.add(device);
  }
  return out;
}

// "major:minor" of every diskstats row that names a device, well-formed or
// not: a tracked device whose row is truncated is uncertain, not absent.
function diskstatsDevices(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (
      fields.length >= 2 &&
      /^\d+$/.test(fields[0]) &&
      /^\d+$/.test(fields[1])
    ) {
      out.add(`${fields[0]}:${fields[1]}`);
    }
  }
  return out;
}

// Every io.max line names a device and only well-formed known limits; a
// partial line ("8:48 rbps=") makes the whole read uncertain.
function ioMaxWellFormed(text: string): boolean {
  for (const line of text.split("\n")) {
    const [device, ...fields] = line.trim().split(/\s+/);
    if (!device) continue;
    if (!/^\d+:\d+$/.test(device)) return false;
    // exactly one each of rbps, wbps, riops and wiops ("max" allowed): a
    // truncated row ("8:32 rbps=125829120", or a bare "8:48") is partial
    const keys: string[] = [];
    for (const field of fields) {
      const match = /^(rbps|wbps|riops|wiops)=(max|\d+)$/.exec(field);
      if (match == null) return false;
      keys.push(match[1]);
    }
    if (keys.length !== 4 || new Set(keys).size !== 4) return false;
  }
  return true;
}

function poolSamplerStep(
  state: PoolSamplerState,
  input: {
    at_ms: number;
    diskstats?: string;
    iostat?: string;
    iomax?: string;
    maxUtilization: number;
    budget?: Map<string, IoLimits>;
    // the policy's devices (from the normal limits); undefined = unknown
    inventory?: Set<string>;
  },
): {
  state: PoolSamplerState;
  capped: boolean;
  idle: boolean;
  verdict: PoolVerdict;
} {
  const caps =
    input.iomax == null || !ioMaxWellFormed(input.iomax)
      ? undefined
      : parseIoMaxLimits(input.iomax);
  const pool =
    input.iostat == null ? undefined : parseIoStatCounters(input.iostat);
  const busy =
    input.diskstats == null ? undefined : parseDiskstatsBusyMs(input.diskstats);
  const required = new Map(state.required);
  const retired = new Set(state.retired);
  const require = (device: string) => {
    retired.delete(device);
    required.set(device, undefined);
  };
  if (pool != null) for (const device of pool.keys()) require(device);
  // Device NAMES, apart from usable measurements: a diskstats row or an
  // io.max row that names a device (truncated, or all "max") still says the
  // device is there. Names decide absence and re-requiring; only finite caps
  // and parsed busy times feed the verdict.
  const named =
    input.diskstats == null ? undefined : diskstatsDevices(input.diskstats);
  const namedMax = input.iomax == null ? undefined : ioMaxDevices(input.iomax);
  // a retired device back in any configuration is required again
  for (const device of [...retired]) {
    if (
      namedMax?.has(device) ||
      named?.has(device) ||
      input.inventory?.has(device)
    ) {
      require(device);
    }
  }
  const capped = (caps?.size ?? 0) > 0;
  const malformedTracked =
    busy != null &&
    named != null &&
    [...required.keys()].some((d) => named.has(d) && !busy.has(d));
  const gap =
    state.last_at_ms == null ? undefined : input.at_ms - state.last_at_ms;
  const continuous =
    gap != null && gap > 0 && gap <= PROJECT_POOL_MAX_SAMPLE_GAP_MS;
  const certain =
    pool != null &&
    busy != null &&
    caps != null &&
    input.inventory != null &&
    !malformedTracked;
  for (const [device, absentSince] of [...required]) {
    const absent =
      certain &&
      !pool!.has(device) &&
      !namedMax!.has(device) &&
      !named!.has(device) &&
      !input.inventory!.has(device);
    if (!absent) {
      required.set(device, undefined);
    } else if (absentSince == null || !continuous) {
      // the absence (re)starts now: it must be seen in every sample, with no
      // gap and no clock step back, for the whole retirement time
      required.set(device, input.at_ms);
    } else if (input.at_ms - absentSince >= POOL_DEVICE_RETIRE_MS) {
      required.delete(device);
      retired.add(device);
    }
  }
  if (pool == null || busy == null || caps == null || malformedTracked) {
    // unreadable or partial: the history is broken
    return {
      state: { samples: [], required, retired, last_at_ms: input.at_ms },
      capped,
      idle: false,
      verdict: "no",
    };
  }
  const samples = [
    ...state.samples,
    { at_ms: input.at_ms, busy_ms: busy, pool },
  ];
  const keepFrom =
    input.at_ms - PROJECT_POOL_LONG_WINDOW_MS - PROJECT_POOL_MAX_SAMPLE_GAP_MS;
  // keep one sample at or before the long window's start
  while (samples.length > 2 && samples[1].at_ms <= keepFrom) samples.shift();
  const verdict = projectPoolVerdict(samples, caps, input.maxUtilization, {
    budget: input.budget,
    required: new Set(required.keys()),
  });
  return {
    state: { samples, required, retired, last_at_ms: input.at_ms },
    capped,
    idle: verdict === "idle",
    verdict,
  };
}

// The pool's normal budget: the policy's "pool" scope limits per device, read
// READ-ONLY with `cocalc-runtime-storage project-io-normal-limits` (the
// helper's rows, nothing applied), refreshed in the background every
// POOL_BUDGET_REFRESH_MS (the gate samples every 5 s and must not wait on
// sudo) and used while under POOL_BUDGET_MAX_AGE_MS old. A failed or invalid
// read invalidates it at once. Without a budget the near-cap check uses the
// caps in force: the stall keeps counting. No cap is ever changed to learn
// the budget (review on #1842: a probe of the normal policy could leave the
// pool at normal caps under protect).
const POOL_BUDGET_REFRESH_MS = 60_000;
const POOL_BUDGET_MAX_AGE_MS = 5 * 60_000;

type PoolBudgetSource = "policy" | "missing";

// TSV rows: major:minor, rbps, wbps, riops, wiops, then descriptive columns.
// Empty output (policy not enforced) or any malformed row: no budget.
function parsePoolBudget(stdout: string): Map<string, IoLimits> | undefined {
  const budget = new Map<string, IoLimits>();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const [device, ...values] = line.split("\t");
    if (!/^\d+:\d+$/.test(device ?? "")) return undefined;
    const limits: IoLimits = {};
    const keys = ["rbps", "wbps", "riops", "wiops"] as const;
    for (let i = 0; i < keys.length; i++) {
      const raw = values[i] ?? "";
      if (!/^\d+$/.test(raw)) return undefined;
      const n = Number(raw);
      if (!(n > 0)) return undefined;
      limits[keys[i]] = n;
    }
    budget.set(device, limits);
  }
  return budget.size > 0 ? budget : undefined;
}

type PoolEvidenceDeps = {
  now: () => number;
  read: () => { diskstats?: string; iostat?: string; iomax?: string };
  maxUtilization: () => number;
  // project-io-normal-limits; calls back once with an error or its output
  readNormalLimits: (
    done: (err: unknown, stdout?: string, stderr?: string) => void,
  ) => void;
  warn?: (message: string, fields: Record<string, unknown>) => void;
};

type PoolEvidenceResult = {
  capped: boolean;
  idle: boolean;
  budget_source: PoolBudgetSource;
  // how long the budget has been missing on a host whose pool is capped
  budget_missing_ms?: number;
};

// A failed or invalid read is logged at most this often; a budget missing
// this long on a capped (enforcing) host is logged as a warning, once per
// episode, and shows in budget_missing_ms meanwhile.
const POOL_BUDGET_WARN_INTERVAL_MS = 10 * 60_000;
const POOL_BUDGET_MISSING_ALERT_MS = 10 * 60_000;

function createPoolEvidence(deps: PoolEvidenceDeps) {
  let state = emptyPoolSamplerState();
  let policy: { at_ms: number; budget: Map<string, IoLimits> } | undefined;
  let refreshing = false;
  let attemptAt: number | undefined;
  let lastSource: PoolBudgetSource | undefined;
  let lastReadWarnAt: number | undefined;
  let missingSince: number | undefined;
  let missingAlerted = false;
  const warn = deps.warn ?? ((message, fields) => logger.warn(message, fields));

  const refresh = (at: number) => {
    if (refreshing) return;
    if (
      attemptAt != null &&
      elapsedMs(attemptAt, at) < POOL_BUDGET_REFRESH_MS
    ) {
      return;
    }
    refreshing = true;
    attemptAt = at;
    deps.readNormalLimits((err, stdout, stderr) => {
      refreshing = false;
      const budget = err ? undefined : parsePoolBudget(`${stdout ?? ""}`);
      policy = budget == null ? undefined : { at_ms: deps.now(), budget };
      const now = deps.now();
      if (
        budget == null &&
        (lastReadWarnAt == null ||
          elapsedMs(lastReadWarnAt, now) >= POOL_BUDGET_WARN_INTERVAL_MS)
      ) {
        lastReadWarnAt = now;
        warn("project pool normal limits read failed or invalid", {
          err: err ? `${err}`.slice(0, 500) : undefined,
          stderr: `${stderr ?? ""}`.trim().slice(0, 500) || undefined,
          stdout_bytes: `${stdout ?? ""}`.length,
        });
      }
    });
  };

  const sample = (): PoolEvidenceResult => {
    const at = deps.now();
    refresh(at);
    const fresh =
      policy != null && elapsedMs(policy.at_ms, at) <= POOL_BUDGET_MAX_AGE_MS;
    const source: PoolBudgetSource = fresh ? "policy" : "missing";
    if (source !== lastSource) {
      if (source === "missing") {
        logger.info("project pool normal budget missing or stale", {
          policy_age_ms:
            policy == null ? undefined : elapsedMs(policy.at_ms, at),
        });
      }
      lastSource = source;
    }
    const step = poolSamplerStep(state, {
      at_ms: at,
      ...deps.read(),
      maxUtilization: deps.maxUtilization(),
      budget: fresh ? policy!.budget : undefined,
      inventory: fresh ? new Set(policy!.budget.keys()) : undefined,
    });
    state = step.state;
    if (source === "missing" && step.capped) {
      // a clock step back restarts the episode (a finite duration, always)
      if (missingSince == null || at < missingSince) missingSince = at;
      const missingMs = at - missingSince;
      if (!missingAlerted && missingMs >= POOL_BUDGET_MISSING_ALERT_MS) {
        missingAlerted = true;
        warn("project pool normal budget missing on an enforcing host", {
          missing_ms: missingMs,
        });
      }
      return {
        capped: step.capped,
        idle: step.idle,
        budget_source: source,
        budget_missing_ms: missingMs,
      };
    }
    missingSince = undefined;
    missingAlerted = false;
    return { capped: step.capped, idle: step.idle, budget_source: source };
  };
  return { sample };
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

let poolEvidence: ReturnType<typeof createPoolEvidence> | undefined;
let lastPoolSampleAt: number | undefined;
let lastPoolVerdict: PoolEvidenceResult = {
  capped: false,
  idle: false,
  budget_source: "missing",
};

function readProjectPoolDisksIdle(): PoolEvidenceResult {
  const at = Date.now();
  if (
    lastPoolSampleAt != null &&
    elapsedMs(lastPoolSampleAt, at) < MIN_DISK_ACTIVITY_INTERVAL_MS
  ) {
    return lastPoolVerdict;
  }
  lastPoolSampleAt = at;
  poolEvidence ??= createPoolEvidence({
    now: Date.now,
    read: () => ({
      diskstats: readOptional(DISKSTATS),
      iostat: readOptional(PROJECT_POOL_IO_STAT),
      iomax: readOptional(PROJECT_POOL_IO_MAX),
    }),
    maxUtilization: () =>
      finiteNonNegative(
        process.env.COCALC_PROJECT_HOST_STORAGE_PROJECT_POOL_IDLE_UTILIZATION,
        DEFAULT_MAINTENANCE_IDLE_UTILIZATION,
      ),
    readNormalLimits: (done) =>
      execFile(
        "/usr/bin/sudo",
        ["-n", RUNTIME_STORAGE, "project-io-normal-limits"],
        { timeout: 10_000, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) =>
          done(err, `${stdout ?? ""}`, `${stderr ?? ""}`),
      ),
  });
  lastPoolVerdict = poolEvidence.sample();
  return lastPoolVerdict;
}

// Starts still preparing their volumes: the project's state says "starting"
// only after that, but the preparation already takes the btrfs mutation lock
// several times, and background mutations must not slip in between.
//
// A preparation counts only for a bounded time: one that never ends (prod
// 2026-10-29: a first start hung in its scratch volume step) otherwise held
// every background mutation on its host off, all scheduled snapshots
// included, until project-host restarted.
const START_PREPARATION_MAX_MS = 10 * 60_000;

interface PreparingStart {
  project_id: string;
  phase: string;
  started_at_ms: number;
  warned: boolean;
}

const preparingStarts = new Set<PreparingStart>();

export interface StartPreparation {
  // The step it is in, named in the warning if it outlasts the bound.
  setPhase: (phase: string) => void;
  // Calling it again does nothing.
  end: () => void;
}

export function beginStartPreparation(
  project_id: string,
  phase: string,
  now = Date.now(),
): StartPreparation {
  const start: PreparingStart = {
    project_id,
    phase,
    started_at_ms: now,
    warned: false,
  };
  preparingStarts.add(start);
  return {
    setPhase: (phase) => {
      start.phase = phase;
    },
    end: () => {
      preparingStarts.delete(start);
    },
  };
}

export function preparingStartCount(now = Date.now()): number {
  let count = 0;
  for (const start of preparingStarts) {
    // (a clock stepped back keeps it counted)
    const elapsed_ms = now - start.started_at_ms;
    if (elapsed_ms < START_PREPARATION_MAX_MS) {
      count++;
    } else if (!start.warned) {
      start.warned = true;
      logger.warn(
        "start preparation outlasted its bound; no longer counted as lifecycle activity",
        {
          project_id: start.project_id,
          phase: start.phase,
          elapsed_ms,
          bound_ms: START_PREPARATION_MAX_MS,
        },
      );
    }
  }
  return count;
}

// Projects starting or stopping now, not as of the last sample: for callers
// that must not miss a short start or stop between samples (the BEES gate).
export function lifecycleActiveNow(now = Date.now()): number {
  const counts = countProjectsByStates(["starting", "stopping"]);
  return (
    (counts.starting ?? 0) + (counts.stopping ?? 0) + preparingStartCount(now)
  );
}

function defaultReadInputs(): StorageAdmissionInputs {
  const projectCounts = countProjectsByStates(["starting", "stopping"]);
  const locks = getBtrfsMutationLockStatus();
  const host = readIoFull("/proc/pressure/io");
  const pool = readIoFull(PROJECT_POOL_IO_PRESSURE);
  const bees = readIoFull(BEES_IO_PRESSURE);
  const maintenance = readIoFull(MAINTENANCE_IO_PRESSURE);
  const hostIoFullAvg10 = host.avg10;
  const pooled = readProjectPoolDisksIdle();
  return {
    sampled_at_ms: Date.now(),
    host_io_full_avg10: hostIoFullAvg10,
    project_pool_io_full_avg10: pool.avg10,
    bees_io_full_avg10: bees.avg10,
    maintenance_io_full_avg10: maintenance.avg10,
    host_io_full_avg60: host.avg60,
    project_pool_io_full_avg60: pool.avg60,
    bees_io_full_avg60: bees.avg60,
    maintenance_io_full_avg60: maintenance.avg60,
    maintenance_io_capped: readIoMaxCapped(MAINTENANCE_IO_MAX),
    maintenance_disks_idle: readMaintenanceDisksIdle(),
    project_pool_io_capped: pooled.capped,
    project_pool_disks_idle: pooled.idle,
    project_pool_budget_source: pooled.budget_source,
    ...(pooled.budget_missing_ms != null
      ? { project_pool_budget_missing_ms: pooled.budget_missing_ms }
      : {}),
    starting_projects: (projectCounts.starting ?? 0) + preparingStartCount(),
    stopping_projects: projectCounts.stopping ?? 0,
    btrfs_mutation_locks: locks.length,
    btrfs_mutation_waiters: locks.reduce(
      (total, lock) => total + lock.queued,
      0,
    ),
    ...(hostIoFullAvg10 == null
      ? { error: "host I/O pressure is unavailable" }
      : {}),
  };
}

function maxDefined(...values: Array<number | undefined>): number | undefined {
  const defined = values.filter(
    (value): value is number => value != null && Number.isFinite(value),
  );
  return defined.length > 0 ? Math.max(...defined) : undefined;
}

// A maintenance stall is discounted only with a finite cap AND idle disks:
// without a cap (I/O policy disabled or observe), or while a disk it uses is
// busy (e.g. rustic's cache on the uncapped root disk), it is real contention
// and must count as host pressure.
function throttledMaintenanceIoFullAvg10(
  inputs: StorageAdmissionInputs,
): number | undefined {
  return inputs.maintenance_io_capped && inputs.maintenance_disks_idle
    ? inputs.maintenance_io_full_avg10
    : undefined;
}

// The same rule for the project pool: its stall is discounted only with a
// finite pool cap AND projectPoolStallOnIdleDisks' verdict. It must not move
// the host to contended/emergency, whose "protect" pool policy lowers the
// same caps and deepens the stall. Real contention is a busy device, and then
// the stall keeps counting.
function throttledProjectPoolIoFullAvg10(
  inputs: StorageAdmissionInputs,
): number | undefined {
  return inputs.project_pool_io_capped && inputs.project_pool_disks_idle
    ? inputs.project_pool_io_full_avg10
    : undefined;
}

function uncontainedIoFullAvg10(
  inputs: StorageAdmissionInputs,
): number | undefined {
  const host = inputs.host_io_full_avg10;
  if (host == null || !Number.isFinite(host)) return undefined;
  // Root PSI includes project-pool stalls caused by our own io.max limits,
  // BEES workers waiting on their expected background reads, and backups or
  // snapshots stalled by the maintenance cgroup's io.max throttle. None of
  // these should be counted again as uncontained pressure. The maximum is used
  // because cgroup PSI intervals can overlap and therefore are not additive.
  return Math.max(
    0,
    host -
      (maxDefined(
        inputs.project_pool_io_full_avg10,
        inputs.bees_io_full_avg10,
        throttledMaintenanceIoFullAvg10(inputs),
      ) ?? 0),
  );
}

function effectiveIoFullAvg10(
  inputs: StorageAdmissionInputs,
): number | undefined {
  // A throttled BEES, maintenance or project-pool task stalls on its own
  // io.max limit even on an idle disk; that wait is the containment working,
  // not contention. Root PSI contains the same stall, so it is subtracted
  // there too (the maximum, as cgroup PSI intervals overlap).
  const throttledPool = throttledProjectPoolIoFullAvg10(inputs);
  const background = maxDefined(
    inputs.bees_io_full_avg10,
    throttledMaintenanceIoFullAvg10(inputs),
    throttledPool,
  );
  if (background == null) {
    return maxDefined(
      inputs.host_io_full_avg10,
      inputs.project_pool_io_full_avg10,
    );
  }
  return maxDefined(
    throttledPool == null ? inputs.project_pool_io_full_avg10 : undefined,
    inputs.host_io_full_avg10 == null
      ? undefined
      : Math.max(0, inputs.host_io_full_avg10 - background),
  );
}

// effectiveIoFullAvg10 over the 60 s averages
function effectiveIoFullAvg60(
  inputs: StorageAdmissionInputs,
): number | undefined {
  return effectiveIoFullAvg10({
    ...inputs,
    host_io_full_avg10: inputs.host_io_full_avg60,
    project_pool_io_full_avg10: inputs.project_pool_io_full_avg60,
    bees_io_full_avg10: inputs.bees_io_full_avg60,
    maintenance_io_full_avg10: inputs.maintenance_io_full_avg60,
  });
}

function emptyActiveCounts(): Record<StorageOperationPriority, number> {
  return {
    lifecycle: 0,
    interactive: 0,
    scheduled: 0,
    scavenger: 0,
  };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function createStorageAdmissionController(
  options: StorageAdmissionControllerOptions = {},
): StorageAdmissionController {
  const mode =
    options.mode ??
    configuredMode(process.env.COCALC_PROJECT_HOST_STORAGE_ADMISSION_MODE);
  const now = options.now ?? Date.now;
  const readInputs = options.readInputs ?? defaultReadInputs;
  const contendedFullAvg10 =
    options.contendedFullAvg10 ??
    finiteNonNegative(
      process.env.COCALC_PROJECT_HOST_STORAGE_IO_CONTENDED_FULL_AVG10,
      DEFAULT_CONTENDED_FULL_AVG10,
    );
  const emergencyFullAvg10 =
    options.emergencyFullAvg10 ??
    finiteNonNegative(
      process.env.COCALC_PROJECT_HOST_STORAGE_IO_EMERGENCY_FULL_AVG10,
      DEFAULT_EMERGENCY_FULL_AVG10,
    );
  const recoveryFullAvg10 =
    options.recoveryFullAvg10 ??
    finiteNonNegative(
      process.env.COCALC_PROJECT_HOST_STORAGE_IO_RECOVERY_FULL_AVG10,
      contendedFullAvg10 * DEFAULT_RECOVERY_FRACTION_OF_CONTENDED,
    );
  const recoveryRequiresQuietLifecycle =
    options.recoveryRequiresQuietLifecycle ??
    process.env
      .COCALC_PROJECT_HOST_STORAGE_RECOVERY_REQUIRES_QUIET_LIFECYCLE === "1";
  const recoverySnapshotIntervalMs =
    options.recoverySnapshotIntervalMs ??
    finiteNonNegative(
      process.env.COCALC_PROJECT_HOST_STORAGE_RECOVERY_SNAPSHOT_INTERVAL_MS,
      DEFAULT_RECOVERY_SNAPSHOT_INTERVAL_MS,
    );
  const recoveryMs =
    options.recoveryMs ??
    finiteNonNegative(
      process.env.COCALC_PROJECT_HOST_STORAGE_IO_RECOVERY_MS,
      DEFAULT_RECOVERY_MS,
    );
  const contendedSamples =
    options.contendedSamples ??
    positiveInteger(
      process.env.COCALC_PROJECT_HOST_STORAGE_IO_CONTENDED_SAMPLES,
      DEFAULT_CONTENDED_SAMPLES,
    );
  const minStateSampleMs =
    options.minStateSampleMs ??
    finiteNonNegative(
      process.env.COCALC_PROJECT_HOST_STORAGE_IO_MIN_STATE_SAMPLE_MS,
      DEFAULT_MIN_STATE_SAMPLE_MS,
    );
  const escalationMs =
    options.escalationMs ??
    finiteNonNegative(
      process.env.COCALC_PROJECT_HOST_STORAGE_IO_ESCALATION_MS,
      DEFAULT_ESCALATION_MS,
    );
  const backgroundQuietMs =
    options.backgroundQuietMs ??
    positiveInteger(
      process.env.COCALC_PROJECT_HOST_STORAGE_BACKGROUND_QUIET_MS,
      DEFAULT_BACKGROUND_QUIET_MS,
    );

  let pressureState: HostStoragePressureState = "normal";
  let stateSince = now();
  let consecutiveContended = 0;
  let consecutiveEmergency = 0;
  // when the current run of samples at/above each threshold began
  let contendedSince: number | undefined;
  let emergencySince: number | undefined;
  let lastStateSampleAt: number | undefined;
  let recoveryHealthySince: number | undefined;
  let transitionCount = 0;
  let lastTransitionReason: string | undefined;
  let lastInputs: StorageAdmissionInputs = {
    sampled_at_ms: stateSince,
    starting_projects: 0,
    stopping_projects: 0,
    btrfs_mutation_locks: 0,
    btrfs_mutation_waiters: 0,
  };
  let lastDecision: HostStorageAdmissionDecision | undefined;
  let lastLifecycleActiveAt: number | undefined;
  let admittedTotal = 0;
  let deferredTotal = 0;
  let observedDeferralTotal = 0;
  const activeByPriority = emptyActiveCounts();
  // The kind of the starvation override in flight, if any.
  let starvationOverrideKind: StorageOperationKind | undefined;
  let recoveryPacedActive = false;
  // One start clock for every scheduled snapshot admitted in recovery,
  // paced or starvation override, so together they keep the pace.
  let lastRecoverySnapshotAt: number | undefined;
  let recoveryPacedTotal = 0;
  let starvationOverrideTotal = 0;
  const deferredByReason: Record<string, number> = {};
  // Time spent in each pressure state, so how long a host sits in recovery
  // shows in its metrics.
  const stateMsTotal: Record<HostStoragePressureState, number> = {
    normal: 0,
    contended: 0,
    recovery: 0,
    emergency: 0,
  };
  const recoveryHealthy = (full: number, lifecycleActive: number) =>
    full < recoveryFullAvg10 &&
    (!recoveryRequiresQuietLifecycle || lifecycleActive === 0);
  // Start-to-start spacing of snapshots admitted in recovery. Once the last
  // minute's stall is below the recovery threshold too, the burst that caused
  // recovery is over: pace four times faster (still one at a time).
  const recoverySnapshotPaceMs = () => {
    const avg60 = effectiveIoFullAvg60(lastInputs);
    return avg60 != null && !lastInputs.error && avg60 < recoveryFullAvg10
      ? recoverySnapshotIntervalMs / RECOVERY_QUIET_PACE_FACTOR
      : recoverySnapshotIntervalMs;
  };

  const transition = (
    next: HostStoragePressureState,
    reason: string,
    at: number,
  ) => {
    if (next === pressureState) return;
    logger.info("storage pressure gate transition", {
      from: pressureState,
      to: next,
      reason,
      effective_io_full_avg10: effectiveIoFullAvg10(lastInputs),
      effective_io_full_avg60: effectiveIoFullAvg60(lastInputs),
      lifecycle_active:
        lastInputs.starting_projects + lastInputs.stopping_projects,
    });
    stateMsTotal[pressureState] += Math.max(0, at - stateSince);
    pressureState = next;
    stateSince = at;
    transitionCount += 1;
    lastTransitionReason = reason;
    options.onPressureStateChange?.(next);
  };

  // No reading is no evidence: a run of high samples must be unbroken.
  const resetEscalation = () => {
    consecutiveContended = 0;
    consecutiveEmergency = 0;
    contendedSince = undefined;
    emergencySince = undefined;
  };

  const updateState = (inputs: StorageAdmissionInputs) => {
    const at = inputs.sampled_at_ms;
    const full = effectiveIoFullAvg10(inputs);
    const lifecycleActive = inputs.starting_projects + inputs.stopping_projects;
    // (a sample marked unavailable, e.g. no host PSI, is none, even if a
    // cgroup's PSI still gives a number)
    if (full == null || inputs.error) {
      resetEscalation();
      return;
    }
    // The clock was set back: the runs' start times are in the future, and
    // the spacing check would skip every sample until it caught up. Start
    // over, with this reading as the first sample.
    if (lastStateSampleAt != null && at < lastStateSampleAt) {
      resetEscalation();
      recoveryHealthySince = undefined;
      lastStateSampleAt = undefined;
    }
    // The 60 s average too: pressure made of bursts that never stay above a
    // threshold for consecutive 10 s averages is still sustained pressure.
    // It also holds contended/emergency until it is down too, so the gate
    // does not bounce between recovery and contended while it decays.
    const pressure = Math.max(full, effectiveIoFullAvg60(inputs) ?? 0);
    // Any fresh reading below a threshold ends that run, also between
    // state samples: a run must be unbroken.
    if (pressure < emergencyFullAvg10) {
      consecutiveEmergency = 0;
      emergencySince = undefined;
    }
    if (pressure < contendedFullAvg10) {
      consecutiveContended = 0;
      contendedSince = undefined;
    }
    // (recovery health is the 10 s average, as before: the 60 s one would
    // keep a host in recovery for minutes after a burst)
    const healthy =
      pressure < contendedFullAvg10 && recoveryHealthy(full, lifecycleActive);
    // Likewise any fresh unhealthy reading ends recovery's healthy interval.
    if (pressureState === "recovery" && !healthy) {
      recoveryHealthySince = undefined;
    }
    // Admission checks sample as often as operations come (for fresh
    // lifecycle counts), so consecutive samples could be milliseconds apart
    // and read the same 10 s average: only samples at least
    // minStateSampleMs apart count, or move the state.
    if (
      lastStateSampleAt != null &&
      at - lastStateSampleAt < minStateSampleMs
    ) {
      return;
    }
    lastStateSampleAt = at;
    if (pressure >= emergencyFullAvg10) {
      consecutiveEmergency += 1;
      emergencySince ??= at;
    }
    if (pressure >= contendedFullAvg10) {
      consecutiveContended += 1;
      contendedSince ??= at;
    }
    const sustained = (count: number, since: number | undefined) =>
      count >= contendedSamples && since != null && at - since >= escalationMs;
    const emergencySustained = sustained(consecutiveEmergency, emergencySince);
    const contendedSustained = sustained(consecutiveContended, contendedSince);
    if (emergencySustained) {
      recoveryHealthySince = undefined;
      transition("emergency", "io_full_emergency", at);
      return;
    }
    if (pressureState === "normal") {
      if (contendedSustained) {
        transition("contended", "io_full_contended", at);
      }
      return;
    }
    if (pressureState === "contended" || pressureState === "emergency") {
      if (pressure < contendedFullAvg10) {
        recoveryHealthySince = recoveryHealthy(full, lifecycleActive)
          ? at
          : undefined;
        transition("recovery", "io_pressure_below_enter_threshold", at);
      }
      return;
    }
    if (contendedSustained) {
      recoveryHealthySince = undefined;
      transition("contended", "io_pressure_recurred", at);
      return;
    }
    if (healthy) {
      recoveryHealthySince ??= at;
      if (at - recoveryHealthySince >= recoveryMs) {
        recoveryHealthySince = undefined;
        transition("normal", "recovery_hysteresis_complete", at);
      }
    } else {
      recoveryHealthySince = undefined;
    }
  };

  const status = (): HostStorageAdmissionMetrics => {
    const effective = effectiveIoFullAvg10(lastInputs);
    const uncontained = uncontainedIoFullAvg10(lastInputs);
    return {
      schema_version: 1,
      collected_at: iso(lastInputs.sampled_at_ms),
      mode,
      pressure_state: pressureState,
      state_since: iso(stateSince),
      ...(lastInputs.host_io_full_avg10 != null
        ? { host_io_full_avg10: lastInputs.host_io_full_avg10 }
        : {}),
      ...(lastInputs.project_pool_io_full_avg10 != null
        ? {
            project_pool_io_full_avg10: lastInputs.project_pool_io_full_avg10,
          }
        : {}),
      ...(lastInputs.bees_io_full_avg10 != null
        ? { bees_io_full_avg10: lastInputs.bees_io_full_avg10 }
        : {}),
      ...(lastInputs.maintenance_io_full_avg10 != null
        ? {
            maintenance_io_full_avg10: lastInputs.maintenance_io_full_avg10,
          }
        : {}),
      ...(lastInputs.maintenance_io_capped != null
        ? { maintenance_io_capped: lastInputs.maintenance_io_capped }
        : {}),
      ...(lastInputs.maintenance_disks_idle != null
        ? { maintenance_disks_idle: lastInputs.maintenance_disks_idle }
        : {}),
      ...(lastInputs.project_pool_io_capped != null
        ? { project_pool_io_capped: lastInputs.project_pool_io_capped }
        : {}),
      ...(lastInputs.project_pool_disks_idle != null
        ? { project_pool_disks_idle: lastInputs.project_pool_disks_idle }
        : {}),
      ...(lastInputs.project_pool_budget_source != null
        ? {
            project_pool_budget_source: lastInputs.project_pool_budget_source,
          }
        : {}),
      ...(lastInputs.project_pool_budget_missing_ms != null
        ? {
            project_pool_budget_missing_ms:
              lastInputs.project_pool_budget_missing_ms,
          }
        : {}),
      ...(uncontained != null
        ? { uncontained_io_full_avg10: uncontained }
        : {}),
      ...(effective != null ? { effective_io_full_avg10: effective } : {}),
      lifecycle_active:
        lastInputs.starting_projects + lastInputs.stopping_projects,
      starting_projects: lastInputs.starting_projects,
      stopping_projects: lastInputs.stopping_projects,
      active_by_priority: { ...activeByPriority },
      btrfs_mutation_locks: lastInputs.btrfs_mutation_locks,
      btrfs_mutation_waiters: lastInputs.btrfs_mutation_waiters,
      admitted_total: admittedTotal,
      deferred_total: deferredTotal,
      observed_deferral_total: observedDeferralTotal,
      transition_count: transitionCount,
      state_ms_total: {
        ...stateMsTotal,
        [pressureState]:
          stateMsTotal[pressureState] +
          Math.max(0, lastInputs.sampled_at_ms - stateSince),
      },
      recovery_paced_total: recoveryPacedTotal,
      ...(mode === "enforce" &&
      recoverySnapshotIntervalMs > 0 &&
      pressureState === "recovery"
        ? {
            recovery_snapshot_next_at: iso(
              lastRecoverySnapshotAt == null ||
                lastRecoverySnapshotAt > lastInputs.sampled_at_ms
                ? lastInputs.sampled_at_ms
                : lastRecoverySnapshotAt + recoverySnapshotPaceMs(),
            ),
          }
        : {}),
      starvation_override_total: starvationOverrideTotal,
      deferred_by_reason: { ...deferredByReason },
      ...(lastTransitionReason
        ? { last_transition_reason: lastTransitionReason }
        : {}),
      ...(lastDecision ? { last_decision: { ...lastDecision } } : {}),
      ...(lastInputs.error ? { sample_error: lastInputs.error } : {}),
    };
  };

  const sample = (): HostStorageAdmissionMetrics => {
    let read = true;
    try {
      lastInputs = readInputs();
    } catch (err) {
      // (background work stays deferred on the error; the previous
      // pressure values must not count as a new sample)
      read = false;
      lastInputs = {
        ...lastInputs,
        sampled_at_ms: now(),
        error: `${err}`,
      };
    }
    if (read) {
      updateState(lastInputs);
    } else {
      resetEscalation();
    }
    if (lastInputs.starting_projects + lastInputs.stopping_projects > 0) {
      lastLifecycleActiveAt = lastInputs.sampled_at_ms;
    }
    return status();
  };

  const backgroundReason = (
    current: HostStorageAdmissionMetrics,
  ): string | undefined => {
    if (current.lifecycle_active > 0) {
      return "lifecycle_active";
    }
    if (
      lastLifecycleActiveAt != null &&
      elapsedMs(lastLifecycleActiveAt, now()) < backgroundQuietMs
    ) {
      return "lifecycle_settle";
    }
    if (current.sample_error) {
      return "io_pressure_unavailable";
    }
    if (current.pressure_state !== "normal") {
      return `io_pressure_${current.pressure_state}`;
    }
    return undefined;
  };

  const starvationOverrideAllowed = (
    current: HostStorageAdmissionMetrics,
    requested: boolean | undefined,
  ): boolean => {
    // Only the I/O hysteresis gate can be bypassed, never lifecycle settling,
    // unavailable samples, or emergency pressure, including during mutations.
    const reason = backgroundReason(current);
    return (
      requested === true &&
      (reason === "io_pressure_contended" || reason === "io_pressure_recovery")
    );
  };

  const backgroundDeferralReason = ({
    allow_starvation_override,
  }: {
    allow_starvation_override?: boolean;
  } = {}): string | undefined => {
    const current = sample();
    const reason = backgroundReason(current);
    return reason &&
      starvationOverrideAllowed(current, allow_starvation_override)
      ? undefined
      : reason;
  };

  const admit = ({
    operation_kind,
    project_id,
    allow_starvation_override,
    allow_recovery_pace = true,
  }: StorageAdmissionRequest): StorageAdmissionTicket => {
    const current = sample();
    const spec = getStorageOperationSpec(operation_kind);
    const background =
      spec.priority === "scheduled" || spec.priority === "scavenger";
    // A scheduled snapshot (a short metadata operation) isn't held back by a
    // backup's starvation override, which can read for hours: it runs beside
    // it, one at a time, as it would with no other scheduled work in flight.
    const besideBackupOverride =
      operation_kind === "scheduled_snapshot" &&
      starvationOverrideKind === "scheduled_backup";
    const reason = background
      ? starvationOverrideKind != null && !besideBackupOverride
        ? "maintenance_starvation_in_flight"
        : backgroundReason(current)
      : undefined;
    const otherScheduledActive =
      activeByPriority.scheduled - (besideBackupOverride ? 1 : 0);
    const wouldDefer = reason != null;
    const decidedAtMs = now();
    const recoverySnapshot =
      operation_kind === "scheduled_snapshot" &&
      reason === "io_pressure_recovery" &&
      recoverySnapshotIntervalMs > 0;
    // The caller decides which snapshot gets the recovery slot (the one that
    // has waited longest); others wait, as overrides too.
    const recoverySnapshotDue =
      allow_recovery_pace &&
      (lastRecoverySnapshotAt == null ||
        elapsedMs(lastRecoverySnapshotAt, decidedAtMs) >=
          recoverySnapshotPaceMs());
    const starvationOverride =
      mode === "enforce" &&
      background &&
      (operation_kind === "scheduled_backup" ||
        operation_kind === "scheduled_snapshot") &&
      wouldDefer &&
      (starvationOverrideKind == null || besideBackupOverride) &&
      otherScheduledActive === 0 &&
      // An overdue snapshot in recovery also waits for the recovery pace.
      (!recoverySnapshot || recoverySnapshotDue) &&
      starvationOverrideAllowed(current, allow_starvation_override);
    // Scheduled snapshots keep flowing in recovery, one at a time at a
    // steady pace; never in contended or emergency, nor past lifecycle gates.
    const recoveryPaced =
      mode === "enforce" &&
      recoverySnapshot &&
      !starvationOverride &&
      !recoveryPacedActive &&
      // Never alongside other scheduled storage work, e.g. a backup admitted
      // before the host entered recovery (as for starvation overrides).
      otherScheduledActive === 0 &&
      recoverySnapshotDue;
    const admitted =
      mode !== "enforce" || !wouldDefer || starvationOverride || recoveryPaced;
    if (admitted) {
      if (starvationOverride) {
        starvationOverrideTotal += 1;
        if (!besideBackupOverride) starvationOverrideKind = operation_kind;
      }
      if (recoveryPaced) {
        recoveryPacedActive = true;
        recoveryPacedTotal += 1;
      }
      if (recoverySnapshot && (recoveryPaced || starvationOverride)) {
        lastRecoverySnapshotAt = decidedAtMs;
      }
      admittedTotal += 1;
      activeByPriority[spec.priority] += 1;
    } else {
      deferredTotal += 1;
      if (reason)
        deferredByReason[reason] = (deferredByReason[reason] ?? 0) + 1;
    }
    if (mode === "observe" && wouldDefer) {
      observedDeferralTotal += 1;
    }
    const decidedAt = now();
    lastDecision = {
      decided_at: iso(decidedAt),
      operation_kind,
      priority: spec.priority,
      ...(project_id ? { project_id } : {}),
      admitted,
      would_defer: wouldDefer,
      ...(reason ? { reason } : {}),
      pressure_state: current.pressure_state,
    };
    const operationId = randomUUID();
    let released = false;
    return {
      admitted,
      would_defer: wouldDefer,
      ...(reason ? { reason } : {}),
      starvation_override: starvationOverride,
      recovery_paced: recoveryPaced,
      operation_id: operationId,
      release: () => {
        if (released || !admitted) return;
        released = true;
        if (starvationOverride && !besideBackupOverride) {
          starvationOverrideKind = undefined;
        }
        if (recoveryPaced) recoveryPacedActive = false;
        activeByPriority[spec.priority] = Math.max(
          0,
          activeByPriority[spec.priority] - 1,
        );
      },
    };
  };

  sample();
  return {
    sample,
    admit,
    backgroundDeferralReason,
    currentBackgroundReason: () =>
      mode === "enforce" ? backgroundReason(status()) : undefined,
    getStatus: status,
  };
}

let activeController: StorageAdmissionController | undefined;
let activeTimer: ReturnType<typeof setInterval> | undefined;
// The pool policy requests to the helper, one at a time. Every request gets
// a sequence number: the result of a request (applied, or a retry after a
// failure) counts only while no newer request was made. A retry that fired
// after a newer request once re-applied a stale mode: the probe's normal
// request failed, its restore to protect succeeded, and the 5 s retry then
// set normal caps under protect for good (SA on #1842).
type PoolPolicyMode = "normal" | "protect";

function createPoolPolicySetter(deps: {
  run: (
    mode: PoolPolicyMode,
    done: (err: unknown, stderr?: string) => void,
  ) => void;
  schedule: (fn: () => void, ms: number) => void;
  retryMs?: number;
}) {
  let queue: Promise<void> = Promise.resolve();
  let requested: PoolPolicyMode | undefined;
  // The pool policy the helper last applied: undefined while a change is
  // pending or after one failed, so PoolEvidence never takes a requested mode
  // for an applied one (vanta on #1842).
  let applied: PoolPolicyMode | undefined;
  let seq = 0;
  const request = (mode: PoolPolicyMode): void => {
    if (mode === requested) return;
    requested = mode;
    applied = undefined;
    const mine = ++seq;
    queue = queue
      .catch(() => {})
      .then(
        () =>
          new Promise<void>((resolve) => {
            // queued behind an older call: skip if superseded (or reset)
            // before it starts, so a stale mode is never written
            if (mine !== seq) {
              resolve();
              return;
            }
            deps.run(mode, (err, stderr) => {
              if (mine !== seq) {
                // superseded meanwhile: its outcome is not the pool's policy
                resolve();
                return;
              }
              if (!err) {
                applied = mode;
              } else {
                logger.warn(
                  "failed to reconcile project pool pressure policy",
                  {
                    mode,
                    err: `${err}`,
                    stderr: `${stderr ?? ""}`.trim().slice(0, 2_000),
                  },
                );
                requested = undefined;
                deps.schedule(() => {
                  // only if still the newest request
                  if (mine === seq) request(mode);
                }, deps.retryMs ?? 5_000);
              }
              resolve();
            });
          }),
      );
  };
  return {
    request,
    applied: () => applied,
    reset: () => {
      requested = undefined;
      applied = undefined;
      seq++;
    },
  };
}

const poolPolicy = createPoolPolicySetter({
  run: (mode, done) =>
    execFile(
      "/usr/bin/sudo",
      ["-n", RUNTIME_STORAGE, "set-project-pool-pressure-mode", mode],
      { timeout: 5_000, maxBuffer: 1024 * 1024 },
      (err, _stdout, stderr) => done(err, `${stderr ?? ""}`),
    ),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
  },
});

function setProjectPoolPressurePolicy(state: HostStoragePressureState): void {
  poolPolicy.request(state === "normal" ? "normal" : "protect");
}

export function startStorageAdmissionController(): () => void {
  if (activeController) return () => {};
  activeController = createStorageAdmissionController({
    onPressureStateChange: setProjectPoolPressurePolicy,
  });
  configureBtrfsBackgroundMutationGuard((context) =>
    activeController?.backgroundDeferralReason({
      allow_starvation_override:
        (context.operation_class === "scheduled_backup" ||
          context.operation_class === "scheduled_snapshot") &&
        context.starvation_override,
    }),
  );
  // Reconcile even when the initial sample is normal; /run state may have
  // survived a project-host restart but not the controller's in-memory state.
  setProjectPoolPressurePolicy(activeController.getStatus().pressure_state);
  const sampleMs = positiveInteger(
    process.env.COCALC_PROJECT_HOST_STORAGE_IO_SAMPLE_MS,
    DEFAULT_SAMPLE_MS,
  );
  activeTimer = setInterval(() => activeController?.sample(), sampleMs);
  activeTimer.unref?.();
  logger.info("storage admission controller started", {
    mode: activeController.getStatus().mode,
    sample_ms: sampleMs,
  });
  return () => {
    if (activeTimer) clearInterval(activeTimer);
    activeTimer = undefined;
    configureBtrfsBackgroundMutationGuard(undefined);
    activeController = undefined;
    poolPolicy.reset();
  };
}

function controller(): StorageAdmissionController {
  if (!activeController) {
    activeController = createStorageAdmissionController({
      onPressureStateChange: setProjectPoolPressurePolicy,
    });
    setProjectPoolPressurePolicy(activeController.getStatus().pressure_state);
  }
  return activeController;
}

export function admitStorageOperation(
  request: StorageAdmissionRequest,
): StorageAdmissionTicket {
  return controller().admit(request);
}

// Refusals that hold every scheduled snapshot alike, with no override: while
// one holds, the snapshot lane parks instead of refusing item after item.
// Contended and recovery are not here: starvation overrides and the recovery
// pace admit some snapshots there.
export const SNAPSHOT_LANE_PARK_REASONS: ReadonlySet<string> = new Set([
  "lifecycle_active",
  "lifecycle_settle",
  "io_pressure_emergency",
  "io_pressure_unavailable",
]);

/** The fixed reason the snapshot lane should park for now, if any (enforce
 * mode only; from the last sample, no I/O). */
export function snapshotLaneParkReason(): string | undefined {
  const reason = activeController?.currentBackgroundReason();
  return reason != null && SNAPSHOT_LANE_PARK_REASONS.has(reason)
    ? reason
    : undefined;
}

export function getStorageAdmissionStatus():
  | HostStorageAdmissionMetrics
  | undefined {
  return activeController?.getStatus();
}

export function resetStorageAdmissionControllerForTest(): void {
  if (activeTimer) clearInterval(activeTimer);
  activeTimer = undefined;
  configureBtrfsBackgroundMutationGuard(undefined);
  activeController = undefined;
}

export const _test = {
  configuredMode,
  ioMaxCapped,
  parseDiskstatsBusyMs,
  parseIoStatIos,
  maintenanceStallOnIdleDisks,
  maintenanceDisksIdleHeld,
  maxDefined,
  parseIoMaxLimits,
  parseIoStatCounters,
  projectPoolStallOnIdleDisks,
  emptyPoolSamplerState,
  poolSamplerStep,
  parsePoolBudget,
  createPoolEvidence,
  createPoolPolicySetter,
};
