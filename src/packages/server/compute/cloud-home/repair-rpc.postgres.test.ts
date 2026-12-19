/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The admin RPCs of a cloud /home HEAD repair on one bay (real PostgreSQL,
// real tables): the explicit address, admin and fresh-auth checks, one
// audit row per refusal, no cross-bay lookups, apply refused. The
// cross-bay cases are in the two-bay suite (src/scripts/multibay).

import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

const database = managedPostgresTestDatabase("cloud_home_repair_rpc_test");
const describePostgres = database ? describe : describe.skip;
const schema = `repair_rpc_${randomUUID().replaceAll("-", "")}`;
const options = `-c search_path=${schema} -c statement_timeout=15000`;
let pool: Pool;

process.env.COCALC_BAY_ID = "bay-0";
process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1";

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
  getClient: () => new Client({ database, options }),
}));
jest.mock("@cocalc/database/settings/secret-settings", () =>
  require("@cocalc/database/settings/secret-settings-test-mock").secretSettingsMock(
    Buffer.alloc(32, 5),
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
const admins = new Set<string>();
const isAdminMock = jest.fn(async (account_id: string) =>
  admins.has(account_id),
);
jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: (account_id: string) => isAdminMock(account_id),
}));
let freshAuth = true;
const freshAuthMock = jest.fn(async (_opts: any) => {
  if (!freshAuth) {
    throw Object.assign(new Error("fresh auth is required"), {
      code: "fresh_auth_required",
    });
  }
  return {} as any;
});
jest.mock("@cocalc/server/conat/api/dangerous-session-auth", () => ({
  requireDangerousSessionAuth: (opts: any) => freshAuthMock(opts),
}));

import { SCHEMA } from "@cocalc/util/schema";
import { syncSchema } from "@cocalc/database/postgres/schema";
import * as ownerRouting from "@cocalc/server/compute/owner-resource-routing";
import * as ownerMutation from "@cocalc/server/compute/owner-resource-mutation";
import {
  ensureCloudVolume,
  recordCloudVolumeInitialized,
  recordCloudVolumeRepairRequired,
} from "./volumes";
import {
  applyCloudVolumeRepairPlan,
  assertCloudVolumeRepairBeforeRouting,
  getCloudVolumeRepairPlanRpc,
  planCloudVolumeRepair,
  REPAIR_ADMIN_ONLY,
  REPAIR_BAD_ADDRESS,
} from "./repair-rpc";
import { APPLY_UNAVAILABLE, NOT_OWNED_HERE } from "./repair-plan";

const TABLES = [
  "accounts",
  "central_log",
  "compute_cloud_volumes",
  "compute_vms",
  "compute_resource_work",
  "compute_resource_events",
  "compute_cloud_volume_repair_plans",
  "compute_cloud_volume_repair_refusal_counters",
  "compute_cloud_volume_repair_probe_counters",
  "compute_cloud_volume_repair_probe_alerts",
  "compute_cloud_volume_repair_refusal_receipts",
];

