/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A funding switch that runs while a stop after provision failures still
// owes its stopped billing: the switch first settles that stop on the old
// lane, from the stop's own time, then closes that lane. If the new lane's
// purchase fails, its retry opens it from the retry's own time (never
// backdated), so no two purchases overlap and the new lane never bills
// before it was chosen. Real worker queue (work rows queued, claimed
// and finished by the real worker), real work handler, real purchase ledger
// read back, on a real database with an advancing clock; only the provider
// (and project access) is faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  claimComputeWork,
  enqueueComputeReconciliation,
  enqueueComputeWork,
  getComputeVmById,
} from "./db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import {
  enqueueScheduledComputeStops,
  requestScheduledVmState,
} from "./scheduled-stop";
import type { ComputeVmRow } from "./types";
import {
  ComputeWorkLeaseLostError,
  runWithComputeWorkLease,
} from "./work-lease";
import {
  alertUnfinishedComputeGiveUps,
  deliverQueuedComputeAlerts,
  handleComputeWork,
  PER_START_GIVE_UP_ENV,
  PROVISION_FAILURE_LIMIT,
  startComputeVmWorker,
} from "./worker";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { reconcileDedicatedHostPurchaseSessionForAccount } from "@cocalc/server/project-host/spend";
import {
  createProviderComputeVm,
  inspectProviderComputeVm,
  stopProviderComputeVm,
} from "./provider";

// the provider's instance: running until a stop
let instance: "running" | "stopped" | "missing" = "running";
// purchases on the postpaid (credit) lane fail while this is set
let creditLaneUnavailable = false;
// the next purchase call fails
let nextPurchaseFails = false;
// the next call closing purchases fails
let nextCloseFails = false;
let instanceIp: string | undefined; // (none: it never gets ready)

// (the queue is driven by the test, unless this is set: the worker's
// periodic reconciliation would otherwise queue a reconcile at a moment of
// its own choosing)
let periodicReconciliation = false;
jest.mock("./db", () => {
  const actual = jest.requireActual("./db");
  return {
    ...actual,
    enqueueComputeReconciliation: async (...args: any[]) =>
      periodicReconciliation
        ? await actual.enqueueComputeReconciliation(...args)
        : 0,
  };
});
// the owner's balance is never what stops the VM here
jest.mock("@cocalc/server/project-host/spend-enforcement", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend-enforcement"),
  evaluateDedicatedHostBillingEnforcement: () => ({ action: "none" }),
}));
// a course-funded VM's sponsorship (its binding, metering and enforcement)
// is out of scope here: stubbed for such a VM only
jest.mock("./funding/vm-funding", () => {
  const actual = jest.requireActual("./funding/vm-funding");
  const course = (vm: any) => actual.hasCourseVmFunding(vm);
  return {
    ...actual,
    enforceCourseVmFunding: async (vm: any, ...rest: any[]) =>
      course(vm) ? undefined : actual.enforceCourseVmFunding(vm, ...rest),
    refreshCourseVmForProvider: async (vm: any, ...rest: any[]) =>
      course(vm) ? undefined : actual.refreshCourseVmForProvider(vm, ...rest),
    meterCourseVm: async (vm: any, ...rest: any[]) =>
      course(vm) ? undefined : actual.meterCourseVm(vm, ...rest),
  };
});
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () =>
    instance === "missing"
      ? { status: "missing", instance: undefined }
      : {
          status: instance,
          instance: {
            instance_id: "give-up-instance",
            status: instance,
            public_ip: instanceIp,
          },
        },
  ),
  // (a create is never reached, or never accepted, here)
  ensureProviderComputePublicAddress: jest.fn(async () => {
    throw new Error("address unavailable");
  }),
  createProviderComputeVm: jest.fn(async () => {
    throw new Error("provider exploded");
  }),
  listProviderComputeInventory: jest.fn(async () => []),
  stopProviderComputeVm: jest.fn(async () => {
    instance = "stopped";
  }),
  deleteProviderComputeVm: jest.fn(async () => {}),
  detachNebiusComputeVmForIntentionalStop: jest.fn(async () => {}),
  releaseProviderComputePublicAddress: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  deleteHostDns: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/project-host/spend", () => {
  const actual = jest.requireActual("@cocalc/server/project-host/spend");
  return {
    ...actual,
    // the real ledger, unless a failure is injected
    reconcileDedicatedHostPurchaseSessionForAccount: jest.fn(
      async (opts: any) => {
        if (
          nextPurchaseFails ||
          (creditLaneUnavailable && opts.funding_lane === "credit")
        ) {
          nextPurchaseFails = false;
          throw new Error("purchases unavailable");
        }
        return await actual.reconcileDedicatedHostPurchaseSessionForAccount(
          opts,
        );
      },
    ),
    closeDedicatedHostPurchaseSessionForAccount: jest.fn(async (opts: any) => {
      if (nextCloseFails) {
        nextCloseFails = false;
        throw new Error("purchases unavailable");
      }
      return await actual.closeDedicatedHostPurchaseSessionForAccount(opts);
    }),
  };
});

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
const HOUR = 3600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const snapshot = (hourly: string, billing_state: "running" | "stopped") => ({
  version: 1,
  billing_state,
  hourly_cost_usd: hourly,
  components: [
    {
      key: billing_state === "running" ? "vm" : "disk",
      label: billing_state === "running" ? "VM" : "Disk",
      hourly_cost_usd: hourly,
      billing_states:
        billing_state === "running" ? ["running"] : ["running", "stopped"],
    },
  ],
  configuration: {},
});
const runningRate = {
  hourly_cost_usd: "2",
  pricing_snapshot: snapshot("2", "running"),
};
const stoppedRate = {
  hourly_cost_usd: "0.25",
  pricing_snapshot: snapshot("0.25", "stopped"),
};

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  instance = "running";
  creditLaneUnavailable = false;
  nextPurchaseFails = false;
  nextCloseFails = false;
  instanceIp = undefined;
  periodicReconciliation = false;
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vms");
});
afterEach(() => {
  jest.useRealTimers();
  delete process.env[PER_START_GIVE_UP_ENV];
});

