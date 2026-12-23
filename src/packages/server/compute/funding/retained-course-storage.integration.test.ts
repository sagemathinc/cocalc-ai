/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// What happens to a course's VMs and volumes when their funding ends: compute
// stops, nothing is deleted, the hold is released after its 72 hours, and the
// site pays for the kept disk.

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { getManagedComputeProviderCapabilities } from "@cocalc/util/compute-vm-providers";
import {
  claimComputeWork,
  enqueueComputeReconciliation,
  enqueueComputeWork,
  enqueueExpiredComputeVms,
  finishComputeWork,
  getComputeVmById,
} from "../db";
import {
  deleteProviderComputeVm,
  deleteProviderComputeVolume,
} from "../provider";
import { requestScheduledVmState } from "../scheduled-stop";
import {
  enqueueComputeVolumeReconciliation,
  getComputeVolumeById,
} from "../volume-db";
import { runWithComputeWorkLease } from "../work-lease";
import { withFundingAccountTransaction } from "./backing";
import { finalizeClosingCourseFundingPoolInTransaction } from "./pool-lifecycle";
import { createCourseFundingPoolInTransaction } from "./pools";
import { auditFundingSnapshot } from "./reconciliation";
import {
  alertRetainedCourseStorage,
  listRetainedCourseStorage,
} from "./retained-course-storage";
import { settleComputeVmFundingLocal } from "./vm-settlement";
import { handleComputeWork } from "../worker";
import { requestComputeDeletion } from "../request-deletion";
import { deleteVm, deleteVolume } from "@cocalc/server/conat/api/compute";
import { resetTestMessages, testMessages } from "@cocalc/server/messages/send";
import {
  courseVmBinding,
  enforceCourseVmFunding,
  enqueueCourseFundingDeadlines,
  meterCourseVm,
  publicVmFundingStatus,
  queueCourseVmEnforcement,
  requireCourseVmService,
  reserveCourseVmLaunch,
} from "./vm-funding";
import { prepareCourseVmRestart } from "./vm-restart";
import {
  enforceCourseVolumeFunding,
  enqueueCourseVolumeDeadlines,
  meterCourseVolume,
  publicVolumeFundingStatus,
  requireCourseVolumeService,
  reserveCourseVolume,
} from "./volume-funding";
import { elapse } from "./__tests__/elapse";
import { setPolicy } from "./__tests__/policy-source";
import { fundingResourceFixtures } from "./__tests__/resource-fixtures";
import { enableTestSponsorshipRollout } from "./__tests__/rollout-fixture";

jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock("@cocalc/server/project-host/admission", () =>
  require("./__tests__/policy-source").mockPolicySource(),
);
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  ...jest.requireActual("@cocalc/database/settings/server-settings"),
  getServerSettings: async () => ({
    compute_vm_course_funding_enabled: true,
    support_account_id: mockAdmin,
  }),
}));
// Every deletion at the provider is refused, so that a test can count them.
jest.mock("../provider", () => ({
  ...jest.requireActual("../provider"),
  deleteProviderComputeVm: jest.fn(),
  deleteProviderComputeVolume: jest.fn(),
  inspectProviderComputeVm: async () => ({ status: "deleted" }),
  inspectProviderComputeVolume: async () => ({ size_gb: 1000, users: [] }),
  releaseProviderComputePublicAddress: async () => {},
  stopProviderComputeVm: async () => {},
}));
jest.mock("../owner-resource-mutation", () => ({
  ...jest.requireActual("../owner-resource-mutation"),
  routeComputeOwnerMutation: async () => undefined,
  requireComputeOwnerFreshAuth: async () => {},
}));

const HOUR = 60;
const RUN = 0.2;
const STORAGE = 0.1; // charged per hour, stopped
const PROVIDER = 0.08; // what the site itself pays

const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
const fixtures = fundingResourceFixtures();
const owners: string[] = [];
const mockAdmin = randomUUID();
let stopRollout: (() => void) | undefined;
beforeAll(async () => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "retained-storage-test";
  await before({ noConat: true });
  stopRollout = await enableTestSponsorshipRollout();
  await getPool().query(
    "INSERT INTO accounts (account_id,groups) VALUES ($1,ARRAY['admin'])",
    [mockAdmin],
  );
}, 60_000);
afterEach(async () => {
  jest.clearAllMocks();
  await fixtures.cleanup();
  for (const table of ["compute_vms", "compute_volumes"])
    await getPool().query(
      `DELETE FROM ${table} WHERE owner_account_id=ANY($1::uuid[])`,
      [owners],
    );
  await getPool().query(
    "DELETE FROM compute_resource_events WHERE owner_account_id=ANY($1::uuid[])",
    [owners],
  );
});
afterAll(async () => {
  stopRollout?.();
  await after();
  if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
});

async function course() {
  const payer = randomUUID();
  const student = randomUUID();
  fixtures.add(payer, student);
  owners.push(student);
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1),($2)", [
    payer,
    student,
  ]);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
    [payer],
  );
  setPolicy(student, { can_create_hosts: false });
  const allocation = await withFundingAccountTransaction(payer, (db) =>
    createCourseFundingPoolInTransaction(db, {
      payer_account_id: payer,
      operation_id: randomUUID(),
      terms: {
        course_project_id: randomUUID(),
        course_instance_id: randomUUID(),
        currency: "USD",
        lane: "prepaid",
        amount_usd: "20",
        allow_overcommit: false,
        starts_at: new Date(Date.now() - 1000).toISOString(),
        ends_at: new Date(Date.now() + 86400_000).toISOString(),
        recipients: [{ beneficiary_account_id: student, amount_usd: "20" }],
      },
    }),
  );
  const source = {
    kind: "course" as const,
    pool_id: allocation.pool.id,
    grant_id: allocation.grants[0].id,
    payer_account_id: payer,
  };
  return { payer, student, source };
}

const stoppedRate = {
  hourly_cost_usd: `${STORAGE}`,
  provider_hourly_cost_usd: `${PROVIDER}`,
  pricing_snapshot: {},
};

