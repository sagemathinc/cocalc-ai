/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Admins' dry runs of a cloud /home HEAD repair, on real PostgreSQL with
// the real tables (util/db-schema): what may be planned, the queued work,
// the worker's run (with a fake sb-cloud), and that applying is refused.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Client, Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

const database = managedPostgresTestDatabase("cloud_home_repair_plan_test");
const describePostgres = database ? describe : describe.skip;
const schema = `repair_plan_${randomUUID().replaceAll("-", "")}`;
const options = `-c search_path=${schema} -c statement_timeout=15000`;
let pool: Pool;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
  getClient: () => new Client({ database, options }),
}));
jest.mock("@cocalc/database/settings/secret-settings", () =>
  require("@cocalc/database/settings/secret-settings-test-mock").secretSettingsMock(
    Buffer.alloc(32, 7),
  ),
);
jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
    silly: () => {},
  });
  return { __esModule: true, default: logger, getLogger: logger };
});
jest.mock("./hub-run", () => {
  const actual = jest.requireActual("./hub-run");
  const { mkdtempSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  return {
    ...actual,
    makeHubRunDir: async () => mkdtempSync(join(tmpdir(), "repair-plan-")),
  };
});

import { SCHEMA } from "@cocalc/util/schema";
import { syncSchema } from "@cocalc/database/postgres/schema";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  markCurrentComputeWorkLeaseLost,
  runWithComputeWorkLease,
} from "../work-lease";
import {
  ensureCloudVolume,
  recordCloudVolumeInitialized,
  recordCloudVolumeRepairRequired,
} from "./volumes";
import {
  REPAIR_APPLY_ACTION,
  REPAIR_PLAN_ACTION,
  getCloudVolumeRepairPlan,
  requestCloudVolumeRepairPlan,
  runCloudVolumeRepairPlan,
  runCloudVolumeRepairWork,
} from "./repair-plan";

const TABLES = [
  "accounts",
  "compute_cloud_volumes",
  "compute_vms",
  "compute_resource_work",
  "compute_resource_events",
  "compute_cloud_volume_repair_plans",
];
const A = "a".repeat(64);
const ADMIN = randomUUID();

