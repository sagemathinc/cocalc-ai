import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import getLogger from "@cocalc/backend/logger";
import { conatPassword, conatServer, data } from "@cocalc/backend/data";
import {
  acpDaemonControlClient,
  type AcpDaemonStatus,
} from "@cocalc/conat/ai/acp/daemon-control";
import {
  getAcpWorker,
  listAcpWorkers,
  stopAcpWorker,
  type AcpWorkerRow,
  type AcpWorkerState,
} from "@cocalc/lite/hub/sqlite/acp-workers";
import {
  ACP_PROJECT_RESTART_FENCE_REASON,
  ACP_PROJECT_RESUME_FENCE_REASON,
  ACP_PROJECT_RUNTIME_LOST_FENCE_REASON,
  countRunningAcpJobsForWorker,
  latestAcpJobUpdateForWorker,
  listRunningAcpJobsByWorker,
  oldestClaimableQueuedAcpJobTimestamp,
  adoptAcpJobsFencedWithoutIntent,
  fenceAcpJobsForProject,
} from "@cocalc/lite/hub/sqlite/acp-jobs";
import {
  countRunningAcpTurnLeasesForWorker,
  fenceAcpTurnLeasesForProject,
} from "@cocalc/lite/hub/sqlite/acp-turns";
import { clearAcpPayloadsForProject } from "@cocalc/lite/hub/sqlite/acp-queue";
import { getSoftwareVersions } from "../../software";
import type { Client } from "@cocalc/conat/core/client";
import { getProjectHostConatClient } from "../../runtime-client";
import { getProjectHostProcessTitle } from "../../process-role";
import {
  readProjectHostAcpWorkerTarget,
  writeProjectHostAcpWorkerTarget,
} from "./worker-target";
import { recordUnexpectedAcpWorkerTermination } from "./worker-health";
import { capAcpWorkerLog } from "./worker-log";

const logger = getLogger("project-host:hub:acp:worker-manager");
const ACP_WORKER_PID_FILE = path.join(data, "acp-worker.pid");
const ACP_WORKER_LOG_FILE = path.join(data, "logs", "acp-worker.log");
// Where the other project-host components archive their logs (daemon.ts).
const ACP_WORKER_LOG_HISTORY_DIR = path.join(data, "log-history");
const ACP_WORKER_LOG_CAP_MS = 60_000;
const ACP_WORKER_SUPERVISOR_MS = 2000;
// Reads a millisecond setting from the environment. An unset, empty or
// non-numeric value falls back to the default (Number("abc") is NaN, and
// Math.max(min, NaN) is NaN, which would silently disable a bound).
function envMs(name: string, fallback: number, min: number): number {
  const raw = `${process.env[name] ?? ""}`.trim();
  const value = raw === "" ? fallback : Number(raw);
  return Math.max(min, Number.isFinite(value) ? value : fallback);
}
const ACP_WORKER_SPAWN_BACKOFF_INITIAL_MS = envMs(
  "COCALC_ACP_WORKER_SPAWN_BACKOFF_INITIAL_MS",
  5000,
  ACP_WORKER_SUPERVISOR_MS,
);
const ACP_WORKER_SPAWN_BACKOFF_MAX_MS = envMs(
  "COCALC_ACP_WORKER_SPAWN_BACKOFF_MAX_MS",
  120000,
  ACP_WORKER_SPAWN_BACKOFF_INITIAL_MS,
);
const ACP_WORKER_ROLLING_CAPABILITY = "rolling-v1";
const ACP_WORKER_CONTROL_TIMEOUT_MS = envMs(
  "COCALC_ACP_WORKER_CONTROL_TIMEOUT_MS",
  1500,
  250,
);
const ACP_WORKER_CONTROL_STARTUP_GRACE_MS = envMs(
  "COCALC_ACP_WORKER_CONTROL_STARTUP_GRACE_MS",
  30_000,
  5_000,
);
const ACP_WORKER_DB_HEARTBEAT_STALE_MS = envMs(
  "COCALC_ACP_WORKER_DB_HEARTBEAT_STALE_MS",
  15_000,
  5_000,
);
// An unresponsive worker is killed only after its control channel has failed
// for this long and its database heartbeat is this stale. Busy hosts stall
// (btrfs commits of tens of seconds), and both the worker and this supervisor
// stand still with them: a single missed probe is not a dead worker.
const ACP_WORKER_UNRESPONSIVE_PROBE_FAILURE_MS = envMs(
  "COCALC_ACP_WORKER_UNRESPONSIVE_PROBE_FAILURE_MS",
  30_000,
  0,
);
const ACP_WORKER_UNRESPONSIVE_HEARTBEAT_STALE_MS = envMs(
  "COCALC_ACP_WORKER_UNRESPONSIVE_HEARTBEAT_STALE_MS",
  60_000,
  ACP_WORKER_DB_HEARTBEAT_STALE_MS,
);
// The database state (a running turn lease, a fresh heartbeat, a backlog in
// grace) protects a worker that does not answer its control probe, but only
// for this long. A worker whose timers still write heartbeats to SQLite while
// its control service no longer answers (a lost Conat subscription, a wedged
// handler, long event-loop stalls) is otherwise never replaced, and every new
// turn on the host fails until someone kills it by hand.
const ACP_WORKER_UNRESPONSIVE_MAX_PROTECTED_MS = envMs(
  "COCALC_ACP_WORKER_UNRESPONSIVE_MAX_PROTECTED_MS",
  5 * 60_000,
  // A literal floor: lowering the probe-failure threshold must not let the
  // first missed probe kill a worker that holds a turn lease.
  Math.max(30_000, ACP_WORKER_UNRESPONSIVE_PROBE_FAILURE_MS),
);
// Failed probes form one continuous failure only while they come at the
// supervisor's cadence (a pass every 2 s, a few seconds more when a pass
// confirms a stall or terminates a worker). Two misses further apart than
// this, for example around a long pause of the supervisor itself, start a new
// interval instead of proving minutes of failure.
const ACP_WORKER_CONTROL_MAX_PROBE_GAP_MS = 20_000;
const ACP_WORKER_DRAIN_TERMINATE_MS = envMs(
  "COCALC_ACP_WORKER_DRAIN_TERMINATE_MS",
  120_000,
  30_000,
);
const ACP_WORKER_QUEUE_STALL_MS = envMs(
  "COCALC_ACP_WORKER_QUEUE_STALL_MS",
  120_000,
  60_000,
);
const ACP_WORKER_QUEUE_STALL_CONFIRM_MS = envMs(
  "COCALC_ACP_WORKER_QUEUE_STALL_CONFIRM_MS",
  1_000,
  250,
);
const ACP_WORKER_AFFINITY_STALE_MS = envMs(
  "COCALC_ACP_WORKER_STALE_MS",
  15_000,
  5_000,
);
const ACP_WORKER_AFFINITY_PID_GRACE_MS = envMs(
  "COCALC_ACP_ORPHAN_TURN_PID_ALIVE_GRACE_MS",
  2 * 60_000,
  ACP_WORKER_AFFINITY_STALE_MS,
);

let supervisorStarted = false;
let workerEntryPoint: string | undefined;
let ensureWorkerPromise:
  | {
      replaceMismatchedBundle: boolean;
      promise: Promise<boolean>;
    }
  | undefined;
let workerSpawnAttemptCount = 0;
// worker process identity -> when its control probe started failing
// (deleted once it answers)
// Per worker process: when its current run of failed control probes began,
// and when the latest of them happened.
const workerControlFailures = new Map<
  string,
  { since: number; lastFailureAt: number }
>();
let nextWorkerSpawnAllowedAt = 0;

type WorkerLaunch = {
  command: string;
  args: string[];
  nodeLike: boolean;
  resolvedCommand: string;
  resolvedEntryPoint?: string;
};

type WorkerProcessInfo = {
  pid: number;
  env: Record<string, string>;
  cmdline: string[];
  start_time_ticks?: string;
};

type WorkerWithStatus = WorkerProcessInfo & {
  status?: AcpDaemonStatus;
};

export type ProjectHostAcpWorkerRolloutPlan = {
  activePid?: number;
  drainingPids: number[];
  terminatePids: number[];
  spawnNewActive: boolean;
};

