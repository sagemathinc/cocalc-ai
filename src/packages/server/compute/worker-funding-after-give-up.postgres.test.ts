/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A funding switch that runs while a stop after provision failures still
// owes its stopped billing: the switch closes the old lane, and the stop's
// later billing retry, from the provider-confirmed stop time, opens the new
// lane. That purchase is never backdated over time the old lane already
// billed, so no two purchases overlap. Real worker queue (work rows queued,
// claimed and finished by the real worker), real work handler, real
// purchase ledger read back, on a real database with an advancing clock;
// only the provider (and project access) is faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { claimComputeWork, enqueueComputeWork, getComputeVmById } from "./db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import { requestScheduledVmState } from "./scheduled-stop";
import type { ComputeVmRow } from "./types";
import {
  handleComputeWork,
  PROVISION_FAILURE_LIMIT,
  startComputeVmWorker,
} from "./worker";
import { reconcileDedicatedHostPurchaseSessionForAccount } from "@cocalc/server/project-host/spend";
import { stopProviderComputeVm } from "./provider";
import adminAlert from "@cocalc/server/messages/admin-alert";

// the provider's instance: running until a stop
let instance: "running" | "stopped" = "running";
// purchases on the postpaid (credit) lane fail while this is set
let creditLaneUnavailable = false;
// the next purchase call fails
let nextPurchaseFails = false;
// the next call closing purchases fails
let nextCloseFails = false;

