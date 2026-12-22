/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A funding switch requested while a stop after provision failures is under
// way waits for that stop's billing: the stop is billed on the old lane from
// when the provider confirmed it, and only then does the switch close the
// old lane and open the new one. No purchase is backdated over time another
// purchase already billed. Real work handler, real worker queue, real
// purchase ledger (read back) on a real database, with an advancing clock;
// only the provider (and project access) is faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { enqueueComputeWork, getComputeVmById } from "./db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import type { ComputeVmRow, ComputeWorkRow } from "./types";
import {
  DeferredComputeWorkError,
  FUNDING_TRANSITION_DEFER_MS,
  handleComputeWork,
  PROVISION_FAILURE_LIMIT,
  startComputeVmWorker,
} from "./worker";
import { reconcileDedicatedHostPurchaseSessionForAccount } from "@cocalc/server/project-host/spend";
import { stopProviderComputeVm } from "./provider";

// the provider's instance: running until a stop
let instance: "running" | "stopped" = "running";
// purchases on the postpaid (credit) lane fail while this is set
let creditLaneUnavailable = false;
// the next purchase call fails
let nextPurchaseFails = false;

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
  };
});

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
const HOUR = 3600_000;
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
async function failingVm(openedAt: Date): Promise<ComputeVmRow> {
  const owner = randomUUID();
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
    owner,
  ]);
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_after_minutes,stop_generation,billing_state,metadata)
     VALUES ($1::uuid,$2,$3,'give-up-funding',$1::uuid::text || '.example',2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','give-up-instance','on_demand','on_demand',1,'starting','running',NULL,1,'running',$4) RETURNING *`,
    [
      randomUUID(),
      owner,
      getConfiguredBayId(),
      {
        billing: {
          funding_mode: "account-prepaid",
          stopped_rate: stoppedRate,
          running_rates: { on_demand: runningRate },
        },
        provision_failures: {
          count: PROVISION_FAILURE_LIMIT - 1,
          last_at: new Date(openedAt.valueOf() - HOUR).toISOString(),
          last_error: "Error: provider exploded",
        },
      },
    ],
  );
  const vm = rows[0];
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

const work = (vm: ComputeVmRow, action: string, payload?: any) =>
  handleComputeWork({
    id: randomUUID(),
    resource_kind: "vm",
    resource_id: vm.id,
    action,
    idempotency_key: `${action}-${randomUUID()}`,
    payload,
  } as ComputeWorkRow);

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
  "a funding switch waits for the give-up's billing, then takes effect",
  async () => {
    const base = Date.now() - 6 * HOUR;
    const [opened, stopConfirmed, switchAt, recoveredAt, retriedAt] = [
      base,
      base + HOUR,
      base + 2 * HOUR,
      base + 3 * HOUR,
      base + 4 * HOUR,
    ];
    fakeClock(opened);
    const vm = await failingVm(new Date(opened));

    // the last attempt fails: given up, the provider stops the instance,
    // and the stopped billing call fails
    jest.setSystemTime(stopConfirmed);
    nextPurchaseFails = true;
    await expect(work(vm, "reconcile")).rejects.toThrow(
      "purchases unavailable",
    );
    expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
    const marked = (await getComputeVmById(vm.id))!;
    expect(marked.metadata?.provision_failures).toMatchObject({
      stop_requested: true,
      stopped_at: new Date(stopConfirmed).toISOString(),
    });

    // an hour later the owner switches to postpaid (the postpaid lane would
    // fail too): the switch closes nothing and stays pending
    jest.setSystemTime(switchAt);
    await requestFundingSwitch(vm, "account-postpaid");
    creditLaneUnavailable = true;
    await expect(
      work(marked, "funding_transition", { funding_mode: "account-postpaid" }),
    ).rejects.toBeInstanceOf(DeferredComputeWorkError);
    creditLaneUnavailable = false;
    expect(await ledger(vm)).toEqual([
      { state: "running", lane: "prepaid", from: opened, to: null },
    ]);
    expect((await getComputeVmById(vm.id))!).toMatchObject({
      funding_mode: "account-prepaid",
      billing_state: "transitioning",
      metadata: expect.objectContaining({
        billing: expect.objectContaining({
          pending_funding_mode: "account-postpaid",
        }),
      }),
    });

    // reconcile finishes the give-up: billed as stopped, on the old lane,
    // from when the provider confirmed the stop
    jest.setSystemTime(recoveredAt);
    await work((await getComputeVmById(vm.id))!, "reconcile");
    const stopped = (await getComputeVmById(vm.id))!;
    expect(stopped.metadata?.provision_failures).toBeUndefined();
    expect(await ledger(vm)).toEqual([
      { state: "running", lane: "prepaid", from: opened, to: stopConfirmed },
      { state: "stopped", lane: "prepaid", from: stopConfirmed, to: null },
    ]);

    // the deferred switch then takes effect, from when it runs
    jest.setSystemTime(retriedAt);
    await work(stopped, "funding_transition", {
      funding_mode: "account-postpaid",
      deferred: true,
    });
    const switched = (await getComputeVmById(vm.id))!;
    expect(switched).toMatchObject({
      funding_mode: "account-postpaid",
      billing_state: "stopped",
    });
    expect(switched.metadata?.billing?.pending_funding_mode).toBeNull();
    const rows = await ledger(vm);
    expect(rows).toEqual([
      { state: "running", lane: "prepaid", from: opened, to: stopConfirmed },
      { state: "stopped", lane: "prepaid", from: stopConfirmed, to: retriedAt },
      { state: "stopped", lane: "credit", from: retriedAt, to: null },
    ]);
    expectNoOverlap(rows);
  },
  30_000,
);