export type ProjectHostAcpWorkerRolloutOutcome = {
  action: "spawned" | "drain_requested" | "noop";
  pid?: number;
  worker_id?: string;
  message?: string;
};

function workerRollingCapable(worker: WorkerProcessInfo): boolean {
  return (
    `${worker.env.COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY ?? ""}`.trim() ===
      ACP_WORKER_ROLLING_CAPABILITY &&
    `${worker.env.COCALC_ACP_INSTANCE_ID ?? ""}`.trim().length > 0
  );
}

export function planProjectHostAcpWorkerRollout({
  workers,
  launch,
  drainingWorkerIds,
  preserveMismatchedActive = false,
}: {
  workers: WorkerProcessInfo[];
  launch: WorkerLaunch;
  drainingWorkerIds?: Iterable<string>;
  preserveMismatchedActive?: boolean;
}): ProjectHostAcpWorkerRolloutPlan {
  const drainingIds = new Set(drainingWorkerIds ?? []);
  const matchingCurrent = workers
    .filter(
      (worker) =>
        isExpectedWorkerProcess(worker, launch) &&
        !drainingIds.has(workerIdOf(worker)),
    )
    .sort((left, right) => right.pid - left.pid);
  const preservedMismatched =
    preserveMismatchedActive && matchingCurrent.length === 0
      ? workers
          .filter((worker) => !drainingIds.has(workerIdOf(worker)))
          .sort((left, right) => right.pid - left.pid)
      : [];
  const activePid = matchingCurrent[0]?.pid ?? preservedMismatched[0]?.pid;
  const drainingPids: number[] = [];
  const terminatePids: number[] = [];
  for (const worker of workers) {
    if (worker.pid === activePid) continue;
    if (workerRollingCapable(worker)) {
      drainingPids.push(worker.pid);
    } else {
      terminatePids.push(worker.pid);
    }
  }
  return {
    activePid,
    drainingPids,
    terminatePids,
    spawnNewActive: activePid == null,
  };
}

export function configureProjectHostAcpWorkerLauncher({
  entryPoint,
}: {
  entryPoint: string;
}): void {
  workerEntryPoint = entryPoint;
}

function readWorkerPid(): number | undefined {
  try {
    const raw = readFileSync(ACP_WORKER_PID_FILE, "utf8").trim();
    if (!raw) return;
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return;
  }
}

// The kernel scheduling state of a process ("R", "S", "D", ...), from
// /proc/<pid>/stat, whose second field (the command) may contain spaces and
// parentheses.
function readProcessState(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ", 1)[0] || undefined;
  } catch {
    return;
  }
}

function isPidAlive(pid?: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function clearWorkerPidFile(): void {
  try {
    rmSync(ACP_WORKER_PID_FILE, { force: true });
  } catch {
    // ignore
  }
}

function projectHostAcpWorkerSpawnBackoffDelayMs(attempt: number): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(
    ACP_WORKER_SPAWN_BACKOFF_MAX_MS,
    ACP_WORKER_SPAWN_BACKOFF_INITIAL_MS * 2 ** exponent,
  );
}

function projectHostAcpWorkerSpawnBackoffRemainingMs(now = Date.now()): number {
  return Math.max(0, nextWorkerSpawnAllowedAt - now);
}

function resetProjectHostAcpWorkerSpawnBackoff(): void {
  workerSpawnAttemptCount = 0;
  nextWorkerSpawnAllowedAt = 0;
}

function noteProjectHostAcpWorkerSpawn(now = Date.now()): {
  attempt: number;
  backoffMs: number;
} {
  workerSpawnAttemptCount += 1;
  const backoffMs = projectHostAcpWorkerSpawnBackoffDelayMs(
    workerSpawnAttemptCount,
  );
  nextWorkerSpawnAllowedAt = now + backoffMs;
  return { attempt: workerSpawnAttemptCount, backoffMs };
}

export function resolveProjectHostAcpWorkerLaunch({
  command = process.env.COCALC_PROJECT_HOST_DAEMON_EXEC ?? process.execPath,
  entryPoint = readProjectHostAcpWorkerTarget()?.entry_point ??
    workerEntryPoint,
}: {
  command?: string;
  entryPoint?: string;
} = {}): { command: string; args: string[] } {
  const base = path.basename(command).toLowerCase();
  const nodeLike = base === "node" || base.startsWith("node");
  if (nodeLike) {
    const entry = entryPoint ?? require.resolve("../../main");
    return { command, args: [entry] };
  }
  return { command, args: [] };
}

function workerLaunchSignature(): WorkerLaunch {
  const { command, args } = resolveProjectHostAcpWorkerLaunch();
  const base = path.basename(command).toLowerCase();
  const nodeLike = base === "node" || base.startsWith("node");
  return {
    command,
    args,
    nodeLike,
    resolvedCommand: path.resolve(command),
    resolvedEntryPoint:
      nodeLike && args[0] != null ? path.resolve(args[0]) : undefined,
  };
}