/** A course VM that has just started. */
async function vmFixture(
  provider: "gcp" | "nebius" = "nebius",
  c?: Awaited<ReturnType<typeof course>>,
) {
  c ??= await course();
  const id = randomUUID();
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,provider,region,instance_generation,stop_generation,
      state,desired_state,boot_disk_id,metadata,effective_pricing_model,desired_pricing_model,created_at)
    VALUES ($1,$2,$3,'kept-vm',$1::uuid::text || '.example',2,$4,'region',1,1,'ready','running','disk',$5,'on_demand','on_demand',NOW())`,
    [
      id,
      c.student,
      getConfiguredBayId(),
      provider,
      {
        billing: {
          course_funding: { source: c.source, funding_epoch: randomUUID() },
          running_rates: {
            on_demand: { hourly_cost_usd: `${RUN}`, pricing_snapshot: {} },
          },
          stopped_rate: stoppedRate,
        },
      },
    ],
  );
  const read = async () => (await getComputeVmById(id))!;
  await requireCourseVmService(await reserveCourseVmLaunch(await read()), true);
  await getPool().query(
    "INSERT INTO compute_vm_instances (id,vm_id,generation,running_at) VALUES ($1,$2,1,clock_timestamp())",
    [randomUUID(), id],
  );
  await getPool().query(
    "UPDATE compute_vms SET ready_at=clock_timestamp() WHERE id=$1",
    [id],
  );
  return {
    ...c,
    id,
    kind: "vm",
    read,
    sweep: async () => {
      // (as the worker does)
      await enqueueCourseFundingDeadlines();
      const vm = await read();
      const action = await enforceCourseVmFunding(vm);
      if (action) await queueCourseVmEnforcement(vm, action);
      await meterCourseVm(await read());
    },
    /** the provider confirms the stop */
    stopped: async () => {
      await getPool().query(
        "UPDATE compute_vms SET state='stopped',stopped_at=clock_timestamp() WHERE id=$1 AND desired_state='stopped'",
        [id],
      );
      expect((await read()).state).toBe("stopped");
    },
  };
}

/** A course volume in service. */
async function volumeFixture() {
  const c = await course();
  const id = randomUUID();
  await getPool().query(
    `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,role,funding_mode,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
    VALUES ($1,'kept-volume',$2,$3,'nebius','region','home','account-prepaid',1,1,1,'ready','ready','detached',0,NOW(),$4)`,
    [
      id,
      c.student,
      getConfiguredBayId(),
      {
        billing: {
          rate: stoppedRate,
          course_funding: { source: c.source, funding_epoch: randomUUID() },
        },
      },
    ],
  );
  const read = async () => (await getComputeVolumeById(id))!;
  await requireCourseVolumeService(
    await reserveCourseVolume(await read()),
    true,
  );
  await getPool().query(
    "UPDATE compute_volumes SET ready_at=clock_timestamp() WHERE id=$1",
    [id],
  );
  return {
    ...c,
    id,
    kind: "volume",
    read,
    sweep: async () => {
      await enqueueCourseVolumeDeadlines();
      await enforceCourseVolumeFunding(await read());
    },
  };
}

type Resource = {
  id: string;
  payer: string;
  student: string;
  source: { pool_id: string; grant_id: string };
};

const query = async (sql: string, params: any[]) =>
  (await getPool().query(sql, params)).rows;

const work = async (id: string) =>
  (
    await query(
      "SELECT action FROM compute_resource_work WHERE resource_id=$1 ORDER BY created_at",
      [id],
    )
  ).map((row) => row.action);

const charged = async (f: Resource) => ({
  payer: Number(
    (
      await query(
        "SELECT COALESCE(SUM(cost),0) AS n FROM purchases WHERE account_id=$1 AND service<>'credit'",
        [f.payer],
      )
    )[0].n,
  ),
  student: (
    await query("SELECT id FROM purchases WHERE account_id=$1", [f.student])
  ).length,
});

const reserved = async (f: Resource) =>
  (
    await query(
      `SELECT p.reserved_usd AS pool,g.reserved_usd AS grant FROM compute_funding_pools p
       JOIN compute_funding_grants g ON g.pool_id=p.id WHERE p.id=$1`,
      [f.source.pool_id],
    )
  ).map((row) => [Number(row.pool), Number(row.grant)])[0];

/** What admins are told about it; undefined if nothing. */
const retained = async (f: { id: string }) => {
  const found = (await listRetainedCourseStorage()).find((r) => r.id === f.id);
  return (
    found && {
      hourly: Number(found.hourly),
      since: found.since.toISOString(),
      problems: found.problems,
    }
  );
};

const audit = async (f: Resource) =>
  (await auditFundingSnapshot(getPool() as any, f.payer, getConfiguredBayId()))
    .findings;

/** Runs for a while, then funding ends (no renewal in time). */
async function endOfFunding(f: Awaited<ReturnType<typeof vmFixture>>) {
  await elapse([f.payer, f.student], 30);
  await f.sweep();
  expect(await work(f.id)).toEqual(["stop"]);
  await f.stopped();
  await f.sweep();
}

it("stops a course VM when its funding ends, keeps it, releases its hold after 72 hours, and then the site pays", async () => {
  const f = await vmFixture();
  await endOfFunding(f);
  await elapse([f.payer, f.student], 71 * HOUR);
  await f.sweep();
  expect((await reserved(f))[0]).toBeGreaterThan(0);
  expect(await retained(f)).toBeUndefined();

  await elapse([f.payer, f.student], 3 * HOUR);
  await f.sweep();
  expect(await reserved(f)).toEqual([0, 0]);
  const spent = await charged(f);
  expect(spent.student).toBe(0);
  // the run and its storage reserve, nothing after it
  expect(spent.payer).toBeGreaterThan(71 * STORAGE);
  expect(spent.payer).toBeLessThan(72.5 * STORAGE + 0.5 * RUN);

  // a month later: the same, still there
  for (let day = 0; day < 30; day++) {
    await elapse([f.payer, f.student], 24 * HOUR);
    await f.sweep();
  }
  expect(await work(f.id)).toEqual(["stop"]);
  expect(await f.read()).toMatchObject({
    state: "stopped",
    desired_state: "stopped",
    deleted_at: null,
  });
  expect(await charged(f)).toEqual(spent);
  expect(await reserved(f)).toEqual([0, 0]);
  expect(await audit(f)).toEqual([]);
  // storage the site pays for is not also an overrun
  const [{ meter }] = await query(
    "SELECT pricing_snapshot->'meter' AS meter FROM compute_funding_reservations WHERE resource_id=$1",
    [f.id],
  );
  expect(Number(meter.platform_overrun_usd)).toBeLessThan(0.02);

  // shown to admins, not booked
  const deadline = Date.parse(
    courseVmBinding(await f.read()).storage_delete_at,
  );
  expect(await retained(f)).toEqual({
    hourly: PROVIDER,
    since: new Date(deadline).toISOString(),
    problems: [],
  });
  expect(
    await query(
      "SELECT id FROM compute_site_funded_usage WHERE resource_id=$1",
      [f.id],
    ),
  ).toEqual([]);
  expect(publicVmFundingStatus(await f.read())).toMatchObject({
    state: "stopped",
    committed_usd: "0.0000000000",
    storage_funded_until: new Date(deadline).toISOString(),
  });
  expect(publicVmFundingStatus(await f.read())).not.toHaveProperty(
    "storage_delete_at",
  );

  await alertRetainedCourseStorage();
  const [alert] = (adminAlert as jest.Mock).mock.calls.at(-1);
  expect(alert).toMatchObject({
    dedupMinutes: 24 * 60,
    dedupBySubject: true,
    errorOnFail: true,
  });
  expect(alert.body).toContain(
    `VM kept-vm (${f.id}), account ${f.student}: $${(PROVIDER * 730).toFixed(2)}/month`,
  );
  const hours = (Date.now() - deadline) / 3600_000;
  expect(alert.body).toContain(`$${(hours * PROVIDER).toFixed(2)} so far`);
});

it("keeps a course volume the same way", async () => {
  const f = await volumeFixture();
  await elapse([f.payer, f.student], 30);
  await f.sweep();
  expect((await reserved(f))[0]).toBeGreaterThan(0);
  await elapse([f.payer, f.student], 73 * HOUR);
  await f.sweep();
  const spent = await charged(f);
  expect(spent.student).toBe(0);
  expect(spent.payer).toBeGreaterThan(71 * STORAGE);
  expect(spent.payer).toBeLessThan(72.6 * STORAGE);
  await elapse([f.payer, f.student], 24 * HOUR);
  await f.sweep();
  expect(await reserved(f)).toEqual([0, 0]);
  expect(await charged(f)).toEqual(spent);
  expect(await work(f.id)).toEqual([]);
  expect(await f.read()).toMatchObject({
    state: "ready",
    desired_state: "ready",
    deleted_at: null,
  });
  expect(await audit(f)).toEqual([]);
  const status = publicVolumeFundingStatus(await f.read())!;
  expect(status).not.toHaveProperty("storage_delete_at");
  expect(await retained(f)).toEqual({
    hourly: PROVIDER,
    since: status.storage_funded_until,
    problems: [],
  });
  await alertRetainedCourseStorage();
  expect((adminAlert as jest.Mock).mock.calls.at(-1)[0].body).toContain(
    `Volume kept-volume (${f.id})`,
  );
});

it("lets the pool close once the hold of a kept VM is released", async () => {
  const f = await vmFixture();
  await endOfFunding(f);
  await getPool().query(
    "UPDATE compute_funding_pools SET ends_at=clock_timestamp() WHERE id=$1",
    [f.source.pool_id],
  );
  const close = () =>
    withFundingAccountTransaction(f.payer, (db) =>
      finalizeClosingCourseFundingPoolInTransaction(db, {
        payer_account_id: f.payer,
        pool_id: f.source.pool_id,
        operation_id: randomUUID(),
        home_bay_by_account_id: {
          [f.payer]: getConfiguredBayId(),
          [f.student]: getConfiguredBayId(),
        },
      }),
    );
  expect(await close()).toBe(false);
  await elapse([f.payer, f.student], 73 * HOUR);
  await f.sweep();
  expect(await close()).toBe(true);
  // the site still pays, without the pool
  expect((await retained(f))?.problems).toEqual([]);
});

const settle = async (f: { kind: string; read: () => Promise<any> }) => {
  if (f.kind === "vm") await meterCourseVm(await f.read());
  else await meterCourseVolume(await f.read());
};

/** What the reservation still holds, by its own account. */
const left = async (id: string) =>
  Number(
    (
      await query(
        "SELECT authorized_usd-spent_usd-released_usd AS n FROM compute_funding_reservations WHERE resource_id=$1",
        [id],
      )
    )[0].n,
  );

/** Its hold ends in an hour; everything up to now is settled. */
async function nearEndOfHold(kind: string) {
  const f = kind === "vm" ? await vmFixture() : await volumeFixture();
  await elapse([f.payer, f.student], 30);
  if ("stopped" in f) {
    await f.sweep();
    await f.stopped();
  }
  await f.sweep();
  await elapse([f.payer, f.student], 71 * HOUR);
  await f.sweep();
  return f;
}

it.each(["vm", "volume"])(
  "closes the hold of a kept %s when its pool and grant are short, and charges all its usage",
  async (kind) => {
    const f = await nearEndOfHold(kind);
    const before = await charged(f);
    // less than what is still to be charged
    await getPool().query(
      "UPDATE compute_funding_pools SET reserved_usd=0.02 WHERE id=$1",
      [f.source.pool_id],
    );
    await getPool().query(
      "UPDATE compute_funding_grants SET reserved_usd=0.03 WHERE id=$1",
      [f.source.grant_id],
    );
    const held = await left(f.id);
    expect(held).toBeGreaterThan(0.1);
    await elapse([f.payer, f.student], 3 * HOUR);
    await settle(f);
    expect(await reserved(f)).toEqual([0, 0]);
    expect(await left(f.id)).toBe(0);
    const spent = await charged(f);
    expect(spent.student).toBe(0);
    const last = spent.payer - before.payer;
    expect(last).toBeGreaterThan(0.05);
    // the last charge is the storage up to the end of the hold
    const [{ meter, spent_usd, state }] = await query(
      "SELECT state,spent_usd,pricing_snapshot->'meter' AS meter FROM compute_funding_reservations WHERE resource_id=$1",
      [f.id],
    );
    expect(state).toBe("settled");
    expect(spent.payer).toBeGreaterThan(71.9 * STORAGE);
    expect(Number(spent_usd)).toBeCloseTo(spent.payer, 9);
    expect(Number(meter.release_short.pool_usd)).toBeCloseTo(held - 0.02, 9);
    expect(Number(meter.release_short.grant_usd)).toBeCloseTo(held - 0.03, 9);
    const [totals] = await query(
      `SELECT p.spent_usd AS pool,g.spent_usd AS grant FROM compute_funding_pools p
       JOIN compute_funding_grants g ON g.pool_id=p.id WHERE p.id=$1`,
      [f.source.pool_id],
    );
    expect(Number(totals.pool)).toBeCloseTo(spent.payer, 9);
    expect(Number(totals.grant)).toBeCloseTo(spent.payer, 9);
    expect(await audit(f)).toEqual([
      expect.objectContaining({
        code: "settlement_release_short",
        resource_id: f.id,
      }),
    ]);
    // once, and it stays reported
    await elapse([f.payer, f.student], HOUR);
    await settle(f);
    expect(await charged(f)).toEqual(spent);
    expect((await audit(f)).length).toBe(1);
    expect((await retained(f))?.problems).toEqual([]);
  },
);

it.each([
  [0.5, false],
  [1.5, false],
  [0.5, true],
  [1.5, true],
])(
  "leaves a pool that is short by %s of a hold what its other reservations have (settled in between: %s)",
  async (part, between) => {
    const f = await nearEndOfHold("vm");
    const other = await vmFixture("nebius", f);
    const held = await left(f.id);
    const rest = await left(other.id);
    const [before] = await reserved(f);
    expect(before).toBeCloseTo(held + rest, 9);
    const short = part * held;
    for (const table of ["compute_funding_pools", "compute_funding_grants"])
      await getPool().query(
        `UPDATE ${table} SET reserved_usd=reserved_usd-$2 WHERE id=ANY($1::uuid[])`,
        [[f.source.pool_id, f.source.grant_id], short.toFixed(10)],
      );
    if (between) {
      // usage before the hold ends doesn't take it from the other one either
      const spent = (await charged(f)).payer;
      await elapse([f.payer, f.student], 40);
      await settle(f);
      const used = (await charged(f)).payer - spent;
      expect(used).toBeGreaterThan(0);
      const after = Math.min(
        before - short,
        Math.max(rest, before - short - used),
      );
      for (const usd of await reserved(f)) expect(usd).toBeCloseTo(after, 9);
    }
    await elapse([f.payer, f.student], 3 * HOUR);
    await settle(f);
    expect(await left(f.id)).toBe(0);
    const [{ missing }] = await query(
      "SELECT (pricing_snapshot#>>'{meter,release_short,pool_usd}')::float AS missing FROM compute_funding_reservations WHERE resource_id=$1",
      [f.id],
    );
    expect(missing).toBeCloseTo(Math.min(short, held), 9);
    // all the other one has left, or all there was if that is less
    const after = Math.min(rest, before - short);
    for (const usd of await reserved(f)) expect(usd).toBeCloseTo(after, 9);
    // the other one settles too, now and at its end
    await other.sweep();
    await other.stopped();
    await other.sweep();
    await elapse([f.payer, f.student], 80 * HOUR);
    await settle(other);
    expect(await reserved(f)).toEqual([0, 0]);
    expect((await audit(f)).map((x) => [x.code, x.resource_id])).toEqual(
      (part < 1 ? [f.id] : [f.id, other.id].sort()).map((id) => [
        "settlement_release_short",
        id,
      ]),
    );
  },
);

it("remembers that a reserve was short, also once it no longer is", async () => {
  const f = await nearEndOfHold("vm");
  const add = (usd: number) =>
    getPool().query(
      "UPDATE compute_funding_pools SET reserved_usd=reserved_usd+$2 WHERE id=$1",
      [f.source.pool_id, usd],
    );
  const [all] = await reserved(f);
  await add(0.01 - all);
  await elapse([f.payer, f.student], 40);
  const spent = (await charged(f)).payer;
  await settle(f);
  const missing = (await charged(f)).payer - spent - 0.01;
  expect(missing).toBeGreaterThan(0);
  expect((await reserved(f))[0]).toBe(0);
  await add(all);
  await elapse([f.payer, f.student], 3 * HOUR);
  await settle(f);
  const [{ short }] = await query(
    "SELECT pricing_snapshot#>'{meter,release_short}' AS short FROM compute_funding_reservations WHERE resource_id=$1",
    [f.id],
  );
  expect(Number(short.pool_usd)).toBeCloseTo(missing, 9);
  expect(Number(short.grant_usd)).toBe(0);
});

it.each(["vm", "volume"])(
  "reports a kept %s whose settlement keeps failing",
  async (kind) => {
    const f = await nearEndOfHold(kind);
    const spent = await charged(f);
    const {
      rows: [backing],
    } = await getPool().query(
      "SELECT id,remaining_usd FROM account_funding_holds WHERE payer_account_id=$1",
      [f.payer],
    );
    // Usage is never dropped, so without backing nothing can be settled.
    const setBacking = (usd: string) =>
      getPool().query(
        "UPDATE account_funding_holds SET remaining_usd=$2 WHERE id=$1",
        [backing.id, usd],
      );
    await setBacking("0");
    await elapse([f.payer, f.student], 2.5 * HOUR);
    await expect(settle(f)).rejects.toThrow("Backing is missing");
    expect((await reserved(f))[0]).toBeGreaterThan(0);
    expect(await charged(f)).toEqual(spent);
    let shown = (await retained(f))!;
    expect(shown.hourly).toBe(PROVIDER);
    expect(shown.problems).toEqual([
      expect.stringContaining("SETTLEMENT FAILING, last settled 2"),
    ]);

    // nothing is charged later for what the site paid
    await elapse([f.payer, f.student], 24 * HOUR);
    await expect(settle(f)).rejects.toThrow("Backing is missing");
    await setBacking(backing.remaining_usd);
    await settle(f);
    expect(await reserved(f)).toEqual([0, 0]);
    expect((await charged(f)).payer).toBeLessThan(72.6 * STORAGE + 0.5 * RUN);
    expect(await audit(f)).toEqual([]);
    shown = (await retained(f))!;
    expect(shown.problems).toEqual([]);
  },
);

it("doesn't call a settlement failing at the first failure", async () => {
  const f = await nearEndOfHold("vm");
  await elapse([f.payer, f.student], 2.5 * HOUR);
  for (const [minutes, problems] of [
    [61, [expect.stringContaining("SETTLEMENT FAILING")]],
    [50, ["HOLD STILL OPEN"]],
  ] as const) {
    await getPool().query(
      "UPDATE compute_vms SET billing_updated_at=clock_timestamp()-$2*interval '1 minute' WHERE id=$1",
      [f.id, minutes],
    );
    expect((await retained(f))?.problems).toEqual(problems);
  }
});

it("holds a GCP VM's credit until the egress of its run is measured", async () => {
  const f = await vmFixture("gcp");
  await endOfFunding(f);
  await elapse([f.payer, f.student], 73 * HOUR);
  await f.sweep();
  expect((await reserved(f))[0]).toBeGreaterThan(0);
  expect((await retained(f))?.problems).toEqual(["HOLD STILL OPEN"]);
  const vm = await f.read();
  await meterCourseVm(vm, false, {
    bytes: 1_000_000_000,
    complete_through: vm.stopped_at!.toISOString(),
    finalized: false,
  });
  expect(await reserved(f)).toEqual([0, 0]);
  expect((await retained(f))?.problems).toEqual([]);
  expect(await work(f.id)).toEqual(["stop"]);
});

it("restarts a kept VM on its course's funding, which ends the site's part", async () => {
  const f = await vmFixture();
  await endOfFunding(f);
  await elapse([f.payer, f.student], 80 * HOUR);
  await f.sweep();
  const spent = await charged(f);
  expect(await retained(f)).toBeDefined();
  const operation = randomUUID();
  const prepared = await prepareCourseVmRestart(
    await f.read(),
    operation,
    null,
  );
  await requestScheduledVmState({
    vm: await f.read(),
    desired_state: "running",
    actor_kind: "owner",
    idempotency_key: operation,
    prepared_funding: prepared,
  });
  const vm = await f.read();
  expect(vm).toMatchObject({
    desired_state: "running",
    instance_generation: 2,
  });
  await requireCourseVmService(vm, true);
  expect((await reserved(f))[0]).toBeGreaterThan(0);
  await elapse([f.payer, f.student], 10);
  await f.sweep();
  expect(await charged(f)).toEqual(spent);
  expect(await audit(f)).toEqual([]);
  expect(await retained(f)).toBeUndefined();
});

it("reports a kept resource until the provider confirms its deletion", async () => {
  for (const kind of ["vm", "volume"]) {
    const f = await nearEndOfHold(kind);
    await elapse([f.payer, f.student], 80 * HOUR);
    await settle(f);
    const table = kind === "vm" ? "compute_vms" : "compute_volumes";
    await getPool().query(
      `UPDATE ${table} SET desired_state='deleted',state='failed',error='provider error' WHERE id=$1`,
      [f.id],
    );
    expect((await retained(f))?.problems[0]).toBe("DELETION NOT CONFIRMED");
    await getPool().query(
      `UPDATE ${table} SET state='deleted',deleted_at=clock_timestamp() WHERE id=$1`,
      [f.id],
    );
    expect(await retained(f)).toBeUndefined();
    if (kind === "vm") await meterCourseVm((await f.read()) as any, true);
    else await settle(f);
    expect((await f.read()).billing_state).toBe("closed");
  }
});

it("reports the disk of a VM whose create was interrupted, but not a VM without one", async () => {
  const f = await vmFixture();
  // never seen running
  await getPool().query(
    "UPDATE compute_vm_instances SET running_at=NULL WHERE vm_id=$1",
    [f.id],
  );
  await getPool().query("UPDATE compute_vms SET ready_at=NULL WHERE id=$1", [
    f.id,
  ]);
  await endOfFunding(f);
  for (let day = 0; day < 4; day++) {
    await elapse([f.payer, f.student], 24 * HOUR);
    await f.sweep();
  }
  // settled without any charge
  expect(await reserved(f)).toEqual([0, 0]);
  expect(await charged(f)).toEqual({ payer: 0, student: 0 });
  // It was sent, and nothing says what became of it: maybe it made a disk.
  const unconfirmed = {
    hourly: PROVIDER,
    problems: ["CREATION NOT CONFIRMED, it may have a disk"],
  };
  expect(await retained(f)).toMatchObject(unconfirmed);
  const set = (metadata: object) =>
    getPool().query(
      "UPDATE compute_vms SET metadata=metadata || $2::jsonb WHERE id=$1",
      [f.id, JSON.stringify(metadata)],
    );
  await set({ provider_create: { state: "pending" } });
  expect(await retained(f)).toMatchObject(unconfirmed);
  // the provider made nothing
  await set({ provider_create: { state: "absent" } });
  expect(await retained(f)).toBeUndefined();
  // it accepted the create, and the stop came before the VM was up
  await set({ boot_storage_generation: 1, provider_create: null });
  expect(await retained(f)).toMatchObject({ hourly: PROVIDER, problems: [] });
  await alertRetainedCourseStorage();
  expect((adminAlert as jest.Mock).mock.calls.at(-1)[0].body).toContain(f.id);
  // no create was ever sent
  await set({ boot_storage_generation: null });
  expect(await retained(f)).toMatchObject(unconfirmed);
  await getPool().query("DELETE FROM compute_vm_instances WHERE vm_id=$1", [
    f.id,
  ]);
  expect(await retained(f)).toBeUndefined();
});

it("reports a VM that isn't known to have stopped at its running rate", async () => {
  const f = await vmFixture();
  await elapse([f.payer, f.student], 80 * HOUR);
  await f.sweep();
  expect(await retained(f)).toMatchObject({
    hourly: RUN,
    problems: ["HOLD STILL OPEN", "NOT CONFIRMED AS STOPPED"],
  });
});

it("reports a volume whose creation was never confirmed", async () => {
  const f = await volumeFixture();
  await getPool().query(
    "UPDATE compute_volumes SET ready_at=NULL,state='provisioning' WHERE id=$1",
    [f.id],
  );
  await elapse([f.payer, f.student], 30);
  await f.sweep();
  await elapse([f.payer, f.student], 80 * HOUR);
  await f.sweep();
  expect(await charged(f)).toEqual({ payer: 0, student: 0 });
  expect(await retained(f)).toMatchObject({
    hourly: PROVIDER,
    problems: ["CREATION NOT CONFIRMED, it may not exist"],
  });
});

it("takes the cost of a kept volume from its confirmed size, from the end of its first hold", async () => {
  const f = await nearEndOfHold("volume");
  await elapse([f.payer, f.student], 3 * HOUR);
  await settle(f as any);
  const { since } = (await retained(f))!;
  // it was to grow fourfold
  const { provider, effective_size_gb } = await f.read();
  const { volumeSizeIncrementGb } =
    getManagedComputeProviderCapabilities(provider);
  const size = volumeSizeIncrementGb ?? effective_size_gb!;
  const ends = (minutes: number) =>
    new Date(Date.now() + minutes * 60_000).toISOString();
  const grown = (storage_delete_at: string, started_at?: string) =>
    getPool().query(
      `UPDATE compute_volumes SET desired_size_gb=$2,effective_size_gb=$3,
        metadata=jsonb_set(jsonb_set(metadata,'{billing,rate,provider_hourly_cost_usd}',to_jsonb($4::text)),
          '{billing,course_funding,growth}',$5::jsonb) WHERE id=$1`,
      [
        f.id,
        4 * size,
        size,
        `${4 * PROVIDER}`,
        JSON.stringify([
          { binding: { storage_delete_at }, started_at },
          { size_gb: 5 }, // not reserved yet
        ]),
      ],
    );
  // The provider refused: that hold pays for nothing, so it postpones nothing.
  await grown(ends(60));
  let shown = (await retained(f))!;
  expect(shown).toMatchObject({ since, problems: [] });
  expect(shown.hourly).toBeCloseTo(PROVIDER, 9);
  // It grew: the course still pays for that part.
  const until = ends(60);
  await grown(until, ends(-60));
  shown = (await retained(f))!;
  expect(shown).toMatchObject({
    since,
    problems: [
      `THE COURSE STILL PAYS FOR A PART until ${until}, so the cost is less`,
    ],
  });
  await grown(ends(-1), ends(-60));
  expect(await retained(f)).toMatchObject({ since, problems: [] });
  // what the provider reported last counts
  await getPool().query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{provider}',$2::jsonb) WHERE id=$1",
    [f.id, JSON.stringify({ size_gb: 2 * size })],
  );
  expect((await retained(f))?.hourly).toBeCloseTo(2 * PROVIDER, 9);
});

it("shows a row it can't price, and still the others", async () => {
  const f = await nearEndOfHold("volume");
  const other = await nearEndOfHold("vm");
  for (const { payer, student } of [f, other])
    await elapse([payer, student], 3 * HOUR);
  await getPool().query(
    "UPDATE compute_volumes SET provider='gone' WHERE id=$1",
    [f.id],
  );
  expect((await retained(f))?.problems.at(-1)).toContain("COST UNKNOWN");
  expect(await retained(other)).toBeDefined();
  // nor one whose funding it can't read
  const course = (value: object) =>
    getPool().query(
      "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding}',metadata#>'{billing,course_funding}' || $2::jsonb) WHERE id=$1",
      [f.id, JSON.stringify(value)],
    );
  const { binding } = (await f.read()).metadata.billing.course_funding;
  for (const bad of [
    { committed_usd: "many" },
    { growth: [{ binding: { storage_delete_at: "soon" } }] },
    { growth: 5 },
    { binding: { ...binding, storage_delete_at: "soon" } },
    { binding: { ...binding, storage_delete_at: null } },
  ]) {
    await course({ committed_usd: "0", growth: [], binding });
    await getPool().query(
      "UPDATE compute_volumes SET billing_updated_at=NOW() WHERE id=$1",
      [f.id],
    );
    expect((await listRetainedCourseStorage()).length).toBe(2);
    await course(bad);
    const list = await listRetainedCourseStorage();
    expect(list.find(({ id }) => id === f.id)?.problems).toEqual([
      expect.stringContaining("FUNDING CAN'T BE READ"),
    ]);
    expect(list.length).toBe(2);
    await alertRetainedCourseStorage();
    expect((adminAlert as jest.Mock).mock.calls.at(-1)[0].body).toContain(
      "since unknown",
    );
  }
});

it("really delivers the alert, once a day, and fails if it can't", async () => {
  const f = await nearEndOfHold("vm");
  await elapse([f.payer, f.student], 3 * HOUR);
  await settle(f);
  const { default: real } = jest.requireActual(
    "@cocalc/server/messages/admin-alert",
  );
  (adminAlert as jest.Mock).mockImplementation(real);
  try {
    resetTestMessages();
    const sent = () =>
      testMessages.filter(({ body }) => body.includes(f.id)).length;
    const setAdmin = (groups: string[]) =>
      getPool().query("UPDATE accounts SET groups=$2 WHERE account_id=$1", [
        mockAdmin,
        groups,
      ]);
    // (on Postgres, other test files leave admins in the same database)
    await getPool().query(
      "UPDATE accounts SET groups=NULL WHERE 'admin'=ANY(groups) AND account_id<>$1",
      [mockAdmin],
    );
    await setAdmin([]);
    await expect(alertRetainedCourseStorage()).rejects.toThrow("no admin");
    await setAdmin(["admin"]);
    const send = jest
      .spyOn(require("@cocalc/server/messages/send"), "default")
      .mockRejectedValueOnce(new Error("no database"));
    await expect(alertRetainedCourseStorage()).rejects.toThrow("no database");
    send.mockRestore();
    expect(sent()).toBe(0);
    await alertRetainedCourseStorage();
    expect(sent()).toBe(1);
    expect(testMessages.at(-1)?.to_ids).toEqual([mockAdmin]);
    await elapse([f.payer, f.student], HOUR);
    await alertRetainedCourseStorage();
    expect(sent()).toBe(1);
  } finally {
    (adminAlert as jest.Mock).mockReset();
  }
});

describe("a deletion that an older worker queued because the funding ended", () => {
  beforeEach(async () => {
    for (const [provider] of [
      [deleteProviderComputeVm],
      [deleteProviderComputeVolume],
    ])
      (provider as jest.Mock).mockRejectedValue(new Error("refused"));
    await getPool().query("DELETE FROM compute_resource_work");
  });

  /** As the older worker left it. */
  async function queued(kind: string) {
    const f = await nearEndOfHold(kind);
    await elapse([f.payer, f.student], 3 * HOUR);
    await settle(f);
    await getPool().query("DELETE FROM compute_resource_work");
    const { funding_epoch } = (await f.read()).metadata.billing.course_funding;
    const vm = kind === "vm";
    await getPool().query(
      `UPDATE ${vm ? "compute_vms" : "compute_volumes"} SET desired_state='deleted',state='deleting' WHERE id=$1`,
      [f.id],
    );
    await enqueueComputeWork({
      resource_kind: vm ? "vm" : "volume",
      resource_id: f.id,
      action: vm ? "delete" : "delete_volume",
      idempotency_key: `${vm ? "course-delete" : "course-volume-delete"}:${f.id}:${funding_epoch}`,
      payload: { funding_epoch },
    });
    const update = (set: string) =>
      getPool().query(
        `UPDATE compute_resource_work SET ${set} WHERE resource_id=$1`,
        [f.id],
      );
    return { ...f, update };
  }

  const reconciliation = async () => {
    await enqueueComputeReconciliation();
    await enqueueComputeVolumeReconciliation();
  };

  // (on Postgres, other test files leave resources in the same database)
  const asked = () =>
    [deleteProviderComputeVm, deleteProviderComputeVolume].flatMap((f) =>
      (f as jest.Mock).mock.calls.filter(([{ owner_account_id }]) =>
        owners.includes(owner_account_id),
      ),
    ).length;
  /** A worker handles what is queued, one item for each resource. Returns how
   * many deletions the provider was asked for. */
  async function run(): Promise<number> {
    const before = asked();
    const worker_id = "worker";
    for (const row of await claimComputeWork({ worker_id, limit: 100 })) {
      const { id, attempt } = row;
      let error: string | undefined;
      await runWithComputeWorkLease({ id, worker_id, attempt }, async () => {
        try {
          await handleComputeWork(row);
        } catch (err) {
          error = `${err}`;
        }
      });
      await finishComputeWork({
        id,
        worker_id,
        attempt,
        state: error ? "failed" : "done",
        error,
      });
    }
    return asked() - before;
  }

  const userDeletes = async (f: Awaited<ReturnType<typeof queued>>) => {
    const { name } = await f.read();
    const opts = {
      account_id: f.student,
      id_or_name: f.id,
      confirm_name: name,
      idempotency_key: randomUUID(),
    };
    if (f.kind === "vm") await deleteVm(opts);
    else await deleteVolume(opts);
  };

  const verdicts = async (f: { id: string }) =>
    await query(
      "SELECT status,actor_kind,idempotency_key FROM compute_resource_events WHERE resource_id=$1 AND action='funding_delete' ORDER BY created_at",
      [f.id],
    );

  const HELD =
    "DELETION HELD, an old worker may have begun it when the funding ended";

  describe.each(["vm", "volume"])("%s", (kind) => {
    const kept = {
      state: kind === "vm" ? "stopped" : "ready",
      desired_state: kind === "vm" ? "stopped" : "ready",
      deleted_at: null,
    };
    const deletion = kind === "vm" ? "delete" : "delete_volume";

    it("is taken back, for good", async () => {
      const f = await queued(kind);
      expect((await retained(f))?.problems).toEqual(["DELETION NOT CONFIRMED"]);
      expect(await run()).toBe(0);
      expect(await f.read()).toMatchObject(kept);
      expect((await retained(f))?.problems).toEqual([]);
      const events = await verdicts(f);
      expect(events).toEqual([
        {
          status: "kept",
          actor_kind: "worker",
          idempotency_key: expect.stringContaining(`-delete:${f.id}:`),
        },
      ]);
      // the same work again, and other work
      await f.update("state='queued'");
      expect(await run()).toBe(0);
      await reconciliation();
      expect(await run()).toBe(0);
      expect(await f.read()).toMatchObject(kept);
      expect(await verdicts(f)).toEqual(events);
      // until its user deletes it
      await userDeletes(f);
      expect(await run()).toBe(1);
    });

    it("is taken back by other work that comes first", async () => {
      const f = await queued(kind);
      await reconciliation();
      await f.update(
        `not_before=CASE WHEN action='${deletion}' THEN NOW()+interval '1 minute' END`,
      );
      expect(await run()).toBe(0);
      expect(await f.read()).toMatchObject(kept);
      expect(
        await query(
          "SELECT state FROM compute_resource_work WHERE resource_id=$1 AND action=$2",
          [f.id, deletion],
        ),
      ).toEqual([{ state: "done" }]);
    });

    it("goes ahead once if its user asks for it too", async () => {
      const f = await queued(kind);
      await userDeletes(f);
      expect(
        await query(
          "SELECT action,payload FROM compute_resource_work WHERE resource_id=$1",
          [f.id],
        ),
      ).toEqual([{ action: deletion, payload: {} }]);
      expect(await run()).toBe(1);
      expect(await work(f.id)).toEqual([deletion]);
      // and again after a failure
      await reconciliation();
      expect(await run()).toBe(1);
      expect((await f.read()).desired_state).toBe("deleted");
    });

    // The API writes in one transaction, so a worker decides before it or after
    // it. Here at each step of the worker.
    it.each(["is claimed", "is being taken back", "was taken back"])(
      "goes ahead if its user asks when it %s",
      async (step) => {
        const f = await queued(kind);
        const [row] = await claimComputeWork({ worker_id: "a", limit: 100 });
        const lease = { id: row.id, worker_id: "a", attempt: row.attempt };
        const handle = () =>
          runWithComputeWorkLease(lease, () => handleComputeWork(row));
        if (step === "is claimed") {
          await userDeletes(f);
          await expect(handle()).rejects.toThrow("refused");
          expect(asked()).toBe(1);
          expect(await verdicts(f)).toEqual([]);
        } else if (step === "was taken back") {
          await handle();
          expect(await f.read()).toMatchObject(kept);
          await userDeletes(f);
        } else {
          // Both want the row, in either order.
          await Promise.allSettled([handle(), userDeletes(f)]);
        }
        expect((await f.read()).desired_state).toBe("deleted");
        await finishComputeWork({ ...lease, state: "done" });
        // the user's own work, which nothing took back
        expect(await run()).toBe(1);
      },
    );

    it("is decided only by the worker that has the work", async () => {
      const f = await queued(kind);
      const [row] = await claimComputeWork({ worker_id: "a", limit: 100 });
      // It stalled, and the work was given to another one.
      await f.update("attempt=1,locked_by='b'");
      await expect(
        runWithComputeWorkLease(
          { id: row.id, worker_id: "a", attempt: row.attempt },
          () => handleComputeWork(row),
        ),
      ).rejects.toThrow("lease was lost");
      expect(await f.read()).toMatchObject({ state: "deleting" });
      expect(await verdicts(f)).toEqual([]);
      // Other work isn't handled meanwhile. If it were, it takes nothing back:
      // the deletion may be under way.
      await enqueueComputeWork({
        resource_kind: kind as "vm" | "volume",
        resource_id: f.id,
        action: kind === "vm" ? "reconcile" : "reconcile_volume",
        idempotency_key: "other",
      });
      expect(await run()).toBe(0);
      expect(await verdicts(f)).toEqual([]);
      const [other] = await query(
        "UPDATE compute_resource_work SET state='in_progress',locked_by='c' WHERE resource_id=$1 AND idempotency_key='other' RETURNING *",
        [f.id],
      );
      await runWithComputeWorkLease(
        { id: other.id, worker_id: "c", attempt: other.attempt },
        () => handleComputeWork(other),
      );
      expect((await verdicts(f)).map(({ status }) => status)).toEqual(["held"]);
      expect(asked()).toBe(0);
    });

    it.each([
      ["was begun and given back", "attempt=1", false],
      ["failed", "state='failed'", true],
      ["was done", "state='done'", true],
      [
        "came after other work that was done",
        `state=CASE WHEN action='${deletion}' THEN 'queued' ELSE 'done' END`,
        true,
      ],
    ])(
      "is neither finished nor taken back if it %s",
      async (_, set, reconcile) => {
        const f = await queued(kind);
        if (reconcile) await reconciliation();
        await f.update(
          set.includes("CASE")
            ? set
            : `${set.replace(/=(.*)/, `=CASE WHEN action='${deletion}' THEN $1 ELSE ${set.split("=")[0]} END`)}`,
        );
        for (let i = 0; i < 3; i++) {
          expect(await run()).toBe(0);
          expect(await f.read()).toMatchObject({
            desired_state: "deleted",
            deleted_at: null,
          });
          expect((await retained(f))?.problems).toEqual([HELD]);
          await reconciliation();
        }
        expect((await verdicts(f)).map(({ status }) => status)).toEqual([
          "held",
        ]);
        await userDeletes(f);
        expect(await run()).toBe(1);
      },
    );

    it("goes ahead if something else wants it too, or it isn't the deadline's", async () => {
      const f = await queued(kind);
      await getPool().query(
        `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'other','{}','queued',0,NOW(),NOW())`,
        [randomUUID(), kind, f.id, deletion],
      );
      expect(await run()).toBe(1);
      const g = await queued(kind);
      await g.update("idempotency_key='other'");
      expect(await run()).toBe(1);
      // An older hub queued nothing for its user's request, but recorded it.
      const h = await queued(kind);
      await getPool().query(
        `INSERT INTO compute_resource_events (id,resource_kind,resource_id,owner_account_id,actor_kind,action,idempotency_key,status,created_at)
         VALUES ($1,$2,$3,$4,'human','delete','other','requested',NOW())`,
        [randomUUID(), kind, h.id, h.student],
      );
      expect(await run()).toBe(1);
    });

    it("is not repeated for a user who asked while it was done", async () => {
      const f = await queued(kind);
      const [row] = await claimComputeWork({ worker_id: "old", limit: 100 });
      await userDeletes(f);
      const table = kind === "vm" ? "compute_vms" : "compute_volumes";
      await getPool().query(
        `UPDATE ${table} SET state='deleted',deleted_at=NOW() WHERE id=$1`,
        [f.id],
      );
      const { deleted_at } = await f.read();
      await finishComputeWork({
        id: row.id,
        worker_id: "old",
        attempt: row.attempt,
        state: "done",
      });
      expect(await work(f.id)).toEqual([deletion, deletion]);
      expect(await run()).toBe(0);
      expect(await f.read()).toMatchObject({ state: "deleted", deleted_at });
    });

    it("can't be requested for what was deleted or attached meanwhile", async () => {
      const f = await queued(kind);
      const resource = (await f.read()) as any;
      const request = () =>
        requestComputeDeletion({
          kind: kind as "vm" | "volume",
          resource,
          actor_account_id: f.student,
          actor_kind: "human",
          idempotency_key: "x",
        });
      if (kind === "volume") {
        await getPool().query(
          "UPDATE compute_volumes SET attachment_state='reserved' WHERE id=$1",
          [f.id],
        );
        await expect(request()).rejects.toThrow("attached");
      }
      await getPool().query(
        `UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"} SET deleted_at=NOW() WHERE id=$1`,
        [f.id],
      );
      await expect(request()).rejects.toThrow("already deleted");
      expect(
        await query(
          "SELECT id FROM compute_resource_events WHERE resource_id=$1 AND action='delete'",
          [f.id],
        ),
      ).toEqual([]);
    });

    it("goes ahead if it was paid for personally", async () => {
      const f = await queued(kind);
      await getPool().query(
        `UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"} SET metadata=jsonb_set(metadata,'{billing,course_funding,binding,source,kind}','"personal"') WHERE id=$1`,
        [f.id],
      );
      expect(await run()).toBe(1);
    });
  });

  it("goes ahead for a VM at the deadline its user set", async () => {
    const f = await queued("vm");
    await getPool().query(
      "UPDATE compute_vms SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [f.id],
    );
    expect(await run()).toBe(1);
  });
});

