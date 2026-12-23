/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { countProjectsByStates } from "./sqlite/projects";
import {
  _test,
  beginStartPreparation,
  createStorageAdmissionController,
  lifecycleActiveNow,
  SNAPSHOT_LANE_PARK_REASONS,
  preparingStartCount,
} from "./storage-admission";

jest.mock("./sqlite/projects", () => ({
  ...jest.requireActual("./sqlite/projects"),
  countProjectsByStates: jest.fn(() => ({ starting: 0, stopping: 0 })),
}));

describe("storage admission controller", () => {
  // Most tests here are about how pressure is classified and what each
  // state admits, so they take every sample as a state sample and escalate
  // on one (the hysteresis has its own tests below, with the defaults).
  const immediate = {
    contendedSamples: 1,
    minStateSampleMs: 0,
    escalationMs: 0,
  };
  let now = 1_000_000;
  let full = 0;
  let full60: number | undefined = undefined;
  let failRead = false;
  let hostUnavailable = false;
  let starting = 0;
  let stopping = 0;

  const create = (
    mode: "disabled" | "observe" | "enforce" = "enforce",
    extra: Parameters<typeof createStorageAdmissionController>[0] = {},
  ) =>
    createStorageAdmissionController({
      ...immediate,
      ...extra,
      mode,
      now: () => now,
      readInputs: () => {
        if (failRead) throw new Error("PSI read failed");
        return {
          sampled_at_ms: now,
          // (as defaultReadInputs without /proc/pressure/io)
          ...(hostUnavailable
            ? { error: "host I/O pressure is unavailable" }
            : { host_io_full_avg10: full }),
          project_pool_io_full_avg10: full / 2,
          ...(full60 == null ? {} : { host_io_full_avg60: full60 }),
          starting_projects: starting,
          stopping_projects: stopping,
          btrfs_mutation_locks: 0,
          btrfs_mutation_waiters: 0,
        };
      },
      recoveryMs: 60_000,
    });

  beforeEach(() => {
    now = 1_000_000;
    full = 0;
    full60 = undefined;
    failRead = false;
    hostUnavailable = false;
    starting = 0;
    stopping = 0;
  });

  describe("the snapshot lane's park reason", () => {
    it("reads the last sample without sampling, and only in enforce mode", () => {
      const controller = create();
      starting = 1;
      controller.sample();
      starting = 0;
      // No new sample: the reason stays what the last sample saw.
      expect(controller.currentBackgroundReason()).toBe("lifecycle_active");
      now += 1_000;
      controller.sample();
      expect(controller.currentBackgroundReason()).toBe("lifecycle_settle");
      now += 5_000;
      expect(controller.currentBackgroundReason()).toBeUndefined();
      for (const mode of ["observe", "disabled"] as const) {
        const other = create(mode);
        starting = 1;
        other.sample();
        expect(other.currentBackgroundReason()).toBeUndefined();
        starting = 0;
      }
    });

    it("parks only on refusals no override can pass", () => {
      expect([...SNAPSHOT_LANE_PARK_REASONS].sort()).toEqual([
        "io_pressure_emergency",
        "io_pressure_unavailable",
        "lifecycle_active",
        "lifecycle_settle",
      ]);
      // Contended and recovery admit starvation overrides and the recovery
      // pace, so the lane keeps offering work there.
      const controller = create();
      full = 5;
      controller.sample();
      expect(controller.currentBackgroundReason()).toBe(
        "io_pressure_contended",
      );
      expect(SNAPSHOT_LANE_PARK_REASONS.has("io_pressure_contended")).toBe(
        false,
      );
      expect(SNAPSHOT_LANE_PARK_REASONS.has("io_pressure_recovery")).toBe(
        false,
      );
    });
  });

  it("classifies pressure into contended and emergency", () => {
    const controller = create();
    full = 5;
    expect(controller.sample().pressure_state).toBe("contended");
    full = 10;
    now += 5_000;
    expect(controller.sample()).toMatchObject({
      pressure_state: "emergency",
      transition_count: 2,
      host_io_full_avg10: 10,
      project_pool_io_full_avg10: 5,
      uncontained_io_full_avg10: 5,
    });
  });

  describe("hysteresis (the defaults)", () => {
    // what prod runs: samples >= 4 s apart, 2 of them per escalation
    const gate = () =>
      create("enforce", {
        contendedSamples: 2,
        minStateSampleMs: 4_000,
        escalationMs: 10_000,
      });

    it("does not flip on a single burst, however many operations ask meanwhile", () => {
      // 2026-10-23: montreal-2 flipped 128 times in 30 min on SQLite
      // checkpoint / btrfs commit bursts, deferring ~2100 snapshots.
      const controller = gate();
      full = 30;
      for (let i = 0; i < 20; i++) {
        now += 100;
        expect(
          controller.admit({ operation_kind: "scheduled_snapshot" }),
        ).toMatchObject({ admitted: true });
      }
      expect(controller.getStatus().pressure_state).toBe("normal");
      // the burst is over by the next timer sample
      full = 1;
      now = 1_005_000;
      expect(controller.sample().pressure_state).toBe("normal");
      expect(controller.getStatus().transition_count).toBe(0);
    });

    // (the controller samples once when created, at `now`)
    const tick = (controller: ReturnType<typeof gate>) => {
      now += 5_000;
      return controller.sample().pressure_state;
    };

    it("still gates sustained pressure: contended, then emergency", () => {
      const controller = gate();
      // seen at 0, 5 and 10 s: escalates at 10 s
      full = 6;
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("contended");
      expect(
        controller.admit({ operation_kind: "scheduled_snapshot" }),
      ).toMatchObject({ admitted: false, reason: "io_pressure_contended" });
      full = 12;
      expect(tick(controller)).toBe("contended");
      expect(tick(controller)).toBe("contended");
      expect(tick(controller)).toBe("emergency");
    });

    it("escalates again from recovery only on sustained pressure", () => {
      const controller = gate();
      full = 6;
      tick(controller);
      tick(controller);
      expect(tick(controller)).toBe("contended");
      full = 1;
      expect(tick(controller)).toBe("recovery");
      // one burst: still recovery
      full = 8;
      expect(tick(controller)).toBe("recovery");
      full = 1;
      expect(tick(controller)).toBe("recovery");
      // sustained: contended
      full = 8;
      expect(tick(controller)).toBe("recovery");
      expect(tick(controller)).toBe("recovery");
      expect(tick(controller)).toBe("contended");
    });

    it("escalates on bursts that keep the 60 s average up, without bouncing while it decays", () => {
      const controller = gate();
      // avg10 alone never stays up for two samples
      full60 = 6;
      full = 8;
      expect(tick(controller)).toBe("normal");
      full = 0;
      expect(tick(controller)).toBe("normal");
      full = 8;
      expect(tick(controller)).toBe("contended");
      full = 0;
      // held while the 60 s average is still up
      expect(tick(controller)).toBe("contended");
      full60 = 3;
      expect(tick(controller)).toBe("recovery");
      expect(tick(controller)).toBe("recovery");
    });

    it("needs 10 s of pressure whatever the phase of the samples", () => {
      // @review: pressure starting just before an eligible sample, with
      // admission checks every 4 s, escalated after ~4 s on sample count
      // alone.
      const controller = gate();
      full = 12;
      now += 4_000;
      expect(controller.sample().pressure_state).toBe("normal");
      for (const at of [4_000, 8_000]) {
        now = 1_004_000 + at;
        controller.admit({ operation_kind: "interactive_backup" });
        expect(controller.getStatus().pressure_state).toBe("normal");
      }
      now = 1_004_000 + 10_000;
      // (not a state sample yet: 2 s after the last one)
      expect(controller.sample().pressure_state).toBe("normal");
      now = 1_004_000 + 12_000;
      expect(controller.sample().pressure_state).toBe("emergency");
    });

    it("does not count a failed read as a sample", () => {
      const controller = gate();
      full = 12;
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("normal");
      // (were it counted, with the previous values, this would be the
      // third sample, 10 s on: emergency)
      failRead = true;
      expect(tick(controller)).toBe("normal");
      // background work stays deferred meanwhile
      expect(
        controller.admit({ operation_kind: "scheduled_snapshot" }),
      ).toMatchObject({ admitted: false, reason: "io_pressure_unavailable" });
      failRead = false;
      full = 1;
      expect(tick(controller)).toBe("normal");
      expect(controller.getStatus().transition_count).toBe(0);
    });

    it("starts the 10 s over after failed reads", () => {
      const controller = gate();
      full = 12;
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("normal");
      failRead = true;
      tick(controller);
      tick(controller);
      failRead = false;
      // one high sample after the gap is not sustained pressure
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("emergency");
    });

    it("starts the 10 s over after samples without host pressure", () => {
      const controller = gate();
      full = 24; // the project pool's half of it stays above both thresholds
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("normal");
      hostUnavailable = true;
      tick(controller);
      expect(
        controller.admit({ operation_kind: "scheduled_snapshot" }),
      ).toMatchObject({ admitted: false, reason: "io_pressure_unavailable" });
      hostUnavailable = false;
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("normal");
      expect(tick(controller)).toBe("emergency");
    });

    it("ends a run on a low reading between state samples", () => {
      // Codex on #1341: a dip seen by an admission check 2 s after a state
      // sample was discarded with the duplicates, so the run kept its start.
      const controller = gate();
      full = 12;
      now += 4_000;
      expect(controller.sample().pressure_state).toBe("normal");
      full = 0;
      now += 2_000;
      controller.admit({ operation_kind: "interactive_backup" });
      full = 12;
      for (const step of [2_000, 4_000, 4_000]) {
        now += step;
        expect(controller.sample().pressure_state).toBe("normal");
      }
      // 10 s since the run restarted at the first sample after the dip
      now += 4_000;
      expect(controller.sample().pressure_state).toBe("emergency");
    });

    it("restarts recovery's healthy interval on an unhealthy reading between state samples", () => {
      // Codex on #1341: the reading was discarded with the duplicates, so
      // recovery ended 60 s after it began despite the interruption.
      const controller = gate();
      full = 6;
      tick(controller);
      tick(controller);
      expect(tick(controller)).toBe("contended");
      full = 1;
      expect(tick(controller)).toBe("recovery");
      for (let i = 0; i < 11; i++) {
        expect(tick(controller)).toBe("recovery");
      }
      // 55 s healthy; at 57 s an admission check reads 3%
      full = 3;
      now += 2_000;
      controller.admit({ operation_kind: "interactive_backup" });
      full = 1;
      now += 3_000;
      expect(controller.sample().pressure_state).toBe("recovery");
      // a full healthy interval from the first sample after it
      for (let i = 0; i < 11; i++) {
        expect(tick(controller)).toBe("recovery");
      }
      expect(tick(controller)).toBe("normal");
    });

    it("starts over when the clock is set back", () => {
      // Codex on #1341: with the last sample in the future, the spacing
      // check skipped every sample until the clock caught up.
      const controller = gate();
      full = 12;
      now = 1_100_000;
      expect(controller.sample().pressure_state).toBe("normal");
      now = 1_050_000;
      for (let i = 0; i < 3; i++) {
        expect(controller.sample().pressure_state).toBe("normal");
        now += 4_000;
      }
      // 10 s of pressure since the clock was set back
      expect(controller.sample().pressure_state).toBe("emergency");
    });

    it("keeps lifecycle gating fresh between state samples", () => {
      const controller = gate();
      controller.sample();
      starting = 1;
      now += 100;
      expect(
        controller.admit({ operation_kind: "scheduled_snapshot" }),
      ).toMatchObject({ admitted: false, reason: "lifecycle_active" });
    });
  });

  it("separates intentional project-pool throttling from uncontained pressure", () => {
    const controller = create();
    full = 10;
    const status = controller.sample();
    expect(status).toMatchObject({
      pressure_state: "emergency",
      effective_io_full_avg10: 10,
      uncontained_io_full_avg10: 5,
    });
  });

  it("does not classify BEES-only waits as actionable host pressure", () => {
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: 22,
        project_pool_io_full_avg10: 0,
        bees_io_full_avg10: 22,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
    });

    expect(controller.sample()).toMatchObject({
      pressure_state: "normal",
      host_io_full_avg10: 22,
      project_pool_io_full_avg10: 0,
      bees_io_full_avg10: 22,
      uncontained_io_full_avg10: 0,
      effective_io_full_avg10: 0,
    });
  });

  it("does not classify throttled maintenance waits as host pressure", () => {
    // A rustic backup in cocalc-maintenance stalls on that cgroup's io.max
    // even on an idle disk, so root PSI tracks the backup's own stall.
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: 46.5,
        project_pool_io_full_avg10: 0,
        bees_io_full_avg10: 0,
        maintenance_io_full_avg10: 69,
        maintenance_io_capped: true,
        maintenance_disks_idle: true,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
      contendedSamples: 1,
    });

    expect(controller.sample()).toMatchObject({
      pressure_state: "normal",
      host_io_full_avg10: 46.5,
      maintenance_io_full_avg10: 69,
      uncontained_io_full_avg10: 0,
      effective_io_full_avg10: 0,
    });
    expect(controller.backgroundDeferralReason()).toBeUndefined();
  });

  it("preserves host pressure above maintenance waits", () => {
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: 30,
        project_pool_io_full_avg10: 3,
        maintenance_io_full_avg10: 12,
        maintenance_io_capped: true,
        maintenance_disks_idle: true,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
    });

    expect(controller.sample()).toMatchObject({
      pressure_state: "emergency",
      uncontained_io_full_avg10: 18,
      effective_io_full_avg10: 18,
    });
  });

  it("still counts project-pool pressure while maintenance is throttled", () => {
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: 25,
        project_pool_io_full_avg10: 15,
        maintenance_io_full_avg10: 25,
        maintenance_io_capped: true,
        maintenance_disks_idle: true,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
    });

    expect(controller.sample()).toMatchObject({
      pressure_state: "emergency",
      uncontained_io_full_avg10: 0,
      effective_io_full_avg10: 15,
    });
  });

  it("counts maintenance stalls as pressure when no io.max cap is set", () => {
    // I/O policy disabled or observe: bootstrap clears cocalc-maintenance's
    // io.max, so a backup stalling there is waiting on a saturated disk.
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: 46.5,
        project_pool_io_full_avg10: 0,
        bees_io_full_avg10: 0,
        maintenance_io_full_avg10: 69,
        maintenance_io_capped: false,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
    });

    expect(controller.sample()).toMatchObject({
      pressure_state: "emergency",
      maintenance_io_full_avg10: 69,
      maintenance_io_capped: false,
      uncontained_io_full_avg10: 46.5,
      effective_io_full_avg10: 46.5,
    });
  });

  it("counts a capped maintenance stall while a disk it uses is busy", () => {
    // Review on #1100: the cap covers only the project disks, while rustic
    // also writes its cache on the uncapped root disk, and cgroup PSI covers
    // every device. A cap alone does not prove the stall is the throttle.
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: 46.5,
        project_pool_io_full_avg10: 0,
        bees_io_full_avg10: 0,
        maintenance_io_full_avg10: 69,
        maintenance_io_capped: true,
        maintenance_disks_idle: false,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
    });

    expect(controller.sample()).toMatchObject({
      pressure_state: "emergency",
      maintenance_disks_idle: false,
      uncontained_io_full_avg10: 46.5,
      effective_io_full_avg10: 46.5,
    });
  });

  // Synthetic numbers shaped like a prod host on 2026-12-22: one busy
  // premium project pinned at its per-project riops cap on an otherwise idle
  // scratch disk. The project's (and so the pool's) full PSI was ~37%, root
  // PSI the same, while the disk was 22-41% busy with sub-millisecond reads.
  const throttledProject =
    (extra: Record<string, number | boolean> = {}) =>
    () => ({
      sampled_at_ms: now,
      host_io_full_avg10: 37,
      project_pool_io_full_avg10: 37,
      bees_io_full_avg10: 0,
      maintenance_io_full_avg10: 0,
      project_pool_io_capped: true,
      project_pool_disks_idle: true,
      starting_projects: 0,
      stopping_projects: 0,
      btrfs_mutation_locks: 0,
      btrfs_mutation_waiters: 0,
      ...extra,
    });

  it("does not classify a throttled project on an idle disk as host pressure", () => {
    const states: string[] = [];
    // The real hysteresis (no `immediate`): a sustained stall, sampled
    // every 5 s for a minute, must never move the gate or set "protect".
    const controller = createStorageAdmissionController({
      mode: "enforce",
      now: () => now,
      readInputs: throttledProject(),
      onPressureStateChange: (state) => states.push(state),
    });
    for (let i = 0; i < 12; i++) {
      now += 5_000;
      expect(controller.sample()).toMatchObject({
        pressure_state: "normal",
        project_pool_io_full_avg10: 37,
        project_pool_io_capped: true,
        project_pool_disks_idle: true,
        uncontained_io_full_avg10: 0,
        effective_io_full_avg10: 0,
      });
    }
    expect(states).toEqual([]);
    expect(controller.backgroundDeferralReason()).toBeUndefined();
  });

  it("discounts the same stall in the 60 s averages", () => {
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: throttledProject({
        host_io_full_avg10: 2,
        project_pool_io_full_avg10: 2,
        host_io_full_avg60: 28,
        project_pool_io_full_avg60: 28,
      }),
    });
    // The gate escalates on max(avg10, avg60): 28 would be emergency.
    expect(controller.sample()).toMatchObject({
      pressure_state: "normal",
      effective_io_full_avg10: 0,
    });
  });

  it("counts the project-pool stall while a disk the pool uses is busy", () => {
    // Real device contention: the same stall with the disk saturated.
    const states: string[] = [];
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: throttledProject({ project_pool_disks_idle: false }),
      onPressureStateChange: (state) => states.push(state),
    });
    expect(controller.sample()).toMatchObject({
      pressure_state: "emergency",
      project_pool_disks_idle: false,
      effective_io_full_avg10: 37,
    });
    expect(states).toEqual(["emergency"]);
  });

  it("counts the project-pool stall when the pool has no io.max cap", () => {
    // I/O policy disabled or observe: nothing of ours throttles the pool.
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: throttledProject({ project_pool_io_capped: false }),
    });
    expect(controller.sample()).toMatchObject({
      pressure_state: "emergency",
      effective_io_full_avg10: 37,
    });
  });

  it("still counts other host pressure above a throttled project's stall", () => {
    // A throttled project, plus other stalled work outside the pool.
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: throttledProject({ host_io_full_avg10: 50 }),
    });
    expect(controller.sample()).toMatchObject({
      pressure_state: "emergency",
      uncontained_io_full_avg10: 13,
      effective_io_full_avg10: 13,
    });
  });

  describe("project-pool throttle verdict", () => {
    const {
      parseIoMaxLimits,
      parseIoStatCounters,
      projectPoolStallOnIdleDisks,
      emptyPoolSamplerState,
      poolSamplerStep,
      parsePoolBudget,
      createPoolEvidence,
    } = _test;
    const capsLine = (wiops: number, device = "8:32") =>
      `${device} rbps=125829120 wbps=52428800 riops=15000 wiops=${wiops}\n`;
    // One scratch disk 8:32 and the pool's normal caps on it.
    const caps = parseIoMaxLimits(capsLine(7500));
    const pool = (text: string) => {
      const parsed = parseIoStatCounters(text);
      if (parsed == null) throw new Error(`malformed io.stat: ${text}`);
      return parsed;
    };
    const diskstatsLine = (device: string, busyMs: number) => {
      const [major, minor] = device.split(":");
      return `   ${major} ${minor} sdx 1 0 0 0 1 0 0 0 0 ${busyMs} ${busyMs} 0 0 0 0 0 0\n`;
    };
    const iostatLine = (device: string, rios: number, wios = 0) =>
      `${device} rbytes=${rios * 4096} wbytes=${wios * 4096} rios=${rios} wios=${wios} dbytes=0 dios=0\n`;
    // 5 s samples over devices: busy fraction per interval and completed
    // read I/Os per second per device.
    type Disk = { id: string; busy: number; reads: number };
    const multi = (steps: Disk[][]) => {
      const out: any[] = [];
      const busy = new Map<string, number>();
      const rios = new Map<string, number>();
      steps.forEach((disks, i) => {
        if (i > 0) {
          for (const d of disks) {
            busy.set(d.id, (busy.get(d.id) ?? 0) + d.busy * 5_000);
            rios.set(d.id, (rios.get(d.id) ?? 0) + d.reads * 5);
          }
        }
        out.push({
          at_ms: i * 5_000,
          busy_ms: new Map(disks.map((d) => [d.id, busy.get(d.id) ?? 0])),
          pool: pool(
            disks.map((d) => iostatLine(d.id, rios.get(d.id) ?? 0)).join(""),
          ),
        });
      });
      return out;
    };
    const series = (busyFractions: number[], readsPerS = 800) =>
      multi(
        busyFractions.map((busy) => [{ id: "8:32", busy, reads: readsPerS }]),
      );
    const verdicts = (samples: any[], c = caps) =>
      samples.map((_, i) =>
        projectPoolStallOnIdleDisks(samples.slice(0, i + 1), c, 0.5),
      );

    it("never discounts a disk busy 90%, 90%, 30% in turn", () => {
      // Review on #1842: a per-interval verdict was idle every third sample,
      // which reset both averages and the escalation timer, so a host at 70%
      // mean utilization stayed normal indefinitely.
      const pattern = Array.from({ length: 60 }, (_, i) =>
        i % 3 === 2 ? 0.3 : 0.9,
      );
      expect(verdicts(series(pattern))).not.toContain(true);
    });

    it("discounts a uniformly idle disk once the window is known", () => {
      const result = verdicts(series(Array(40).fill(0.3)));
      // 120 s of history: samples 0..24 (0 s..120 s)
      expect(result.slice(0, 24)).not.toContain(true);
      expect(result.slice(24)).not.toContain(false);
    });

    it("reads the normal budget from project-io-normal-limits", () => {
      const row =
        "8:32\t125829120\t52428800\t15000\t7500\t/dev/sdc\tnone\t1\tgcp\n";
      expect(parsePoolBudget(row)?.get("8:32")).toEqual({
        rbps: 125829120,
        wbps: 52428800,
        riops: 15000,
        wiops: 7500,
      });
      // not enforced (empty) or any malformed row: no budget
      expect(parsePoolBudget("")).toBeUndefined();
      expect(parsePoolBudget(row + "8:48\t1\t\t3\t4\n")).toBeUndefined();
      expect(parsePoolBudget("not rows")).toBeUndefined();
    });

    // A closed loop from a cold start, every 5 s sample, through the async
    // path: PoolEvidence with a read-only normal-limits command that answers
    // after 5 s (or fails), the gate's state applying its pool policy by the
    // next sample, a start's reservation, and caps that bound the workload.
    const closedLoop = ({
      writes = 0,
      reads = 0,
      busy,
      seconds = 600,
      normal = () => ({ riops: 15000, wiops: 7500 }),
      status = () => true,
      reservationUntil = 0,
    }: {
      writes?: number;
      reads?: number;
      busy: (t: number) => number;
      seconds?: number;
      normal?: (t: number) => { riops: number; wiops: number };
      status?: (t: number) => boolean;
      reservationUntil?: number;
    }) => {
      let t = 0;
      let applied: "normal" | "protect" = "normal";
      let pending: { mode: "normal" | "protect"; at: number } | undefined;
      const statusCalls: Array<{ due: number; done: Function }> = [];
      const states: Array<{ t: number; state: string }> = [];
      const sources = new Set<string>();
      let rios = 0;
      let wios = 0;
      let busyMs = 0;
      const capsNow = () => {
        const n = normal(t);
        const reduced = applied !== "normal" || t < reservationUntil;
        // lifecycle-pool: full read budget, 60% of the write budget
        return {
          riops: n.riops,
          wiops: reduced ? Math.floor(n.wiops * 0.6) : n.wiops,
        };
      };
      const evidence = createPoolEvidence({
        now: () => t,
        read: () => {
          const c = capsNow();
          return {
            diskstats: diskstatsLine("8:32", busyMs),
            iostat: iostatLine("8:32", rios, wios),
            iomax: `8:32 rbps=125829120 wbps=52428800 riops=${c.riops} wiops=${c.wiops}\n`,
          };
        },
        maxUtilization: () => 0.5,
        readNormalLimits: (done) => {
          const ok = status(t);
          const n = normal(t);
          statusCalls.push({
            due: t + 5_000,
            done: () =>
              ok
                ? done(
                    null,
                    `8:32\t125829120\t52428800\t${n.riops}\t${n.wiops}\n`,
                  )
                : done(new Error("sudo: a password is required")),
          });
        },
      });
      const controller = createStorageAdmissionController({
        mode: "enforce",
        now: () => t,
        readInputs: () => {
          const pooled = evidence.sample();
          sources.add(pooled.budget_source);
          return {
            sampled_at_ms: t,
            host_io_full_avg10: 30,
            project_pool_io_full_avg10: 30,
            host_io_full_avg60: 27,
            project_pool_io_full_avg60: 27,
            project_pool_io_capped: pooled.capped,
            project_pool_disks_idle: pooled.idle,
            project_pool_budget_source: pooled.budget_source,
            starting_projects: t < reservationUntil ? 1 : 0,
            stopping_projects: 0,
            btrfs_mutation_locks: 0,
            btrfs_mutation_waiters: 0,
          };
        },
        onPressureStateChange: (state) => {
          states.push({ t, state });
          pending = {
            mode: state === "normal" ? "normal" : "protect",
            at: t + 2_000,
          };
        },
      });
      for (t = 0; t <= seconds * 1000; t += 5_000) {
        while (statusCalls.length > 0 && statusCalls[0].due <= t) {
          statusCalls.shift()!.done();
        }
        if (pending != null && pending.at <= t) {
          applied = pending.mode;
          pending = undefined;
        }
        if (t > 0) {
          const c = capsNow();
          rios += Math.min(reads, c.riops) * 5;
          wios += Math.min(writes, c.wiops) * 5;
          busyMs += busy(t) * 5_000;
        }
        controller.sample();
      }
      return {
        states,
        sources,
        final: controller.getStatus().pressure_state,
        last: states[states.length - 1],
      };
    };

    it("does not lock itself in protect when only the reduced cap binds", () => {
      // Review on #1842: 5200 writes/s fit the normal pool cap (7500) but are
      // pinned at protect's 4500; judged against 4500 the stall counted as
      // the pool at its budget, and the gate stayed in emergency for good.
      const run = closedLoop({ writes: 5200, busy: () => 0.3 });
      expect(run.states[0]).toEqual({ t: 10_000, state: "emergency" });
      expect(run.final).toBe("normal");
      expect(run.last.t).toBeLessThan(300_000);
    });

    it("recovers after a 40 s start reservation at restart", () => {
      const run = closedLoop({
        writes: 5200,
        busy: () => 0.3,
        seconds: 3600,
        reservationUntil: 40_000,
      });
      expect(run.final).toBe("normal");
      expect(run.last.t).toBeLessThan(400_000);
    });

    it("recovers after protect held over 30 min by a busy disk", () => {
      const run = closedLoop({
        writes: 5200,
        busy: (t) => (t <= 1_860_000 ? 0.9 : 0.3),
        seconds: 3600,
      });
      expect(run.final).toBe("normal");
      expect(run.last.t).toBeGreaterThan(1_860_000);
      expect(run.last.t).toBeLessThan(1_860_000 + 300_000);
    });

    it("counts a workload at a lowered normal budget", () => {
      // A policy cut 7500 -> 5000 at 250 s with 4900 writes/s (98%): with a
      // healthy refresh, and with every refresh failing after the cut.
      for (const status of [() => true, (t: number) => t < 250_000]) {
        const run = closedLoop({
          writes: 4900,
          busy: () => 0.3,
          normal: (t) => ({ riops: 15000, wiops: t < 250_000 ? 7500 : 5000 }),
          status,
          seconds: 900,
        });
        const after = run.states.filter((s) => s.t >= 250_000);
        expect(after[0]?.state).toBe("emergency");
        expect(after[0].t).toBeLessThan(330_000);
      }
    });

    it("never discounts a cap that binds unchanged in protect, status down", () => {
      // Review on #1842: the normal read cap (15000) is unchanged in protect;
      // 14400 reads/s at 30% busy is the pool at its budget. One status read
      // succeeds, then every one fails: the budget expires, and the verdict
      // must stay counted (probes included).
      const run = closedLoop({
        reads: 14400,
        busy: () => 0.3,
        status: (t) => t < 10_000,
        seconds: 3600,
      });
      expect(run.states.map((s) => s.state)).toEqual(["emergency"]);
      expect(run.sources).toContain("missing");
    });

    it("keeps counting while the normal limits cannot be read", () => {
      // No budget: the near-cap check uses the caps in force, so 5200
      // writes/s pinned at protect's 4500 keep counting. No cap is changed
      // to find out (review on #1842); the stall counts until the read works.
      const run = closedLoop({
        writes: 5200,
        busy: () => 0.3,
        status: (t) => t >= 900_000,
        reservationUntil: 40_000,
        seconds: 1800,
      });
      expect(run.states[0]).toEqual({ t: 10_000, state: "emergency" });
      expect(run.states.filter((s) => s.t < 900_000)).toHaveLength(1);
      // once the read works: normal within minutes
      expect(run.final).toBe("normal");
      expect(run.last.t).toBeLessThan(900_000 + 300_000);
      expect(run.sources).toEqual(new Set(["missing", "policy"]));
    });

    it("retries normal at 96% of its normal budget (intended, paced)", () => {
      const run = closedLoop({ writes: 7200, busy: () => 0.3 });
      const emergencies = run.states.filter((s) => s.state === "emergency");
      expect(emergencies.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < emergencies.length; i++) {
        expect(emergencies[i].t - emergencies[i - 1].t).toBeGreaterThanOrEqual(
          80_000,
        );
      }
    });

    it("counts a busy disk from a cold start, with every sample", () => {
      const run = closedLoop({
        writes: 5200,
        busy: (t) => ((t / 5_000) % 3 === 0 ? 0.3 : 0.9),
      });
      expect(run.states).toEqual([{ t: 10_000, state: "emergency" }]);
      expect(run.final).toBe("emergency");
    });

    it("fails closed on broken or unexplained evidence", () => {
      const idle = series(Array(30).fill(0.3));
      expect(projectPoolStallOnIdleDisks(idle, caps, 0.5)).toBe(true);
      // a gap over 30 s inside the window
      const gap = idle.map((s: any, i: number) =>
        i >= 20 ? { ...s, at_ms: s.at_ms + 40_000 } : s,
      );
      expect(projectPoolStallOnIdleDisks(gap, caps, 0.5)).toBe(false);
      // disk busy ticks going backwards
      const back = idle.map((s: any, i: number) =>
        i === 25 ? { ...s, busy_ms: new Map([["8:32", 0]]) } : s,
      );
      expect(projectPoolStallOnIdleDisks(back, caps, 0.5)).toBe(false);
      // io counters going backwards (a recreated cgroup)
      const reset = idle.map((s: any, i: number) =>
        i >= 25
          ? { ...s, pool: pool("8:32 rbytes=1 wbytes=0 rios=1 wios=0\n") }
          : s,
      );
      expect(projectPoolStallOnIdleDisks(reset, caps, 0.5)).toBe(false);
      // a malformed device line makes the whole read unusable
      expect(parseIoStatCounters("8:32 rios=5\n")).toBeUndefined();
      expect(
        parseIoStatCounters(
          "8:32 rbytes=1 wbytes=1 rios=1 wios=1\n8:48 rios=1\n",
        ),
      ).toBeUndefined();
      // a cap only on another device
      expect(
        projectPoolStallOnIdleDisks(
          idle,
          parseIoMaxLimits("8:16 rbps=max wbps=max riops=100 wiops=max\n"),
          0.5,
        ),
      ).toBe(false);
      // a device diskstats does not report (e.g. a stacked dm device)
      const unmapped = idle.map((s: any) => ({ ...s, busy_ms: new Map() }));
      expect(projectPoolStallOnIdleDisks(unmapped, caps, 0.5)).toBe(false);
      // no history at all
      expect(projectPoolStallOnIdleDisks(idle.slice(0, 1), caps, 0.5)).toBe(
        false,
      );
    });

    describe("two disks, through the sampler", () => {
      // Review on #1842: A idle, B busy, both used by the pool and capped.
      // If B's line vanishes from io.stat, the verdict must not turn idle on
      // A alone while B may still be in use.
      type Frame = {
        // B in the pool's io.stat: counters, a malformed line, or absent
        b: "present" | "dropped" | "malformed";
        bBusy: number;
        // B's configuration this sample (default: present everywhere)
        bInIoMax?: boolean;
        bInDiskstats?: boolean;
        bInInventory?: boolean;
        // io.max unreadable, or B's line partial ("8:48 rbps=")
        iomax?: "ok" | "unreadable" | "partial";
        loop?: boolean;
      };
      const run = (seconds: number, frame: (t: number) => Frame) => {
        let state = emptyPoolSamplerState();
        const out: Array<{ t: number; idle: boolean }> = [];
        let aBusy = 0;
        let bBusy = 0;
        let aIos = 0;
        let bIos = 0;
        for (let t = 0; t <= seconds * 1000; t += 5_000) {
          const f = frame(t);
          if (t > 0) {
            aBusy += 0.3 * 5_000;
            bBusy += f.bBusy * 5_000;
            aIos += 4_000;
            if (f.b === "present") bIos += 4_000;
          }
          const iomaxText =
            f.iomax === "unreadable"
              ? undefined
              : capsLine(7500, "8:32") +
                (f.iomax === "partial"
                  ? "8:48 rbps=\n"
                  : (f.bInIoMax ?? true)
                    ? capsLine(7500, "8:48")
                    : "");
          const step = poolSamplerStep(state, {
            at_ms: t,
            diskstats:
              diskstatsLine("8:32", aBusy) +
              ((f.bInDiskstats ?? true) ? diskstatsLine("8:48", bBusy) : "") +
              (f.loop ? diskstatsLine("7:0", t) : ""),
            iostat:
              iostatLine("8:32", aIos) +
              (f.b === "present"
                ? iostatLine("8:48", bIos)
                : f.b === "malformed"
                  ? "8:48 rios=1\n"
                  : ""),
            iomax: iomaxText,
            maxUtilization: 0.5,
            inventory: new Set(
              (f.bInInventory ?? true) ? ["8:32", "8:48"] : ["8:32"],
            ),
          });
          state = step.state;
          out.push({ t, idle: step.idle });
        }
        return out;
      };
      const idleIn = (
        out: Array<{ t: number; idle: boolean }>,
        from: number,
        to = Infinity,
      ) => out.filter((o) => o.t >= from && o.t < to).map((o) => o.idle);

      it("counts while both lines are intact", () => {
        const out = run(600, () => ({ b: "present", bBusy: 0.9 }));
        expect(idleIn(out, 0)).not.toContain(true);
      });

      it("counts through 2400 s after B's io.stat line disappears", () => {
        const out = run(2400, (t) => ({
          b: t < 150_000 ? "present" : "dropped",
          bBusy: 0.9,
        }));
        expect(idleIn(out, 0)).not.toContain(true);
      });

      it("counts through 2400 s while B's line is malformed", () => {
        const out = run(2400, (t) => ({
          b: t < 150_000 ? "present" : "malformed",
          bBusy: 0.9,
        }));
        expect(idleIn(out, 0)).not.toContain(true);
      });

      it("keeps B required across an uncertain read", () => {
        // B omitted from io.stat from 150 s on; at 150 s only, B's diskstats
        // row is missing and io.max unreadable (with or without B in the
        // inventory); from 155 s B is capped and 90% busy again.
        for (const bInInventory of [true, false]) {
          const out = run(1200, (t) => ({
            b: t < 150_000 ? "present" : "dropped",
            bBusy: 0.9,
            iomax: t === 150_000 ? "unreadable" : "ok",
            bInDiskstats: t !== 150_000,
            bInInventory: t === 150_000 ? bInInventory : true,
          }));
          expect(idleIn(out, 0)).not.toContain(true);
        }
      });

      it("requires B again when its configuration returns", () => {
        // Review on #1842: B dropped from io.stat at 150 s; the policy
        // excludes B 180-235, io.max lacks B 180-185, diskstats lacks it at
        // 185 only; from 190 s B is capped and 90% busy, back in the policy
        // at 240 s, still missing from io.stat.
        const out = run(2400, (t) => ({
          b: t < 150_000 ? "present" : "dropped",
          bBusy: 0.9,
          bInInventory: !(t >= 180_000 && t < 240_000),
          bInIoMax: !(t >= 180_000 && t <= 185_000),
          bInDiskstats: t !== 185_000,
        }));
        expect(idleIn(out, 0)).not.toContain(true);
      });

      it("treats a partial io.max line as uncertain, not as B removed", () => {
        const out = run(2400, (t) => ({
          b: t < 150_000 ? "present" : "dropped",
          bBusy: 0.9,
          iomax: t >= 180_000 ? "partial" : "ok",
          bInInventory: t < 180_000,
          bInDiskstats: t < 180_000,
        }));
        expect(idleIn(out, 0)).not.toContain(true);
      });

      it("retires B only after a sustained verified removal", () => {
        // removed everywhere at 150 s: required for 10 more minutes, then
        // the history since 150 s (consistent) gives the verdict
        const out = run(1200, (t) => {
          const gone = t >= 150_000;
          return {
            b: gone ? "dropped" : "present",
            bBusy: 0.9,
            bInIoMax: !gone,
            bInDiskstats: !gone,
            bInInventory: !gone,
          };
        });
        expect(idleIn(out, 0, 750_000)).not.toContain(true);
        expect(idleIn(out, 750_000)).not.toContain(false);
      });

      it("requires a retired B again when it is configured again", () => {
        // removed everywhere 150-900 s (retired at 750 s), then B is capped
        // and 90% busy again from 900 s, still absent from io.stat
        const out = run(1800, (t) => {
          const gone = t >= 150_000 && t < 900_000;
          return {
            b: t < 150_000 ? "present" : "dropped",
            bBusy: 0.9,
            bInIoMax: !gone,
            bInDiskstats: !gone,
            bInInventory: !gone,
          };
        });
        expect(idleIn(out, 750_000, 900_000)).not.toContain(false);
        expect(idleIn(out, 900_000)).not.toContain(true);
      });

      it("restarts the window after one partial sample", () => {
        // both idle; B's line missing from the sample at t=150 s only
        const out = run(450, (t) => ({
          b: t === 150_000 ? "dropped" : "present",
          bBusy: 0.3,
        }));
        const at = (t: number) => out.find((o) => o.t === t)!.idle;
        expect(at(145_000)).toBe(true);
        expect(at(150_000)).toBe(false);
        expect(idleIn(out, 155_000, 275_000)).not.toContain(true);
        expect(idleIn(out, 280_000)).not.toContain(false);
      });

      it("ignores diskstats churn of devices the pool never used", () => {
        // vanta on #1842: a loop device appearing and disappearing every
        // 60 s must not break the history of the pool's own disks.
        const out = run(600, (t) => ({
          b: "present",
          bBusy: 0.3,
          loop: Math.floor(t / 60_000) % 2 === 0,
        }));
        expect(idleIn(out, 120_000)).not.toContain(false);
      });
    });

    it("never lets a stale retry undo a newer pool policy request", async () => {
      // SA on #1842: the probe asks for normal and the helper fails once; the
      // probe's restore to protect succeeds; the retry for normal then fires
      // and must not apply normal caps under protect.
      const { createPoolPolicySetter } = _test;
      const calls: string[] = [];
      const timers: Array<() => void> = [];
      let failNext = true;
      const setter = createPoolPolicySetter({
        run: (mode, done) => {
          calls.push(mode);
          if (failNext) {
            failNext = false;
            done(new Error("helper failed"));
          } else {
            done(null);
          }
        },
        schedule: (fn) => timers.push(fn),
      });
      const settle = () => new Promise((resolve) => setImmediate(resolve));
      setter.request("protect");
      failNext = false;
      await settle();
      expect(setter.applied()).toBe("protect");
      failNext = true;
      setter.request("normal"); // the probe; fails once
      await settle();
      expect(setter.applied()).toBeUndefined();
      expect(timers).toHaveLength(1);
      setter.request("protect"); // the probe's restore; succeeds
      await settle();
      expect(setter.applied()).toBe("protect");
      timers.shift()!(); // the stale retry fires
      await settle();
      expect(setter.applied()).toBe("protect");
      expect(calls).toEqual(["protect", "normal", "protect"]);
      // a retry that is still the newest request does run
      failNext = true;
      setter.request("normal");
      await settle();
      timers.shift()!();
      await settle();
      expect(setter.applied()).toBe("normal");
      expect(calls).toEqual([
        "protect",
        "normal",
        "protect",
        "normal",
        "normal",
      ]);
    });

    it("binds every policy retry to the newest request (gate and shutdown)", async () => {
      // vanta on #1842: the gate's normal request fails, the gate moves to
      // protect (applied), then the stale retry fires: the pool stays protect.
      // Staggered callbacks: each helper run answers on its own timer.
      const { createPoolPolicySetter } = _test;
      const timers: Array<{ at: number; fn: () => void }> = [];
      let clock = 0;
      const later = (ms: number, fn: () => void) =>
        timers.push({ at: clock + ms, fn });
      const advance = async (to: number) => {
        while (true) {
          // let queued helper runs register their timers first
          await new Promise((resolve) => setImmediate(resolve));
          timers.sort((x, y) => x.at - y.at);
          const next = timers[0];
          if (next == null || next.at > to) break;
          timers.shift();
          clock = next.at;
          next.fn();
          await new Promise((resolve) => setImmediate(resolve));
        }
        clock = to;
      };
      const fails = new Set<string>();
      const applied: string[] = [];
      const setter = createPoolPolicySetter({
        run: (mode, done) =>
          later(200, () => {
            if (fails.has(mode)) done(new Error("helper failed"));
            else {
              applied.push(mode);
              done(null);
            }
          }),
        schedule: (fn, ms) => later(ms, fn),
      });
      fails.add("normal");
      setter.request("normal"); // the gate: fails, arms a retry at +5 s
      await advance(1_000);
      fails.delete("normal");
      setter.request("protect"); // the gate moves to protect
      await advance(2_000);
      expect(setter.applied()).toBe("protect");
      await advance(20_000); // the stale retry's time has passed
      expect(setter.applied()).toBe("protect");
      expect(applied).toEqual(["protect"]);
      // shutdown: a pending retry never fires after reset
      fails.add("normal");
      setter.request("normal");
      await advance(21_000);
      setter.reset();
      fails.delete("normal");
      await advance(40_000);
      expect(applied).toEqual(["protect"]);
    });

    it("never starts a queued request that was superseded or reset", async () => {
      // Review on #1842: protect in flight, normal queued behind it, then a
      // reset (or a newer protect): the queued normal must never run.
      const { createPoolPolicySetter } = _test;
      for (const supersede of ["reset", "protect"] as const) {
        const timers: Array<{ at: number; fn: () => void }> = [];
        let clock = 0;
        const later = (ms: number, fn: () => void) =>
          timers.push({ at: clock + ms, fn });
        const advance = async (to: number) => {
          while (true) {
            await new Promise((resolve) => setImmediate(resolve));
            timers.sort((x, y) => x.at - y.at);
            const next = timers[0];
            if (next == null || next.at > to) break;
            timers.shift();
            clock = next.at;
            next.fn();
          }
          clock = to;
        };
        const calls: string[] = [];
        let physical = "none";
        const setter = createPoolPolicySetter({
          run: (mode, done) => {
            calls.push(mode);
            later(250, () => {
              physical = mode;
              done(null);
            });
          },
          schedule: (fn, ms) => later(ms, fn),
        });
        setter.request("protect"); // starts at 0, finishes at 250 ms
        await advance(100);
        setter.request("normal"); // queued behind it
        await advance(200);
        if (supersede === "reset") setter.reset();
        else setter.request("protect");
        await advance(5_000);
        expect(calls).toEqual(
          supersede === "reset" ? ["protect"] : ["protect", "protect"],
        );
        expect(physical).toBe("protect");
      }
    });

    it("rejects an io.stat counter with an empty or repeated value", () => {
      // Review on #1842: "wios=" was read as 0 (Number("")), so a busy B
      // with a truncated last field looked like a device without writes.
      const good = "8:32 rbytes=1 wbytes=2 rios=3 wios=4 dbytes=0 dios=0\n";
      expect(parseIoStatCounters(good)?.get("8:32")).toEqual({
        rbytes: 1,
        wbytes: 2,
        rios: 3,
        wios: 4,
      });
      // unrelated kernel fields are fine, even odd ones
      expect(
        parseIoStatCounters(
          "8:32 rbytes=1 wbytes=2 rios=3 wios=4 cost.wait=x\n",
        ),
      ).toBeDefined();
      for (const bad of [
        "8:48 rbytes=0 wbytes=20480 rios=0 wios=\n",
        "8:48 rbytes=0 wbytes=20480 rios=0 wios\n",
        "8:48 rbytes=0 wbytes=1 rios=0 wios=1 wios=2\n",
        "8:48 rbytes=0 wbytes=1=2 rios=0 wios=1\n",
        "8:48 rbytes=0 wbytes=-1 rios=0 wios=1\n",
        "8:48 rbytes=0 wbytes=1.5 rios=0 wios=1\n",
      ]) {
        expect(parseIoStatCounters(good + bad)).toBeUndefined();
      }
    });

    it("never discounts when B's io.stat tail is truncated", () => {
      // A 30% busy with 1000 reads/s, B 90% busy, both capped, no budget;
      // from 150 s B's io.stat line ends in "wios=" with wbytes rising.
      let state = emptyPoolSamplerState();
      const out: boolean[] = [];
      for (let t = 0; t <= 360_000; t += 5_000) {
        const bLine =
          t < 150_000
            ? "8:48 rbytes=0 wbytes=0 rios=0 wios=0\n"
            : `8:48 rbytes=0 wbytes=${((t - 145_000) / 5_000) * 20480} rios=0 wios=\n`;
        const step = poolSamplerStep(state, {
          at_ms: t,
          diskstats:
            diskstatsLine("8:32", t * 0.3) + diskstatsLine("8:48", t * 0.9),
          iostat: iostatLine("8:32", t) + bLine,
          iomax: capsLine(7500, "8:32") + capsLine(7500, "8:48"),
          maxUtilization: 0.5,
          inventory: new Set(["8:32", "8:48"]),
        });
        state = step.state;
        if (t >= 150_000) out.push(step.idle);
      }
      expect(out).not.toContain(true);
    });

    it("treats truncated io.max rows as uncertain", () => {
      // Review on #1842: no budget, 14400 reads/s against the 15000 cap at
      // 30% busy; one sample with A's row truncated to its rbps must not
      // drop the near-cap check for that sample.
      const near = series(Array(60).fill(0.3), 14_400);
      let state = emptyPoolSamplerState();
      const out: boolean[] = [];
      near.forEach((sample: any, i: number) => {
        const truncated = i === 30;
        const step = poolSamplerStep(state, {
          at_ms: sample.at_ms,
          diskstats: diskstatsLine("8:32", sample.busy_ms.get("8:32")),
          iostat: iostatLine("8:32", sample.pool.get("8:32").rios),
          iomax: truncated ? "8:32 rbps=125829120\n" : capsLine(7500),
          maxUtilization: 0.5,
        });
        state = step.state;
        out.push(step.idle);
      });
      expect(out).not.toContain(true);
      // and a device seen only as "8:48" or "8:48 rbps=max" is not capped
      for (const row of ["8:48\n", "8:48 rbps=max\n"]) {
        expect(
          poolSamplerStep(emptyPoolSamplerState(), {
            at_ms: 0,
            diskstats: "",
            iostat: "",
            iomax: capsLine(7500) + row,
            maxUtilization: 0.5,
            inventory: new Set(["8:32"]),
          }).verdict,
        ).toBe("no");
      }
    });

    describe("retirement timing", () => {
      // Review on #1842: B used, then gone everywhere from 150 s; retirement
      // needs 10 min of absence seen in every sample, without gaps or a
      // clock step back, and with B's diskstats row not merely truncated.
      const step = (
        state: any,
        at_ms: number,
        opts: { b?: boolean; truncatedB?: boolean } = {},
      ) => {
        const bThere = opts.b ?? at_ms < 150_000;
        return poolSamplerStep(state, {
          at_ms,
          diskstats:
            diskstatsLine("8:32", at_ms * 0.3) +
            (bThere
              ? diskstatsLine("8:48", at_ms * 0.9)
              : opts.truncatedB
                ? "   8 48 sdb 1 2 3\n"
                : ""),
          iostat:
            iostatLine("8:32", at_ms) +
            (bThere ? iostatLine("8:48", at_ms) : ""),
          iomax:
            capsLine(7500, "8:32") + (bThere ? capsLine(7500, "8:48") : ""),
          maxUtilization: 0.5,
          inventory: new Set(bThere ? ["8:32", "8:48"] : ["8:32"]),
        });
      };
      const run = (
        times: number[],
        opts: (t: number, i: number) => any = () => ({}),
      ) => {
        let state = emptyPoolSamplerState();
        times.forEach((t, i) => {
          state = step(state, t, opts(t, i)).state;
        });
        return state;
      };
      const every5 = (from: number, to: number) =>
        Array.from(
          { length: (to - from) / 5_000 + 1 },
          (_, i) => from + i * 5_000,
        );

      it("retires B after 10 min of continuous verified absence", () => {
        expect(run(every5(0, 745_000)).required.has("8:48")).toBe(true);
        expect(run(every5(0, 755_000)).required.has("8:48")).toBe(false);
      });

      it("restarts the timing after a clock step back", () => {
        // at 155 s the clock reads 125 s
        // (B gone from index 30, t=150 s, on)
        const times = [
          ...every5(0, 150_000),
          125_000,
          ...every5(130_000, 720_000),
        ];
        expect(
          run(times, (_t, i) => ({ b: i < 30 })).required.has("8:48"),
        ).toBe(true);
      });

      it("restarts the timing after a gap in the samples", () => {
        const times = [...every5(0, 150_000), 755_000];
        expect(run(times).required.has("8:48")).toBe(true);
      });

      // After retirement: B named again without a usable measurement.
      const after = (bRow: (t: number) => { disk?: string; max?: string }) => {
        let state = emptyPoolSamplerState();
        const out: Array<{ t: number; idle: boolean; required: boolean }> = [];
        for (let t = 0; t <= 2_400_000; t += 5_000) {
          const bThere = t < 150_000;
          const extra = bThere ? {} : bRow(t);
          const r = poolSamplerStep(state, {
            at_ms: t,
            diskstats:
              diskstatsLine("8:32", t * 0.3) +
              (bThere ? diskstatsLine("8:48", t * 0.9) : (extra.disk ?? "")),
            iostat:
              iostatLine("8:32", t) + (bThere ? iostatLine("8:48", t) : ""),
            iomax:
              capsLine(7500, "8:32") +
              (bThere ? capsLine(7500, "8:48") : (extra.max ?? "")),
            maxUtilization: 0.5,
            inventory: new Set(bThere ? ["8:32", "8:48"] : ["8:32"]),
          });
          state = r.state;
          out.push({ t, idle: r.idle, required: state.required.has("8:48") });
        }
        return out;
      };

      it("requires a retired B again when only a truncated diskstats row names it", () => {
        const out = after((t) =>
          t >= 900_000 ? { disk: "   8 48 sdb 1 2 3\n" } : {},
        );
        // retired (and discounted) before 900 s, required and counted after
        expect(out.find((o) => o.t === 895_000)!.required).toBe(false);
        expect(
          out.filter((o) => o.t >= 900_000).map((o) => o.idle),
        ).not.toContain(true);
        expect(
          out.filter((o) => o.t >= 900_000).map((o) => o.required),
        ).not.toContain(false);
      });

      it("requires a retired B again when an all-max io.max row names it", () => {
        const out = after((t) =>
          t >= 900_000
            ? { max: "8:48 rbps=max wbps=max riops=max wiops=max\n" }
            : {},
        );
        expect(
          out.filter((o) => o.t >= 900_000).map((o) => o.idle),
        ).not.toContain(true);
      });

      it("never retires B while an all-max io.max row still names it", () => {
        const out = after(() => ({
          max: "8:48 rbps=max wbps=max riops=max wiops=max\n",
        }));
        expect(out.map((o) => o.required).slice(30)).not.toContain(false);
        expect(out.map((o) => o.idle)).not.toContain(true);
      });

      it("does not count a truncated diskstats row as absence", () => {
        const state = run(every5(0, 1_200_000), (t) => ({
          truncatedB: t >= 150_000,
        }));
        expect(state.required.has("8:48")).toBe(true);
      });
    });

    it("restarts a missing-budget episode on a clock step back", () => {
      // Review on #1842: samples at 100, 105 and then 75 s gave an
      // immediate alert with missing_ms = Infinity.
      const warnings: string[] = [];
      let t = 0;
      const evidence = createPoolEvidence({
        now: () => t,
        read: () => ({
          diskstats: diskstatsLine("8:32", 1000),
          iostat: iostatLine("8:32", 1000),
          iomax: capsLine(7500),
        }),
        maxUtilization: () => 0.5,
        readNormalLimits: () => {},
        warn: (message) => warnings.push(message),
      });
      const results = [100_000, 105_000, 75_000].map((at) => {
        t = at;
        return evidence.sample();
      });
      expect(results.map((r) => r.budget_missing_ms)).toEqual([0, 5_000, 0]);
      expect(
        warnings.filter((w) => w.includes("missing on an enforcing host")),
      ).toEqual([]);
    });

    it("warns on failed reads (throttled) and on a long-missing budget", () => {
      const warnings: string[] = [];
      let t = 0;
      const calls: Function[] = [];
      const evidence = createPoolEvidence({
        now: () => t,
        read: () => ({
          diskstats: diskstatsLine("8:32", t * 0.3),
          iostat: iostatLine("8:32", t),
          iomax: capsLine(7500),
        }),
        maxUtilization: () => 0.5,
        readNormalLimits: (done) =>
          calls.push(() => done(new Error("exit 1"), "", "sudo: denied")),
        warn: (message) => warnings.push(message),
      });
      let last: any;
      for (t = 0; t <= 1_500_000; t += 5_000) {
        while (calls.length) calls.shift()!();
        last = evidence.sample();
      }
      const reads = warnings.filter((w) => w.includes("read failed"));
      // one per 10 min over 25 min of failures
      expect(reads.length).toBe(3);
      expect(
        warnings.filter((w) => w.includes("missing on an enforcing host")),
      ).toHaveLength(1);
      expect(last.budget_source).toBe("missing");
      expect(last.budget_missing_ms).toBeGreaterThanOrEqual(1_500_000 - 5_000);
    });

    it("counts the stall while the pool is near its own normal cap", () => {
      // SA on #1842: the pool cap is the host's budget for the disk; at 90%
      // of it the stall is the host at its budget, not one project's cap.
      const near = series(Array(30).fill(0.3), 13_600);
      expect(projectPoolStallOnIdleDisks(near, caps, 0.5)).toBe(false);
      const below = series(Array(30).fill(0.3), 13_000);
      expect(projectPoolStallOnIdleDisks(below, caps, 0.5)).toBe(true);
    });
  });

  it("attributes a maintenance stall to its throttle only when every disk it used was idle", () => {
    const {
      parseDiskstatsBusyMs,
      parseIoStatIos,
      maintenanceStallOnIdleDisks,
    } = _test;
    const activity = (at_ms: number, diskstats: string, iostat: string) => ({
      at_ms,
      busy_ms: parseDiskstatsBusyMs(diskstats),
      maintenance_ios: parseIoStatIos(iostat),
    });
    const disk = (sda: number, sdb: number) =>
      `   8       0 sda 1 0 0 0 1 0 0 0 0 ${sda} ${sda} 0 0 0 0 0 0\n` +
      `   8      16 sdb 1 0 0 0 1 0 0 0 0 ${sdb} ${sdb} 0 0 0 0 0 0\n`;
    const stat = (sda: number, sdb: number) =>
      `8:0 rbytes=1 wbytes=1 rios=${sda} wios=0 dbytes=0 dios=0\n` +
      `8:16 rbytes=1 wbytes=1 rios=${sdb} wios=0 dbytes=0 dios=0\n`;
    expect(parseDiskstatsBusyMs(disk(5, 7)).get("8:16")).toBe(7);
    expect(parseIoStatIos(stat(2, 9)).get("8:16")).toBe(9);
    const start = activity(0, disk(0, 0), stat(0, 0));
    // Alpha host1: the backup reads the capped project disk at 8% busy.
    expect(
      maintenanceStallOnIdleDisks(
        start,
        activity(5_000, disk(0, 400), stat(0, 1200)),
        0.5,
      ),
    ).toBe(true);
    // Also writing its cache on a saturated root disk: real contention.
    expect(
      maintenanceStallOnIdleDisks(
        start,
        activity(5_000, disk(4_900, 400), stat(300, 1200)),
        0.5,
      ),
    ).toBe(false);
    // A busy disk maintenance did not use does not matter.
    expect(
      maintenanceStallOnIdleDisks(
        start,
        activity(5_000, disk(4_900, 400), stat(0, 1200)),
        0.5,
      ),
    ).toBe(true);
    // No I/O completed, no previous sample, or an unknown device: not proven.
    expect(
      maintenanceStallOnIdleDisks(
        start,
        activity(5_000, disk(0, 0), stat(0, 0)),
        0.5,
      ),
    ).toBe(false);
    expect(
      maintenanceStallOnIdleDisks(
        undefined,
        activity(5_000, disk(0, 0), stat(0, 1)),
        0.5,
      ),
    ).toBe(false);
    expect(
      maintenanceStallOnIdleDisks(
        start,
        activity(5_000, disk(0, 0), stat(0, 0) + "8:32 rios=5 wios=0\n"),
        0.5,
      ),
    ).toBe(false);
  });

  it("keeps a throttled maintenance stall attributed through gaps in its I/O", () => {
    // Prod asia-3, 2026-10-28: a throttled backup went 19 s without an I/O
    // while its stall stayed in the 60 s averages. Unattributed, that stall
    // counted as host pressure, and the gate flapped to contended and
    // emergency (effective avg10 0.06-2.3, avg60 6.5-12.6).
    const { parseDiskstatsBusyMs, parseIoStatIos, maintenanceDisksIdleHeld } =
      _test;
    // Busy milliseconds and maintenance I/Os on sda (8:0) and sdb (8:16).
    const activity = (
      at_ms: number,
      [sdaBusy, sdbBusy]: number[],
      [sdaIos, sdbIos]: number[] = [0, 1200],
    ) => ({
      at_ms,
      busy_ms: parseDiskstatsBusyMs(
        `   8       0 sda 1 0 0 0 1 0 0 0 0 ${sdaBusy} ${sdaBusy} 0 0 0 0 0 0\n` +
          `   8      16 sdb 1 0 0 0 1 0 0 0 0 ${sdbBusy} ${sdbBusy} 0 0 0 0 0 0\n`,
      ),
      maintenance_ios: parseIoStatIos(
        `8:0 rbytes=1 wbytes=1 rios=${sdaIos} wios=0 dbytes=0 dios=0\n` +
          `8:16 rbytes=1 wbytes=1 rios=${sdbIos} wios=0 dbytes=0 dios=0\n`,
      ),
    });
    // The burst: the backup reads the capped disk sdb at 8% busy.
    const burst = maintenanceDisksIdleHeld(
      activity(0, [0, 0], [0, 0]),
      activity(5_000, [0, 400]),
      undefined,
      0.5,
    );
    expect(burst).toEqual({ idle: true, held: new Map([["8:16", 5_000]]) });
    // 19 s without maintenance I/O on a still idle disk: still its throttle.
    let previous = activity(5_000, [0, 400]);
    for (let at = 10_000; at <= 24_000; at += 5_000) {
      const next = activity(at, [0, 400 + (at - 5_000) / 50]);
      expect(maintenanceDisksIdleHeld(previous, next, burst.held, 0.5)).toEqual(
        burst,
      );
      previous = next;
    }
    // But the disk got busy in that gap: a real outside stall counts again.
    expect(
      maintenanceDisksIdleHeld(
        activity(5_000, [0, 400]),
        activity(10_000, [0, 4_400]),
        burst.held,
        0.5,
      ),
    ).toEqual({ idle: false });
    // Maintenance I/O on a busy disk ends it too, as without a hold.
    expect(
      maintenanceDisksIdleHeld(
        activity(5_000, [0, 400]),
        activity(10_000, [0, 4_400], [0, 1300]),
        burst.held,
        0.5,
      ),
    ).toEqual({ idle: false });
    // Codex on #1463: maintenance moving on to another idle disk keeps the
    // first one's stall in the averages, so that disk going busy counts.
    expect(
      maintenanceDisksIdleHeld(
        activity(5_000, [0, 400]),
        activity(10_000, [100, 4_400], [50, 1200]),
        burst.held,
        0.5,
      ),
    ).toEqual({ idle: false });
    expect(
      maintenanceDisksIdleHeld(
        activity(5_000, [0, 400]),
        activity(10_000, [100, 500], [50, 1200]),
        burst.held,
        0.5,
      ),
    ).toEqual({
      idle: true,
      held: new Map([
        ["8:16", 5_000],
        ["8:0", 10_000],
      ]),
    });
    // Codex on #1463: avg60 decays by 1/e a minute, so a minute later the
    // stall is still in it (37%); the verdict lasts 180 s, to under 5%.
    expect(
      maintenanceDisksIdleHeld(
        activity(65_000, [0, 1_000]),
        activity(70_000, [0, 1_100]),
        burst.held,
        0.5,
      ),
    ).toEqual(burst);
    expect(
      maintenanceDisksIdleHeld(
        activity(185_000, [0, 1_000]),
        activity(190_000, [0, 1_100]),
        burst.held,
        0.5,
      ),
    ).toEqual({ idle: false });
    // Without an idle verdict to hold, no I/O proves nothing (as before).
    expect(
      maintenanceDisksIdleHeld(
        activity(5_000, [0, 400]),
        activity(10_000, [0, 400]),
        undefined,
        0.5,
      ),
    ).toEqual({ idle: false });
  });

  it("recognizes a finite io.max cap", () => {
    const capped = _test.ioMaxCapped;
    expect(
      capped("8:16 rbps=11744051 wbps=5242880 riops=240 wiops=120\n"),
    ).toBe(true);
    expect(capped("8:16 rbps=max wbps=max riops=240 wiops=max\n")).toBe(true);
    expect(capped("8:16 rbps=max wbps=max riops=max wiops=max\n")).toBe(false);
    expect(capped("")).toBe(false);
  });

  it("preserves host pressure above BEES and project-pool waits", () => {
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: 18,
        project_pool_io_full_avg10: 4,
        bees_io_full_avg10: 11,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
      contendedSamples: 1,
    });

    expect(controller.sample()).toMatchObject({
      pressure_state: "contended",
      uncontained_io_full_avg10: 7,
      effective_io_full_avg10: 7,
    });
  });

  it("requires a healthy recovery interval before returning to normal", () => {
    const controller = create();
    full = 10;
    controller.sample();
    full = 0.5;
    now += 5_000;
    expect(controller.sample().pressure_state).toBe("recovery");
    now += 59_999;
    expect(controller.sample().pressure_state).toBe("recovery");
    now += 1;
    expect(controller.sample().pressure_state).toBe("normal");
  });

  it("keeps protective I/O policy through recovery hysteresis", () => {
    const transitions: string[] = [];
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: full,
        project_pool_io_full_avg10: full / 2,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
      recoveryMs: 60_000,
      onPressureStateChange: (state) => transitions.push(state),
    });
    full = 10;
    controller.sample();
    full = 0;
    now += 5_000;
    controller.sample();
    now += 60_000;
    controller.sample();
    expect(transitions).toEqual(["emergency", "recovery", "normal"]);
  });

  it("leaves recovery at low stall even while projects keep starting and stopping", () => {
    // 2026-10-16: busy prod hosts at 1-2% stall with constant lifecycle work
    // sat in recovery for hours, deferring scheduled snapshots.
    const controller = create();
    full = 10;
    controller.sample();
    full = 2;
    starting = 1;
    now += 5_000;
    expect(controller.sample().pressure_state).toBe("recovery");
    now += 60_000;
    expect(controller.sample().pressure_state).toBe("normal");
    // Background work still waits for the lifecycle work itself.
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }),
    ).toMatchObject({ admitted: false, reason: "lifecycle_active" });
  });

  it("stays in recovery between the exit and contended thresholds", () => {
    const controller = create();
    full = 10;
    controller.sample();
    full = 3;
    for (let i = 0; i < 10; i++) {
      now += 60_000;
      expect(controller.sample().pressure_state).toBe("recovery");
    }
  });

  it("can still require quiet lifecycle to leave recovery", () => {
    const controller = create("enforce", {
      recoveryRequiresQuietLifecycle: true,
      recoveryFullAvg10: 1,
    });
    full = 10;
    controller.sample();
    full = 0;
    starting = 1;
    now += 5_000;
    expect(controller.sample().pressure_state).toBe("recovery");
    now += 120_000;
    expect(controller.sample().pressure_state).toBe("recovery");
    starting = 0;
    controller.sample();
    now += 60_000;
    expect(controller.sample().pressure_state).toBe("normal");
  });

  it("paces scheduled snapshots through recovery, one at a time", () => {
    const controller = create();
    full = 10;
    controller.sample();
    full = 3;
    now += 5_000;
    expect(controller.sample().pressure_state).toBe("recovery");
    const first = controller.admit({
      operation_kind: "scheduled_snapshot",
      project_id: "p1",
    });
    expect(first).toMatchObject({
      admitted: true,
      would_defer: true,
      reason: "io_pressure_recovery",
      recovery_paced: true,
      starvation_override: false,
    });
    // One at a time, and backups are not paced.
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).admitted,
    ).toBe(false);
    expect(
      controller.admit({ operation_kind: "scheduled_backup" }).admitted,
    ).toBe(false);
    first.release();
    // Then at the pace.
    now += 19_999;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).admitted,
    ).toBe(false);
    now += 1;
    const second = controller.admit({ operation_kind: "scheduled_snapshot" });
    expect(second.recovery_paced).toBe(true);
    second.release();
    expect(controller.getStatus()).toMatchObject({
      recovery_paced_total: 2,
      // The snapshot while one ran, the backup, and the one before the pace.
      deferred_by_reason: { io_pressure_recovery: 3 },
    });
  });

  it("paces recovery snapshots faster once the last minute was quiet", () => {
    const controller = create();
    full = 10;
    controller.sample();
    full = 3;
    full60 = 1;
    now += 5_000;
    expect(controller.sample().pressure_state).toBe("recovery");
    controller.admit({ operation_kind: "scheduled_snapshot" }).release();
    now += 4_999;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).admitted,
    ).toBe(false);
    now += 1;
    const quick = controller.admit({ operation_kind: "scheduled_snapshot" });
    expect(quick.recovery_paced).toBe(true);
    quick.release();
    // A stalled last minute keeps the base pace.
    full60 = 4;
    now += 5_000;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).admitted,
    ).toBe(false);
    expect(controller.getStatus()).toMatchObject({
      pressure_state: "recovery",
      recovery_snapshot_next_at: new Date(now + 15_000).toISOString(),
    });
    now += 15_000;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).recovery_paced,
    ).toBe(true);
  });

  it("keeps overdue snapshot overrides on the same recovery pace", () => {
    const controller = create();
    full = 10;
    controller.sample();
    full = 3;
    now += 5_000;
    controller.sample();
    expect(controller.getStatus().recovery_snapshot_next_at).toBe(
      new Date(now).toISOString(),
    );
    const paced = controller.admit({ operation_kind: "scheduled_snapshot" });
    expect(paced.recovery_paced).toBe(true);
    paced.release();
    const pacedAt = now;
    expect(controller.getStatus().recovery_snapshot_next_at).toBe(
      new Date(pacedAt + 20_000).toISOString(),
    );
    // An overdue snapshot cannot start between paced ones...
    now += 5_000;
    expect(
      controller.admit({
        operation_kind: "scheduled_snapshot",
        allow_starvation_override: true,
      }),
    ).toMatchObject({ admitted: false, starvation_override: false });
    // ...nor a backup override (still allowed) restart the snapshot clock.
    const backup = controller.admit({
      operation_kind: "scheduled_backup",
      allow_starvation_override: true,
    });
    expect(backup.starvation_override).toBe(true);
    backup.release();
    now = pacedAt + 20_000;
    const override = controller.admit({
      operation_kind: "scheduled_snapshot",
      allow_starvation_override: true,
    });
    expect(override.starvation_override).toBe(true);
    override.release();
    // The override restarted the shared clock.
    now += 10_000;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).admitted,
    ).toBe(false);
    now += 10_000;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).recovery_paced,
    ).toBe(true);
  });

  it("gives the recovery slot only to the snapshot the caller allows", () => {
    const controller = create();
    full = 10;
    controller.sample();
    full = 3;
    now += 5_000;
    controller.sample();
    for (const allow_starvation_override of [false, true]) {
      expect(
        controller.admit({
          operation_kind: "scheduled_snapshot",
          allow_starvation_override,
          allow_recovery_pace: false,
        }),
      ).toMatchObject({
        admitted: false,
        recovery_paced: false,
        starvation_override: false,
      });
    }
    // Withheld attempts leave the slot open for the head.
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).recovery_paced,
    ).toBe(true);
  });

  it("does not pace a snapshot alongside scheduled work that is still running", () => {
    const controller = create();
    // A backup admitted while normal keeps running into recovery.
    const backup = controller.admit({ operation_kind: "scheduled_backup" });
    expect(backup.admitted).toBe(true);
    full = 10;
    controller.sample();
    full = 3;
    now += 5_000;
    expect(controller.sample().pressure_state).toBe("recovery");
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }),
    ).toMatchObject({ admitted: false, recovery_paced: false });
    backup.release();
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).recovery_paced,
    ).toBe(true);
  });

  it.each([
    ["contended", 6, 0],
    ["emergency", 12, 0],
    ["lifecycle", 3, 1],
  ] as const)(
    "never paces snapshots past a %s gate",
    (_name, level, lifecycle) => {
      const controller = create();
      full = 10;
      controller.sample();
      full = 3;
      now += 5_000;
      controller.sample();
      full = level;
      starting = lifecycle;
      now += 5_000;
      controller.sample();
      controller.sample();
      expect(
        controller.admit({ operation_kind: "scheduled_snapshot" }),
      ).toMatchObject({ admitted: false, recovery_paced: false });
    },
  );

  it("reports time spent in each pressure state", () => {
    const controller = create();
    now += 10_000;
    full = 10;
    controller.sample();
    now += 30_000;
    full = 0;
    controller.sample();
    now += 5_000;
    controller.sample();
    expect(controller.getStatus().state_ms_total).toEqual({
      normal: 10_000,
      emergency: 30_000,
      recovery: 5_000,
      contended: 0,
    });
  });

  it("enforces background deferral but preserves interactive work", () => {
    const controller = create("enforce");
    starting = 1;
    const scheduled = controller.admit({
      operation_kind: "scheduled_snapshot",
      project_id: "project-1",
    });
    expect(scheduled).toMatchObject({
      admitted: false,
      would_defer: true,
      reason: "lifecycle_active",
    });
    const interactive = controller.admit({
      operation_kind: "interactive_snapshot",
      project_id: "project-1",
    });
    expect(interactive).toMatchObject({
      admitted: true,
      would_defer: false,
    });
    expect(controller.getStatus()).toMatchObject({
      deferred_total: 1,
      admitted_total: 1,
      active_by_priority: { interactive: 1 },
    });
    interactive.release();
    expect(controller.getStatus().active_by_priority.interactive).toBe(0);
  });

  it("keeps a short quiet window after lifecycle work finishes", () => {
    const controller = create("enforce");
    starting = 1;
    controller.sample();
    starting = 0;
    now += 1_000;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }),
    ).toMatchObject({ admitted: false, reason: "lifecycle_settle" });
    now += 1_000;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }),
    ).toMatchObject({ admitted: true });
  });

  it("ends the quiet window when the clock is set back", () => {
    // (cocalc-star hosts run on laptops, whose clocks jump)
    const controller = create("enforce");
    starting = 1;
    controller.sample();
    starting = 0;
    now -= 60_000;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }),
    ).toMatchObject({ admitted: true });
  });

  it("keeps the recovery pace when the clock is set back", () => {
    const controller = create();
    full = 10;
    controller.sample();
    full = 3;
    now += 5_000;
    expect(controller.sample().pressure_state).toBe("recovery");
    controller.admit({ operation_kind: "scheduled_snapshot" }).release();
    now -= 60_000;
    // (not blocked until the clock is back at the last start)
    const next = controller.admit({ operation_kind: "scheduled_snapshot" });
    expect(next).toMatchObject({ admitted: true, recovery_paced: true });
    next.release();
    now += 1_000;
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }).admitted,
    ).toBe(false);
  });

  it("reports would-defer decisions without blocking in observe mode", () => {
    const controller = create("observe");
    stopping = 1;
    const ticket = controller.admit({
      operation_kind: "scheduled_backup",
      project_id: "project-1",
    });
    expect(ticket).toMatchObject({
      admitted: true,
      would_defer: true,
      reason: "lifecycle_active",
    });
    expect(controller.getStatus()).toMatchObject({
      admitted_total: 1,
      deferred_total: 0,
      observed_deferral_total: 1,
    });
    ticket.release();
  });

  it("reevaluates pressure for every operation", () => {
    const controller = create("enforce");
    const first = controller.admit({
      operation_kind: "scheduled_backup",
      project_id: "project-1",
    });
    expect(first.admitted).toBe(true);
    first.release();
    full = 10;
    now += 5_000;
    const second = controller.admit({
      operation_kind: "scheduled_backup",
      project_id: "project-2",
    });
    expect(second).toMatchObject({
      admitted: false,
      reason: "io_pressure_emergency",
    });
  });

  it.each(["scheduled_snapshot", "scheduled_backup"] as const)(
    "preserves lifecycle, settle and emergency gates for overdue %s",
    (operation_kind) => {
      const controller = create("enforce");
      starting = 1;
      expect(
        controller.admit({
          operation_kind,
          project_id: "project-0",
          allow_starvation_override: true,
        }),
      ).toMatchObject({
        admitted: false,
        starvation_override: false,
        reason: "lifecycle_active",
      });
      expect(
        controller.backgroundDeferralReason({
          allow_starvation_override: true,
        }),
      ).toBe("lifecycle_active");
      starting = 0;
      now += 1_000;
      expect(
        controller.admit({
          operation_kind,
          project_id: "project-1",
          allow_starvation_override: true,
        }),
      ).toMatchObject({
        admitted: false,
        would_defer: true,
        reason: "lifecycle_settle",
        starvation_override: false,
      });
      expect(
        controller.backgroundDeferralReason({
          allow_starvation_override: true,
        }),
      ).toBe("lifecycle_settle");

      starting = 0;
      full = 10;
      now += 5_000;
      expect(
        controller.admit({
          operation_kind,
          project_id: "project-2",
          allow_starvation_override: true,
        }),
      ).toMatchObject({
        admitted: false,
        would_defer: true,
        reason: "io_pressure_emergency",
        starvation_override: false,
      });
      expect(
        controller.backgroundDeferralReason({
          allow_starvation_override: true,
        }),
      ).toBe("io_pressure_emergency");
    },
  );

  it("allows both maintenance kinds at sustained 3.5% without relaxing recovery or scavengers", () => {
    const controller = create("enforce", { recoverySnapshotIntervalMs: 0 });
    full = 10;
    controller.sample();
    full = 3.5;
    for (let i = 0; i < 12; i++) {
      now += 5 * 60_000;
      expect(controller.sample().pressure_state).toBe("recovery");
      for (const operation_kind of [
        "scheduled_snapshot",
        "scheduled_backup",
      ] as const) {
        expect(controller.admit({ operation_kind }).admitted).toBe(false);
        const ticket = controller.admit({
          operation_kind,
          allow_starvation_override: true,
        });
        expect(ticket).toMatchObject({
          admitted: true,
          starvation_override: true,
        });
        expect(
          controller.backgroundDeferralReason({
            allow_starvation_override: true,
          }),
        ).toBeUndefined();
        expect(
          controller.admit({ operation_kind, allow_starvation_override: true })
            .admitted,
        ).toBe(false);
        ticket.release();
        ticket.release();
      }
      expect(
        controller.admit({
          operation_kind: "orphan_cleanup",
          allow_starvation_override: true,
        }).admitted,
      ).toBe(false);
    }
  });

  it("rechecks emergency and lifecycle safety at mutation boundaries", () => {
    const controller = create();
    full = 6;
    controller.sample();
    controller.sample();
    const ticket = controller.admit({
      operation_kind: "scheduled_snapshot",
      allow_starvation_override: true,
    });
    expect(ticket.starvation_override).toBe(true);
    full = 10;
    expect(
      controller.backgroundDeferralReason({ allow_starvation_override: true }),
    ).toBe("io_pressure_emergency");
    full = 2.3;
    starting = 1;
    expect(
      controller.backgroundDeferralReason({ allow_starvation_override: true }),
    ).toBe("lifecycle_active");
    ticket.release();
  });

  it("does not overlap an existing scheduled operation or block interactive work", () => {
    const controller = create();
    const normal = controller.admit({ operation_kind: "scheduled_backup" });
    full = 6;
    controller.sample();
    controller.sample();
    expect(
      controller.admit({
        operation_kind: "scheduled_snapshot",
        allow_starvation_override: true,
      }).admitted,
    ).toBe(false);
    normal.release();
    const escape = controller.admit({
      operation_kind: "scheduled_snapshot",
      allow_starvation_override: true,
    });
    expect(escape.starvation_override).toBe(true);
    const interactive = controller.admit({
      operation_kind: "interactive_backup",
    });
    expect(interactive.admitted).toBe(true);
    interactive.release();
    escape.release();
  });

  it("runs overdue snapshots beside a backup override, one at a time", () => {
    const controller = create();
    full = 6;
    controller.sample();
    controller.sample();
    const backup = controller.admit({
      operation_kind: "scheduled_backup",
      allow_starvation_override: true,
    });
    expect(backup.starvation_override).toBe(true);
    // A snapshot faces the gates it would with nothing else in flight.
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }),
    ).toMatchObject({ admitted: false, reason: "io_pressure_contended" });
    const snapshot = controller.admit({
      operation_kind: "scheduled_snapshot",
      allow_starvation_override: true,
    });
    expect(snapshot).toMatchObject({
      admitted: true,
      starvation_override: true,
    });
    // Both are override admissions.
    expect(controller.getStatus().starvation_override_total).toBe(2);
    expect(
      controller.backgroundDeferralReason({ allow_starvation_override: true }),
    ).toBeUndefined();
    expect(
      controller.admit({
        operation_kind: "scheduled_snapshot",
        allow_starvation_override: true,
      }).admitted,
    ).toBe(false);
    // Everything else still waits for the override.
    for (const operation_kind of [
      "scheduled_backup",
      "orphan_cleanup",
    ] as const) {
      expect(
        controller.admit({ operation_kind, allow_starvation_override: true }),
      ).toMatchObject({
        admitted: false,
        reason: "maintenance_starvation_in_flight",
      });
    }
    snapshot.release();
    expect(
      controller.admit({
        operation_kind: "scheduled_snapshot",
        allow_starvation_override: true,
      }).admitted,
    ).toBe(true);
  });

  it("keeps a backup override from starting beside a snapshot override", () => {
    const controller = create();
    full = 6;
    controller.sample();
    controller.sample();
    const snapshot = controller.admit({
      operation_kind: "scheduled_snapshot",
      allow_starvation_override: true,
    });
    expect(snapshot.starvation_override).toBe(true);
    expect(
      controller.admit({
        operation_kind: "scheduled_backup",
        allow_starvation_override: true,
      }),
    ).toMatchObject({
      admitted: false,
      reason: "maintenance_starvation_in_flight",
    });
    snapshot.release();
    // A backup that outlives the snapshot beside it ends its own override only.
    const backup = controller.admit({
      operation_kind: "scheduled_backup",
      allow_starvation_override: true,
    });
    expect(backup.starvation_override).toBe(true);
    const beside = controller.admit({
      operation_kind: "scheduled_snapshot",
      allow_starvation_override: true,
    });
    expect(beside.admitted).toBe(true);
    beside.release();
    expect(
      controller.admit({
        operation_kind: "scheduled_backup",
        allow_starvation_override: true,
      }).reason,
    ).toBe("maintenance_starvation_in_flight");
    backup.release();
    expect(
      controller.admit({
        operation_kind: "scheduled_backup",
        allow_starvation_override: true,
      }).starvation_override,
    ).toBe(true);
  });

  it("fails background admission closed when pressure cannot be sampled", () => {
    const controller = createStorageAdmissionController({
      ...immediate,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        starting_projects: 0,
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
        error: "host I/O pressure is unavailable",
      }),
    });
    expect(
      controller.admit({
        operation_kind: "scheduled_snapshot",
        project_id: "project-1",
        allow_starvation_override: true,
      }),
    ).toMatchObject({
      admitted: false,
      would_defer: true,
      reason: "io_pressure_unavailable",
    });
  });
});