function safeRealpath(value?: string): string | undefined {
  if (!value) return;
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function resolveProjectHostWorkerBundlePath(launch: WorkerLaunch): string {
  const target = readProjectHostAcpWorkerTarget();
  if (
    target &&
    launch.resolvedEntryPoint === path.resolve(target.entry_point)
  ) {
    return target.bundle_path;
  }
  const explicit =
    `${process.env.COCALC_PROJECT_HOST_BUNDLE_PATH ?? ""}`.trim() ||
    `${process.env.COCALC_PROJECT_HOST_CURRENT ?? ""}`.trim();
  const current =
    explicit ||
    (launch.resolvedEntryPoint
      ? path.dirname(path.dirname(launch.resolvedEntryPoint))
      : process.cwd());
  return safeRealpath(current) ?? current;
}

function resolveProjectHostWorkerBundleVersion(bundlePath: string): string {
  const target = readProjectHostAcpWorkerTarget();
  if (target?.bundle_path === bundlePath) return target.build_id;
  const explicit = `${process.env.COCALC_PROJECT_HOST_VERSION ?? ""}`.trim();
  if (explicit) return explicit;
  const software = getSoftwareVersions();
  return (
    `${software.project_host_build_id ?? ""}`.trim() ||
    `${software.project_host ?? ""}`.trim() ||
    path.basename(bundlePath)
  );
}

function workerIdOf(worker: WorkerProcessInfo): string {
  return `${worker.env.COCALC_ACP_INSTANCE_ID ?? ""}`.trim();
}

function workerStartedAtMs(worker: WorkerProcessInfo): number {
  const value = Number(worker.env.COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function workerControlStartupGraceExpired(
  worker: WorkerProcessInfo,
  now = Date.now(),
): boolean {
  const startedAt = workerStartedAtMs(worker);
  if (startedAt <= 0) {
    // Older workers did not record a spawn timestamp. If they are the current
    // active worker candidate and are not answering control RPCs, treat them as
    // past grace so the supervisor can recover.
    return true;
  }
  return now - startedAt >= ACP_WORKER_CONTROL_STARTUP_GRACE_MS;
}

function workerDatabaseStateProtectsUnresponsiveWorker(
  worker: WorkerProcessInfo,
  now = Date.now(),
): boolean {
  const worker_id = workerIdOf(worker);
  if (!worker_id) return false;
  const row = getAcpWorker(worker_id);
  if (row == null || row.state === "stopped") return false;
  if (Number(row.pid ?? 0) !== worker.pid) return false;
  if (countRunningAcpTurnLeasesForWorker(worker_id) > 0) return true;
  const lastHeartbeatAt = Number(row.last_heartbeat_at ?? 0);
  const heartbeatIsFresh =
    Number.isFinite(lastHeartbeatAt) &&
    lastHeartbeatAt > 0 &&
    now - lastHeartbeatAt <= ACP_WORKER_UNRESPONSIVE_HEARTBEAT_STALE_MS;
  if (heartbeatIsFresh && Number(row.background_terminal_processes ?? 0) > 0) {
    return true;
  }
  if (acpBacklogStaleSince(worker_id, row.state) != null) {
    return !shouldTerminateQueueStalledWorker({ worker, row, now });
  }
  return heartbeatIsFresh;
}

// A worker process, not just its pid: a pid reused by a later worker must not
// inherit an earlier worker's failures.
function workerProcessKey(worker: WorkerProcessInfo): string {
  return [
    worker.pid,
    worker.start_time_ticks ?? "",
    workerIdOf(worker),
    workerStartedAtMs(worker),
  ].join(":");
}

type WorkerControlProbeOutcome = "answered" | "failed" | "inconclusive";

// Record the outcome of a control probe of the worker: every health call,
// whether from the supervisor's pass, a stall confirmation or the rollout,
// and every successful drain request. Returns how long the worker's current
// run of failed probes has lasted (0 while it answers).
// - "answered" ends the run.
// - "inconclusive" (the supervisor could not probe: its client is missing,
//   disconnected or not signed in, or the worker has no address) also ends
//   it, so the bound needs fresh failures from a connected supervisor.
//   Otherwise a supervisor that cannot reach its router would kill every
//   healthy worker on the host.
// - "failed" extends the run if the previous failure was recent, and starts
//   a new one otherwise.
function noteWorkerControlProbe(
  worker: WorkerProcessInfo,
  outcome: WorkerControlProbeOutcome | boolean,
  now = Date.now(),
): number {
  const key = workerProcessKey(worker);
  if (
    outcome === true ||
    outcome === "answered" ||
    outcome === "inconclusive"
  ) {
    workerControlFailures.delete(key);
    return 0;
  }
  const previous = workerControlFailures.get(key);
  if (
    previous == null ||
    now - previous.lastFailureAt > ACP_WORKER_CONTROL_MAX_PROBE_GAP_MS
  ) {
    workerControlFailures.set(key, { since: now, lastFailureAt: now });
    return 0;
  }
  previous.lastFailureAt = Math.max(previous.lastFailureAt, now);
  return previous.lastFailureAt - previous.since;
}

// How long the worker's current run of failed probes has lasted, as of now
// (0 right after a first genuine miss). Undefined if there is no current
// run: it answered or could not be probed since, or its latest failure is too
// old to be part of a continuous run. Only a current run can get a worker
// killed, so a zero threshold still needs one real failed probe.
function workerControlFailingForMs(
  worker: WorkerProcessInfo,
  now = Date.now(),
): number | undefined {
  const failures = workerControlFailures.get(workerProcessKey(worker));
  if (
    failures == null ||
    now - failures.lastFailureAt > ACP_WORKER_CONTROL_MAX_PROBE_GAP_MS
  ) {
    return;
  }
  return failures.lastFailureAt - failures.since;
}

// The supervisor's own client, if it can send a probe now: connected and
// signed in (the same readiness Conat requires before it sends a request).
function probeClientReady(client: Client | undefined): client is Client {
  return (
    client != null &&
    client.isConnected?.() === true &&
    client.info != null &&
    !client.info.user?.error
  );
}

function readyProbeClient(): Client | undefined {
  let client: Client | undefined;
  try {
    client = getProjectHostConatClient();
  } catch {
    return;
  }
  return probeClientReady(client) ? client : undefined;
}

function probeConnectionId(client: Client): string | undefined {
  const id = (client as any).conn?.id;
  return id == null ? undefined : `${id}`;
}

// Watches the probed client for the length of one call. A negative answer
// (a timeout, an error, or no status) says something about the worker only
// if the same client stayed on the same connection throughout: a client can
// drop, reconnect and look ready again by the time a request times out.
function watchProbeConnection(client: Client): {
  continuous: () => boolean;
  stop: () => void;
} {
  const connectionId = probeConnectionId(client);
  let interrupted = false;
  const onDrop = () => {
    interrupted = true;
  };
  const emitter = client as any;
  emitter.on?.("disconnected", onDrop);
  emitter.on?.("closed", onDrop);
  return {
    continuous: () =>
      !interrupted &&
      probeClientReady(client) &&
      probeConnectionId(client) === connectionId,
    stop: () => {
      emitter.removeListener?.("disconnected", onDrop);
      emitter.removeListener?.("closed", onDrop);
    },
  };
}

function forgetWorkerControlProbes(observed: WorkerProcessInfo[]): void {
  const keys = new Set(observed.map(workerProcessKey));
  for (const key of workerControlFailures.keys()) {
    if (!keys.has(key)) workerControlFailures.delete(key);
  }
}

// A process in uninterruptible sleep ("D") is waiting for the disk. Killing
// it does not help (the signal waits for the I/O too), and a replacement would
// wait on the same disk, so no termination for stalls or overdue drains
// happens while a worker is in it.
function workerBlockedOnIo(
  worker: WorkerProcessInfo,
  reason: string,
  processState: (pid: number) => string | undefined = readProcessState,
): boolean {
  if (processState(worker.pid) !== "D") return false;
  logger.warn("not terminating ACP worker blocked on I/O", {
    pid: worker.pid,
    worker_id: workerIdOf(worker) || null,
    reason,
  });
  return true;
}

/**
 * Whether a worker that does not answer its control probe should be killed:
 * past its startup grace, failing the probe for a while, not protected by its
 * database state (running turns, fresh heartbeat, a backlog still in grace),
 * and not blocked on I/O. The database protection is bounded: after
 * ACP_WORKER_UNRESPONSIVE_MAX_PROTECTED_MS of failed probes the worker is
 * replaced even if its database state still looks live.
 */
function shouldTerminateUnresponsiveWorker({
  worker,
  failingForMs,
  now = Date.now(),
  processState = readProcessState,
}: {
  worker: WorkerProcessInfo;
  failingForMs: number;
  now?: number;
  processState?: (pid: number) => string | undefined;
}): boolean {
  if (!workerControlStartupGraceExpired(worker, now)) return false;
  if (failingForMs < ACP_WORKER_UNRESPONSIVE_PROBE_FAILURE_MS) return false;
  if (workerDatabaseStateProtectsUnresponsiveWorker(worker, now)) {
    if (failingForMs < ACP_WORKER_UNRESPONSIVE_MAX_PROTECTED_MS) return false;
    logger.warn(
      "ACP worker control is unresponsive past the protection bound; replacing it despite its database state",
      {
        pid: worker.pid,
        worker_id: workerIdOf(worker) || null,
        control_failing_for_ms: failingForMs,
        max_protected_ms: ACP_WORKER_UNRESPONSIVE_MAX_PROTECTED_MS,
      },
    );
  }
  return !workerBlockedOnIo(worker, "unresponsive_worker", processState);
}

function acpJobReferenceTimestamp(row: {
  updated_at?: number | null;
  created_at?: number | null;
}): number | undefined {
  const updatedAt = Number(row.updated_at ?? 0);
  if (Number.isFinite(updatedAt) && updatedAt > 0) return updatedAt;
  const createdAt = Number(row.created_at ?? 0);
  return Number.isFinite(createdAt) && createdAt > 0 ? createdAt : undefined;
}

function acpBacklogStaleSince(
  worker_id: string,
  state: AcpWorkerState = "active",
  now = Date.now(),
): number | undefined {
  const affinity =
    state === "active" ? queuedJobAffinityContext(now) : undefined;
  let oldest = oldestClaimableQueuedAcpJobTimestamp({
    worker_id,
    include_unassigned: state === "active",
    known_worker_ids: affinity?.knownWorkerIds,
    reclaimable_worker_ids: affinity?.reclaimableWorkerIds,
  });
  for (const row of listRunningAcpJobsByWorker(worker_id)) {
    const timestamp = acpJobReferenceTimestamp(row);
    if (timestamp == null) continue;
    oldest = oldest == null ? timestamp : Math.min(oldest, timestamp);
  }
  return oldest;
}

function workerRetainsQueuedJobAffinity(
  row: AcpWorkerRow,
  now: number,
): boolean {
  if (row.state === "stopped") return false;
  const heartbeatAt = Number(row.last_heartbeat_at ?? 0);
  const startedAt = Number(row.started_at ?? 0);
  const referenceAt =
    Number.isFinite(heartbeatAt) && heartbeatAt > 0
      ? heartbeatAt
      : Number.isFinite(startedAt) && startedAt > 0
        ? startedAt
        : 0;
  if (referenceAt > 0 && now - referenceAt < ACP_WORKER_AFFINITY_STALE_MS) {
    return true;
  }
  return (
    isPidAlive(row.pid ?? undefined) &&
    referenceAt > 0 &&
    now - referenceAt < ACP_WORKER_AFFINITY_PID_GRACE_MS
  );
}

function queuedJobAffinityContext(now: number): {
  knownWorkerIds: string[];
  reclaimableWorkerIds: string[];
} {
  const workers = listAcpWorkers();
  return {
    knownWorkerIds: workers.map(({ worker_id }) => worker_id),
    reclaimableWorkerIds: workers
      .filter((row) => !workerRetainsQueuedJobAffinity(row, now))
      .map(({ worker_id }) => worker_id),
  };
}

function countRunningJobsForWorker(worker_id: string): number {
  return countRunningAcpJobsForWorker(worker_id);
}

function numberOrUndefined(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

export function shouldTerminateQueueStalledWorker({
  worker,
  status,
  row,
  now = Date.now(),
  stallMs = ACP_WORKER_QUEUE_STALL_MS,
}: {
  worker: WorkerProcessInfo;
  status?: AcpDaemonStatus;
  row?: ReturnType<typeof getAcpWorker>;
  now?: number;
  stallMs?: number;
}): boolean {
  const worker_id = workerIdOf(worker);
  if (!worker_id) return false;
  const runningTurnLeases = Math.max(
    numberOrUndefined(status?.running_turn_leases) ?? 0,
    countRunningAcpTurnLeasesForWorker(worker_id),
  );
  if (runningTurnLeases > 0) return false;
  const backgroundTerminalProcesses = Math.max(
    numberOrUndefined(status?.background_terminal_processes) ?? 0,
    row &&
      now - Number(row.last_heartbeat_at ?? 0) <=
        ACP_WORKER_DB_HEARTBEAT_STALE_MS
      ? (numberOrUndefined(row.background_terminal_processes) ?? 0)
      : 0,
  );
  if (backgroundTerminalProcesses > 0) return false;
  const workerState = status?.state ?? row?.state ?? "active";
  if (workerState === "stopped") return false;
  const backlogSince = acpBacklogStaleSince(worker_id, workerState, now);
  if (backlogSince == null || now - backlogSince < stallMs) return false;
  const startedAt = Math.max(
    workerStartedAtMs(worker),
    numberOrUndefined(row?.started_at) ?? 0,
    numberOrUndefined(status?.started_at) ?? 0,
  );
  const queueProgressAt = Math.max(
    numberOrUndefined(status?.last_queue_progress_at) ?? 0,
    numberOrUndefined(row?.last_queue_progress_at) ?? 0,
    latestAcpJobUpdateForWorker(worker_id) ?? 0,
    startedAt,
  );
  return queueProgressAt <= 0 || now - queueProgressAt >= stallMs;
}

async function confirmQueueStalledWorkerTermination({
  worker,
  delayMs = ACP_WORKER_QUEUE_STALL_CONFIRM_MS,
  sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  readStatus = getWorkerStatus,
  isAlive = isPidAlive,
}: {
  worker: WorkerProcessInfo;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  readStatus?: (
    worker: WorkerProcessInfo,
  ) => Promise<AcpDaemonStatus | undefined>;
  isAlive?: (pid: number) => boolean;
}): Promise<{
  confirmed: boolean;
  status?: AcpDaemonStatus;
  row?: ReturnType<typeof getAcpWorker>;
}> {
  await sleep(delayMs);
  if (!isAlive(worker.pid)) return { confirmed: false };
  const status = await readStatus(worker);
  const row = getAcpWorker(workerIdOf(worker));
  return {
    confirmed: shouldTerminateQueueStalledWorker({ worker, status, row }),
    status,
    row,
  };
}

export function shouldTerminateOverdueDrainingWorker({
  worker,
  status,
  row,
  now = Date.now(),
  drainTerminateMs = ACP_WORKER_DRAIN_TERMINATE_MS,
}: {
  worker: WorkerProcessInfo;
  status?: AcpDaemonStatus;
  row?: ReturnType<typeof getAcpWorker>;
  now?: number;
  drainTerminateMs?: number;
}): boolean {
  const state = status?.state ?? row?.state;
  if (state !== "draining") return false;
  const exitRequestedAt = numberOrUndefined(
    status?.exit_requested_at ?? row?.exit_requested_at,
  );
  if (exitRequestedAt == null || exitRequestedAt <= 0) return false;
  if (now - exitRequestedAt < drainTerminateMs) return false;
  const worker_id = workerIdOf(worker);
  const runningJobs = Math.max(
    numberOrUndefined(status?.last_seen_running_jobs) ?? 0,
    numberOrUndefined(row?.last_seen_running_jobs) ?? 0,
    worker_id ? countRunningJobsForWorker(worker_id) : 0,
  );
  if (runningJobs > 0) return false;
  const runningTurnLeases = Math.max(
    numberOrUndefined(status?.running_turn_leases) ?? 0,
    worker_id ? countRunningAcpTurnLeasesForWorker(worker_id) : 0,
  );
  if (runningTurnLeases > 0) return false;
  const backgroundTerminalProcesses = Math.max(
    numberOrUndefined(status?.background_terminal_processes) ?? 0,
    row &&
      now - Number(row.last_heartbeat_at ?? 0) <=
        ACP_WORKER_DB_HEARTBEAT_STALE_MS
      ? (numberOrUndefined(row.background_terminal_processes) ?? 0)
      : 0,
  );
  return backgroundTerminalProcesses <= 0;
}

async function getWorkerStatus(
  worker: WorkerProcessInfo,
): Promise<AcpDaemonStatus | undefined> {
  const worker_id = workerIdOf(worker);
  const host_id = `${worker.env.PROJECT_HOST_ID ?? ""}`.trim();
  const client = readyProbeClient();
  if (!worker_id || !host_id || client == null) {
    noteWorkerControlProbe(worker, "inconclusive");
    return;
  }
  const connection = watchProbeConnection(client);
  try {
    const status = await acpDaemonControlClient({
      client,
      host_id,
      worker_id,
      timeout: ACP_WORKER_CONTROL_TIMEOUT_MS,
      waitForInterest: false,
    }).health();
    noteWorkerControlProbe(
      worker,
      status != null
        ? "answered"
        : connection.continuous()
          ? "failed"
          : "inconclusive",
    );
    return status;
  } catch (err) {
    // A supervisor that lost its connection during the call learned
    // nothing about the worker.
    const outcome = connection.continuous() ? "failed" : "inconclusive";
    noteWorkerControlProbe(worker, outcome);
    logger.debug("failed reading ACP worker control status", {
      pid: worker.pid,
      worker_id,
      host_id,
      outcome,
      err: `${err}`,
    });
    return;
  } finally {
    connection.stop();
  }
}

async function requestWorkerDrain(
  worker: WorkerProcessInfo,
): Promise<AcpDaemonStatus | undefined> {
  const worker_id = workerIdOf(worker);
  const host_id = `${worker.env.PROJECT_HOST_ID ?? ""}`.trim();
  if (!worker_id || !host_id) {
    return;
  }
  try {
    const status = await acpDaemonControlClient({
      client: getProjectHostConatClient(),
      host_id,
      worker_id,
      timeout: ACP_WORKER_CONTROL_TIMEOUT_MS,
      waitForInterest: true,
    }).requestDrain({ reason: "rolling_restart" });
    if (status != null) noteWorkerControlProbe(worker, "answered");
    return status;
  } catch (err) {
    logger.warn("failed requesting ACP worker drain", {
      pid: worker.pid,
      worker_id,
      host_id,
      err: `${err}`,
    });
    return;
  }
}

export async function fenceProjectHostAcpWork({
  project_id,
  resume = false,
  runtimeLost = false,
  reason = runtimeLost
    ? ACP_PROJECT_RUNTIME_LOST_FENCE_REASON
    : resume
      ? ACP_PROJECT_RESUME_FENCE_REASON
      : ACP_PROJECT_RESTART_FENCE_REASON,
}: {
  project_id: string;
  reason?: string;
  /** The project's container disappeared (crash, OOM), not a stop. */
  runtimeLost?: boolean;
  /** A restart or lost runtime: resume the work once the project runs
   * again. A stop leaves it stopped. Nothing runs until then either way. */
  resume?: boolean;
}): Promise<void> {
  const { drainHarnessDiscovery } =
    await import("@cocalc/lite/hub/acp/harness-runtime");
  await drainHarnessDiscovery(project_id);
  const fenceStartedAt = Date.now();
  // Persist the terminal fence before asking workers to release live runtimes.
  // This also covers a host with no currently running ACP worker.
  fenceAcpJobsForProject({ project_id, reason, resume });
  fenceAcpTurnLeasesForProject({ project_id, reason });
  clearAcpPayloadsForProject(project_id);
  const launch = workerLaunchSignature();
  const host_id = `${process.env.PROJECT_HOST_ID ?? ""}`.trim();
  const workers = registeredManageableProjectHostAcpWorkers({
    workers: listProjectHostAcpWorkers(),
    launch,
    rows: listAcpWorkers({
      host_id: host_id || undefined,
      states: ["active", "draining"],
    }),
  });
  await Promise.all(
    workers.map(async (worker) => {
      const worker_id = workerIdOf(worker);
      const host_id = `${worker.env.PROJECT_HOST_ID ?? ""}`.trim();
      try {
        if (!worker_id || !host_id)
          throw new Error("worker identity unavailable");
        await acpDaemonControlClient({
          client: getProjectHostConatClient(),
          host_id,
          worker_id,
          timeout: Math.max(ACP_WORKER_CONTROL_TIMEOUT_MS, 10_000),
          waitForInterest: true,
        }).fenceProject({ project_id, reason, resume });
      } catch (err) {
        logger.warn("ACP worker did not acknowledge project restart fence", {
          project_id,
          worker_id,
          pid: worker.pid,
          err,
        });
        if (sameObservedWorkerProcess(worker)) {
          await terminateWorker(worker, "project_restart_fence_unacknowledged");
        }
      }
    }),
  );
  // A worker from an older bundle fences jobs it was running without
  // recording what they are owed; adopt exactly the rows this fence ended.
  adoptAcpJobsFencedWithoutIntent({
    project_id,
    reason,
    since: fenceStartedAt,
    resume,
  });
}

export function workerBundleVersionOf(
  worker: WorkerProcessInfo,
  launch: WorkerLaunch,
): string {
  const fromEnv =
    `${worker.env.COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_VERSION ?? ""}`.trim();
  if (fromEnv) return fromEnv;
  const entry = worker.cmdline[1];
  if (entry) {
    return path.basename(path.dirname(path.dirname(path.resolve(entry))));
  }
  return resolveProjectHostWorkerBundleVersion(
    resolveProjectHostWorkerBundlePath(launch),
  );
}

function workerBundlePathOf(
  worker: WorkerProcessInfo,
  launch: WorkerLaunch,
): string {
  const fromEnv =
    `${worker.env.COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH ?? ""}`.trim();
  if (fromEnv) return fromEnv;
  const entry = worker.cmdline[1];
  if (entry) {
    return (
      safeRealpath(path.dirname(path.dirname(path.resolve(entry)))) ??
      path.dirname(path.dirname(path.resolve(entry)))
    );
  }
  return resolveProjectHostWorkerBundlePath(launch);
}

function readProcEnviron(pid: number): Record<string, string> {
  const env: Record<string, string> = {};
  const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const idx = entry.indexOf("=");
    if (idx === -1) continue;
    env[entry.slice(0, idx)] = entry.slice(idx + 1);
  }
  return env;
}

function readProcCmdline(pid: number): string[] {
  return readFileSync(`/proc/${pid}/cmdline`, "utf8")
    .split("\0")
    .filter((value) => value.length > 0);
}

function readProcStartTimeTicks(pid: number): string | undefined {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const commandEnd = stat.lastIndexOf(")");
  if (commandEnd < 0) return;
  // Fields after the command start at process-state (field 3); starttime is 22.
  return stat
    .slice(commandEnd + 2)
    .trim()
    .split(/\s+/)[19];
}

function sameObservedWorkerProcess(worker: WorkerProcessInfo): boolean {
  try {
    if (
      worker.start_time_ticks != null &&
      readProcStartTimeTicks(worker.pid) !== worker.start_time_ticks
    ) {
      return false;
    }
    const env = readProcEnviron(worker.pid);
    return (
      `${env.COCALC_PROJECT_HOST_ACP_WORKER ?? ""}`.trim() === "1" &&
      `${env.COCALC_ACP_INSTANCE_ID ?? ""}`.trim() === workerIdOf(worker)
    );
  } catch {
    return false;
  }
}

export function listProjectHostAcpWorkers(): WorkerProcessInfo[] {
  const hostId = `${process.env.PROJECT_HOST_ID ?? ""}`.trim();
  return readdirSync("/proc")
    .map((name) => Number(name))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
    .flatMap((pid) => {
      try {
        const env = readProcEnviron(pid);
        if (`${env.COCALC_PROJECT_HOST_ACP_WORKER ?? ""}`.trim() !== "1") {
          return [];
        }
        const workerHostId = `${env.PROJECT_HOST_ID ?? ""}`.trim();
        if (hostId && workerHostId && workerHostId !== hostId) {
          return [];
        }
        return [
          {
            pid,
            env,
            cmdline: readProcCmdline(pid),
            start_time_ticks: readProcStartTimeTicks(pid),
          },
        ];
      } catch {
        // ignore processes we cannot inspect or that exit during scanning
        return [];
      }
    });
}

function isExpectedWorkerProcess(
  worker: WorkerProcessInfo,
  launch: WorkerLaunch,
): boolean {
  if (worker.cmdline.length === 0) return false;
  const observedCommand = worker.cmdline[0];
  const commandMatches =
    path.resolve(observedCommand) === launch.resolvedCommand;
  const titledProcessMatches =
    observedCommand === getProjectHostProcessTitle({ env: worker.env });
  if (!commandMatches && !titledProcessMatches) {
    return false;
  }
  if (!launch.nodeLike) {
    return true;
  }
  const entryPoint = worker.cmdline[1];
  if (entryPoint != null && entryPoint.length > 0) {
    if (!launch.resolvedEntryPoint) {
      return false;
    }
    return path.resolve(entryPoint) === launch.resolvedEntryPoint;
  }
  if (!titledProcessMatches) {
    return false;
  }
  const explicitBundlePath =
    `${worker.env.COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH ?? ""}`.trim();
  if (!explicitBundlePath) {
    return false;
  }
  const expectedBundlePath = resolveProjectHostWorkerBundlePath(launch);
  const workerBundlePath = workerBundlePathOf(worker, launch);
  return workerBundlePath === expectedBundlePath;
}

export function partitionExpectedProjectHostAcpWorkers({
  workers,
  launch,
}: {
  workers: WorkerProcessInfo[];
  launch: WorkerLaunch;
}): {
  expectedWorkers: WorkerProcessInfo[];
  ignoredWorkers: WorkerProcessInfo[];
} {
  const expectedWorkers: WorkerProcessInfo[] = [];
  const ignoredWorkers: WorkerProcessInfo[] = [];
  for (const worker of workers) {
    if (isExpectedWorkerProcess(worker, launch)) {
      expectedWorkers.push(worker);
    } else {
      ignoredWorkers.push(worker);
    }
  }
  return { expectedWorkers, ignoredWorkers };
}

export function registeredManageableProjectHostAcpWorkers({
  workers,
  launch,
  rows,
}: {
  workers: WorkerProcessInfo[];
  launch: WorkerLaunch;
  rows: AcpWorkerRow[];
}): WorkerProcessInfo[] {
  const registered = new Map(rows.map((row) => [row.worker_id, row]));
  return partitionManageableProjectHostAcpWorkers({
    workers,
    launch,
  }).managedWorkers.filter((worker) => {
    const row = registered.get(workerIdOf(worker));
    return (
      row != null &&
      row.state !== "stopped" &&
      Number(row.pid) === worker.pid &&
      (row.pid_start_time_ticks == null ||
        `${row.pid_start_time_ticks}` === `${worker.start_time_ticks ?? ""}`) &&
      row.host_id === `${worker.env.PROJECT_HOST_ID ?? ""}`.trim()
    );
  });
}

function isRecognizedWorkerEntrypoint(entryPoint?: string): boolean {
  if (!entryPoint) return false;
  const normalized = path.resolve(entryPoint);
  return (
    path.basename(normalized) === "index.js" &&
    path.basename(path.dirname(normalized)) === "main" &&
    path.basename(path.dirname(path.dirname(normalized))) !== "main"
  );
}

function isManageableWorkerProcess(
  worker: WorkerProcessInfo,
  launch: WorkerLaunch,
): boolean {
  if (isExpectedWorkerProcess(worker, launch)) {
    return true;
  }
  if (worker.cmdline.length === 0) return false;
  const observedCommand = worker.cmdline[0];
  const commandMatches =
    path.resolve(observedCommand) === launch.resolvedCommand;
  const titledProcessMatches =
    observedCommand === getProjectHostProcessTitle({ env: worker.env });
  if (!commandMatches && !titledProcessMatches) {
    return false;
  }
  if (!launch.nodeLike) {
    return true;
  }
  const entryPoint = worker.cmdline[1];
  if (entryPoint != null && entryPoint.length > 0) {
    return isRecognizedWorkerEntrypoint(entryPoint);
  }
  const bundlePath =
    `${worker.env.COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH ?? ""}`.trim();
  return titledProcessMatches && bundlePath.length > 0;
}

export function partitionManageableProjectHostAcpWorkers({
  workers,
  launch,
}: {
  workers: WorkerProcessInfo[];
  launch: WorkerLaunch;
}): {
  managedWorkers: WorkerProcessInfo[];
  ignoredWorkers: WorkerProcessInfo[];
} {
  const managedWorkers: WorkerProcessInfo[] = [];
  const ignoredWorkers: WorkerProcessInfo[] = [];
  for (const worker of workers) {
    if (isManageableWorkerProcess(worker, launch)) {
      managedWorkers.push(worker);
    } else {
      ignoredWorkers.push(worker);
    }
  }
  return { managedWorkers, ignoredWorkers };
}

async function terminateWorkerPid(pid: number): Promise<void> {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore exit races
  }
}

async function terminateWorker(
  worker: WorkerProcessInfo,
  reason: string,
): Promise<void> {
  await terminateWorkerPid(worker.pid);
  const worker_id = workerIdOf(worker);
  try {
    if (
      recordUnexpectedAcpWorkerTermination({
        dataDir: data,
        reason,
        pid: worker.pid,
        worker_id: worker_id || undefined,
      })
    ) {
      logger.error("recorded unexpected ACP worker termination", {
        pid: worker.pid,
        worker_id: worker_id || null,
        reason,
      });
    }
  } catch (err) {
    logger.error("failed recording unexpected ACP worker termination", {
      pid: worker.pid,
      worker_id: worker_id || null,
      reason,
      err,
    });
  }
  if (!worker_id) return;
  try {
    stopAcpWorker({ worker_id, reason });
  } catch (err) {
    logger.warn("failed marking terminated ACP worker stopped", {
      pid: worker.pid,
      worker_id,
      reason,
      err,
    });
  }
}

export function staleAcpWorkerRowsToStop({
  rows,
  observedWorkers,
  now = Date.now(),
  staleMs = ACP_WORKER_DB_HEARTBEAT_STALE_MS,
}: {
  rows: AcpWorkerRow[];
  observedWorkers: WorkerProcessInfo[];
  now?: number;
  staleMs?: number;
}): AcpWorkerRow[] {
  const observed = new Set(
    observedWorkers.map((worker) => `${workerIdOf(worker)}:${worker.pid}`),
  );
  return rows.filter((row) => {
    if (row.state === "stopped") return false;
    const rowPid = Number(row.pid ?? 0);
    if (
      rowPid > 0 &&
      observed.has(`${`${row.worker_id ?? ""}`.trim()}:${rowPid}`)
    ) {
      return false;
    }
    const referenceAt = Math.max(
      Number(row.last_heartbeat_at ?? 0),
      Number(row.started_at ?? 0),
    );
    return referenceAt <= 0 || now - referenceAt >= staleMs;
  });
}

function reconcileStaleAcpWorkerRows({
  observedWorkers,
}: {
  observedWorkers: WorkerProcessInfo[];
}): void {
  const host_id = `${process.env.PROJECT_HOST_ID ?? ""}`.trim();
  const rows = listAcpWorkers({
    host_id: host_id || undefined,
    states: ["active", "draining"],
  });
  const staleRows = staleAcpWorkerRowsToStop({ rows, observedWorkers });
  if (!staleRows.length) return;
  for (const row of staleRows) {
    stopAcpWorker({
      worker_id: row.worker_id,
      reason: "ACP worker process is no longer running",
    });
  }
  logger.warn("marked stale ACP worker rows stopped", {
    count: staleRows.length,
    worker_ids: staleRows.slice(0, 20).map((row) => row.worker_id),
    truncated: staleRows.length > 20,
  });
}

// A worker of an earlier version could start more workers with Lite's starter.
// They run on Lite's empty database, so they refuse every turn, but they carry
// the worker id of the worker that started them. End them by pid only: marking
// that id stopped would stop the real worker's record. Returns the others.
async function terminateLiteStartedWorkers(
  workers: WorkerProcessInfo[],
): Promise<WorkerProcessInfo[]> {
  const isLiteStarted = (worker: WorkerProcessInfo) =>
    `${worker.env.COCALC_LITE_ACP_WORKER ?? ""}`.trim() === "1";
  await Promise.all(
    workers.filter(isLiteStarted).map(async (worker) => {
      logger.warn("terminating ACP worker started by Lite's starter", {
        pid: worker.pid,
        worker_id: workerIdOf(worker) || null,
      });
      await terminateWorkerPid(worker.pid);
    }),
  );
  return workers.filter((worker) => !isLiteStarted(worker));
}

async function reconcileProjectHostAcpWorkers({
  replaceMismatchedBundle = false,
}: {
  replaceMismatchedBundle?: boolean;
} = {}): Promise<number | undefined> {
  const launch = workerLaunchSignature();
  const { managedWorkers } = partitionManageableProjectHostAcpWorkers({
    workers: listProjectHostAcpWorkers(),
    launch,
  });
  const observedWorkers = await terminateLiteStartedWorkers(managedWorkers);
  if (observedWorkers.length > 1) {
    logger.warn("multiple project-host ACP workers observed", {
      count: observedWorkers.length,
      workers: observedWorkers.map((worker) => ({
        pid: worker.pid,
        worker_id: workerIdOf(worker) || null,
        bundle_version: workerBundleVersionOf(worker, launch),
        bundle_path: workerBundlePathOf(worker, launch),
      })),
    });
  }
  reconcileStaleAcpWorkerRows({ observedWorkers });
  const workerStatuses = await Promise.all(
    observedWorkers.map(async (worker) => ({
      worker,
      status: await getWorkerStatus(worker),
    })),
  );
  forgetWorkerControlProbes(observedWorkers);
  const workers: WorkerWithStatus[] = [];
  for (const worker of observedWorkers) {
    const status = workerStatuses.find(
      (entry) => entry.worker.pid === worker.pid,
    )?.status;
    const row = getAcpWorker(workerIdOf(worker));
    if (
      shouldTerminateOverdueDrainingWorker({ worker, status, row }) &&
      !workerBlockedOnIo(worker, "overdue_draining_worker")
    ) {
      logger.warn("terminating overdue draining project-host ACP worker", {
        pid: worker.pid,
        worker_id: workerIdOf(worker) || null,
        bundle_version: workerBundleVersionOf(worker, launch),
        bundle_path: workerBundlePathOf(worker, launch),
        state: status?.state ?? row?.state ?? null,
        last_seen_running_jobs:
          status?.last_seen_running_jobs ?? row?.last_seen_running_jobs ?? null,
        running_turn_leases: status?.running_turn_leases ?? null,
        exit_requested_at:
          status?.exit_requested_at ?? row?.exit_requested_at ?? null,
        drain_terminate_ms: ACP_WORKER_DRAIN_TERMINATE_MS,
      });
      await terminateWorker(worker, "overdue_draining_worker");
      continue;
    }
    if (
      isExpectedWorkerProcess(worker, launch) &&
      shouldTerminateQueueStalledWorker({ worker, status, row })
    ) {
      const confirmation = await confirmQueueStalledWorkerTermination({
        worker,
      });
      // An exited candidate must not displace a live worker in the rollout plan.
      if (!isPidAlive(worker.pid)) continue;
      const finalRow = getAcpWorker(workerIdOf(worker));
      if (
        !confirmation.confirmed ||
        !shouldTerminateQueueStalledWorker({
          worker,
          status: confirmation.status,
          row: finalRow,
        })
      ) {
        logger.info("deferred queue-stalled ACP worker termination", {
          pid: worker.pid,
          worker_id: workerIdOf(worker) || null,
          reason: "worker state changed during stall confirmation",
          confirm_ms: ACP_WORKER_QUEUE_STALL_CONFIRM_MS,
        });
        workers.push({ ...worker, status: confirmation.status ?? status });
        continue;
      }
      if (workerBlockedOnIo(worker, "queue_stalled_worker")) {
        workers.push({ ...worker, status: confirmation.status ?? status });
        continue;
      }
      logger.warn("terminating queue-stalled project-host ACP worker", {
        pid: worker.pid,
        worker_id: workerIdOf(worker) || null,
        bundle_version: workerBundleVersionOf(worker, launch),
        bundle_path: workerBundlePathOf(worker, launch),
        state: confirmation.status?.state ?? finalRow?.state ?? null,
        last_seen_running_jobs:
          confirmation.status?.last_seen_running_jobs ??
          finalRow?.last_seen_running_jobs ??
          null,
        running_turn_leases: confirmation.status?.running_turn_leases ?? null,
        last_queue_progress_at:
          confirmation.status?.last_queue_progress_at ??
          finalRow?.last_queue_progress_at ??
          null,
        queue_stall_ms: ACP_WORKER_QUEUE_STALL_MS,
        confirm_ms: ACP_WORKER_QUEUE_STALL_CONFIRM_MS,
      });
      await terminateWorker(worker, "queue_stalled_worker");
      continue;
    }
    // Read after any stall confirmation above: its answer ends the run.
    const controlFailingForMs = workerControlFailingForMs(worker);
    if (
      status == null &&
      controlFailingForMs != null &&
      isExpectedWorkerProcess(worker, launch) &&
      shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: controlFailingForMs,
      })
    ) {
      logger.warn("terminating unresponsive active project-host ACP worker", {
        pid: worker.pid,
        worker_id: workerIdOf(worker) || null,
        bundle_version: workerBundleVersionOf(worker, launch),
        bundle_path: workerBundlePathOf(worker, launch),
        control_startup_grace_ms: ACP_WORKER_CONTROL_STARTUP_GRACE_MS,
        control_failing_for_ms: controlFailingForMs,
        db_heartbeat_stale_ms: ACP_WORKER_UNRESPONSIVE_HEARTBEAT_STALE_MS,
      });
      await terminateWorker(worker, "unresponsive_worker");
      continue;
    }
    if (status?.state === "stopped") {
      logger.warn("terminating stale stopped project-host ACP worker", {
        pid: worker.pid,
        worker_id: status.worker_id,
        bundle_version: status.bundle_version,
        bundle_path: status.bundle_path,
      });
      await terminateWorker(worker, "stale_stopped_worker");
      continue;
    }
    workers.push({ ...worker, status });
  }
  if (!workers.length) {
    clearWorkerPidFile();
    return;
  }
  const { activePid, drainingPids, terminatePids } =
    planProjectHostAcpWorkerRollout({
      workers: workers.map(({ status, ...worker }) => worker),
      launch,
      preserveMismatchedActive: !replaceMismatchedBundle,
      drainingWorkerIds: workers
        .map((worker) => {
          return worker.status?.state === "draining"
            ? worker.status.worker_id
            : undefined;
        })
        .filter((worker_id): worker_id is string => worker_id != null),
    });
  for (const worker of workers) {
    if (!drainingPids.includes(worker.pid)) continue;
    if (!workerRollingCapable(worker)) continue;
    if (worker.status?.state === "draining") continue;
    const drainStatus = await requestWorkerDrain(worker);
    if (drainStatus && drainStatus.state !== "draining") {
      logger.info("deferring ACP worker replacement while it owns live work", {
        pid: worker.pid,
        worker_id: drainStatus.worker_id,
        last_seen_running_jobs: drainStatus.last_seen_running_jobs,
        running_turn_leases: drainStatus.running_turn_leases,
        background_terminal_processes:
          drainStatus.background_terminal_processes ?? 0,
      });
      writeFileSync(ACP_WORKER_PID_FILE, `${worker.pid}\n`);
      return worker.pid;
    }
  }
  for (const worker of workers) {
    if (!terminatePids.includes(worker.pid)) continue;
    logger.warn("terminating non-cooperative project-host ACP worker", {
      pid: worker.pid,
      cmdline: worker.cmdline,
    });
    await terminateWorker(worker, "non_cooperative_worker");
  }
  if (activePid && isPidAlive(activePid)) {
    writeFileSync(ACP_WORKER_PID_FILE, `${activePid}\n`);
    return activePid;
  }
  clearWorkerPidFile();
  return;
}