it("never reverses a posted charge by rounding", async () => {
  const f = await vmFixture("gcp");
  const binding = courseVmBinding(await f.read());
  // Egress above its allowance, and usage that grows in small steps: the sum
  // and its allocated part are rounded separately.
  const start = Date.now() - 10 * 60_000;
  await getPool().query(
    `UPDATE compute_funding_reservations SET dispatched_at=$2,
      pricing_snapshot=jsonb_set(pricing_snapshot,'{request,hourly_cost_usd}','"0.36"') WHERE resource_id=$1`,
    [f.id, new Date(start)],
  );
  const egress = Math.round((Number(binding.egress_usd) + 0.004) * 1e10);
  const settle = (seconds: number, bytes: number) =>
    settleComputeVmFundingLocal({
      account_id: f.payer,
      binding,
      running_started_at: new Date(start).toISOString(),
      meter_as_of: new Date(start + seconds * 1000).toISOString(),
      running_until: new Date(start + seconds * 1000).toISOString(),
      public_egress_bytes: bytes,
      egress_complete_through: new Date(start + seconds * 1000).toISOString(),
    });
  let last = 0;
  // $0.0001 a second
  for (let seconds = 1; seconds <= 400; seconds += 7) {
    const { charged_usd } = await settle(
      seconds,
      egress + Math.floor(seconds / 60) * 7_000_000,
    );
    expect(Number(charged_usd)).toBeGreaterThanOrEqual(last);
    last = Number(charged_usd);
    const exact =
      seconds * 0.0001 + (egress + Math.floor(seconds / 60) * 7_000_000) / 1e10;
    expect(Math.abs(last - exact)).toBeLessThan(0.00501);
  }
  expect((await charged(f)).payer).toBeCloseTo(last, 9);
  expect((await audit(f)).map(({ code }) => code)).not.toContain(
    "reservation_purchase_mismatch",
  );
});