describe("a start preparing its volumes", () => {
  // Prod us-south-1, 2026-10-28: a start's volume preparation (quota, scratch
  // subvolume) takes the btrfs mutation lock several times before the
  // project's state says "starting". Background mutations were not deferred
  // then, slipped in between those steps, and a start waited 11 s behind a
  // maintenance snapshot.
  it("counts as lifecycle activity until it ends", () => {
    let now = 1_000_000;
    const controller = createStorageAdmissionController({
      contendedSamples: 1,
      minStateSampleMs: 0,
      escalationMs: 0,
      mode: "enforce",
      now: () => now,
      readInputs: () => ({
        sampled_at_ms: now,
        host_io_full_avg10: 0,
        project_pool_io_full_avg10: 0,
        // (as defaultReadInputs adds the starts still preparing)
        starting_projects: preparingStartCount(),
        stopping_projects: 0,
        btrfs_mutation_locks: 0,
        btrfs_mutation_waiters: 0,
      }),
    });
    expect(controller.backgroundDeferralReason()).toBeUndefined();
    const preparation = beginStartPreparation("project-1", "check_quota");
    expect(preparingStartCount()).toBe(1);
    expect(
      controller.admit({ operation_kind: "scheduled_snapshot" }),
    ).toMatchObject({ admitted: false, reason: "lifecycle_active" });
    expect(controller.backgroundDeferralReason()).toBe("lifecycle_active");
    // Ended when the state says "starting", and again in the start's
    // finally (also on failure): the second call does nothing.
    preparation.end();
    preparation.end();
    expect(preparingStartCount()).toBe(0);
    now += 60_000;
    expect(controller.backgroundDeferralReason()).toBeUndefined();
  });

  // Prod montreal-1, 2026-10-29: a first start hung in its scratch volume
  // step and never ended; counted as lifecycle activity, it held every
  // scheduled snapshot on the host off for 80 minutes, until a restart.
  it("counts only for a bounded time", () => {
    const started = 5_000_000;
    const hung = beginStartPreparation("project-1", "check_quota", started);
    hung.setPhase("check_quota.reconcile");
    const other = beginStartPreparation(
      "project-2",
      "check_quota",
      started + 9 * 60_000,
    );
    expect(preparingStartCount(started + 9 * 60_000)).toBe(2);
    expect(preparingStartCount(started + 10 * 60_000)).toBe(1);
    expect(preparingStartCount(started + 19 * 60_000)).toBe(0);
    // a clock stepped back keeps it counted
    expect(preparingStartCount(started - 60_000)).toBe(2);
    hung.end();
    other.end();
    expect(preparingStartCount(started + 60_000)).toBe(0);
  });
});

// Codex on #1503: the BEES gate checks every second, so it must see a start
// or stop that begins and ends between two admission samples.
test("lifecycleActiveNow counts live starts, stops and start preparations", () => {
  const counts = jest.mocked(countProjectsByStates);
  counts.mockReturnValueOnce({ starting: 0, stopping: 0 });
  expect(lifecycleActiveNow()).toBe(0);
  counts.mockReturnValueOnce({ starting: 1, stopping: 2 });
  expect(lifecycleActiveNow()).toBe(3);
  const preparation = beginStartPreparation("project-1", "check_quota");
  counts.mockReturnValueOnce({ starting: 0, stopping: 0 });
  expect(lifecycleActiveNow()).toBe(1);
  preparation.end();
});