function spawnProjectHostAcpWorker({
  restartReason,
}: {
  restartReason?: string;
} = {}): boolean {
  if (!`${conatPassword ?? ""}`.trim()) {
    logger.warn("skipping ACP worker spawn: conat password is not initialized");
    clearWorkerPidFile();
    return false;
  }
  clearWorkerPidFile();
  const now = Date.now();
  const backoffRemainingMs = projectHostAcpWorkerSpawnBackoffRemainingMs(now);
  if (backoffRemainingMs > 0) {
    logger.warn("skipping ACP worker spawn due to restart backoff", {
      backoff_remaining_ms: backoffRemainingMs,
      attempt: workerSpawnAttemptCount,
      restartReason,
    });
    return false;
  }
  const { command, args } = resolveProjectHostAcpWorkerLaunch();
  const launch = workerLaunchSignature();
  const worker_id = randomUUID();
  const bundle_path = resolveProjectHostWorkerBundlePath(launch);
  const bundle_version = resolveProjectHostWorkerBundleVersion(bundle_path);
  mkdirSync(path.dirname(ACP_WORKER_LOG_FILE), { recursive: true });
  const stdout = openSync(ACP_WORKER_LOG_FILE, "a");
  const env = {
    ...process.env,
    // Marks a worker started by Lite's starter, see terminateLiteStartedWorkers.
    COCALC_LITE_ACP_WORKER: undefined,
    CONAT_SERVER: conatServer,
    DATA: data,
    COCALC_DATA: data,
    COCALC_DATA_DIR: data,
    COCALC_LITE_SQLITE_FILENAME:
      process.env.COCALC_LITE_SQLITE_FILENAME ?? path.join(data, "sqlite.db"),
    COCALC_LITE_ACP_SQLITE_FILENAME:
      process.env.COCALC_LITE_ACP_SQLITE_FILENAME ??
      path.join(data, "acp.sqlite"),
    COCALC_PROJECT_HOST_ACP_WORKER_CONAT_PASSWORD: conatPassword,
    COCALC_PROJECT_HOST_ACP_WORKER_PID_FILE: ACP_WORKER_PID_FILE,
    COCALC_PROJECT_HOST_ACP_WORKER: "1",
    COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: ACP_WORKER_ROLLING_CAPABILITY,
    COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_VERSION: bundle_version,
    COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH: bundle_path,
    COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT: String(now),
    COCALC_PROJECT_HOST_ACP_WORKER_STATE: "active",
    COCALC_ACP_INSTANCE_ID: worker_id,
    ...(restartReason
      ? { COCALC_PROJECT_HOST_ACP_WORKER_RESTART_REASON: restartReason }
      : {}),
  };
  const child = spawn(command, args, {
    cwd: process.cwd(),
    detached: true,
    stdio: ["ignore", stdout, stdout],
    env,
    argv0: getProjectHostProcessTitle({ env }),
  });
  closeSync(stdout);
  child.unref();
  const { attempt, backoffMs } = noteProjectHostAcpWorkerSpawn(now);
  writeFileSync(ACP_WORKER_PID_FILE, `${child.pid}\n`);
  logger.warn("spawned project-host ACP worker", {
    pid: child.pid,
    worker_id,
    attempt,
    backoff_ms_until_next_attempt: backoffMs,
    bundle_version,
    bundle_path,
    command,
    args,
    log: ACP_WORKER_LOG_FILE,
  });
  return true;
}

