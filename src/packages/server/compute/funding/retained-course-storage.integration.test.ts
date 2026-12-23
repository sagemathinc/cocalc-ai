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
import { enqueueExpiredComputeVms, getComputeVmById } from "../db";
import { requestScheduledVmState } from "../scheduled-stop";
import { getComputeVolumeById } from "../volume-db";
import { withFundingAccountTransaction } from "./backing";
import { finalizeClosingCourseFundingPoolInTransaction } from "./pool-lifecycle";
import { createCourseFundingPoolInTransaction } from "./pools";
import { auditFundingSnapshot } from "./reconciliation";
import {
  alertRetainedCourseStorage,
  recordRetainedCourseStorage,
} from "./retained-course-storage";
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
  getServerSettings: async () => ({ compute_vm_course_funding_enabled: true }),
}));

const HOUR = 60;
const RUN = 0.2;
const STORAGE = 0.1; // charged per hour, stopped
const PROVIDER = 0.08; // what the site itself pays

const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
const fixtures = fundingResourceFixtures();
const owners: string[] = [];
let stopRollout: (() => void) | undefined;
beforeAll(async () => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "retained-storage-test";
  await before({ noConat: true });
  stopRollout = await enableTestSponsorshipRollout();
}, 60_000);
afterEach(async () => {
  jest.clearAllMocks();
  await fixtures.cleanup();
  for (const table of ["compute_vms", "compute_volumes"])
    await getPool().query(
      `DELETE FROM ${table} WHERE owner_account_id=ANY($1::uuid[])`,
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

const siteUsage = async (f: Resource) =>
  (
    await query(
      "SELECT resource_kind,usage_kind,quantity,provider_cost_usd,started_at,ended_at,metadata,owner_account_id FROM compute_site_funded_usage WHERE resource_id=$1 ORDER BY started_at",
      [f.id],
    )
  ).map((row) => ({
    ...row,
    hours: Number(row.quantity) / 3600,
    cost: Number(row.provider_cost_usd),
  }));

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
  expect(await siteUsage(f)).toEqual([]);
  await alertRetainedCourseStorage();
  expect(adminAlert).not.toHaveBeenCalledWith(
    expect.objectContaining({ body: expect.stringContaining(f.id) }),
  );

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

  // every hour after the reserve is site-funded usage, once
  const usage = await siteUsage(f);
  const hours = usage.reduce((sum, row) => sum + row.hours, 0);
  const cost = usage.reduce((sum, row) => sum + row.cost, 0);
  const deadline = Date.parse(
    courseVmBinding(await f.read()).storage_delete_at,
  );
  expect(hours).toBeCloseTo((Date.now() - deadline) / 3600_000, 1);
  expect(cost).toBeCloseTo(hours * PROVIDER, 4);
  expect(usage[0]).toMatchObject({
    resource_kind: "vm",
    usage_kind: "stopped",
    owner_account_id: f.student,
    metadata: { reason: "course-funding-ended" },
  });
  // (`elapse` doesn't move recorded usage, so only its length is compared)

  await f.sweep();
  expect((await siteUsage(f)).length).toBe(usage.length);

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
  expect(alert).toMatchObject({ dedupMinutes: 24 * 60, dedupBySubject: true });
  expect(alert.body).toContain(
    `VM kept-vm (${f.id}), account ${f.student}: $${(PROVIDER * 730).toFixed(2)}/month`,
  );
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
  const usage = await siteUsage(f);
  const status = publicVolumeFundingStatus(await f.read())!;
  expect(status).not.toHaveProperty("storage_delete_at");
  expect(usage[0]).toMatchObject({
    resource_kind: "volume",
    usage_kind: "storage",
  });
  expect(usage.reduce((sum, row) => sum + row.hours, 0)).toBeCloseTo(
    (Date.now() - Date.parse(status.storage_funded_until!)) / 3600_000,
    1,
  );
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
  // the site's part goes on without the pool
  const before = (await siteUsage(f)).length;
  await elapse([f.payer, f.student], HOUR);
  await f.sweep();
  expect((await siteUsage(f)).length).toBe(before + 1);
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

const alertBody = async (): Promise<string> => {
  (adminAlert as jest.Mock).mockClear();
  await alertRetainedCourseStorage();
  return (adminAlert as jest.Mock).mock.calls[0]?.[0].body ?? "";
};

const alertLine = async (id: string) =>
  (await alertBody()).split("\n").find((line) => line.includes(id));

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
    const line = await alertLine(f.id);
    expect(line).toBeDefined();
    expect(line).not.toContain("SETTLEMENT FAILING");
  },
);

it.each([0.5, 1.5])(
  "leaves a pool that is short by %s of a hold what its other reservations have",
  async (part) => {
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
    await elapse([f.payer, f.student], 3 * HOUR);
    await settle(f);
    expect(await left(f.id)).toBe(0);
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

it.each(["vm", "volume"])(
  "reports a kept %s whose settlement keeps failing, and records what the site pays",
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
    await elapse([f.payer, f.student], 75);
    await expect(settle(f)).rejects.toThrow("Backing is missing");
    expect((await reserved(f))[0]).toBeGreaterThan(0);
    expect(await charged(f)).toEqual(spent);
    const [first] = await siteUsage(f);
    expect(first.cost).toBeCloseTo(first.hours * PROVIDER, 6);
    let line = await alertLine(f.id);
    expect(line).toContain(`$${(PROVIDER * 730).toFixed(2)}/month`);
    expect(line).toContain("SETTLEMENT FAILING");
    // (other suites can leave VMs in this database, so not the number)
    expect(await alertBody()).toMatch(/^Settlement keeps failing for \d+ of/m);

    // the site's part goes on, and nothing is charged for it later
    await elapse([f.payer, f.student], 24 * HOUR);
    await expect(settle(f)).rejects.toThrow("Backing is missing");
    expect((await siteUsage(f)).length).toBe(2);
    await setBacking(backing.remaining_usd);
    await settle(f);
    expect(await reserved(f)).toEqual([0, 0]);
    expect((await charged(f)).payer).toBeLessThan(72.6 * STORAGE + 0.5 * RUN);
    expect((await siteUsage(f)).length).toBe(2);
    expect(await audit(f)).toEqual([]);
    line = await alertLine(f.id);
    expect(line).toBeDefined();
    expect(line).not.toContain("SETTLEMENT FAILING");
  },
);

it("reports a kept VM that is not settled at all, but not at the first failure", async () => {
  const f = await nearEndOfHold("vm");
  const settled = (minutes: number) =>
    getPool().query(
      "UPDATE compute_vms SET billing_updated_at=clock_timestamp()-$2*interval '1 minute' WHERE id=$1",
      [f.id, minutes],
    );
  // the course still pays
  await settled(75);
  expect(await alertLine(f.id)).toBeUndefined();
  await elapse([f.payer, f.student], 75);
  // the hold has ended, and nothing was recorded
  expect(await siteUsage(f)).toEqual([]);
  expect(await alertLine(f.id)).toContain("SETTLEMENT FAILING");
  await settled(50);
  expect(await alertLine(f.id)).toBeUndefined();
});

it("holds a GCP VM's credit until the egress of its run is measured", async () => {
  const f = await vmFixture("gcp");
  await endOfFunding(f);
  await elapse([f.payer, f.student], 73 * HOUR);
  await f.sweep();
  expect((await reserved(f))[0]).toBeGreaterThan(0);
  const vm = await f.read();
  await meterCourseVm(vm, false, {
    bytes: 1_000_000_000,
    complete_through: vm.stopped_at!.toISOString(),
    finalized: false,
  });
  expect(await reserved(f)).toEqual([0, 0]);
  expect(await work(f.id)).toEqual(["stop"]);
});

it("restarts a kept VM on its course's funding, which ends the site's part", async () => {
  const f = await vmFixture();
  await endOfFunding(f);
  await elapse([f.payer, f.student], 80 * HOUR);
  await f.sweep();
  const spent = await charged(f);
  const kept = (await siteUsage(f)).length;
  expect(kept).toBe(1);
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
  expect((await siteUsage(f)).length).toBe(kept);
  expect(await charged(f)).toEqual(spent);
  expect(await audit(f)).toEqual([]);
  await alertRetainedCourseStorage();
  expect(adminAlert).not.toHaveBeenCalledWith(
    expect.objectContaining({ body: expect.stringContaining(f.id) }),
  );
});

it("records the site's part up to a kept resource's deletion, and closes it", async () => {
  for (const f of [await vmFixture(), await volumeFixture()]) {
    if ("stopped" in f) await endOfFunding(f as any);
    else {
      await elapse([f.payer, f.student], 30);
      await f.sweep();
    }
    await elapse([f.payer, f.student], 80 * HOUR);
    await f.sweep();
    const table = f.kind === "vm" ? "compute_vms" : "compute_volumes";
    await getPool().query(
      `UPDATE ${table} SET desired_state='deleted',state='deleted',deleted_at=clock_timestamp() WHERE id=$1`,
      [f.id],
    );
    const meter = async () => {
      if (f.kind === "vm") await meterCourseVm((await f.read()) as any, true);
      else await meterCourseVolume((await f.read()) as any);
    };
    await meter();
    const usage = await siteUsage(f);
    const { deleted_at, billing_state } = await f.read();
    expect(usage.at(-1).ended_at).toEqual(deleted_at);
    expect(billing_state).toBe("closed");
    await meter();
    expect((await siteUsage(f)).length).toBe(usage.length);
  }
});

it("records and reports nothing for a VM that never ran", async () => {
  const f = await vmFixture();
  await getPool().query(
    "UPDATE compute_vm_instances SET running_at=NULL WHERE vm_id=$1",
    [f.id],
  );
  await endOfFunding(f);
  await elapse([f.payer, f.student], 80 * HOUR);
  await f.sweep();
  expect(await reserved(f)).toEqual([0, 0]);
  expect(await charged(f)).toEqual({ payer: 0, student: 0 });
  expect(await siteUsage(f)).toEqual([]);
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
  await alertRetainedCourseStorage();
  expect(adminAlert).not.toHaveBeenCalledWith(
    expect.objectContaining({ body: expect.stringContaining(f.id) }),
  );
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
  const kept = await volume.read();
  await recordRetainedCourseStorage({
    kind: "volume",
    resource: kept,
    held_until: kept.created_at,
    until: new Date(),
    rate: stoppedRate,
  });
  expect(await siteUsage(volume)).toEqual([]);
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