postgresIt(
  "a deferred switch is dropped when the VM is being deleted, or the switch changed",
  async () => {
    const vm = await failingVm(new Date(Date.now() - HOUR));
    const before = await ledger(vm);
    // no longer pending (made or replaced meanwhile)
    await work(vm, "funding_transition", {
      funding_mode: "account-postpaid",
      deferred: true,
    });
    // being deleted
    await requestFundingSwitch(vm, "account-postpaid");
    await getPool().query(
      "UPDATE compute_vms SET desired_state='deleted', state='deleting' WHERE id=$1",
      [vm.id],
    );
    await work(vm, "funding_transition", {
      funding_mode: "account-postpaid",
      deferred: true,
    });
    expect((await getComputeVmById(vm.id))!.funding_mode).toBe(
      "account-prepaid",
    );
    expect(await ledger(vm)).toEqual(before);
  },
);

postgresIt(
  "the worker queues a deferred switch again, without touching the VM's state",
  async () => {
    const vm = await failingVm(new Date(Date.now() - HOUR));
    await getPool().query(
      `UPDATE compute_vms SET desired_state='stopped', state='stopped',
         metadata=jsonb_set(metadata,'{provision_failures,stop_requested}','true'::jsonb)
       WHERE id=$1`,
      [vm.id],
    );
    await requestFundingSwitch(vm, "account-postpaid");
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "funding_transition",
      idempotency_key: `funding:${vm.id}`,
      payload: { funding_mode: "account-postpaid" },
    });
    const queuedAt = Date.now();
    const deferredRows = async () =>
      (
        await getPool().query(
          `SELECT state, error, payload, not_before FROM compute_resource_work
            WHERE resource_id=$1 AND action='funding_transition' ORDER BY queue_order`,
          [vm.id],
        )
      ).rows;
    const stop = startComputeVmWorker({ interval_ms: 100, concurrency: 1 });
    try {
      for (let i = 0; i < 100; i += 1) {
        if ((await deferredRows()).length >= 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      stop();
      await new Promise((r) => setTimeout(r, 500));
    }
    const rows = await deferredRows();
    expect(rows).toHaveLength(2);
    expect(rows[0].state).toBe("failed");
    expect(rows[0].error).toContain("waits for the stop");
    expect(rows[1]).toMatchObject({
      state: "queued",
      payload: { funding_mode: "account-postpaid", deferred: true },
    });
    expect(new Date(rows[1].not_before).valueOf()).toBeGreaterThanOrEqual(
      queuedAt + FUNDING_TRANSITION_DEFER_MS - 1000,
    );
    // the VM's own state is not the failure's ("failed", "recovering")
    const after = (await getComputeVmById(vm.id))!;
    expect(after.funding_mode).toBe("account-prepaid");
    expect(after.metadata?.billing?.pending_funding_mode).toBe(
      "account-postpaid",
    );
    expect(["stopped", "stopping"]).toContain(after.state);
  },
  30_000,
);