async function ensureProjectHostAcpWorkerRunningOnce({
  restartReason,
  replaceMismatchedBundle,
}: {
  restartReason?: string;
  replaceMismatchedBundle?: boolean;
} = {}): Promise<boolean> {
  const existingPid =
    (await reconcileProjectHostAcpWorkers({ replaceMismatchedBundle })) ??
    readWorkerPid();
  if (isPidAlive(existingPid)) {
    resetProjectHostAcpWorkerSpawnBackoff();
    return true;
  }
  return spawnProjectHostAcpWorker({ restartReason });
}

export async function ensureProjectHostAcpWorkerRunning({
  restartReason,
  replaceMismatchedBundle,
}: {
  restartReason?: string;
  replaceMismatchedBundle?: boolean;
} = {}): Promise<boolean> {
  const replacementRequested = replaceMismatchedBundle === true;
  if (ensureWorkerPromise != null) {
    const active = ensureWorkerPromise;
    const result = await active.promise;
    if (active.replaceMismatchedBundle || !replacementRequested) {
      return result;
    }
  }
  const promise = ensureProjectHostAcpWorkerRunningOnce({
    restartReason,
    replaceMismatchedBundle,
  });
  ensureWorkerPromise = {
    replaceMismatchedBundle: replacementRequested,
    promise,
  };
  try {
    return await promise;
  } finally {
    if (ensureWorkerPromise?.promise === promise) {
      ensureWorkerPromise = undefined;
    }
  }
}