// the clock, faked for dates only (the database and timers are real)
function fakeClock(at: number) {
  jest.useFakeTimers({
    doNotFake: [
      "nextTick",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "queueMicrotask",
      "hrtime",
      "performance",
    ],
    now: at,
  });
}

// A prepaid GCP VM being brought up, one failure short of the limit, whose
// instance runs (never ready: it has no address), billed as running from
// `openedAt` on the real ledger.
async function failingVm(
  openedAt: Date,
  fundingMode = "account-prepaid",
  provider: "gcp" | "nebius" = "gcp",
  openRunningPurchase = true,
): Promise<ComputeVmRow> {
  const owner = randomUUID();
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
    owner,
  ]);
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_after_minutes,stop_generation,billing_state,metadata)
     VALUES ($1::uuid,$2,$3,'give-up-funding',$1::uuid::text || '.example',2,$5,$7,$8,$9,'e2-small','give-up-instance','on_demand','on_demand',1,'starting','running',NULL,1,$6,$4) RETURNING *`,
    [
      randomUUID(),
      owner,
      getConfiguredBayId(),
      {
        billing: {
          funding_mode: fundingMode,
          stopped_rate: stoppedRate,
          running_rates: { on_demand: runningRate },
        },
        provision_failures: {
          count: PROVISION_FAILURE_LIMIT - 1,
          last_at: new Date(openedAt.valueOf() - HOUR).toISOString(),
          last_error: "Error: provider exploded",
        },
      },
      fundingMode,
      fundingMode === "site-funded" ? "site-funded-running" : "running",
      provider,
      provider === "gcp" ? "us-west1" : "eu-north1",
      provider === "gcp" ? "us-west1-a" : null,
    ],
  );
  const vm = rows[0];
  if (fundingMode === "site-funded") {
    // site-funded usage from `openedAt`: no purchase
    await getPool().query(
      "UPDATE compute_vms SET billing_updated_at=$2 WHERE id=$1",
      [vm.id, openedAt],
    );
    return vm;
  }
  if (!openRunningPurchase) return vm;
  await reconcileDedicatedHostPurchaseSessionForAccount({
    account_id: vm.owner_account_id,
    host_id: vm.id,
    resource_kind: "compute-vm",
    host_name: `VM: ${vm.name}`,
    host_bay_id: vm.owning_bay_id,
    provider: vm.provider,
    region: vm.region,
    billing_state: "running",
    machine_type: vm.machine_type,
    pricing_model: "on_demand",
    funding_lane: "prepaid",
    hourly_cost_usd: runningRate.hourly_cost_usd,
    pricing_snapshot: runningRate.pricing_snapshot as any,
    started_at: openedAt,
  });
  return vm;
}

// queues the work, and runs the real worker until it is finished; returns
// the work's final state and error
async function runQueued(
  vm: ComputeVmRow,
  action: string,
  payload?: Record<string, any>,
) {
  const id = await enqueueComputeWork({
    resource_id: vm.id,
    action,
    idempotency_key: `${action}:${randomUUID()}`,
    payload,
  });
  expect(id).toBeDefined();
  const finished = async () =>
    (
      await getPool().query(
        "SELECT state, error FROM compute_resource_work WHERE id=$1 AND state IN ('done','failed')",
        [id],
      )
    ).rows[0];
  const stop = startComputeVmWorker({ interval_ms: 50, concurrency: 1 });
  let row: { state: string; error: string | null } | undefined;
  try {
    for (let i = 0; i < 200 && !(row = await finished()); i += 1) {
      await sleep(50);
    }
  } finally {
    stop();
    await sleep(300);
  }
  expect(row).toBeDefined();
  return row!;
}

async function ledger(vm: ComputeVmRow) {
  const { rows } = await getPool().query(
    `SELECT period_start, period_end,
            description->>'billing_state' AS state,
            description->>'funding_lane' AS lane
       FROM purchases WHERE account_id=$1 AND service='dedicated-host' AND tag=$2
      ORDER BY period_start, id`,
    [vm.owner_account_id, `dedicated-host:${vm.id}`],
  );
  return rows.map((row) => ({
    state: row.state,
    lane: row.lane,
    from: new Date(row.period_start).valueOf(),
    to: row.period_end == null ? null : new Date(row.period_end).valueOf(),
  }));
}

// no purchase starts before the previous one ends
function expectNoOverlap(rows: Awaited<ReturnType<typeof ledger>>) {
  for (let i = 1; i < rows.length; i += 1) {
    expect(rows[i - 1].to).not.toBeNull();
    expect(rows[i].from).toBeGreaterThanOrEqual(rows[i - 1].to!);
  }
}

async function requestFundingSwitch(vm: ComputeVmRow, mode: string) {
  await getPool().query(
    `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,pending_funding_mode}',to_jsonb($2::text))
     WHERE id=$1`,
    [vm.id, mode],
  );
}

async function siteUsage(vm: ComputeVmRow) {
  const { rows } = await getPool().query(
    `SELECT usage_kind, started_at, ended_at FROM compute_site_funded_usage
      WHERE resource_id=$1 ORDER BY started_at`,
    [vm.id],
  );
  return rows.map((row) => ({
    kind: row.usage_kind,
    from: new Date(row.started_at).valueOf(),
    to: new Date(row.ended_at).valueOf(),
  }));
}

postgresIt(
  "a give-up's billing retried after a funding switch starts the new lane at the retry",
  async () => {
    const base = Date.now() - 6 * HOUR;
    const [opened, stopConfirmed, switchAt, recoveredAt] = [
      base,
      base + HOUR,
      base + 2 * HOUR,
      base + 3 * HOUR,
    ];
    fakeClock(opened);
    const vm = await failingVm(new Date(opened));

    // the last attempt fails: given up, the provider stops the instance,
    // and the stopped billing call fails
    jest.setSystemTime(stopConfirmed);
    nextPurchaseFails = true;
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
      error: expect.stringContaining("purchases unavailable"),
    });
    expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
    expect(
      (await getComputeVmById(vm.id))!.metadata?.provision_failures
        ?.stop_requested,
    ).toBe(true);

    // an hour later the owner switches to postpaid: the switch settles the
    // stop on the prepaid lane and closes that now, and its own stopped
    // billing on postpaid fails
    jest.setSystemTime(switchAt);
    await requestFundingSwitch(vm, "account-postpaid");
    creditLaneUnavailable = true;
    expect(
      await runQueued(vm, "funding_transition", {
        funding_mode: "account-postpaid",
      }),
    ).toMatchObject({ state: "failed" });
    creditLaneUnavailable = false;
    expect((await getComputeVmById(vm.id))!.funding_mode).toBe(
      "account-postpaid",
    );
    const prepaid = [
      { state: "running", lane: "prepaid", from: opened, to: stopConfirmed },
      { state: "stopped", lane: "prepaid", from: stopConfirmed, to: switchAt },
    ];
    expect(await ledger(vm)).toEqual(prepaid);

    // reconcile finishes the give-up: postpaid is billed as stopped from
    // the retry, after the switch closed prepaid
    jest.setSystemTime(recoveredAt);
    expect(await runQueued(vm, "reconcile")).toMatchObject({ state: "done" });
    const after = (await getComputeVmById(vm.id))!;
    expect(after.metadata?.provision_failures).toBeUndefined();
    expect(after).toMatchObject({ state: "stopped", billing_state: "stopped" });
    const rows = await ledger(vm);
    expect(rows).toEqual([
      ...prepaid,
      { state: "stopped", lane: "credit", from: recoveredAt, to: null },
    ]);
    expectNoOverlap(rows);
    expect(rows[2].from).toBeGreaterThanOrEqual(switchAt);
  },
  60_000,
);

postgresIt(
  "a give-up left unfinished by an earlier version, then switched from site funding, bills the owner from the retry",
  async () => {
    // As an earlier version leaves it: a site-funded give-up whose stop
    // billing failed (marked, with its failure time, nothing else), then
    // switched to postpaid, whose purchase failed: no purchase at all.
    const MINUTE = 60_000;
    const base = Date.now() - HOUR;
    const [failedAt, switchAt, recoveredAt] = [
      base,
      base + MINUTE,
      base + 2 * MINUTE,
    ];
    fakeClock(switchAt);
    instance = "stopped";
    const vm = await failingVm(new Date(failedAt), "site-funded");
    await getPool().query(
      `UPDATE compute_vms SET funding_mode='account-postpaid',
         desired_state='stopped', state='stopped', billing_state='transitioning',
         billing_updated_at=$2,
         metadata=jsonb_set(jsonb_set(metadata,'{billing,funding_mode}','"account-postpaid"'),
           '{provision_failures}', $3::jsonb)
       WHERE id=$1`,
      [
        vm.id,
        new Date(switchAt),
        {
          count: PROVISION_FAILURE_LIMIT,
          last_at: new Date(failedAt).toISOString(),
          last_error: "Error: provider exploded",
          stop_requested: true,
        },
      ],
    );
    expect(await ledger(vm)).toEqual([]);

    // the new version's reconcile finishes the give-up: from the retry,
    // never from the earlier failure time
    jest.setSystemTime(recoveredAt);
    expect(await runQueued(vm, "reconcile")).toMatchObject({ state: "done" });
    expect(
      (await getComputeVmById(vm.id))!.metadata?.provision_failures,
    ).toBeUndefined();
    const rows = await ledger(vm);
    expect(rows).toEqual([
      { state: "stopped", lane: "credit", from: recoveredAt, to: null },
    ]);
    expect(rows[0].from).toBeGreaterThan(failedAt);
    expect(rows[0].from).toBeGreaterThanOrEqual(switchAt);
  },
  60_000,
);

postgresIt(
  "a give-up's billing retried after a switch from site funding bills the owner from the retry",
  async () => {
    // (minutes apart: the worker's site-funded metering, every 5 minutes,
    // stays out of the way)
    const MINUTE = 60_000;
    const base = Date.now() - HOUR;
    const [opened, stopConfirmed, switchAt, recoveredAt] = [
      base,
      base + MINUTE,
      base + 2 * MINUTE,
      base + 3 * MINUTE,
    ];
    fakeClock(opened);
    const vm = await failingVm(new Date(opened), "site-funded");

    // given up; the provider stops it; its site-funded billing fails
    jest.setSystemTime(stopConfirmed);
    nextCloseFails = true;
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
      error: expect.stringContaining("purchases unavailable"),
    });

    // the switch to the owner's prepaid funding: site usage is recorded
    // through the switch; the owner's stopped purchase fails
    jest.setSystemTime(switchAt);
    await requestFundingSwitch(vm, "account-prepaid");
    nextPurchaseFails = true;
    expect(
      await runQueued(vm, "funding_transition", {
        funding_mode: "account-prepaid",
      }),
    ).toMatchObject({ state: "failed" });
    expect((await getComputeVmById(vm.id))!.funding_mode).toBe(
      "account-prepaid",
    );
    // (the first one's kind follows main's site-funded rules)
    expect(await siteUsage(vm)).toEqual([
      { kind: expect.any(String), from: opened, to: stopConfirmed },
      { kind: "stopped", from: stopConfirmed, to: switchAt },
    ]);
    expect(await ledger(vm)).toEqual([]);

    // the give-up's retry: the owner is billed from the retry, after the
    // switch, never for site-funded time (the gap is not billed, as on main)
    jest.setSystemTime(recoveredAt);
    expect(await runQueued(vm, "reconcile")).toMatchObject({ state: "done" });
    expect(await ledger(vm)).toEqual([
      { state: "stopped", lane: "prepaid", from: recoveredAt, to: null },
    ]);
  },
  60_000,
);

postgresIt(
  "a switch run after an owner's start, before the provider start, bills as stopped until the VM runs",
  async () => {
    const base = Date.now() - 6 * HOUR;
    const [opened, stopConfirmed, startedAt] = [
      base,
      base + HOUR,
      base + 2 * HOUR,
    ];
    fakeClock(opened);
    const vm = await failingVm(new Date(opened));
    // a give-up, settled: prepaid stopped from its billing call
    jest.setSystemTime(stopConfirmed);
    expect(await runQueued(vm, "reconcile")).toMatchObject({ state: "done" });
    expect(await ledger(vm)).toEqual([
      { state: "running", lane: "prepaid", from: opened, to: stopConfirmed },
      { state: "stopped", lane: "prepaid", from: stopConfirmed, to: null },
    ]);
    // the owner switches to postpaid, then starts the VM before the switch
    // has run: the switch is first in the queue
    jest.setSystemTime(startedAt);
    await requestFundingSwitch(vm, "account-postpaid");
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "funding_transition",
      idempotency_key: `funding:${vm.id}`,
      payload: { funding_mode: "account-postpaid" },
    });
    await requestScheduledVmState({
      vm: (await getComputeVmById(vm.id))!,
      desired_state: "running",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    // (other resources' work, e.g. leftover volumes, may be claimed too)
    const claimed = (
      await claimComputeWork({ worker_id: "test", limit: 100 })
    ).filter((row) => row.resource_id === vm.id);
    expect(claimed.map((row) => row.action)).toEqual(["funding_transition"]);
    await handleComputeWork(claimed[0]);
    // the postpaid lane is billed as stopped from the switch, as the VM
    // doesn't run yet, whatever is wanted of it; nothing overlaps
    let rows = await ledger(vm);
    expect(rows).toEqual([
      { state: "running", lane: "prepaid", from: opened, to: stopConfirmed },
      { state: "stopped", lane: "prepaid", from: stopConfirmed, to: startedAt },
      { state: "stopped", lane: "credit", from: startedAt, to: null },
    ]);
    expectNoOverlap(rows);

    // and as running once it runs
    const runsAt = startedAt + HOUR / 6;
    jest.setSystemTime(runsAt);
    instance = "running";
    instanceIp = "192.0.2.1";
    await getPool().query("DELETE FROM compute_resource_work");
    await getPool().query(
      "UPDATE compute_vms SET state='ready',ready_at=$2,public_ip=$3 WHERE id=$1",
      [vm.id, new Date(runsAt), instanceIp],
    );
    await runQueued(vm, "reconcile");
    rows = await ledger(vm);
    expect(rows.slice(2)).toEqual([
      { state: "stopped", lane: "credit", from: startedAt, to: runsAt },
      { state: "running", lane: "credit", from: runsAt, to: null },
    ]);
    expectNoOverlap(rows);
  },
  60_000,
);

// A give-up after an accepted create (billed as running from the create)
// whose stopped billing fails: the retry bills it as stopped from the stop.
postgresIt(
  "a give-up after an accepted create is billed as stopped from its stop by the billing retry",
  async () => {
    const base = Date.now() - 6 * HOUR;
    const [created, stopConfirmed, retriedAt] = [
      base,
      base + HOUR,
      base + 2 * HOUR,
    ];
    fakeClock(created);
    const vm = await failingVm(new Date(created));
    jest.setSystemTime(stopConfirmed);
    nextPurchaseFails = true;
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
    });
    jest.setSystemTime(retriedAt);
    expect(await runQueued(vm, "reconcile")).toMatchObject({ state: "done" });
    expect(await ledger(vm)).toEqual([
      { state: "running", lane: "prepaid", from: created, to: stopConfirmed },
      { state: "stopped", lane: "prepaid", from: stopConfirmed, to: null },
    ]);
  },
  60_000,
);

// runs the real worker until `done` holds (or 30 s)
async function runWorkerUntil(done: () => Promise<boolean>) {
  const stop = startComputeVmWorker({ interval_ms: 50, concurrency: 1 });
  try {
    for (let i = 0; i < 600 && !(await done()); i += 1) await sleep(50);
  } finally {
    stop();
    await sleep(300);
  }
  expect(await done()).toBe(true);
}

// An eligible marked give-up (its stopped billing failed) recovers whenever
// the worker's own reconciliation next reaches it, however late: there is no
// finite bound (the scan is every 15 s, of the 100 least recently updated
// VMs), and its open purchase is closed as of the stop.
describe.each(["gcp", "nebius"] as const)("%s", (provider) => {
  postgresIt(
    "a give-up whose billing failed is recovered by the worker's own reconciliation, days later",
    async () => {
      const base = Date.now() - 6 * 24 * HOUR;
      const [created, stopConfirmed, recoveredAt] = [
        base,
        base + HOUR,
        base + HOUR + 3 * 24 * HOUR,
      ];
      fakeClock(created);
      const vm = await failingVm(
        new Date(created),
        "account-prepaid",
        provider,
      );
      jest.setSystemTime(stopConfirmed);
      nextPurchaseFails = true;
      expect(await runQueued(vm, "reconcile")).toMatchObject({
        state: "failed",
      });
      jest.setSystemTime(recoveredAt);
      periodicReconciliation = true;
      await runWorkerUntil(
        async () =>
          !(await getComputeVmById(vm.id))!.metadata?.provision_failures,
      );
      expect(await ledger(vm)).toEqual([
        { state: "running", lane: "prepaid", from: created, to: stopConfirmed },
        { state: "stopped", lane: "prepaid", from: stopConfirmed, to: null },
      ]);
    },
    60_000,
  );
});

// An owner's in-place restart of a VM that was ready, which never comes up:
// for every funding mode, by default it only alerts and is never stopped (as
// before); with the per-start gate on, it is given up.
describe.each([
  "site-funded",
  "account-prepaid",
  "account-postpaid",
  "course",
] as const)("an in-place restart that never comes up, %s", (mode) => {
  const MINUTE = 60_000;
  // ready an hour before `at`, stopped, then restarted by the owner (the
  // mark set); its instance runs, without an address (never ready)
  async function restartedVm(at: number) {
    const vm = await failingVm(new Date(at), "site-funded");
    await getPool().query(
      `UPDATE compute_vms SET funding_mode=$2, ready_at=$3,
         billing_state=$4,
         metadata=jsonb_set(metadata,'{start_awaiting_ready}','true'::jsonb)
           || CASE WHEN $5::boolean THEN jsonb_build_object('billing',
                metadata->'billing' || jsonb_build_object('course_funding',
                  jsonb_build_object('binding', jsonb_build_object('id','b'),
                                     'funding_epoch','e1')))
              ELSE '{}'::jsonb END
       WHERE id=$1`,
      [
        vm.id,
        mode === "course" ? "account-prepaid" : mode,
        new Date(at - HOUR),
        mode === "site-funded" ? "site-funded-stopped" : "stopped",
        mode === "course",
      ],
    );
    const restarted = (await getComputeVmById(vm.id))!;
    if (mode === "account-prepaid" || mode === "account-postpaid") {
      // billed as stopped (a restart is billed as running only once ready)
      await reconcileDedicatedHostPurchaseSessionForAccount({
        account_id: restarted.owner_account_id,
        host_id: restarted.id,
        resource_kind: "compute-vm",
        host_name: `VM: ${restarted.name}`,
        host_bay_id: restarted.owning_bay_id,
        provider: restarted.provider,
        region: restarted.region,
        billing_state: "stopped",
        machine_type: null,
        pricing_model: null,
        funding_lane: mode === "account-prepaid" ? "prepaid" : "credit",
        hourly_cost_usd: stoppedRate.hourly_cost_usd,
        pricing_snapshot: stoppedRate.pricing_snapshot as any,
        started_at: new Date(at),
      });
    }
    return restarted;
  }

  postgresIt("by default: only alerts, and is never stopped", async () => {
    const at = Date.now() - HOUR;
    fakeClock(at);
    const vm = await restartedVm(at);
    const before = await ledger(vm);
    jest.setSystemTime(at + MINUTE);
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
      error: expect.stringContaining("no public IPv4"),
    });
    const after = (await getComputeVmById(vm.id))!;
    expect(after.desired_state).toBe("running");
    // (the failure is not counted)
    expect(after.metadata?.provision_failures).toEqual(
      vm.metadata?.provision_failures,
    );
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    // The alert is only queued on the VM, and a maintenance pass sends it: the
    // worker's own, if it came by already, else this one.
    await deliverQueuedComputeAlerts();
    expect(
      jest
        .mocked(adminAlert)
        .mock.calls.filter(([a]: any) => a.subject.includes("lost readiness")),
    ).toHaveLength(1);
    expect(await ledger(vm)).toEqual(before);
  });

  postgresIt(
    "with the per-start gate on: given up (an open stopped purchase is kept as is)",
    async () => {
      process.env[PER_START_GIVE_UP_ENV] = "1";
      const at = Date.now() - HOUR;
      fakeClock(at);
      const vm = await restartedVm(at);
      const before = await ledger(vm);
      jest.setSystemTime(at + MINUTE);
      expect(await runQueued(vm, "reconcile")).toMatchObject({
        state: "done",
      });
      const after = (await getComputeVmById(vm.id))!;
      expect(after).toMatchObject({
        desired_state: "stopped",
        state: "stopped",
      });
      expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
      // the stopped purchase already open matches: nothing new (and never
      // a purchase for a site- or course-funded VM)
      expect(await ledger(vm)).toEqual(before);
    },
  );
});

// A scheduled stop falls due seconds after a restart's readiness check
// fails while the account is unavailable: as before, the VM is still meant
// to run, so the scheduled stop takes it (and bills it stopped) then.
postgresIt(
  "a scheduled stop due after a restart's failed check stops it on schedule",
  async () => {
    const at = Date.now() - HOUR;
    fakeClock(at);
    // ready before, restarted by the owner, and (switched while meant to
    // run) billed as running; never comes up
    const vm = await failingVm(new Date(at));
    await getPool().query(
      `UPDATE compute_vms SET ready_at=$2,
         metadata=jsonb_set(metadata,'{start_awaiting_ready}','true'::jsonb)
       WHERE id=$1`,
      [vm.id, new Date(at - HOUR)],
    );
    // T0: its readiness check fails; the account is unavailable
    const t0 = at + 60_000;
    jest.setSystemTime(t0);
    nextPurchaseFails = true;
    await runQueued(vm, "reconcile");
    nextPurchaseFails = false;
    expect((await getComputeVmById(vm.id))!.desired_state).toBe("running");
    // T0 + 6 s: the scheduled stop falls due, and takes it
    const due = t0 + 6_000;
    jest.setSystemTime(due);
    await getPool().query(
      "UPDATE compute_vms SET stop_at=clock_timestamp() - interval '1 second' WHERE id=$1",
      [vm.id],
    );
    expect(await enqueueScheduledComputeStops(10, vm.id)).toBe(1);
    await runWorkerUntil(
      async () => (await getComputeVmById(vm.id))!.state === "stopped",
    );
    expect(await ledger(vm)).toEqual([
      { state: "running", lane: "prepaid", from: at, to: due },
      { state: "stopped", lane: "prepaid", from: due, to: null },
    ]);
  },
  60_000,
);

// A new owner start clears a give-up's marker (with its failure count), so
// its age alert can no longer fire. The stop stays owed: the new run's
// billing settles it first.
postgresIt(
  "an owner's new start keeps a give-up's stop owed",
  async () => {
    const base = Date.now() - 6 * HOUR;
    const [created, stopConfirmed, startedAt] = [
      base,
      base + HOUR,
      base + 2 * HOUR,
    ];
    fakeClock(created);
    const vm = await failingVm(new Date(created));
    jest.setSystemTime(stopConfirmed);
    nextPurchaseFails = true;
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
    });
    expect(
      (await getComputeVmById(vm.id))!.metadata?.provision_failures
        ?.stop_requested,
    ).toBe(true);
    jest.setSystemTime(startedAt);
    await requestScheduledVmState({
      vm: (await getComputeVmById(vm.id))!,
      desired_state: "running",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    const started = (await getComputeVmById(vm.id))!;
    expect(started.desired_state).toBe("running");
    expect(started.metadata?.provision_failures).toBeUndefined();
    expect(await ledger(vm)).toEqual([
      { state: "running", lane: "prepaid", from: created, to: null },
    ]);
    expect(started.metadata?.pending_stop_settlement).toEqual({
      at: new Date(stopConfirmed).toISOString(),
      instance_generation: 1,
    });
  },
  60_000,
);

// The unfinished give-up alert also comes from the worker's maintenance
// pass, independent of reconcile (which may never reach the VM).
describe("a give-up still unfinished after an hour, by the maintenance sweep", () => {
  const unfinishedSubjects = (vm: ComputeVmRow) =>
    jest
      .mocked(adminAlert)
      .mock.calls.map(([a]: any) => a.subject)
      .filter(
        (subject: string) =>
          subject.includes("still unfinished") && subject.includes(vm.id),
      );

  async function unfinishedGiveUp(givenUpAt: number) {
    fakeClock(givenUpAt - HOUR);
    const vm = await failingVm(new Date(givenUpAt - HOUR));
    jest.setSystemTime(givenUpAt);
    nextPurchaseFails = true;
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
    });
    expect(
      (await getComputeVmById(vm.id))!.metadata?.provision_failures
        ?.stop_requested,
    ).toBe(true);
    return vm;
  }

  postgresIt("alerts exactly once, and only after the hour", async () => {
    const givenUpAt = Date.now() - 3 * HOUR;
    const vm = await unfinishedGiveUp(givenUpAt);
    jest.setSystemTime(givenUpAt + HOUR / 2);
    await alertUnfinishedComputeGiveUps();
    expect(unfinishedSubjects(vm)).toEqual([]);
    jest.setSystemTime(givenUpAt + 2 * HOUR);
    await alertUnfinishedComputeGiveUps();
    await alertUnfinishedComputeGiveUps();
    expect(unfinishedSubjects(vm)).toHaveLength(1);
    expect(unfinishedSubjects(vm)[0]).toContain("(generation 1,");
  });

  postgresIt(
    "the worker's maintenance pass alerts while no reconcile runs",
    async () => {
      const givenUpAt = Date.now() - 3 * HOUR;
      const vm = await unfinishedGiveUp(givenUpAt);
      jest.setSystemTime(givenUpAt + 2 * HOUR);
      // the provider inspection fails, and no reconcile is queued at all:
      // only the maintenance pass can alert
      jest
        .mocked(inspectProviderComputeVm)
        .mockRejectedValue(new Error("provider API unavailable"));
      periodicReconciliation = false;
      try {
        await runWorkerUntil(async () => unfinishedSubjects(vm).length > 0);
      } finally {
        jest.mocked(inspectProviderComputeVm).mockReset();
        jest.mocked(inspectProviderComputeVm).mockImplementation(
          async () =>
            ({
              status: instance,
              instance: { instance_id: "give-up-instance", status: instance },
            }) as any,
        );
      }
      expect(unfinishedSubjects(vm)).toHaveLength(1);
      expect(
        (await getComputeVmById(vm.id))!.metadata?.provision_failures,
      ).toMatchObject({ stop_requested: true, alerted_unfinished: true });
    },
    60_000,
  );
});

// Stopped billing opens only for boot storage that exists: a generation
// whose create was never accepted (and whose instance was never found) has
// none, so its stop closes what is open and opens nothing.
describe("a give-up of a generation with no boot storage", () => {
  const MINUTE = 60_000;
  // a GCP prepaid first boot whose every attempt fails before any create
  async function noCreateGiveUp(opts: {
    firstBillingFails: boolean;
    openRunningPurchase?: boolean;
  }) {
    const base = Date.now() - HOUR;
    fakeClock(base);
    instance = "missing";
    const vm = await failingVm(
      new Date(base),
      "account-prepaid",
      "gcp",
      !!opts.openRunningPurchase,
    );
    await getPool().query(
      "UPDATE compute_vms SET metadata = metadata - 'provision_failures' WHERE id=$1",
      [vm.id],
    );
    for (let i = 1; i < PROVISION_FAILURE_LIMIT; i += 1) {
      jest.setSystemTime(base + i * MINUTE);
      expect(await runQueued(vm, "reconcile")).toMatchObject({
        state: "failed",
        error: expect.stringContaining("address unavailable"),
      });
    }
    const givenUpAt = base + PROVISION_FAILURE_LIMIT * MINUTE;
    jest.setSystemTime(givenUpAt);
    nextCloseFails = opts.firstBillingFails;
    const giveUp = await runQueued(vm, "reconcile");
    expect(createProviderComputeVm).not.toHaveBeenCalled();
    const marked = (await getComputeVmById(vm.id))!;
    expect(marked.desired_state).toBe("stopped");
    if (opts.firstBillingFails) {
      expect(giveUp).toMatchObject({
        state: "failed",
        error: expect.stringContaining("purchases unavailable"),
      });
      expect(marked.metadata?.provision_failures?.stop_requested).toBe(true);
      jest.setSystemTime(givenUpAt + HOUR / 2);
      expect(await runQueued(vm, "reconcile")).toMatchObject({
        state: "done",
      });
    } else {
      expect(giveUp).toMatchObject({ state: "done" });
    }
    // (an instance that never was has no earlier stop)
    return { vm, stoppedAt: givenUpAt };
  }

  for (const firstBillingFails of [true, false]) {
    postgresIt(
      `opens nothing (the first billing call ${firstBillingFails ? "fails and is retried" : "succeeds"})`,
      async () => {
        const { vm } = await noCreateGiveUp({ firstBillingFails });
        const after = (await getComputeVmById(vm.id))!;
        expect(after).toMatchObject({
          state: "stopped",
          billing_state: "stopped",
        });
        expect(after.metadata?.provision_failures).toBeUndefined();
        expect(await ledger(vm)).toEqual([]);
      },
      60_000,
    );
  }

  postgresIt(
    "closes a running charge already open (e.g. a switch while meant to run), and opens nothing",
    async () => {
      const { vm, stoppedAt } = await noCreateGiveUp({
        firstBillingFails: true,
        openRunningPurchase: true,
      });
      const base = (await ledger(vm))[0].from;
      expect(await ledger(vm)).toEqual([
        { state: "running", lane: "prepaid", from: base, to: stoppedAt },
      ]);
    },
    60_000,
  );
});

// A replacement generation (its instance gone, its create never accepted):
// billed as stopped only where the provider keeps the boot disk.
describe.each([
  ["nebius", true],
  ["gcp", false],
] as const)(
  "%s: a replacement generation given up with its instance gone",
  (provider, bootDiskKept) => {
    postgresIt(
      `${bootDiskKept ? "bills the kept boot disk as stopped" : "opens nothing"}, after closing the running charge`,
      async () => {
        const MINUTE = 60_000;
        const base = Date.now() - HOUR;
        fakeClock(base);
        instance = "missing";
        // ready before (generation 1); generation 2 being provisioned, one
        // failure short of the limit; billed as running from `base`
        const vm = await failingVm(new Date(base), "account-prepaid", provider);
        await getPool().query(
          `UPDATE compute_vms SET instance_generation=2, ready_at=$2,
             metadata=jsonb_set(metadata,'{provider_generation_provisioning}','true'::jsonb)
           WHERE id=$1`,
          [vm.id, new Date(base - HOUR)],
        );
        const givenUpAt = base + MINUTE;
        jest.setSystemTime(givenUpAt);
        nextCloseFails = !bootDiskKept;
        nextPurchaseFails = bootDiskKept;
        expect(await runQueued(vm, "reconcile")).toMatchObject({
          state: "failed",
          error: expect.stringContaining("purchases unavailable"),
        });
        jest.setSystemTime(givenUpAt + HOUR / 2);
        expect(await runQueued(vm, "reconcile")).toMatchObject({
          state: "done",
        });
        expect(
          (await getComputeVmById(vm.id))!.metadata?.provision_failures,
        ).toBeUndefined();
        expect(await ledger(vm)).toEqual(
          bootDiskKept
            ? [
                {
                  state: "running",
                  lane: "prepaid",
                  from: base,
                  to: givenUpAt,
                },
                {
                  state: "stopped",
                  lane: "prepaid",
                  from: givenUpAt,
                  to: null,
                },
              ]
            : [
                {
                  state: "running",
                  lane: "prepaid",
                  from: base,
                  to: givenUpAt,
                },
              ],
        );
      },
      60_000,
    );
  },
);

// The reconciliation selector skips a stopped VM on a provider whose stop
// deletes the instance, unless it still carries a give-up's marker.
postgresIt(
  "a stopped Nebius VM with an unfinished give-up is selected by reconciliation, which finishes it",
  async () => {
    const base = Date.now() - 6 * HOUR;
    fakeClock(base);
    const vm = await failingVm(new Date(base), "account-prepaid", "nebius");
    jest.setSystemTime(base + HOUR);
    nextPurchaseFails = true;
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
    });
    // as the stop left it: stopped (its instance deleted), still marked
    instance = "missing";
    await getPool().query(
      "UPDATE compute_vms SET state='stopped' WHERE id=$1",
      [vm.id],
    );
    expect(
      (await getComputeVmById(vm.id))!.metadata?.provision_failures
        ?.stop_requested,
    ).toBe(true);
    periodicReconciliation = true;
    await enqueueComputeReconciliation(1000);
    const { rows } = await getPool().query(
      "SELECT action FROM compute_resource_work WHERE resource_id=$1 AND state='queued'",
      [vm.id],
    );
    expect(rows.map((r) => r.action)).toEqual(["reconcile"]);
    jest.setSystemTime(base + 2 * HOUR);
    await runWorkerUntil(
      async () =>
        !(await getComputeVmById(vm.id))!.metadata?.provision_failures,
    );
    expect(await ledger(vm)).toEqual([
      { state: "running", lane: "prepaid", from: base, to: base + HOUR },
      { state: "stopped", lane: "prepaid", from: base + HOUR, to: null },
    ]);
  },
  60_000,
);

// A lost work lease always propagates, even from the give-up's inspection
// (where any other error is logged and the stop goes ahead): the work is
// abandoned, and nothing more is done by it, at the provider or in billing.
describe("a give-up whose work is reclaimed during its inspection", () => {
  for (const newerStart of [true, false]) {
    postgresIt(
      `rejects with the lost lease, and sends no provider stop (${newerStart ? "an owner's newer start meanwhile" : "intent unchanged"})`,
      async () => {
        const base = Date.now() - HOUR;
        fakeClock(base);
        // one failure short of the limit; its instance exists (found by the
        // give-up's inspection, which records its boot storage)
        const vm = await failingVm(new Date(base));
        await getPool().query(
          "UPDATE compute_vms SET state='failed' WHERE id=$1",
          [vm.id],
        );
        await enqueueComputeWork({
          resource_id: vm.id,
          action: "provision",
          idempotency_key: `provision:${vm.id}`,
        });
        const [row] = (
          await claimComputeWork({ worker_id: "worker-1", limit: 100 })
        ).filter((r) => r.resource_id === vm.id);
        expect(row.action).toBe("provision");
        // during the give-up's inspection, the work goes stale and another
        // worker reclaims it (the real claim); maybe the owner starts again
        jest
          .mocked(inspectProviderComputeVm)
          .mockImplementationOnce(async () => {
            await getPool().query(
              "UPDATE compute_resource_work SET locked_at = NOW() - interval '11 minutes' WHERE id=$1",
              [row.id],
            );
            const stolen = (
              await claimComputeWork({ worker_id: "worker-2", limit: 100 })
            ).filter((r) => r.id === row.id);
            expect(stolen).toHaveLength(1);
            if (newerStart) {
              await requestScheduledVmState({
                vm: (await getComputeVmById(vm.id))!,
                desired_state: "running",
                actor_kind: "human",
                idempotency_key: randomUUID(),
              });
            }
            return {
              status: "running",
              instance: { instance_id: "give-up-instance", status: "running" },
            } as any;
          });
        jest.setSystemTime(base + 60_000);
        await expect(
          runWithComputeWorkLease(
            { id: row.id, worker_id: "worker-1", attempt: row.attempt },
            () => handleComputeWork(row),
          ),
        ).rejects.toBeInstanceOf(ComputeWorkLeaseLostError);
        expect(inspectProviderComputeVm).toHaveBeenCalledTimes(1);
        expect(stopProviderComputeVm).not.toHaveBeenCalled();
        // billing as it was: running, from the create
        expect(await ledger(vm)).toEqual([
          { state: "running", lane: "prepaid", from: base, to: null },
        ]);
      },
      60_000,
    );
  }
});
