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
import { runWithComputeWorkLease } from "../work-lease";
import {
  ensureCloudVolume,
  recordCloudVolumeInitialized,
  recordCloudVolumeRepairRequired,
} from "./volumes";
import {
  REPAIR_PLAN_ACTION,
  getCloudVolumeRepairPlan,
  refuseCloudVolumeRepairApplyWork,
  requestCloudVolumeRepairPlan,
  runCloudVolumeRepairPlan,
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

  const fakeDeps = (summary: unknown, exit_code = 0) => {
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
        return { exit_code, stdout: JSON.stringify(summary) };
      }),
      mint: jest.fn(async () => ({
        access_key_id: "k",
        secret_access_key: "s",
        session_token: "t",
        expires: new Date(Date.now() + 3600_000),
      })) as any,
      retire: jest.fn(async () => undefined) as any,
    };
    return { deps, calls };
  };

  test("a plan is queued as compute work on the volume's VM, then run as a read-only dry run", async () => {
    const v = await volume();
    const plan_id = await requestCloudVolumeRepairPlan({
      actor_account_id: ADMIN,
      volume_id: v.id,
    });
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
    expect(await getCloudVolumeRepairPlan(plan_id)).toMatchObject({
      state: "queued",
      revision: "1",
      apply: "unavailable",
    });

    const { deps, calls } = fakeDeps({
      head_found: { state: "missing" },
      head_validator: "absent",
      chosen: { snapshot: A, time: 1766000000 },
      would_set: { snapshot: A, generation: 5 },
      applied: false,
    });
    await runCloudVolumeRepairPlan(plan_id, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(["repair-head", v.id, "--json"]);
    expect(deps.mint).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: "object-read-only",
        reason: "repair-plan",
      }),
    );
    expect(deps.retire).toHaveBeenCalledTimes(1);
    // (the secret files are gone)
    expect(existsSync(calls[0].env.SBCLOUD_CREDS)).toBe(false);
    const plan = await getCloudVolumeRepairPlan(plan_id);
    expect(plan).toMatchObject({
      state: "done",
      outcome: "ok",
      head_validator: "absent",
      chosen: { snapshot_id: A },
      would_set: { snapshot_id: A, generation: 5 },
      apply: "unavailable",
    });
    expect(plan!.expires).toBeInstanceOf(Date);
    // the run happens once: a replay of the work does nothing
    await runCloudVolumeRepairPlan(plan_id, deps);
    expect(calls).toHaveLength(1);
    // audited: requested and done, ids and classes only
    const { rows: events } = await pool.query(
      "SELECT action, actor_account_id, details FROM compute_resource_events WHERE resource_id=$1 AND action LIKE 'cloud_home_repair%' ORDER BY created_at",
      [v.id],
    );
    expect(events.map((e) => e.action)).toEqual([
      "cloud_home_repair_plan_requested",
      "cloud_home_repair_plan_done",
    ]);
    expect(events[0].actor_account_id).toBe(ADMIN);
    expect(events[1].details).toMatchObject({ plan_id, outcome: "ok" });
  });

  test("refused: another plan in progress, a retention run, another bay's volume, a volume without a VM", async () => {
    const v = await volume();
    await requestCloudVolumeRepairPlan({
      actor_account_id: ADMIN,
      volume_id: v.id,
    });
    await expect(
      requestCloudVolumeRepairPlan({
        actor_account_id: ADMIN,
        volume_id: v.id,
      }),
    ).rejects.toThrow(/already in progress/);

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
    for (const id of [held.id, other.id, detached.id, randomUUID()]) {
      await expect(
        requestCloudVolumeRepairPlan({
          actor_account_id: ADMIN,
          volume_id: id,
        }),
      ).rejects.toMatchObject({ code: "refused" });
    }
    await expect(
      requestCloudVolumeRepairPlan({
        actor_account_id: ADMIN,
        volume_id: "not-a-uuid",
      }),
    ).rejects.toMatchObject({ code: "refused" });
  });

  test("a volume that changed before the run: refused, sb-cloud never runs", async () => {
    const v = await volume();
    const plan_id = await requestCloudVolumeRepairPlan({
      actor_account_id: ADMIN,
      volume_id: v.id,
    });
    await pool.query(
      "UPDATE compute_cloud_volumes SET retention_running_until=NOW() + interval '5 minutes' WHERE id=$1",
      [v.id],
    );
    const { deps, calls } = fakeDeps({});
    await runCloudVolumeRepairPlan(plan_id, deps);
    expect(calls).toHaveLength(0);
    expect(deps.mint).not.toHaveBeenCalled();
    expect(await getCloudVolumeRepairPlan(plan_id)).toMatchObject({
      state: "done",
      outcome: "refused",
    });
  });

  test("stale work never runs sb-cloud: re-marked, a new VM instance, detached, deleted, or another bay's", async () => {
    const changes: Array<(v: any) => Promise<unknown>> = [
      (v) =>
        recordCloudVolumeRepairRequired(v.id, "HEAD needs repair", {
          push: false,
        }),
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
        pool.query(
          "UPDATE compute_cloud_volumes SET owning_bay_id='bay-elsewhere' WHERE id=$1",
          [v.id],
        ),
    ];
    for (const change of changes) {
      const v = await volume();
      const plan_id = await requestCloudVolumeRepairPlan({
        actor_account_id: ADMIN,
        volume_id: v.id,
      });
      await change(v);
      const { deps, calls } = fakeDeps({});
      await runCloudVolumeRepairPlan(plan_id, deps);
      expect(calls).toHaveLength(0);
      expect(deps.mint).not.toHaveBeenCalled();
      expect(await getCloudVolumeRepairPlan(plan_id)).toMatchObject({
        state: "done",
        outcome: "refused",
      });
    }
  });

  test("a reclaimed attempt can't start a plan", async () => {
    const v = await volume();
    const plan_id = await requestCloudVolumeRepairPlan({
      actor_account_id: ADMIN,
      volume_id: v.id,
    });
    const lease = { id: randomUUID(), worker_id: "w1", attempt: 1 };
    await pool.query(
      `INSERT INTO compute_resource_work(id, resource_id, action, idempotency_key,
         state, locked_by, locked_at, attempt, created_at, updated_at)
       VALUES ($1, $2, 'x', $3, 'in_progress', 'w2', NOW(), 2, NOW(), NOW())`,
      [lease.id, v.vm_id, `lease-${lease.id}`],
    );
    const { deps, calls } = fakeDeps({});
    await expect(
      runWithComputeWorkLease(lease, () =>
        runCloudVolumeRepairPlan(plan_id, deps),
      ),
    ).rejects.toThrow(/lease was lost/);
    expect(calls).toHaveLength(0);
    expect(await getCloudVolumeRepairPlan(plan_id)).toMatchObject({
      state: "queued",
    });
  });

  test("work asking to apply a plan is refused and recorded, never run", async () => {
    const v = await volume();
    await refuseCloudVolumeRepairApplyWork({
      vm_id: v.vm_id!,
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