export async function rolloutProjectHostAcpWorker({
  restartReason = "managed_component_rollout",
  desiredVersion,
}: {
  restartReason?: string;
  desiredVersion?: string;
} = {}): Promise<ProjectHostAcpWorkerRolloutOutcome> {
  if (desiredVersion) {
    writeProjectHostAcpWorkerTarget(desiredVersion);
  }
  const launch = workerLaunchSignature();
  const { managedWorkers: workers } = partitionManageableProjectHostAcpWorkers({
    workers: listProjectHostAcpWorkers(),
    launch,
  });
  if (!workers.length) {
    const spawned = await ensureProjectHostAcpWorkerRunning({ restartReason });
    return spawned
      ? {
          action: "spawned",
          message: "spawned ACP worker because none were running",
        }
      : {
          action: "noop",
          message: "ACP worker spawn was skipped",
        };
  }
  const workerStatuses = await Promise.all(
    workers.map(async (worker) => ({
      worker,
      status: await getWorkerStatus(worker),
    })),
  );
  const plan = planProjectHostAcpWorkerRollout({
    workers,
    launch,
    drainingWorkerIds: workerStatuses
      .map(({ worker, status }) =>
        status?.state === "draining" ? workerIdOf(worker) : undefined,
      )
      .filter(
        (worker_id): worker_id is string =>
          worker_id != null && worker_id.length > 0,
      ),
  });
  if (plan.activePid == null) {
    const spawned = await ensureProjectHostAcpWorkerRunning({
      restartReason,
      replaceMismatchedBundle: true,
    });
    return spawned
      ? {
          action: "spawned",
          message: "spawned replacement ACP worker",
        }
      : {
          action: "noop",
          message: "ACP worker replacement spawn was skipped",
        };
  }
  const activeWorker = workers.find((worker) => worker.pid === plan.activePid);
  if (!activeWorker) {
    throw new Error(`active ACP worker pid ${plan.activePid} disappeared`);
  }
  if (!workerRollingCapable(activeWorker)) {
    logger.warn("forcing non-cooperative ACP worker replacement for rollout", {
      pid: activeWorker.pid,
      cmdline: activeWorker.cmdline,
    });
    await terminateWorker(activeWorker, "rollout_replacement");
    const spawned = await ensureProjectHostAcpWorkerRunning({
      restartReason,
      replaceMismatchedBundle: true,
    });
    return spawned
      ? {
          action: "spawned",
          pid: activeWorker.pid,
          message:
            "terminated non-cooperative ACP worker and spawned a replacement",
        }
      : {
          action: "noop",
          pid: activeWorker.pid,
          message:
            "terminated non-cooperative ACP worker but replacement spawn was skipped",
        };
  }
  const status = await requestWorkerDrain(activeWorker);
  if (!status) {
    throw new Error(
      `failed requesting drain for ACP worker ${workerIdOf(activeWorker) || activeWorker.pid}`,
    );
  }
  if (status.state !== "draining") {
    return {
      action: "noop",
      pid: activeWorker.pid,
      worker_id: status.worker_id,
      message:
        "deferred ACP worker rollout because it owns an active turn or background command",
    };
  }
  await ensureProjectHostAcpWorkerRunning({
    restartReason,
    replaceMismatchedBundle: true,
  });
  return {
    action: "drain_requested",
    pid: activeWorker.pid,
    worker_id: status.worker_id,
    message: "requested drain for active ACP worker and ensured replacement",
  };
}

