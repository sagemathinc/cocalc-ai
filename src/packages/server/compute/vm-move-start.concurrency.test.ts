/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stopped cloud /home VM's move (commitStoppedVmChange) and its start
// (requestScheduledVmState) serialize on the VM's scheduled-stop lock, and
// each commits only against the VM it was decided on: a move never lands
// under a starting server, and a start never runs a machine, location or
// rate it didn't check. Starts in one Nebius region also serialize their
// quota check with their commit (ComputeQuotaAdmission). This needs
// concurrent transactions, hence a real PostgreSQL; it skips itself when the
// server binaries are not installed.

import { randomUUID } from "node:crypto";
import {
  postgresBinDir,
  startRealPostgres,
  waitForLockWaiters,
  type RealPostgres,
} from "@cocalc/server/test/real-postgres";

const describeRealPostgres = postgresBinDir() ? describe : describe.skip;

describeRealPostgres("a stopped VM's move and start (real PostgreSQL)", () => {
  let pg: RealPostgres;
  let getPool: any;
  let stop: typeof import("./scheduled-stop");
  let quota: typeof import("./providers/nebius-quota-service");
  let bayId: string;

  beforeAll(async () => {
    pg = startRealPostgres("compute_vm_move_start_test");
    getPool = (await import("@cocalc/database/pool")).default;
    const { SCHEMA } = await import("@cocalc/util/db-schema");
    const { syncSchema } =
      await import("@cocalc/database/postgres/schema/sync");
    await syncSchema({
      compute_vms: SCHEMA.compute_vms,
      compute_resource_work: SCHEMA.compute_resource_work,
      compute_resource_events: SCHEMA.compute_resource_events,
    });
    stop = await import("./scheduled-stop");
    quota = await import("./providers/nebius-quota-service");
    bayId = (await import("@cocalc/server/bay-config")).getConfiguredBayId();
  }, 120_000);

  afterAll(async () => {
    try {
      await getPool?.().end();
    } finally {
      pg?.stop();
    }
  });

  async function insertVm(overrides: Record<string, any> = {}) {
    const row = {
      id: randomUUID(),
      owner_account_id: randomUUID(),
      owning_bay_id: bayId,
      name: `vm-${randomUUID().slice(0, 8)}`,
      provider: "nebius",
      region: "eu-north1",
      machine_type: "1gpu-16vcpu-200gb",
      cpu: 16,
      ram_gb: 200,
      gpu_count: 1,
      boot_disk_gb: 200,
      boot_disk_id: "cocalc-test-boot",
      provider_instance_id: "cocalc-test",
      instance_generation: 3,
      funding_mode: "account-prepaid",
      desired_pricing_model: "on_demand",
      on_demand_hourly_price: "2.000000",
      spot_hourly_price: "2.000000",
      state: "stopped",
      desired_state: "stopped",
      stop_generation: 1,
      metadata: { cloud_home: true, temporary_home: true },
      provider_spec: { platform: "gpu-h100-sxm" },
      ...overrides,
    };
    const keys = Object.keys(row);
    const { rows } = await getPool().query(
      `INSERT INTO compute_vms (${keys.join(",")}, updated_at)
       VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}, NOW())
       RETURNING *`,
      Object.values(row),
    );
    return rows[0];
  }

  const readVm = async (id: string) =>
    (await getPool().query("SELECT * FROM compute_vms WHERE id=$1", [id]))
      .rows[0];
  const workOf = async (id: string) =>
    (
      await getPool().query(
        "SELECT action FROM compute_resource_work WHERE resource_id=$1 ORDER BY queue_order",
        [id],
      )
    ).rows.map(({ action }) => action);

  const move = (vm: any) =>
    stop.commitStoppedVmChange({
      vm,
      updates: {
        region: "us-central1",
        zone: null,
        on_demand_hourly_price: "3.000000",
        metadata: {
          ...vm.metadata,
          old_location_cleanup: { provider: "nebius", region: "eu-north1" },
        },
      },
      work: {
        action: "cleanup_old_location",
        idempotency_key: `cleanup:${vm.id}`,
      },
    });
  const start = (vm: any, quota_admission?: any) =>
    stop.requestScheduledVmState({
      vm,
      desired_state: "running",
      actor_kind: "human",
      idempotency_key: randomUUID(),
      quota_admission,
    });

  it("a move prepared before a start committed is refused, and writes nothing", async () => {
    const read = await insertVm();
    // the move is being prepared (slow lookups) while the start commits
    await start(read);
    await expect(move(read)).rejects.toThrow(
      "the VM changed while the change was being prepared",
    );
    const after = await readVm(read.id);
    expect(after).toMatchObject({
      region: "eu-north1",
      desired_state: "running",
      state: "starting",
    });
    expect(after.metadata.old_location_cleanup).toBeUndefined();
    // only the start's reconcile: no cleanup of a location still in use
    expect(await workOf(read.id)).toEqual(["reconcile"]);
  });

  it("a start prepared before a move committed is refused (stale machine and rate)", async () => {
    const read = await insertVm();
    await move(read);
    await expect(start(read)).rejects.toThrow(
      "machine or location changed while the start was being prepared",
    );
    expect(await readVm(read.id)).toMatchObject({
      region: "us-central1",
      desired_state: "stopped",
      state: "stopped",
    });
    // the move and its cleanup committed together
    expect(await workOf(read.id)).toEqual(["cleanup_old_location"]);
    // a start read after the move commits against it
    await expect(start(await readVm(read.id))).resolves.toMatchObject({
      region: "us-central1",
      on_demand_hourly_price: "3.000000",
      desired_state: "running",
    });
  });

  it("racing on the VM's lock, exactly one of a move and a start commits", async () => {
    for (let i = 0; i < 2; i++) {
      const read = await insertVm();
      const blocker = await getPool().connect();
      let results: PromiseSettledResult<unknown>[];
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          stop.scheduledStopLockKey(read.id),
        ]);
        // both queued behind the lock, in either order
        const ops =
          i === 0 ? [move(read), start(read)] : [start(read), move(read)];
        await waitForLockWaiters((sql) => getPool().query(sql), 2);
        await blocker.query("COMMIT");
        results = await Promise.allSettled(ops);
      } finally {
        blocker.release();
      }
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const after = await readVm(read.id);
      // never both: moved and asked to run on the old reading
      expect(
        after.region === "us-central1" && after.desired_state === "running",
      ).toBe(false);
    }
  });

  it("a start supersedes queued stop work, and a stop decided before it no longer holds", async () => {
    const read = await insertVm({ state: "ready", desired_state: "stopped" });
    const expected = stop.stopWorkGenerations(read);
    await getPool().query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,not_before,created_at,updated_at)
       VALUES ($1,'vm',$2,'stop','cloud-home-save-retry:test',$3,'queued',0,NOW() + interval '10 minutes',NOW(),NOW())`,
      [randomUUID(), read.id, expected],
    );
    expect(await stop.lockedStopIntent(read.id, expected)).toMatchObject({
      id: read.id,
    });
    await start(read);
    const { rows } = await getPool().query(
      "SELECT action, state, error FROM compute_resource_work WHERE resource_id=$1 ORDER BY queue_order",
      [read.id],
    );
    expect(rows).toEqual([
      { action: "stop", state: "done", error: "superseded by a start" },
      { action: "reconcile", state: "queued", error: null },
    ]);
    // the captured stop no longer holds: running again, new stop generation
    expect(await stop.lockedStopIntent(read.id, expected)).toBeUndefined();
    // nor once stopped again (a newer stop generation)
    await stop.requestScheduledVmState({
      vm: await readVm(read.id),
      desired_state: "stopped",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    expect(await stop.lockedStopIntent(read.id, expected)).toBeUndefined();
    const again = await readVm(read.id);
    expect(
      await stop.lockedStopIntent(read.id, stop.stopWorkGenerations(again)),
    ).toMatchObject({ id: read.id });
  });

  it("a stop's intent check waits for a start committing on the VM's lock", async () => {
    const read = await insertVm({ state: "ready", desired_state: "stopped" });
    const expected = stop.stopWorkGenerations(read);
    const blocker = await getPool().connect();
    let check: Promise<unknown>;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        stop.scheduledStopLockKey(read.id),
      ]);
      check = stop.lockedStopIntent(read.id, expected);
      await waitForLockWaiters((sql) => getPool().query(sql), 1);
      // the start commits while the stop's check waits
      await blocker.query(
        "UPDATE compute_vms SET desired_state='running', stop_generation=stop_generation+1 WHERE id=$1",
        [read.id],
      );
      await blocker.query("COMMIT");
    } finally {
      blocker.release();
    }
    await expect(check!).resolves.toBeUndefined();
  });

  it("a move waits for a stop's pending boot disk cleanup", async () => {
    const read = await insertVm({
      metadata: {
        cloud_home: true,
        stop_cleanup_pending: { provider: "nebius", region: "eu-north1" },
      },
    });
    await expect(move(read)).rejects.toThrow(
      "still deleting its boot disk in eu-north1",
    );
    expect((await readVm(read.id)).region).toBe("eu-north1");
    expect(await workOf(read.id)).toEqual([]);
  });

  describe("Nebius quota admissions", () => {
    beforeEach(async () => {
      await getPool().query("DELETE FROM compute_vms");
    });

    it("counts every VM asked to run whose instance may not exist yet", async () => {
      for (const state of [
        "requested",
        "provisioning",
        "starting",
        "recovering",
        "stopping",
        "stopped",
        "ready",
        "failed",
      ]) {
        await insertVm({ region: "eu-west1", state, desired_state: "running" });
      }
      // not asked to run
      await insertVm({ region: "eu-west1", state: "stopped" });
      const pending = await quota.nebiusPendingQuotaMachines("eu-west1");
      expect(pending).toHaveLength(6);
    });

    it("two starts can't both take the region's last slot", async () => {
      const a = await insertVm({ region: "eu-west2" });
      const b = await insertVm({ region: "eu-west2" });
      // one slot: room only while no other VM is pending
      const admission = {
        lock_key: quota.nebiusQuotaLockKey("eu-west2"),
        check: async (vm: any) => {
          const pending = await quota.nebiusPendingQuotaMachines(
            vm.region,
            vm.id,
          );
          // the window a concurrent check would race through
          await new Promise((r) => setTimeout(r, 200));
          if (pending.length) throw new Error("no room in eu-west2");
        },
      };
      const results = await Promise.allSettled([
        start(a, admission),
        start(b, admission),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected") as
        | PromiseRejectedResult
        | undefined;
      expect(`${rejected?.reason}`).toMatch("no room in eu-west2");
      const running = (
        await getPool().query(
          "SELECT id FROM compute_vms WHERE region='eu-west2' AND desired_state='running'",
        )
      ).rows;
      expect(running).toHaveLength(1);
    });
  });
});
