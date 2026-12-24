/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What a course-funded VM or volume holds on its grant while its rolling
// authorization is renewed: the real cost of the authorized period plus 72 h
// of protected storage, rounded up once, however many renewals there were.

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { toDecimal } from "@cocalc/util/money";
import { getComputeVmById } from "../db";
import { getComputeVolumeById } from "../volume-db";
import { handleComputeWork } from "../worker";
import { withFundingAccountTransaction } from "./backing";
import { createCourseFundingPoolInTransaction } from "./pools";
import { auditFundingSnapshot } from "./reconciliation";
import {
  checkComputeVmFundingLocal,
  renewedVmFundingHold,
  VM_FUNDING_MARGIN_MS,
  VM_FUNDING_STORAGE_MS,
} from "./vm-reservations";
import {
  enforceCourseVmFunding,
  meterCourseVm,
  requireCourseVmService,
  reserveCourseVmLaunch,
} from "./vm-funding";
import {
  courseVolumeBinding,
  endCourseVolumeService,
  enforceCourseVolumeFunding,
  enqueueCourseVolumeDeadlines,
  meterCourseVolume,
  requireCourseVolumeService,
  reserveCourseVolume,
} from "./volume-funding";
import * as exposure from "./exposure";
import { elapse, observeRunning } from "./__tests__/elapse";
import {
  setPolicy,
  setPolicyReadinessFailure,
} from "./__tests__/policy-source";
import { fundingResourceFixtures } from "./__tests__/resource-fixtures";
import { enableTestSponsorshipRollout } from "./__tests__/rollout-fixture";

jest.mock("@cocalc/server/project-host/admission", () =>
  require("./__tests__/policy-source").mockPolicySource(),
);
jest.mock("../provider", () => ({
  inspectProviderComputeVolume: async () => ({ size_gb: 1, users: [] }),
}));
let payerIsDown = false;
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => {
    if (payerIsDown) throw new Error("timeout");
    return {
      home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
    };
  },
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ compute_vm_course_funding_enabled: true }),
}));

const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
const fixtures = fundingResourceFixtures();
const owners: string[] = [];
let stopRollout: (() => void) | undefined;
beforeAll(async () => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "renewal-hold-test";
  await before({ noConat: true });
  stopRollout = await enableTestSponsorshipRollout();
}, 60_000);
afterEach(async () => {
  // (their holds count against the site's exposure limit)
  await fixtures.cleanup();
  await getPool().query(
    "DELETE FROM compute_vms WHERE owner_account_id=ANY($1::uuid[])",
    [owners],
  );
  await getPool().query(
    "DELETE FROM compute_volumes WHERE owner_account_id=ANY($1::uuid[])",
    [owners],
  );
});
afterAll(async () => {
  stopRollout?.();
  await after();
  if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
});

const GB_HOUR = 0.05 / 730; // 0.05 per GB-month