export function startProjectHostAcpWorkerSupervisor(): void {
  if (supervisorStarted) return;
  supervisorStarted = true;
  const timer = setInterval(() => {
    void ensureProjectHostAcpWorkerRunning().catch((err) => {
      logger.warn("project-host ACP worker supervisor check failed", err);
    });
  }, ACP_WORKER_SUPERVISOR_MS);
  timer.unref?.();
  // A worker runs for days and its log is never reopened: bound it.
  let capping = false;
  const logTimer = setInterval(() => {
    if (capping) return;
    capping = true;
    capAcpWorkerLog({
      logPath: ACP_WORKER_LOG_FILE,
      historyDir: ACP_WORKER_LOG_HISTORY_DIR,
    })
      .then((cap) => {
        if (cap?.outcome === "archived")
          logger.info("capped the ACP worker log", {
            log: ACP_WORKER_LOG_FILE,
            archive: cap.archive,
          });
        else if (cap)
          logger.warn("truncated the ACP worker log without an archive", {
            log: ACP_WORKER_LOG_FILE,
            err: cap.error,
          });
      })
      .catch((err) => {
        logger.warn("could not cap the ACP worker log", {
          log: ACP_WORKER_LOG_FILE,
          err: `${err}`,
        });
      })
      .finally(() => {
        capping = false;
      });
  }, ACP_WORKER_LOG_CAP_MS);
  logTimer.unref?.();
}

export function projectHostAcpWorkerLogFile(): string {
  return ACP_WORKER_LOG_FILE;
}

export function projectHostAcpWorkerPidFile(): string {
  return ACP_WORKER_PID_FILE;
}

export const __test__ = {
  projectHostAcpWorkerSpawnBackoffDelayMs,
  projectHostAcpWorkerSpawnBackoffRemainingMs,
  noteProjectHostAcpWorkerSpawn,
  resetProjectHostAcpWorkerSpawnBackoff,
  workerDatabaseStateProtectsUnresponsiveWorker,
  workerControlStartupGraceExpired,
  shouldTerminateUnresponsiveWorker,
  noteWorkerControlProbe,
  forgetWorkerControlProbes,
  workerControlFailingForMs,
  readyProbeClient,
  getWorkerStatus,
  envMs,
  readProcessState,
  workerBlockedOnIo,
  staleAcpWorkerRowsToStop,
  shouldTerminateQueueStalledWorker,
  confirmQueueStalledWorkerTermination,
  reconcileProjectHostAcpWorkers,
};