describePostgres("the admin RPCs of a cloud /home HEAD repair", () => {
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

  const ADMIN = randomUUID();
  const OTHER_ADMIN = randomUUID();
  const USER = randomUUID();
  let routingSpies: jest.SpyInstance[] = [];
  beforeEach(async () => {
    admins.clear();
    admins.add(ADMIN);
    admins.add(OTHER_ADMIN);
    freshAuth = true;
    isAdminMock.mockClear();
    freshAuthMock.mockClear();
    await freshWindows();
    // (every function of both modules)
    routingSpies = [ownerRouting, ownerMutation].flatMap((mod: any) =>
      Object.keys(mod)
        .filter((name) => typeof mod[name] === "function")
        .map((name) => jest.spyOn(mod, name)),
    );
  });
  afterEach(() => {
    // no repair call looks a volume up across bays
    for (const spy of routingSpies) expect(spy).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  async function volume(owning_bay_id = "bay-0") {
    const vm_id = randomUUID();
    await pool.query(
      `INSERT INTO compute_vms(id, owner_account_id, owning_bay_id, state, desired_state,
         metadata, instance_generation, created_at, updated_at)
       VALUES ($1, $2, $3, 'ready', 'running', '{"cloud_home": true}', 1, NOW(), NOW())`,
      [vm_id, randomUUID(), owning_bay_id],
    );
    const v = await ensureCloudVolume({
      vm_id,
      owner_account_id: randomUUID(),
      owning_bay_id,
      role: "home",
      placement: async () => ({ bucket: "b", region: "enam" }),
      instance: `${vm_id}:g1`,
    });
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRepairRequired(v.id, "HEAD needs repair", {
      push: false,
    });
    return v;
  }

  /** (each refusal below is the first of its minute, so written in full;
   *  the bound itself is tested in repair-refusals.postgres.test.ts) */
  async function freshWindows() {
    await pool.query("DELETE FROM central_log");
    await clearCounters();
  }
  async function clearCounters() {
    await pool.query(
      "DELETE FROM compute_cloud_volume_repair_refusal_counters",
    );
  }

  async function refusals() {
    const { rows } = await pool.query(
      "SELECT value FROM central_log WHERE event='cloud_home_repair_refused' ORDER BY time",
    );
    return rows.map((r) => r.value);
  }
  const planRows = async (volume_id: string) =>
    (
      await pool.query(
        "SELECT id FROM compute_cloud_volume_repair_plans WHERE volume_id=$1",
        [volume_id],
      )
    ).rows;

  test("where a call arrives: the address is checked first (no admin lookup for a malformed one), then admin", async () => {
    const name = "compute.planCloudVolumeRepair";
    const v = randomUUID();
    for (const args of [
      [{}],
      [{ bay_id: "bay-0" }],
      [{ bay_id: "bay-0", volume_id: "x' OR 1=1" }],
      [{ bay_id: "bay 0", volume_id: v }],
      [{ bay_id: "bay-9", volume_id: v }],
      [{ bay_id: "BAY-0", volume_id: v }],
    ]) {
      await clearCounters();
      await expect(
        assertCloudVolumeRepairBeforeRouting({ name, args, account_id: ADMIN }),
      ).rejects.toThrow(REPAIR_BAD_ADDRESS);
    }
    expect(isAdminMock).not.toHaveBeenCalled();
    const audited = await refusals();
    expect(audited).toHaveLength(6);
    for (const row of audited) {
      expect(row.code).toBe("bad-address");
      // (validated ids only: never the caller's text)
      expect(JSON.stringify(row)).not.toContain("OR 1=1");
      expect(JSON.stringify(row)).not.toContain("bay 0");
    }
    expect(audited[2]).toMatchObject({
      requested_bay_id: "bay-0",
      volume_id: "invalid",
    });
    // a well-formed address of a bay of this cluster: then admin
    await clearCounters();
    await expect(
      assertCloudVolumeRepairBeforeRouting({
        name,
        args: [{ bay_id: "bay-1", volume_id: v }],
        account_id: USER,
      }),
    ).rejects.toThrow(REPAIR_ADMIN_ONLY);
    await assertCloudVolumeRepairBeforeRouting({
      name,
      args: [{ bay_id: "bay-1", volume_id: v }],
      account_id: ADMIN,
    });
    expect((await refusals()).map((r) => r.code)).toEqual([
      ...Array(6).fill("bad-address"),
      "not-admin",
    ]);
    // other methods are not affected
    await assertCloudVolumeRepairBeforeRouting({
      name: "compute.listVms",
      args: [{}],
      account_id: USER,
    });
  });

  test("a plan: admin, fresh auth with a second factor, this bay; then polled by its admin only", async () => {
    const v = await volume();
    const plan = await planCloudVolumeRepair({
      account_id: ADMIN,
      bay_id: "bay-0",
      volume_id: v.id,
      browser_id: "b",
      session_hash: "s",
    });
    expect(freshAuthMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ADMIN,
        require_second_factor: true,
        allow_actor_impersonation: false,
      }),
    );
    expect(plan).toMatchObject({
      volume_id: v.id,
      owning_bay_id: "bay-0",
      state: "queued",
      apply: "unavailable",
    });
    // (the head validator stays on the server)
    expect(plan).not.toHaveProperty("head_validator");
    freshAuthMock.mockClear();
    const polled = await getCloudVolumeRepairPlanRpc({
      account_id: ADMIN,
      bay_id: "bay-0",
      volume_id: v.id,
      plan_id: plan.plan_id,
    });
    expect(polled).toMatchObject({ plan_id: plan.plan_id });
    expect(polled).not.toHaveProperty("head_validator");
    // (fresh auth on a poll too)
    expect(freshAuthMock).toHaveBeenCalledTimes(1);
    // another admin, another volume: no such plan (and audited)
    for (const opts of [
      { account_id: OTHER_ADMIN, volume_id: v.id },
      { account_id: ADMIN, volume_id: randomUUID() },
    ]) {
      await clearCounters();
      await expect(
        getCloudVolumeRepairPlanRpc({
          ...opts,
          bay_id: "bay-0",
          plan_id: plan.plan_id,
        }),
      ).rejects.toThrow(/no such repair plan/);
    }
    expect((await refusals()).map((r) => r.code)).toEqual([
      "no-such-plan",
      "no-such-plan",
    ]);
    // the request is audited on this bay, with the bay where it arrived
    const { rows } = await pool.query(
      "SELECT details FROM compute_resource_events WHERE resource_id=$1 AND action='cloud_home_repair_plan_requested'",
      [v.id],
    );
    expect(rows).toEqual([
      {
        details: expect.objectContaining({
          plan_id: plan.plan_id,
          edge_bay_id: "bay-0",
        }),
      },
    ]);
  });

  test("refused on the owning bay, each with one audit row and no effects: not admin, no fresh auth, another bay's address, a missing or foreign volume", async () => {
    const v = await volume();
    const foreign = await volume("bay-1");
    const cases: Array<[any, RegExp | string, string]> = [
      [
        { account_id: USER, bay_id: "bay-0", volume_id: v.id },
        REPAIR_ADMIN_ONLY,
        "not-admin",
      ],
      // (a valid bay of this cluster, but not this one: never forwarded on)
      [
        { account_id: ADMIN, bay_id: "bay-1", volume_id: v.id },
        NOT_OWNED_HERE,
        "not-owned-here",
      ],
      [
        { account_id: ADMIN, bay_id: "bay-0", volume_id: randomUUID() },
        NOT_OWNED_HERE,
        "not-owned-here",
      ],
      [
        { account_id: ADMIN, bay_id: "bay-0", volume_id: foreign.id },
        NOT_OWNED_HERE,
        "not-owned-here",
      ],
    ];
    for (const [opts, message, code] of cases) {
      await freshWindows();
      await expect(planCloudVolumeRepair(opts)).rejects.toThrow(message);
      expect((await refusals()).map((r) => r.code)).toEqual([code]);
    }
    freshAuth = false;
    await freshWindows();
    await expect(
      planCloudVolumeRepair({
        account_id: ADMIN,
        bay_id: "bay-0",
        volume_id: v.id,
      }),
    ).rejects.toThrow(/fresh auth/);
    expect((await refusals()).map((r) => r.code)).toEqual(["no-fresh-auth"]);
    // nothing was planned or queued
    expect(await planRows(v.id)).toEqual([]);
    expect(await planRows(foreign.id)).toEqual([]);
    const { rows } = await pool.query(
      "SELECT 1 FROM compute_resource_work WHERE resource_id IN ($1, $2)",
      [v.vm_id, foreign.vm_id],
    );
    expect(rows).toEqual([]);
  });

  test("an admin who passed the check where the call arrived but isn't one on the owning bay any more: one refusal, no effects", async () => {
    const v = await volume();
    const args = [{ bay_id: "bay-0", volume_id: v.id }];
    await assertCloudVolumeRepairBeforeRouting({
      name: "compute.planCloudVolumeRepair",
      args,
      account_id: ADMIN,
    });
    admins.delete(ADMIN);
    await expect(
      planCloudVolumeRepair({ account_id: ADMIN, ...args[0] }),
    ).rejects.toThrow(REPAIR_ADMIN_ONLY);
    expect((await refusals()).map((r) => r.code)).toEqual(["not-admin"]);
    expect(await planRows(v.id)).toEqual([]);
    expect(freshAuthMock).not.toHaveBeenCalled();
  });

  test("applying a plan: apply-unavailable, audited", async () => {
    const v = await volume();
    await expect(
      applyCloudVolumeRepairPlan({
        account_id: ADMIN,
        bay_id: "bay-0",
        volume_id: v.id,
        plan_id: randomUUID(),
      }),
    ).rejects.toThrow(APPLY_UNAVAILABLE);
    expect((await refusals()).map((r) => r.code)).toEqual([
      "apply-unavailable",
    ]);
  });
});