// (the queue is driven by the test: the worker's periodic reconciliation
// would otherwise queue a reconcile at a moment of its own choosing)
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  enqueueComputeReconciliation: async () => 0,
}));
// the owner's balance is never what stops the VM here
jest.mock("@cocalc/server/project-host/spend-enforcement", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend-enforcement"),
  evaluateDedicatedHostBillingEnforcement: () => ({ action: "none" }),
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: instance,
    instance: { instance_id: "give-up-instance", status: instance },
  })),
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
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vms");
});
afterEach(() => jest.useRealTimers());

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
): Promise<ComputeVmRow> {
  const owner = randomUUID();
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
    owner,
  ]);
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_after_minutes,stop_generation,billing_state,metadata)
     VALUES ($1::uuid,$2,$3,'give-up-funding',$1::uuid::text || '.example',2,$5,'gcp','us-west1','us-west1-a','e2-small','give-up-instance','on_demand','on_demand',1,'starting','running',NULL,1,$6,$4) RETURNING *`,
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
    `UPDATE compute_vms SET billing_state='transitioning',
       metadata=jsonb_set(metadata,'{billing,pending_funding_mode}',to_jsonb($2::text))
     WHERE id=$1`,
    [vm.id, mode],
  );
}

postgresIt(
  "a give-up's billing retried after a funding switch is not backdated over the old lane (by the ledger alone)",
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
      (await getComputeVmById(vm.id))!.metadata?.provision_failures,
    ).toMatchObject({
      stop_requested: true,
      stopped_at: new Date(stopConfirmed).toISOString(),
    });

    // an hour later the owner switches to postpaid: the switch closes the
    // prepaid lane now, and its own stopped billing on postpaid fails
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
    expect(await ledger(vm)).toEqual([
      { state: "running", lane: "prepaid", from: opened, to: switchAt },
    ]);
    // Only the ledger guards this retry: without the switch's floor (as for
    // a switch made before floors were recorded), the clamp on the purchase
    // rows is what keeps postpaid after prepaid.
    await getPool().query(
      "UPDATE compute_vms SET metadata=metadata #- '{billing,funding_mode_since}' WHERE id=$1",
      [vm.id],
    );

    // reconcile finishes the give-up, billing from the recorded stop time
    // on the new lane: it starts where the prepaid lane's billing ended
    jest.setSystemTime(recoveredAt);
    expect(await runQueued(vm, "reconcile")).toMatchObject({ state: "done" });
    const after = (await getComputeVmById(vm.id))!;
    expect(after.metadata?.provision_failures).toBeUndefined();
    expect(after).toMatchObject({ state: "stopped", billing_state: "stopped" });
    // prepaid stays billed as running from the stop to the switch
    // (stopConfirmed..switchAt), as on main; postpaid starts at the switch,
    // not at the stop time the retry asked for
    const rows = await ledger(vm);
    expect(rows).toEqual([
      { state: "running", lane: "prepaid", from: opened, to: switchAt },
      { state: "stopped", lane: "credit", from: switchAt, to: null },
    ]);
    expectNoOverlap(rows);
    // the moved start was reported
    expect(
      jest
        .mocked(adminAlert)
        .mock.calls.map(([opts]: any) => opts.subject)
        .filter((subject: string) => subject.includes(vm.id)),
    ).toEqual([`Dedicated host purchase start moved: ${vm.id}`]);
  },
  60_000,
);

postgresIt(
  "(as on main) a switch run after an owner's start, before the provider start, bills by the desired state",
  async () => {
    const base = Date.now() - 6 * HOUR;
    const [opened, stopConfirmed, startedAt] = [
      base,
      base + HOUR,
      base + 2 * HOUR,
    ];
    fakeClock(opened);
    const vm = await failingVm(new Date(opened));
    // a give-up, settled: prepaid stopped from the confirmed stop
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
    // the switch follows the desired state (running), as main's does: the
    // postpaid lane is billed as running from the switch, before any
    // provider start; nothing overlaps
    const rows = await ledger(vm);
    expect(rows).toEqual([
      { state: "running", lane: "prepaid", from: opened, to: stopConfirmed },
      { state: "stopped", lane: "prepaid", from: stopConfirmed, to: startedAt },
      { state: "running", lane: "credit", from: startedAt, to: null },
    ]);
    expectNoOverlap(rows);
  },
  60_000,
);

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
  "a give-up's billing retried after a switch from site funding bills the customer only from the switch",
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
    expect(
      (await getComputeVmById(vm.id))!.metadata?.provision_failures,
    ).toMatchObject({
      stop_requested: true,
      stopped_at: new Date(stopConfirmed).toISOString(),
    });

    // the switch to the owner's prepaid funding: site usage is recorded
    // through the switch; the customer's stopped purchase fails
    jest.setSystemTime(switchAt);
    await requestFundingSwitch(vm, "account-prepaid");
    nextPurchaseFails = true;
    expect(
      await runQueued(vm, "funding_transition", {
        funding_mode: "account-prepaid",
      }),
    ).toMatchObject({ state: "failed" });
    const switched = (await getComputeVmById(vm.id))!;
    expect(switched.funding_mode).toBe("account-prepaid");
    expect(switched.metadata?.billing?.funding_mode_since).toEqual({
      funding_mode: "account-prepaid",
      at: new Date(switchAt).toISOString(),
    });
    // (one interval, whose kind follows main's site-funded rules)
    expect(await siteUsage(vm)).toEqual([
      { kind: expect.any(String), from: opened, to: switchAt },
    ]);
    expect(await ledger(vm)).toEqual([]);

    // the give-up's retry, from the stop time: the customer is billed (a
    // nonzero stopped rate) only from the switch, never for site time
    jest.setSystemTime(recoveredAt);
    expect(await runQueued(vm, "reconcile")).toMatchObject({ state: "done" });
    expect(
      (await getComputeVmById(vm.id))!.metadata?.provision_failures,
    ).toBeUndefined();
    expect(await ledger(vm)).toEqual([
      { state: "stopped", lane: "prepaid", from: switchAt, to: null },
    ]);
  },
  60_000,
);

postgresIt(
  "a second switch keeps the floor from site funding: the retry never bills site time",
  async () => {
    const MINUTE = 60_000;
    const base = Date.now() - HOUR;
    const [opened, stopConfirmed, toPrepaid, toPostpaid, recoveredAt] = [
      base,
      base + MINUTE,
      base + 2 * MINUTE,
      base + 3 * MINUTE,
      base + 4 * MINUTE,
    ];
    fakeClock(opened);
    const vm = await failingVm(new Date(opened), "site-funded");

    // given up; its site-funded billing fails
    jest.setSystemTime(stopConfirmed);
    nextCloseFails = true;
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
    });

    // to prepaid, whose stopped purchase fails: no purchase row
    jest.setSystemTime(toPrepaid);
    await requestFundingSwitch(vm, "account-prepaid");
    nextPurchaseFails = true;
    expect(
      await runQueued(vm, "funding_transition", {
        funding_mode: "account-prepaid",
      }),
    ).toMatchObject({ state: "failed" });

    // then to postpaid, whose stopped purchase fails too: still no row
    jest.setSystemTime(toPostpaid);
    await requestFundingSwitch(vm, "account-postpaid");
    creditLaneUnavailable = true;
    expect(
      await runQueued(vm, "funding_transition", {
        funding_mode: "account-postpaid",
      }),
    ).toMatchObject({ state: "failed" });
    creditLaneUnavailable = false;
    expect(await ledger(vm)).toEqual([]);
    // the floor moved forward to the second switch, for the new mode
    expect(
      (await getComputeVmById(vm.id))!.metadata?.billing?.funding_mode_since,
    ).toEqual({
      funding_mode: "account-postpaid",
      at: new Date(toPostpaid).toISOString(),
    });

    // the give-up's retry, from the stop time: never before the lane was
    // chosen (so never site-funded time)
    jest.setSystemTime(recoveredAt);
    expect(await runQueued(vm, "reconcile")).toMatchObject({ state: "done" });
    const rows = await ledger(vm);
    expect(rows).toEqual([
      { state: "stopped", lane: "credit", from: toPostpaid, to: null },
    ]);
    expect(rows[0].from).toBeGreaterThanOrEqual(toPrepaid);
    expect((await siteUsage(vm)).every(({ to }) => to <= rows[0].from)).toBe(
      true,
    );
  },
  60_000,
);

describe("the worker's clock ahead of the account bay's database", () => {
  // A site-funded give-up whose billing failed, then a switch to prepaid
  // made by a worker whose clock is `skewMs` ahead of the database's (whose
  // stopped purchase fails), then the give-up's retry.
  async function siteGiveUpThenSwitchWithSkew(skewMs: number) {
    const MINUTE = 60_000;
    const real = jest.getRealSystemTime();
    fakeClock(real - 2 * MINUTE);
    const vm = await failingVm(new Date(real - 2 * MINUTE), "site-funded");
    jest.setSystemTime(real - MINUTE);
    nextCloseFails = true;
    expect(await runQueued(vm, "reconcile")).toMatchObject({
      state: "failed",
    });
    const switchAt = jest.getRealSystemTime() + skewMs;
    jest.setSystemTime(switchAt);
    await requestFundingSwitch(vm, "account-prepaid");
    nextPurchaseFails = true;
    expect(
      await runQueued(vm, "funding_transition", {
        funding_mode: "account-prepaid",
      }),
    ).toMatchObject({ state: "failed" });
    jest.setSystemTime(jest.getRealSystemTime() + skewMs + 10_000);
    return { vm, switchAt, retry: await runQueued(vm, "reconcile") };
  }

  postgresIt(
    "within clock skew: the floor is kept, never lowered to the database's clock",
    async () => {
      const { vm, switchAt, retry } =
        await siteGiveUpThenSwitchWithSkew(30_000);
      expect(retry).toMatchObject({ state: "done" });
      const rows = await ledger(vm);
      expect(rows).toEqual([
        { state: "stopped", lane: "prepaid", from: switchAt, to: null },
      ]);
      expect((await siteUsage(vm)).every(({ to }) => to <= switchAt)).toBe(
        true,
      );
    },
    60_000,
  );

  postgresIt(
    "beyond clock skew: refused and reported, nothing billed before it",
    async () => {
      const { vm, retry } = await siteGiveUpThenSwitchWithSkew(10 * 60_000);
      expect(retry).toMatchObject({
        state: "failed",
        error: expect.stringContaining("may not be billed before"),
      });
      expect(await ledger(vm)).toEqual([]);
      expect(
        jest.mocked(adminAlert).mock.calls.map(([opts]: any) => opts.subject),
      ).toContain(
        `Dedicated host purchase refused, lower bound ahead: ${vm.id}`,
      );
      // still marked: a later retry (once the clocks agree) bills it
      expect(
        (await getComputeVmById(vm.id))!.metadata?.provision_failures
          ?.stop_requested,
      ).toBe(true);
    },
    60_000,
  );
});