async function course(
  amount_usd: string,
  lane: "prepaid" | "postpaid" = "prepaid",
) {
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
        lane,
        amount_usd,
        allow_overcommit: false,
        starts_at: new Date(Date.now() - 1000).toISOString(),
        ends_at: new Date(Date.now() + 150 * 86400_000).toISOString(),
        recipients: [{ beneficiary_account_id: student, amount_usd }],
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
type Course = Awaited<ReturnType<typeof course>>;

async function insertVm(c: Course, id: string, billing: object, home?: string) {
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,provider,instance_generation,state,desired_state,
      home_volume_id,metadata,effective_pricing_model,created_at)
    VALUES ($1,$2,$3,'renewal-test',$4,1,'ready','running',$5,$6,'on_demand',NOW())`,
    [
      id,
      c.student,
      getConfiguredBayId(),
      (billing as any).provider ?? "nebius",
      home ?? null,
      { billing },
    ],
  );
}

/** A course-funded disk at `rate` per hour, in service, with an attached VM. */
async function volumeFixture(rate: number, amount_usd = "10") {
  const c = await course(amount_usd);
  const id = randomUUID();
  const vm = randomUUID();
  await getPool().query(
    `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,role,funding_mode,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
    VALUES ($1,'renewal-test',$2,$3,'nebius','region','home','account-prepaid',1,1,1,'ready','ready','detached',0,NOW(),$4)`,
    [
      id,
      c.student,
      getConfiguredBayId(),
      {
        billing: {
          rate: { hourly_cost_usd: rate.toFixed(10), pricing_snapshot: {} },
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
  await insertVm(c, vm, {}, id);
  return {
    ...c,
    id,
    vm,
    read,
    egress: 0,
    run: rate,
    storage: rate,
    sweep: async () => enforceCourseVolumeFunding(await read()),
  };
}

/** A course-funded VM, running. */
async function vmFixture(
  run: number,
  storage: number,
  amount_usd = "10",
  provider: "gcp" | "nebius" = "nebius",
  lane: "prepaid" | "postpaid" = "prepaid",
  of?: Course,
) {
  const c = of ?? (await course(amount_usd, lane));
  const id = randomUUID();
  await insertVm(c, id, {
    provider,
    course_funding: { source: c.source, funding_epoch: randomUUID() },
    running_rates: {
      on_demand: { hourly_cost_usd: run.toFixed(10), pricing_snapshot: {} },
    },
    stopped_rate: { hourly_cost_usd: storage.toFixed(10) },
  });
  const read = async () => (await getComputeVmById(id))!;
  await requireCourseVmService(await reserveCourseVmLaunch(await read()), true);
  await getPool().query(
    "INSERT INTO compute_vm_instances (id,vm_id,generation,running_at) VALUES ($1,$2,1,clock_timestamp())",
    [randomUUID(), id],
  );
  let bytes = 0;
  const egress = () =>
    provider === "gcp"
      ? {
          bytes: (bytes += 7_000_000),
          complete_through: new Date().toISOString(),
          finalized: false,
        }
      : undefined;
  return {
    ...c,
    id,
    read,
    egress: provider === "gcp" ? 1 : 0,
    run,
    storage,
    bytes: () => bytes,
    sweep: async () => {
      await observeRunning(id);
      await meterCourseVm(await read(), false, egress());
      const action = await enforceCourseVmFunding(await read());
      if (action) throw Error(`VM ${action}`);
      await meterCourseVm(await read());
    },
  };
}
type Fixture =
  | Awaited<ReturnType<typeof volumeFixture>>
  | Awaited<ReturnType<typeof vmFixture>>;

const started = new Set<string>();

/** `hours` of rolling service: a renewal every 10.5 minutes, as the sweep
 * makes them (the first authorization is 5 minutes longer). Returns the hours
 * served. */
async function serve(
  f: Fixture,
  hours: number,
  each: () => Promise<void> = async () => {},
) {
  let served = 0;
  let renewals = 0;
  while (served < hours) {
    const minutes = started.has(f.id) ? 10.5 : 15.5;
    started.add(f.id);
    await elapse([f.payer, f.student], minutes);
    served += minutes / 60;
    await each();
    const before = await reservation(f);
    await f.sweep();
    const after = await reservation(f);
    if (+after.authorized_until === +before.authorized_until) continue;
    renewals++;
    // (a volume is renewed before it is metered; a VM's last metered time is
    //  the provider's observation, the same before and after)
    expectExactHold(f, after, "vm" in f ? before : after);
  }
  expect(renewals).toBeGreaterThan(0);
  return served;
}

async function reservation(f: Fixture) {
  const {
    rows: [row],
  } = await getPool().query(
    "SELECT * FROM compute_funding_reservations WHERE resource_id=$1",
    [f.id],
  );
  return row;
}

/** Each part of the hold is its true need rounded up to a cent, exactly:
 * never below it, and less than a cent above it.
 * - the run, from the start of the reservation to the renewed end;
 * - the protected storage, from the last metered time to 72 hours (and the
 *   shutdown margin) after that end. */
function expectExactHold(f: Fixture, row: any, meteredBefore: any) {
  const { binding } = row.pricing_snapshot;
  const { meter } = meteredBefore.pricing_snapshot;
  const start = Math.min(+row.created_at, +row.dispatched_at);
  const until = +row.authorized_until;
  const cost = (rate: number, ms: number) =>
    toDecimal(rate.toFixed(10)).mul(ms).div(3600_000);
  const metered = meter?.running_started_at
    ? Date.parse(meter.running_until)
    : start;
  const run = cost(f.run, until - start);
  const storage = cost(
    f.storage,
    until - metered + VM_FUNDING_STORAGE_MS + VM_FUNDING_MARGIN_MS,
  );
  const heldStorage = toDecimal(binding.protected_usd);
  const heldRun = toDecimal(row.authorized_usd)
    .minus(heldStorage)
    .minus(binding.egress_usd);
  for (const [amount, need] of [
    [heldRun, run],
    [heldStorage, storage],
  ]) {
    const excess = amount.minus(need).toNumber();
    expect(excess).toBeGreaterThanOrEqual(0);
    expect(excess).toBeLessThan(0.01);
  }
}

async function held(f: Fixture) {
  const {
    rows: [row],
  } = await getPool().query(
    `SELECT r.*,g.reserved_usd AS grant_reserved,p.reserved_usd AS pool_reserved
      FROM compute_funding_reservations r JOIN compute_funding_grants g ON g.id=r.grant_id
      JOIN compute_funding_pools p ON p.id=r.pool_id WHERE r.resource_id=$1`,
    [f.id],
  );
  const { binding } = row.pricing_snapshot;
  const authorized = Number(row.authorized_usd);
  const spent = Number(row.spent_usd);
  // the row, its binding, the grant and the pool agree
  expect(binding.authorized_usd).toBe(row.authorized_usd);
  expect(Number(row.grant_reserved)).toBeCloseTo(
    authorized - spent - Number(row.released_usd),
    9,
  );
  expect(row.pool_reserved).toBe(row.grant_reserved);
  const db = await getPool().connect();
  try {
    expect(
      (await auditFundingSnapshot(db, f.payer, getConfiguredBayId())).findings,
    ).toEqual([]);
  } finally {
    db.release();
  }
  return { authorized, spent, state: row.state };
}

const charges = async (f: Fixture) =>
  (
    await getPool().query(
      "SELECT cost FROM purchases WHERE account_id=$1 AND tag LIKE 'course-compute:%' ORDER BY id",
      [f.payer],
    )
  ).rows.map(({ cost }) => Number(cost));

describe.each([
  ["a 1 GB disk", 48, () => volumeFixture(GB_HOUR)],
  ["a 50 GB disk", 24, () => volumeFixture(50 * GB_HOUR)],
  ["a VM", 48, () => vmFixture(0.0731, 0.0083)],
  [
    "a VM with metered egress",
    12,
    () => vmFixture(0.0731, 0.0083, "10", "gcp"),
  ],
] as const)("renewals of %s for %d hours", (_name, duration, make) => {
  it("hold what it needs, not a rounded slice for each renewal", async () => {
    const f = await make();
    // (serve checks every renewal)
    const hours = await serve(f, duration);
    const h = await held(f);
    const egress = "bytes" in f ? (f.bytes() / 1e9) * 0.1 : 0;
    expect(Math.abs(h.spent - (f.run * hours + egress))).toBeLessThan(0.0051);
  }, 180_000);
});

it("a grant that can pay for months keeps its disk in service", async () => {
  // 1 GB costs 0.05 a month: 1 is enough for over a year
  const f = await volumeFixture(GB_HOUR, "1");
  await serve(f, 10);
  let volume = await f.read();
  expect(volume.metadata.billing.course_funding.service_ended_at).toBe(
    undefined,
  );
  expect((await getComputeVmById(f.vm))!.desired_state).toBe("running");
  // four months later, renewed all along
  await elapse([f.payer, f.student], 120 * 24 * 60);
  await getPool().query(
    `UPDATE compute_funding_reservations SET authorized_until=NOW()+interval '9 minutes',
      pricing_snapshot=jsonb_set(jsonb_set(jsonb_set(pricing_snapshot,
        '{binding,authorized_until}',to_jsonb($2::text)),'{binding,stop_at}',to_jsonb($3::text)),
        '{binding,storage_delete_at}',to_jsonb($4::text)) WHERE resource_id=$1`,
    [
      f.id,
      new Date(Date.now() + 9 * 60_000).toISOString(),
      new Date(Date.now() + 4 * 60_000).toISOString(),
      new Date(Date.now() + 9 * 60_000 + 72 * 3600_000).toISOString(),
    ],
  );
  await getPool().query(
    `UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,binding}',
      (SELECT pricing_snapshot->'binding' FROM compute_funding_reservations WHERE resource_id=$1)) WHERE id=$1`,
    [f.id],
  );
  await meterCourseVolume(await f.read());
  await f.sweep();
  volume = await f.read();
  expect(volume.metadata.billing.course_funding.service_ended_at).toBe(
    undefined,
  );
  // 0.198 so far, and 72 h of storage under a cent
  const h = await held(f);
  expect(h.spent).toBeCloseTo(0.2, 9);
  expect(h.authorized).toBeCloseTo(0.21, 9);
}, 120_000);

it("an exhausted grant still ends service: the VM stops, and the disk is kept but no longer held for 72 h later", async () => {
  // 0.02/h: 72 h of storage is 1.45, which leaves about 7 hours of service
  const f = await volumeFixture(0.02, "1.6");
  let ended: number | undefined;
  for (let hour = 1; hour <= 12 && ended == null; hour++) {
    await serve(f, 0.9).catch(() => {});
    if (
      (await f.read()).metadata.billing.course_funding.service_ended_at != null
    )
      ended = hour;
  }
  expect(ended).toBeGreaterThanOrEqual(3);
  const vm = (await getComputeVmById(f.vm))!;
  expect(vm.desired_state).toBe("stopped");
  const work = async (id: string) =>
    (
      await getPool().query(
        "SELECT action FROM compute_resource_work WHERE resource_id=$1",
        [id],
      )
    ).rows.map(({ action }) => action);
  expect(await work(f.vm)).toEqual(["stop"]);
  expect(await work(f.id)).toEqual([]);
  await expect(
    requireCourseVolumeService(await f.read(), false, true),
  ).rejects.toThrow(/protected storage/);
  await elapse([f.payer, f.student], 73 * 60);
  await enqueueCourseVolumeDeadlines();
  await meterCourseVolume(await f.read());
  expect((await f.read()).desired_state).toBe("ready");
  expect(await work(f.id)).toEqual([]);
  expect(await budgets(f)).toMatchObject({ left: 0, pool: 0, grant: 0 });
}, 120_000);

describe("a payer that doesn't answer", () => {
  afterEach(() => {
    payerIsDown = false;
  });

  it("doesn't end the service of a disk before the time that is reserved is over", async () => {
    const f = await volumeFixture(0.01);
    const ended = async () =>
      (await f.read()).metadata!.billing.course_funding.service_ended_at;
    const vmIs = async () => (await getComputeVmById(f.vm))!.desired_state;
    // (also when it is to be renewed)
    for (const minutes of [0, 15.5]) {
      await elapse([f.payer, f.student], minutes);
      payerIsDown = true;
      await expect(f.sweep()).rejects.toThrow("timeout");
      expect(await ended()).toBeUndefined();
      await expect(
        handleComputeWork({
          resource_kind: "volume",
          resource_id: f.id,
          action: "reconcile_volume",
          payload: {},
        } as any),
      ).rejects.toThrow("timeout");
      await enqueueCourseVolumeDeadlines();
      expect(await ended()).toBeUndefined();
      expect(await vmIs()).toBe("running");
    }
    // it answers again: renewed
    payerIsDown = false;
    await f.sweep();
    await elapse([f.payer, f.student], 10);
    await enqueueCourseVolumeDeadlines();
    expect(await ended()).toBeUndefined();
    // it doesn't until the reserved time is over
    payerIsDown = true;
    await elapse([f.payer, f.student], 6);
    await enqueueCourseVolumeDeadlines();
    expect(await ended()).toBeDefined();
    expect(await vmIs()).toBe("stopped");
  });

  it("doesn't stop a VM before the time that is reserved is over", async () => {
    const f = await vmFixture(1, 0.01);
    const action = async () => await enforceCourseVmFunding(await f.read());
    for (const minutes of [0, 15.5]) {
      await elapse([f.payer, f.student], minutes);
      payerIsDown = true;
      expect(await action()).toBeUndefined();
    }
    payerIsDown = false;
    expect(await action()).toBeUndefined();
    payerIsDown = true;
    await elapse([f.payer, f.student], 10);
    expect(await action()).toBeUndefined();
    await elapse([f.payer, f.student], 6);
    expect(await action()).toBe("stop");
  });

  it("nor does a payment provider that doesn't, but one that says the payer has no payment method", async () => {
    const f = await vmFixture(1, 0.01, "10", "nebius", "postpaid");
    const action = async () => await enforceCourseVmFunding(await f.read());
    setPolicyReadinessFailure(f.payer, new Error("timeout"));
    try {
      for (const minutes of [0, 15.5]) {
        await elapse([f.payer, f.student], minutes);
        expect(await action()).toBeUndefined();
      }
      // (nothing new is authorized)
      await expect(
        vmFixture(1, 0.01, "10", "nebius", "postpaid", f),
      ).rejects.toMatchObject({ code: "funding_unavailable" });
      // (it can't be renewed)
      await elapse([f.payer, f.student], 5);
      expect(await action()).toBe("stop");
    } finally {
      setPolicyReadinessFailure(f.payer);
    }
    const g = await vmFixture(1, 0.01, "10", "nebius", "postpaid");
    setPolicy(g.payer, { has_payment_method: false });
    expect(await enforceCourseVmFunding(await g.read())).toBe("stop");
  });

  it("isn't one that refuses: that ends at once", async () => {
    const disk = await volumeFixture(0.01);
    const vm = await vmFixture(1, 0.01);
    await getPool().query(
      "UPDATE compute_funding_grants SET state='revoked' WHERE id=ANY($1::uuid[])",
      [[disk.source.grant_id, vm.source.grant_id]],
    );
    await disk.sweep();
    expect(
      (await disk.read()).metadata!.billing.course_funding.service_ended_at,
    ).toBeDefined();
    expect(await enforceCourseVmFunding(await vm.read())).toBe("stop");
  });
});

it("refuses a renewal that needs more than the grant has left, and changes nothing", async () => {
  const f = await volumeFixture(0.05);
  await elapse([f.payer, f.student], 15.5);
  const before = await reservation(f);
  await getPool().query(
    "UPDATE compute_funding_grants SET authorized_usd=spent_usd+reserved_usd+0.009 WHERE id=$1",
    [f.source.grant_id],
  );
  const renew = () =>
    checkComputeVmFundingLocal({
      account_id: f.payer,
      binding: before.pricing_snapshot.binding,
      renew_until: new Date(Date.now() + 20 * 60_000).toISOString(),
    });
  await expect(renew()).rejects.toThrow(
    /Course funding cannot cover the next service interval/,
  );
  expect(await reservation(f)).toEqual(before);
  // (the 5 minutes between the two authorizations need one cent more)
  await getPool().query(
    "UPDATE compute_funding_grants SET authorized_usd=spent_usd+reserved_usd+0.01 WHERE id=$1",
    [f.source.grant_id],
  );
  const renewed = await renew();
  expect(
    Number(renewed.authorized_usd) - Number(before.authorized_usd),
  ).toBeCloseTo(0.01, 9);
  await held(f);
});

it("adds nothing to a hold that is already too large, and returns the excess", async () => {
  const f = await volumeFixture(GB_HOUR);
  await serve(f, 1);
  // what 300 rounded slices left behind: 3 more for the run, 3 for storage
  await inflate(f, 6, 3);
  const reserved = (await held(f)).authorized;
  expect(reserved).toBeGreaterThan(6);
  await serve(f, 0.1);
  expect((await held(f)).authorized).toBeCloseTo(0.02, 9);
  const row = await budgets(f);
  expect(row.pool).toBeCloseTo(row.left, 9);
  expect(row.grant).toBeCloseTo(row.left, 9);
  expect(row.left).toBeGreaterThanOrEqual(row.protected);
  expect(row.protected).toBeGreaterThan(0);
});

it.each([
  ["as large as needed", 0],
  ["too large", 6],
])(
  "doesn't extend a hold that is already %s when the rollout doesn't admit service",
  async (_name, excess) => {
    const f = await volumeFixture(GB_HOUR);
    await serve(f, 1);
    if (excess) await inflate(f, excess, excess / 2);
    await elapse([f.payer, f.student], 10.5);
    const state = async () =>
      (
        await getPool().query(
          `SELECT to_jsonb(r) AS r,to_jsonb(p) AS p,to_jsonb(g) AS g,
            v.metadata#>'{billing,course_funding,binding}' AS binding
            FROM compute_funding_reservations r JOIN compute_funding_pools p ON p.id=r.pool_id
            JOIN compute_funding_grants g ON g.id=r.grant_id JOIN compute_volumes v ON v.id=r.resource_id
            WHERE r.resource_id=$1`,
          [f.id],
        )
      ).rows[0];
    const before = await state();
    for (const budget of [
      { limit_usd: "100", expires_at: Date.now() - 1 },
      { limit_usd: "0" },
    ]) {
      const load = jest
        .spyOn(exposure, "loadFundingExposureBudget")
        .mockResolvedValue(budget);
      try {
        // (what is authorized still runs)
        await requireCourseVolumeService(await f.read(), false, true);
        expect(load).toHaveBeenCalledTimes(1);
      } finally {
        load.mockRestore();
      }
      expect(await state()).toEqual(before);
    }
    // admitted again: extended without holding more
    await requireCourseVolumeService(await f.read(), false, true);
    const after = await state();
    expect(Date.parse(after.r.authorized_until)).toBeGreaterThan(
      Date.parse(before.r.authorized_until),
    );
    expect(after.binding.authorized_until).not.toBe(
      before.binding.authorized_until,
    );
    expect(Number(after.r.authorized_usd)).toBeCloseTo(
      Number(before.r.authorized_usd) - excess,
      9,
    );
  },
);

it.each(["pool", "grant"] as const)(
  "keeps an excess that the %s doesn't have set aside, and still renews",
  async (short) => {
    const f = await volumeFixture(GB_HOUR);
    await serve(f, 1);
    // the reservation holds 6 more, but one of the budgets has only 1 of it
    await inflate(f, 6, 3);
    await getPool().query(
      `UPDATE compute_funding_${short}s SET reserved_usd=reserved_usd-5
        WHERE id=(SELECT ${short}_id FROM compute_funding_reservations WHERE resource_id=$1)`,
      [f.id],
    );
    const before = await budgets(f);
    const { authorized_until } = await reservation(f);
    for (let i = 0; i < 2; i++) {
      await elapse([f.payer, f.student], 10.5);
      await f.sweep();
    }
    const after = await budgets(f);
    // (elapse moved the old end into the past: it is well before the new one)
    expect(+(await reservation(f)).authorized_until).toBeGreaterThan(
      +authorized_until - 21 * 60_000 + 15 * 60_000,
    );
    expect(after.authorized).toBe(before.authorized);
    expect(after.pool).toBeCloseTo(
      before.pool - (after.spent - before.spent),
      9,
    );
    expect(after.grant).toBeCloseTo(
      before.grant - (after.spent - before.spent),
      9,
    );
    // still in service
    expect((await f.read()).desired_state).toBe("ready");
    expect(["settled", "settling"]).not.toContain((await reservation(f)).state);
  },
);

async function budgets(f: Fixture) {
  const { rows } = await getPool().query(
    `SELECT r.authorized_usd::float8 AS authorized,r.spent_usd::float8 AS spent,
      r.protected_usd::float8 AS protected,
      (r.authorized_usd-r.spent_usd-r.released_usd)::float8 AS "left",
      p.reserved_usd::float8 AS pool,g.reserved_usd::float8 AS "grant"
      FROM compute_funding_reservations r JOIN compute_funding_grants g ON g.id=r.grant_id
      JOIN compute_funding_pools p ON p.id=r.pool_id WHERE r.resource_id=$1`,
    [f.id],
  );
  return rows[0];
}

/** Hold more, everywhere it is recorded. */
async function inflate(f: Fixture, authorized: number, protectedUsd: number) {
  const {
    rows: [row],
  } = await getPool().query(
    "SELECT * FROM compute_funding_reservations WHERE resource_id=$1",
    [f.id],
  );
  const { binding } = row.pricing_snapshot;
  const plus = (value: string, amount: number) =>
    (Number(value) + amount).toFixed(10);
  binding.authorized_usd = plus(row.authorized_usd, authorized);
  binding.protected_usd = plus(binding.protected_usd, protectedUsd);
  await getPool().query(
    `UPDATE compute_funding_reservations SET authorized_usd=$2,protected_usd=$3,
      pricing_snapshot=jsonb_set(pricing_snapshot,'{binding}',$4::jsonb) WHERE id=$1`,
    [
      row.id,
      binding.authorized_usd,
      binding.protected_usd,
      JSON.stringify(binding),
    ],
  );
  for (const [table, id] of [
    ["compute_funding_pools", row.pool_id],
    ["compute_funding_grants", row.grant_id],
  ])
    await getPool().query(
      `UPDATE ${table} SET reserved_usd=reserved_usd+$2 WHERE id=$1`,
      [id, authorized],
    );
}

describe("what is charged doesn't depend on how much is held", () => {
  const SERVED = (15.5 + 60 * 10.5) / 60;
  // authorized when service ends: 20 minutes more, then 72 h of storage
  const PROTECTED = 20 / 60 + 72;

  // Each resource runs twice: once holding what it needs, and once with
  // much more held at every settlement (as the rounded slices left).
  async function twins<T extends Fixture>(
    make: () => Promise<T>,
    end: (f: T) => Promise<void>,
  ) {
    const result: { charges: number[]; total: number }[] = [];
    for (const extra of [false, true]) {
      const f = await make();
      await serve(f, SERVED, async () => {
        if (extra) await inflate(f, 0.5, 0.25);
      });
      if (extra) await inflate(f, 0.5, 0.25);
      await end(f);
      const posted = await charges(f);
      const h = await held(f);
      expect(h.state).toBe("settled");
      expect(h.spent).toBeCloseTo(
        posted.reduce((a, b) => a + b, 0),
        9,
      );
      result.push({ charges: posted, total: h.spent });
    }
    expect(result[0]).toEqual(result[1]);
    return result[0].total;
  }

  it("a disk: in service, then its 72 h of protected storage", async () => {
    const rate = 0.0137;
    const total = await twins(
      () => volumeFixture(rate),
      async (f) => {
        await endCourseVolumeService(await f.read());
        const { stop_at, storage_delete_at } = courseVolumeBinding(
          await f.read(),
        );
        expect(Date.parse(storage_delete_at)).toBeGreaterThan(
          Date.parse(stop_at),
        );
        await elapse([f.payer, f.student], 60);
        await endCourseVolumeService(await f.read());
        await elapse([f.payer, f.student], 80 * 60);
        await getPool().query(
          "UPDATE compute_volumes SET desired_state='deleted',deleted_at=clock_timestamp() WHERE id=$1",
          [f.id],
        );
        await meterCourseVolume(await f.read());
      },
    );
    expect(Math.abs(total - rate * (SERVED + PROTECTED))).toBeLessThan(0.0051);
  }, 180_000);

  it("a VM: running, then stopped until its storage deadline", async () => {
    const total = await twins(
      () => vmFixture(0.0731, 0.0083),
      async (f) => {
        await getPool().query(
          "UPDATE compute_vms SET desired_state='stopped',state='stopped',stopped_at=clock_timestamp() WHERE id=$1",
          [f.id],
        );
        await meterCourseVm(await f.read());
        await elapse([f.payer, f.student], 80 * 60);
        await getPool().query(
          "UPDATE compute_vms SET desired_state='deleted',deleted_at=clock_timestamp() WHERE id=$1",
          [f.id],
        );
        await meterCourseVm(await f.read());
      },
    );
    expect(
      Math.abs(total - (0.0731 * SERVED + 0.0083 * PROTECTED)),
    ).toBeLessThan(0.0051);
  }, 180_000);
});

describe("an egress allowance with a fraction of a cent", () => {
  const allowance = process.env.COCALC_COURSE_VM_EGRESS_RESERVE_USD;
  beforeAll(() => {
    process.env.COCALC_COURSE_VM_EGRESS_RESERVE_USD = "1.009";
  });
  afterAll(() => {
    if (allowance == null)
      delete process.env.COCALC_COURSE_VM_EGRESS_RESERVE_USD;
    else process.env.COCALC_COURSE_VM_EGRESS_RESERVE_USD = allowance;
  });

  // `exact`: as held before allowances were held in whole cents
  it.each([
    ["from the start", false],
    ["of a reservation that held it exactly", true],
  ])(
    "is held in whole cents %s: nearly all of it can be charged after a renewal",
    async (_name, exact) => {
      const f = await vmFixture(0.033, 0.01, "10", "gcp");
      const first = await reservation(f);
      // 25 minutes at 0.033/h, 72.5 h at 0.01/h, and the allowance
      expect(Number(first.authorized_usd)).toBeCloseTo(0.02 + 0.73 + 1.01, 9);
      expect(Number(first.pricing_snapshot.binding.egress_usd)).toBe(1.009);
      if (exact) await inflate(f, -0.001, 0);
      const meter = async (bytes: number) => {
        await observeRunning(f.id);
        await meterCourseVm(await f.read(), false, {
          bytes,
          complete_through: new Date().toISOString(),
          finalized: false,
        });
      };
      await elapse([f.payer, f.student], 15.5);
      await meter(1000);
      expect(await enforceCourseVmFunding(await f.read())).toBeUndefined();
      const renewed = await reservation(f);
      expect(+renewed.authorized_until).toBeGreaterThan(
        +first.authorized_until - 15.5 * 60_000,
      );
      expect(Number(renewed.authorized_usd)).toBeCloseTo(0.02 + 0.73 + 1.01, 9);
      // the limit on egress itself is unchanged
      expect(Number(renewed.pricing_snapshot.binding.egress_usd)).toBe(1.009);

      // 1.0089 of egress and 0.0165 of run, before the next renewal
      await elapse([f.payer, f.student], 14.5);
      await meter(10_089_000_000);
      const h = await held(f);
      expect(h.spent).toBeCloseTo(1.03, 9);
      const row = await budgets(f);
      expect(row.left).toBeCloseTo(0.73, 9);
      expect(row.left).toBeGreaterThanOrEqual(row.protected);
    },
  );
});

describe("the hold of a renewed reservation", () => {
  const at = (hours: number) =>
    new Date(Date.UTC(2026, 0, 1) + hours * 3600_000);
  const hold = (row: object, meter?: object, backing: string[] = []) =>
    renewedVmFundingHold(
      {
        authorized_usd: "1",
        spent_usd: "0",
        released_usd: "0",
        created_at: at(0),
        dispatched_at: null,
        ...row,
        pricing_snapshot: {
          request: { hourly_cost_usd: "1", storage_hourly_cost_usd: "0.12" },
          binding: { egress_usd: "1" },
          meter,
        },
      } as any,
      at(10),
      backing,
    );
  // 72 h and the 5 minute margin at 0.12/h are 8.65
  it("counts the run from the earlier of creation and dispatch", () => {
    expect(hold({})).toEqual({
      authorized_usd: "20.8500000000", // 10 + 1 + 8.65 + 10 h at 0.12
      protected_usd: "9.8500000000",
      change_usd: "19.8500000000",
    });
    for (const dispatched_at of [at(1), at(0)])
      expect(hold({ dispatched_at })).toEqual(hold({}));
    expect(hold({ dispatched_at: at(-1) }).authorized_usd).toBe(
      "21.9700000000",
    );
  });
  it("holds storage only from the last metered time of a run that started", () => {
    const running = (hour: number) => ({
      running_started_at: at(0).toISOString(),
      running_until: at(hour).toISOString(),
    });
    expect(hold({}, running(9)).protected_usd).toBe("8.7700000000");
    expect(hold({}, running(10)).protected_usd).toBe("8.6500000000");
    // never metered past the end, nor before the start
    expect(hold({}, running(11)).protected_usd).toBe("8.6500000000");
    expect(hold({}, running(-1)).protected_usd).toBe("9.8500000000");
    expect(
      hold({}, { running_started_at: null, running_until: at(9).toISOString() })
        .protected_usd,
    ).toBe("9.8500000000");
  });
  it("never goes below what is spent plus the protected storage", () => {
    expect(hold({ authorized_usd: "50", spent_usd: "30" })).toEqual({
      authorized_usd: "39.8500000000",
      protected_usd: "9.8500000000",
      change_usd: "-10.1500000000",
    });
    // 20 are left of it: nothing is given back unless every budget has them
    const row = { authorized_usd: "50", spent_usd: "30" };
    expect(hold(row, undefined, ["20", "20"]).change_usd).toBe(
      "-10.1500000000",
    );
    for (const backing of [
      ["19.99", "20"],
      ["20", "0"],
    ])
      expect(hold(row, undefined, backing)).toEqual({
        authorized_usd: "50.0000000000",
        protected_usd: "9.8500000000",
        change_usd: "0.0000000000",
      });
  });
});