it("still deletes a course VM at the deadline its user set", async () => {
  const f = await vmFixture();
  await endOfFunding(f);
  await getPool().query(
    "UPDATE compute_vms SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [f.id],
  );
  await elapse([f.payer, f.student], 80 * HOUR);
  await f.sweep();
  await enqueueExpiredComputeVms();
  expect(await work(f.id)).toEqual(["stop", "delete"]);
  expect((await f.read()).desired_state).toBe("deleted");
});

it("still deletes what was paid for personally when its funding ends", async () => {
  const vm = await vmFixture();
  await endOfFunding(vm);
  const volume = await volumeFixture();
  // Only the kind of the source decides; the deadlines are local state.
  for (const [table, id] of [
    ["compute_vms", vm.id],
    ["compute_volumes", volume.id],
  ])
    await getPool().query(
      `UPDATE ${table} SET metadata=jsonb_set(metadata,'{billing,course_funding,binding,source,kind}','"personal"') WHERE id=$1`,
      [id],
    );
  await elapse([vm.student, volume.student], 80 * HOUR);
  expect(await enforceCourseVmFunding(await vm.read())).toBe("delete");
  await enqueueCourseFundingDeadlines();
  await enqueueCourseVolumeDeadlines();
  expect(await work(vm.id)).toEqual(["stop", "delete"]);
  expect(await work(volume.id)).toEqual(["delete_volume"]);
  expect((await vm.read()).desired_state).toBe("deleted");
  expect((await volume.read()).desired_state).toBe("deleted");
  expect(publicVmFundingStatus(await vm.read())).toHaveProperty(
    "storage_delete_at",
  );
  // (in SQL too: what is paid for personally is not in the alert)
  expect(await retained(volume)).toBeUndefined();
});

it("stops a VM whose funding ended however many others are kept", async () => {
  const kept = await vmFixture();
  await endOfFunding(kept);
  await elapse([kept.payer, kept.student], 80 * HOUR);
  // one sweep handles 100 VMs
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,provider,instance_generation,state,desired_state,stopped_at,metadata)
     SELECT ids.id,owner_account_id,owning_bay_id,name,provider,instance_generation,state,desired_state,stopped_at,
       jsonb_set(metadata,'{billing,course_funding,binding,resource_id}',to_jsonb(ids.id::text))
     FROM compute_vms,(SELECT gen_random_uuid() AS id FROM generate_series(1,100)) ids WHERE compute_vms.id=$1`,
    [kept.id],
  );
  const f = await vmFixture();
  await elapse([f.payer, f.student], 30);
  await enqueueCourseFundingDeadlines();
  expect(await work(f.id)).toEqual(["stop"]);
});