describePostgres("admins' dry runs of a cloud /home HEAD repair", () => {
  beforeAll(async () => {
    const admin = new Pool({ database });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await admin.end();
    }
    pool = new Pool({ database, max: 4, options });
    await syncSchema(
      Object.fromEntries(TABLES.map((name) => [name, SCHEMA[name]])) as any,
    );
  }, 60_000);

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  /** a ready home volume of a VM, held for a repair */
  async function volume() {
    const vm_id = randomUUID();
    await pool.query(
      `INSERT INTO compute_vms(id, owner_account_id, owning_bay_id, state, desired_state,
         metadata, instance_generation, created_at, updated_at)
       VALUES ($1, $2, $3, 'ready', 'running', '{"cloud_home": true}', 3, NOW(), NOW())`,
      [vm_id, randomUUID(), getConfiguredBayId()],
    );
    const v = await ensureCloudVolume({
      vm_id,
      owner_account_id: randomUUID(),
      owning_bay_id: getConfiguredBayId(),
      role: "home",
      placement: async () => ({ bucket: "test-bucket", region: "enam" }),
      instance: `${vm_id}:g3`,
    });
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRepairRequired(v.id, "HEAD needs repair", {
      push: false,
    });
    return v;
  }

  const A_TIME = 1766000000;
  const GOOD = {
    verify: "full",
    index_source: "list",
    head_found: { state: "missing" },
    head_validator: "absent",
    rejected: [],
    chosen: { snapshot: A, time: A_TIME, verified: true },
    would_set: { snapshot: A, generation: 5 },
    applied: false,
  };

  const fakeDeps = (
    summary: unknown = GOOD,
    {
      exit_code = 0,
      duringMint,
      duringRun,
      admin = true,
    }: {
      exit_code?: number;
      duringMint?: () => Promise<unknown>;
      duringRun?: () => Promise<unknown>;
      admin?: boolean;
    } = {},
  ) => {
    const calls: any[] = [];
    const deps = {
      config: async () =>
        ({
          r2: { account_id: "acct", parent_access_key_id: "parent" },
        }) as any,
      binary: async () => ({ path: "/bin/sb-cloud", sha256: "x" }),
      runner: jest.fn(async (opts: any) => {
        calls.push(opts);
        // (the secret files exist while it runs)
        expect(existsSync(opts.env.SBCLOUD_CREDS)).toBe(true);
        expect(existsSync(opts.env.SBCLOUD_PASSWORD_FILE)).toBe(true);
        await duringRun?.();
        return { exit_code, stdout: JSON.stringify(summary) };
      }),
      mint: jest.fn(async () => {
        await duringMint?.();
        return {
          access_key_id: "k",
          secret_access_key: "s",
          session_token: "t",
          expires: new Date(Date.now() + 3600_000),
        };
      }) as any,
      retire: jest.fn(async () => undefined) as any,
      isAdmin: jest.fn(async () => admin),
      leaseCheckMs: 50,
    };
    return { deps, calls };
  };

  const request = (v: { id: string }) =>
    requestCloudVolumeRepairPlan({
      actor_account_id: ADMIN,
      volume_id: v.id,
      edge_bay_id: "bay-edge",
    });
  const plan = (plan_id: string) => getCloudVolumeRepairPlan(plan_id);
  /** a work lease held by this attempt (w1, attempt 1) */
  async function leaseFor(vm_id: string) {
    const lease = { id: randomUUID(), worker_id: "w1", attempt: 1 };
    await pool.query(
      `INSERT INTO compute_resource_work(id, resource_id, action, idempotency_key,
         state, locked_by, locked_at, attempt, created_at, updated_at)
       VALUES ($1, $2, 'lease', $3, 'in_progress', 'w1', NOW(), 1, NOW(), NOW())`,
      [lease.id, vm_id, `lease-${lease.id}`],
    );
    return lease;
  }
  const reclaim = (lease: { id: string }) =>
    pool.query(
      "UPDATE compute_resource_work SET locked_by='w2', attempt=2 WHERE id=$1",
      [lease.id],
    );

  test("a plan and its work are queued together, then run as a read-only, fully verified dry run", async () => {
    const v = await volume();
    const plan_id = await request(v);
    const { rows: work } = await pool.query(
      "SELECT resource_id, action, payload FROM compute_resource_work WHERE idempotency_key=$1",
      [`cloud-home-repair-plan:${plan_id}`],
    );
    expect(work).toEqual([
      {
        resource_id: v.vm_id,
        action: REPAIR_PLAN_ACTION,
        payload: { plan_id },
      },
    ]);
    expect(await plan(plan_id)).toMatchObject({
      state: "queued",
      revision: "1",
      apply: "unavailable",
    });
    const { deps, calls } = fakeDeps();
    await runCloudVolumeRepairPlan(plan_id, v.vm_id!, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual([
      "repair-head",
      "--verify",
      "full",
      "--json",
    ]);
    expect(calls[0].env.SBCLOUD_NAME).toBe(v.id);
    expect(deps.mint).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: "object-read-only",
        reason: "repair-plan",
      }),
    );
    expect(deps.retire).toHaveBeenCalledTimes(1);
    expect(existsSync(calls[0].env.SBCLOUD_CREDS)).toBe(false);
    const done = await plan(plan_id);
    expect(done).toMatchObject({
      state: "done",
      outcome: "ok",
      verify: "full",
      chosen: { snapshot_id: A },
      would_set: { snapshot_id: A, generation: 5 },
    });
    // the head validator stays on the server
    expect(done).not.toHaveProperty("head_validator");
    const { rows: stored } = await pool.query(
      "SELECT head_validator FROM compute_cloud_volume_repair_plans WHERE id=$1",
      [plan_id],
    );
    expect(stored).toEqual([{ head_validator: "absent" }]);
    // a replay of the work does nothing
    await runCloudVolumeRepairPlan(plan_id, v.vm_id!, deps);
    expect(calls).toHaveLength(1);
    const { rows: events } = await pool.query(
      "SELECT action, actor_account_id, owner_account_id, details FROM compute_resource_events WHERE resource_id=$1 AND action LIKE 'cloud_home_repair%' ORDER BY created_at",
      [v.id],
    );
    expect(events.map((e) => e.action)).toEqual([
      "cloud_home_repair_plan_requested",
      "cloud_home_repair_plan_done",
    ]);
    expect(events[0].actor_account_id).toBe(ADMIN);
    expect(events[0].owner_account_id).toBe(v.owner_account_id);
    expect(events[0].details).toMatchObject({
      plan_id,
      repair_revision: "1",
      repair_episode_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      edge_bay_id: "bay-edge",
    });
    expect(events[1].details).toMatchObject({
      plan_id,
      outcome: "ok",
      chosen: A,
      chosen_time: new Date(A_TIME * 1000).toISOString(),
    });
  });

  test("a dry run not verified against the saved copy's own index list: unverified, and nothing an apply could use is stored", async () => {
    const v = await volume();
    const plan_id = await request(v);
    const { index_source: _list, ...unfiltered } = GOOD;
    const { deps } = fakeDeps(unfiltered);
    await runCloudVolumeRepairPlan(plan_id, v.vm_id!, deps);
    const done = await plan(plan_id);
    expect(done).toMatchObject({
      state: "done",
      outcome: "unverified",
      chosen: { snapshot_id: A },
    });
    expect(done.would_set ?? null).toBeNull();
    const { rows: stored } = await pool.query(
      "SELECT head_validator, would_set FROM compute_cloud_volume_repair_plans WHERE id=$1",
      [plan_id],
    );
    expect(stored).toEqual([{ head_validator: null, would_set: null }]);
  });

  test("refused: not held, being deleted, a retention run, another bay's, detached, another plan in progress", async () => {
    const v = await volume();
    await request(v);
    await expect(request(v)).rejects.toThrow(/still in progress/);
    const unheld = await volume();
    await pool.query(
      "UPDATE compute_cloud_volumes SET repair_required_at=NULL, repair_episode_id=NULL WHERE id=$1",
      [unheld.id],
    );
    const deleting = await volume();
    await pool.query(
      "UPDATE compute_cloud_volumes SET delete_requested_at=NOW() WHERE id=$1",
      [deleting.id],
    );
    const held = await volume();
    await pool.query(
      "UPDATE compute_cloud_volumes SET retention_running_until=NOW() + interval '5 minutes' WHERE id=$1",
      [held.id],
    );
    const other = await volume();
    await pool.query(
      "UPDATE compute_cloud_volumes SET owning_bay_id='bay-elsewhere' WHERE id=$1",
      [other.id],
    );
    const detached = await volume();
    await pool.query(
      "UPDATE compute_cloud_volumes SET vm_id=NULL WHERE id=$1",
      [detached.id],
    );
    for (const x of [unheld, deleting, held, other, detached]) {
      await expect(request(x)).rejects.toMatchObject({ code: "refused" });
      const { rows } = await pool.query(
        "SELECT 1 FROM compute_cloud_volume_repair_plans WHERE volume_id=$1",
        [x.id],
      );
      expect(rows).toEqual([]);
    }
    await expect(request({ id: randomUUID() })).rejects.toMatchObject({
      code: "refused",
    });
  });

  test("a plan is never left without its work: a failed work insert leaves no plan", async () => {
    const v = await volume();
    await pool.query(
      `ALTER TABLE compute_resource_work ADD CONSTRAINT no_repair_work
         CHECK (action <> '${REPAIR_PLAN_ACTION}') NOT VALID`,
    );
    try {
      await expect(request(v)).rejects.toThrow();
    } finally {
      await pool.query(
        "ALTER TABLE compute_resource_work DROP CONSTRAINT no_repair_work",
      );
    }
    const { rows } = await pool.query(
      "SELECT 1 FROM compute_cloud_volume_repair_plans WHERE volume_id=$1",
      [v.id],
    );
    expect(rows).toEqual([]);
    // and a new request then works
    await request(v);
  });

  test("stale work never runs sb-cloud: re-marked, a new hold, a new VM instance, detached, deleted, moved, or work for another VM", async () => {
    const changes: Array<(v: any) => Promise<unknown>> = [
      (v) =>
        recordCloudVolumeRepairRequired(v.id, "HEAD needs repair", {
          push: false,
        }),
      (v) =>
        pool.query(
          "UPDATE compute_cloud_volumes SET repair_episode_id=gen_random_uuid() WHERE id=$1",
          [v.id],
        ),
      (v) =>
        pool.query(
          "UPDATE compute_vms SET instance_generation=instance_generation+1 WHERE id=$1",
          [v.vm_id],
        ),
      (v) =>
        pool.query("UPDATE compute_cloud_volumes SET vm_id=NULL WHERE id=$1", [
          v.id,
        ]),
      (v) =>
        pool.query(
          "UPDATE compute_cloud_volumes SET state='deleting' WHERE id=$1",
          [v.id],
        ),
      (v) =>
        pool.query("UPDATE compute_vms SET deleted_at=NOW() WHERE id=$1", [
          v.vm_id,
        ]),
      (v) =>
        pool.query(
          "UPDATE compute_cloud_volumes SET owning_bay_id='bay-elsewhere' WHERE id=$1",
          [v.id],
        ),
    ];
    for (const change of changes) {
      const v = await volume();
      const plan_id = await request(v);
      await change(v);
      const { deps, calls } = fakeDeps();
      await runCloudVolumeRepairPlan(plan_id, v.vm_id!, deps);
      expect(calls).toHaveLength(0);
      expect(deps.mint).not.toHaveBeenCalled();
      expect(await plan(plan_id)).toMatchObject({
        state: "done",
        outcome: "refused",
      });
    }
    const v = await volume();
    const plan_id = await request(v);
    const { deps, calls } = fakeDeps();
    await runCloudVolumeRepairPlan(plan_id, randomUUID(), deps);
    expect(calls).toHaveLength(0);
    expect(await plan(plan_id)).toMatchObject({ outcome: "refused" });
  });

  test("the admin who asked must still be one when it runs: no credential, no run", async () => {
    const v = await volume();
    const plan_id = await request(v);
    const { deps, calls } = fakeDeps(GOOD, { admin: false });
    await runCloudVolumeRepairPlan(plan_id, v.vm_id!, deps);
    expect(deps.mint).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "refused",
      error: expect.stringMatching(/no longer a site admin/),
    });
  });

  test("checked again right before the run: a re-mark or a reclaim during the credential mint never launches sb-cloud", async () => {
    // re-marked during the mint
    let v = await volume();
    let plan_id = await request(v);
    let lease = await leaseFor(v.vm_id!);
    let fake = fakeDeps(GOOD, {
      duringMint: () =>
        recordCloudVolumeRepairRequired(v.id, "again", { push: false }),
    });
    await runWithComputeWorkLease(lease, () =>
      runCloudVolumeRepairPlan(plan_id, v.vm_id!, fake.deps),
    );
    expect(fake.calls).toHaveLength(0);
    expect(await plan(plan_id)).toMatchObject({ outcome: "refused" });
    // reclaimed during the mint: no run, and nothing committed by the
    // replaced attempt (its successor settles the plan)
    v = await volume();
    plan_id = await request(v);
    lease = await leaseFor(v.vm_id!);
    fake = fakeDeps(GOOD, { duringMint: () => reclaim(lease) });
    await runWithComputeWorkLease(lease, () =>
      runCloudVolumeRepairPlan(plan_id, v.vm_id!, fake.deps),
    );
    expect(fake.calls).toHaveLength(0);
    expect(await plan(plan_id)).toMatchObject({ state: "running" });
    const successor = { ...lease, worker_id: "w2", attempt: 2 };
    const next = fakeDeps();
    await runWithComputeWorkLease(successor, () =>
      runCloudVolumeRepairPlan(plan_id, v.vm_id!, next.deps),
    );
    expect(next.calls).toHaveLength(0);
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "error",
      error: expect.stringMatching(/interrupted/),
    });
  });

  test("no stale success: a re-mark during the run, or a reclaim, and its result isn't recorded as a plan", async () => {
    let v = await volume();
    let plan_id = await request(v);
    let fake = fakeDeps(GOOD, {
      duringRun: () =>
        recordCloudVolumeRepairRequired(v.id, "again", { push: false }),
    });
    await runCloudVolumeRepairPlan(plan_id, v.vm_id!, fake.deps);
    expect(fake.calls).toHaveLength(1);
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "refused",
    });
    // reclaimed while it runs: killed (the signal), nothing recorded
    v = await volume();
    plan_id = await request(v);
    const lease = await leaseFor(v.vm_id!);
    let aborted = false;
    fake = fakeDeps(GOOD, {
      duringRun: async () => {
        await reclaim(lease);
        const signal: AbortSignal = fake.calls[0].signal;
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve());
        });
        aborted = true;
      },
    });
    await runWithComputeWorkLease(lease, () =>
      runCloudVolumeRepairPlan(plan_id, v.vm_id!, fake.deps),
    );
    expect(aborted).toBe(true);
    expect(await plan(plan_id)).toMatchObject({ state: "running" });
  });

  test("a plan left running by a crashed attempt is settled by the next one, never run twice", async () => {
    const v = await volume();
    const plan_id = await request(v);
    await pool.query(
      "UPDATE compute_cloud_volume_repair_plans SET state='running', started_at=NOW() - interval '11 minutes' WHERE id=$1",
      [plan_id],
    );
    const { deps, calls } = fakeDeps();
    await runCloudVolumeRepairPlan(plan_id, v.vm_id!, deps);
    expect(calls).toHaveLength(0);
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "error",
    });
    // and the volume can be planned again (once its work is done)
    await pool.query(
      "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
      [v.vm_id],
    );
    await request(v);
  });

  test("a reclaimed attempt can't start a plan", async () => {
    const v = await volume();
    const plan_id = await request(v);
    const lease = await leaseFor(v.vm_id!);
    await reclaim(lease);
    const { deps, calls } = fakeDeps();
    await runWithComputeWorkLease(lease, () =>
      runCloudVolumeRepairPlan(plan_id, v.vm_id!, deps),
    );
    expect(calls).toHaveLength(0);
    expect(await plan(plan_id)).toMatchObject({ state: "queued" });
  });

  test("repair work never throws, and never touches the VM: a plan whose result can't be recorded", async () => {
    const v = await volume();
    const plan_id = await request(v);
    await pool.query(
      `ALTER TABLE compute_cloud_volume_repair_plans ADD CONSTRAINT no_done
         CHECK (state <> 'done') NOT VALID`,
    );
    const { deps } = fakeDeps();
    try {
      await expect(
        runCloudVolumeRepairWork(
          {
            resource_id: v.vm_id!,
            action: REPAIR_PLAN_ACTION,
            payload: { plan_id },
          },
          deps,
        ),
      ).resolves.toBeUndefined();
    } finally {
      await pool.query(
        "ALTER TABLE compute_cloud_volume_repair_plans DROP CONSTRAINT no_done",
      );
    }
    const { rows } = await pool.query(
      "SELECT state, error FROM compute_vms WHERE id=$1",
      [v.vm_id],
    );
    expect(rows).toEqual([{ state: "ready", error: null }]);
    // the plan couldn't be recorded: it is left running while its work is
    // live, and refused as in progress (to its admin, with its id)
    expect(await plan(plan_id)).toMatchObject({ state: "running" });
    await expect(request(v)).rejects.toThrow(
      new RegExp(`your plan ${plan_id} for this volume is still in progress`),
    );
    // its work ends (the worker marks it done): the next request settles it
    // as interrupted, audited, and plans again
    await pool.query(
      "UPDATE compute_resource_work SET state='done' WHERE idempotency_key=$1",
      [`cloud-home-repair-plan:${plan_id}`],
    );
    const next = await request(v);
    expect(next).not.toBe(plan_id);
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "error",
      error: expect.stringMatching(/interrupted/),
    });
    const { rows: audits } = await pool.query(
      "SELECT actor_account_id, details FROM compute_resource_events WHERE resource_id=$1 AND action='cloud_home_repair_plan_done'",
      [v.id],
    );
    expect(audits).toEqual([
      {
        actor_account_id: ADMIN,
        details: expect.objectContaining({
          plan_id,
          outcome: "error",
          interrupted: true,
        }),
      },
    ]);
  });

  test("a plan whose work is gone (never queued, or deleted) is settled by the next request", async () => {
    const v = await volume();
    const plan_id = await request(v);
    await pool.query(
      "DELETE FROM compute_resource_work WHERE idempotency_key=$1",
      [`cloud-home-repair-plan:${plan_id}`],
    );
    await request(v);
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "error",
    });
  });

  test("another admin's live plan: in progress, without its id", async () => {
    const v = await volume();
    await request(v);
    await expect(
      requestCloudVolumeRepairPlan({
        actor_account_id: randomUUID(),
        volume_id: v.id,
      }),
    ).rejects.toThrow(
      /^refused: a plan for this volume is already in progress$/,
    );
  });

  test("through the worker's real dispatch: repair work runs before the VM checks, and its failures never mark the VM failed", async () => {
    const { handleComputeWork } = await import("../worker");
    // (a VM the worker would skip: not a full managed VM)
    const v = await volume();
    const plan_id = await request(v);
    await pool.query(
      `ALTER TABLE compute_cloud_volume_repair_plans ADD CONSTRAINT no_done
         CHECK (state <> 'done') NOT VALID`,
    );
    try {
      await expect(
        handleComputeWork({
          id: randomUUID(),
          resource_kind: "vm",
          resource_id: v.vm_id!,
          action: REPAIR_PLAN_ACTION,
          payload: { plan_id },
          attempt: 1,
        } as any),
      ).resolves.toBeUndefined();
    } finally {
      await pool.query(
        "ALTER TABLE compute_cloud_volume_repair_plans DROP CONSTRAINT no_done",
      );
    }
    const { rows } = await pool.query(
      "SELECT state, error FROM compute_vms WHERE id=$1",
      [v.vm_id],
    );
    expect(rows).toEqual([{ state: "ready", error: null }]);
    // the dispatch reached the plan (it isn't skipped as the VM would be):
    // with the default dependencies it ran and settled it (no cloud /home
    // configuration here)
    await handleComputeWork({
      id: randomUUID(),
      resource_kind: "vm",
      resource_id: v.vm_id!,
      action: REPAIR_PLAN_ACTION,
      payload: { plan_id },
      attempt: 1,
    } as any);
    expect(await plan(plan_id)).toMatchObject({ state: "done" });
  });

  /** claim the plan's queued work as worker w1, attempt 1 */
  async function claim(plan_id: string) {
    const { rows } = await pool.query(
      `UPDATE compute_resource_work
          SET state='in_progress', locked_by='w1', locked_at=NOW(), attempt=1
        WHERE idempotency_key=$1
        RETURNING id, resource_kind, resource_id, action, idempotency_key,
                  payload, attempt`,
      [`cloud-home-repair-plan:${plan_id}`],
    );
    return rows[0];
  }

  test("the whole worker: a failure to record the work as done never marks the VM failed, and the plan isn't run again", async () => {
    const { processComputeWorkWithLease } = await import("../worker");
    const v = await volume();
    const plan_id = await request(v);
    const row = await claim(plan_id);
    await pool.query(
      `ALTER TABLE compute_resource_work ADD CONSTRAINT no_done
         CHECK (state <> 'done') NOT VALID`,
    );
    try {
      await runWithComputeWorkLease(
        { id: row.id, worker_id: "w1", attempt: 1 },
        () => processComputeWorkWithLease(row, "w1"),
      );
    } finally {
      await pool.query(
        "ALTER TABLE compute_resource_work DROP CONSTRAINT no_done",
      );
    }
    const { rows: vm } = await pool.query(
      "SELECT state, error FROM compute_vms WHERE id=$1",
      [v.vm_id],
    );
    expect(vm).toEqual([{ state: "ready", error: null }]);
    const { rows: vmEvents } = await pool.query(
      "SELECT 1 FROM compute_resource_events WHERE resource_id=$1 AND status='failure'",
      [v.vm_id],
    );
    expect(vmEvents).toEqual([]);
    // the queue ended it as failed; the plan is settled and stays so
    const { rows: work } = await pool.query(
      "SELECT state FROM compute_resource_work WHERE id=$1",
      [row.id],
    );
    expect(work).toEqual([{ state: "failed" }]);
    const settled = await plan(plan_id);
    expect(settled).toMatchObject({ state: "done" });
    const { deps, calls } = fakeDeps();
    await runCloudVolumeRepairPlan(plan_id, v.vm_id!, deps);
    expect(calls).toHaveLength(0);
    expect(await plan(plan_id)).toEqual(settled);
  });

  test("a lease lost in memory (a failed heartbeat) during the mint: no launch, and the plan is settled later as interrupted", async () => {
    const v = await volume();
    const plan_id = await request(v);
    const row = await claim(plan_id);
    const fake = fakeDeps(GOOD, {
      duringMint: async () => markCurrentComputeWorkLeaseLost(),
    });
    await runWithComputeWorkLease(
      { id: row.id, worker_id: "w1", attempt: 1 },
      () => runCloudVolumeRepairPlan(plan_id, v.vm_id!, fake.deps),
    );
    expect(fake.calls).toHaveLength(0);
    expect(await plan(plan_id)).toMatchObject({ state: "running" });
    // its work ends (here, as the worker would); the next request settles
    await pool.query(
      "UPDATE compute_resource_work SET state='done' WHERE id=$1",
      [row.id],
    );
    await request(v);
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "error",
      error: expect.stringMatching(/interrupted/),
    });
  });

  test("no stale success: a revision bump committed while the record waits for the volume's row is refused, never ok", async () => {
    const v = await volume();
    const plan_id = await request(v);
    const other = await pool.connect();
    let committed = false;
    const fake = fakeDeps(GOOD, {
      duringRun: async () => {
        // a second connection changes the volume and holds its row
        await other.query("BEGIN");
        await other.query(
          "UPDATE compute_cloud_volumes SET repair_revision=repair_revision+1 WHERE id=$1",
          [v.id],
        );
        setTimeout(() => {
          committed = true;
          other.query("COMMIT").catch(() => {});
        }, 500);
      },
    });
    try {
      // (the post-run check sees the old revision, the change not being
      //  committed; the record then waits for the row, and sees the change)
      await runCloudVolumeRepairPlan(plan_id, v.vm_id!, fake.deps);
    } finally {
      other.release();
    }
    expect(committed).toBe(true);
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "refused",
      error: expect.stringMatching(/changed/),
    });
    const { rows } = await pool.query(
      "SELECT chosen, would_set FROM compute_cloud_volume_repair_plans WHERE id=$1",
      [plan_id],
    );
    expect(rows).toEqual([{ chosen: null, would_set: null }]);
  });

  test("no stale success: a VM deleted or moved, committed while the record waits for the VM's row, is refused", async () => {
    for (const change of [
      "UPDATE compute_vms SET deleted_at=NOW() WHERE id=$1",
      "UPDATE compute_vms SET owning_bay_id='bay-elsewhere' WHERE id=$1",
    ]) {
      const v = await volume();
      const plan_id = await request(v);
      const other = await pool.connect();
      const fake = fakeDeps(GOOD, {
        duringRun: async () => {
          await other.query("BEGIN");
          await other.query(change, [v.vm_id]);
          setTimeout(() => other.query("COMMIT").catch(() => {}), 500);
        },
      });
      try {
        await runCloudVolumeRepairPlan(plan_id, v.vm_id!, fake.deps);
      } finally {
        other.release();
      }
      expect(await plan(plan_id)).toMatchObject({
        state: "done",
        outcome: "refused",
        error: expect.stringMatching(/changed/),
      });
    }
  });

  test("a result recorded first holds the volume's row: a concurrent change waits until it commits", async () => {
    const v = await volume();
    const plan_id = await request(v);
    let changed: Promise<unknown> | undefined;
    let changeDone = false;
    const connect = pool.connect.bind(pool);
    // (right after the record's row locks are taken, a change starts)
    const spy = jest.spyOn(pool, "connect").mockImplementation(((
      ...args: any[]
    ) => {
      if (args.length) return (connect as any)(...args);
      return (async () => {
        const client: any = await connect();
        const query = client.query.bind(client);
        client.query = async (...q: any[]) => {
          const result = await query(...q);
          if (`${q[0]}`.includes("FOR SHARE OF v, vm") && !changed) {
            changed = pool
              .query(
                "UPDATE compute_cloud_volumes SET repair_revision=repair_revision+1 WHERE id=$1",
                [v.id],
              )
              .then(() => (changeDone = true));
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(changeDone).toBe(false);
          }
          return result;
        };
        return client;
      })();
    }) as any);
    try {
      await runCloudVolumeRepairPlan(plan_id, v.vm_id!, fakeDeps().deps);
    } finally {
      spy.mockRestore();
    }
    await changed;
    expect(changeDone).toBe(true);
    expect(await plan(plan_id)).toMatchObject({ state: "done", outcome: "ok" });
  });

  test("a plan settled by the work's failure handler has its lasting audit row", async () => {
    const v = await volume();
    const plan_id = await request(v);
    // (the normal record of an ok result fails; the handler's error record
    //  succeeds)
    await pool.query(
      `ALTER TABLE compute_cloud_volume_repair_plans ADD CONSTRAINT no_ok
         CHECK (outcome IS DISTINCT FROM 'ok') NOT VALID`,
    );
    try {
      await runCloudVolumeRepairWork(
        {
          resource_id: v.vm_id!,
          action: REPAIR_PLAN_ACTION,
          payload: { plan_id },
        },
        fakeDeps().deps,
      );
    } finally {
      await pool.query(
        "ALTER TABLE compute_cloud_volume_repair_plans DROP CONSTRAINT no_ok",
      );
    }
    expect(await plan(plan_id)).toMatchObject({
      state: "done",
      outcome: "error",
    });
    const { rows } = await pool.query(
      "SELECT status, actor_account_id, details FROM compute_resource_events WHERE resource_id=$1 AND action='cloud_home_repair_plan_done'",
      [v.id],
    );
    expect(rows).toEqual([
      {
        status: "failure",
        // (the admin who asked)
        actor_account_id: ADMIN,
        details: expect.objectContaining({ plan_id, outcome: "error" }),
      },
    ]);
  });

  test("work asking to apply a plan is refused and recorded, never run", async () => {
    const v = await volume();
    await runCloudVolumeRepairWork({
      resource_id: v.vm_id!,
      action: REPAIR_APPLY_ACTION,
      payload: { volume_id: v.id, plan_id: randomUUID() },
    });
    const { rows } = await pool.query(
      "SELECT action, status, details FROM compute_resource_events WHERE resource_id=$1 AND action='cloud_home_repair_apply_refused'",
      [v.id],
    );
    expect(rows).toEqual([
      {
        action: "cloud_home_repair_apply_refused",
        status: "failure",
        details: { outcome: "apply-unavailable", vm_id: v.vm_id },
      },
    ]);
  });
});
