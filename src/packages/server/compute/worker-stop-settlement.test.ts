/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stop is owed from the moment it is known until its billing and its
// instance record are settled, from the time the run really ended: after a
// failed billing call, and after a worker lost at any point of the stop.
// Real work handler, database and purchase ledger (and, for course-funded
// VMs, real reservations and metering); only the provider is faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { reconcileDedicatedHostPurchaseSessionForAccount } from "@cocalc/server/project-host/spend";
import {
  enqueueComputeReconciliation,
  getComputeVmById,
  insertComputeInstance,
  updateComputeInstance,
} from "./db";
import { withFundingAccountTransaction } from "./funding/backing";
import { createCourseFundingPoolInTransaction } from "./funding/pools";
import { meterCourseVm } from "./funding/vm-funding";
import {
  checkComputeVmFundingLocal,
  reserveComputeVmFundingLocal,
} from "./funding/vm-reservations";
import { fundingResourceFixtures } from "./funding/__tests__/resource-fixtures";
import { enableTestSponsorshipRollout } from "./funding/__tests__/rollout-fixture";
import { ComputeCapacityError } from "./providers/types";
import { publicComputeVmMetadata } from "./public";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import { requestScheduledVmState } from "./scheduled-stop";
import type { ComputeVmRow } from "./types";
import { enforceComputeVmFunding, handleComputeWork } from "./worker";

// the provider's instance, and when it last stopped (reported by GCP only)
let instance: "running" | "stopped" | "missing" = "running";
let lastStopAt: string | undefined;
// the steps of the work so far, and the one before which its worker is lost
const steps: string[] = [];
let lostBefore = 0;
let lostAt: string | undefined;
let billingFails = false;
let createRefused: Error | undefined;
// runs once, right after the provider stopped the instance
let afterProviderStop: (() => unknown) | undefined;
let onStep: ((name: string) => void) | undefined;

const WORKER_LOST = "the worker is lost";
const PROVIDER_STOPPED = "(the provider's stop returned)";
function mockStep(name: string) {
  steps.push(name);
  onStep?.(name);
  // (a lost worker does nothing more, even where an error is only logged)
  if (lostBefore && steps.length >= lostBefore) {
    lostAt ??= name;
    throw new Error(WORKER_LOST);
  }
}

jest.mock("./db", () => {
  const actual = jest.requireActual("./db");
  const wrapped = Object.fromEntries(
    [
      "updateComputeVm",
      "updateComputeVmIf",
      "updateComputeVmProviderObservation",
      "updateComputeInstance",
      "appendComputeEvent",
      "enqueueComputeWork",
      "renewCurrentComputeWorkLease",
    ].map((name) => [
      name,
      async (...args: any[]) => {
        mockStep(name);
        return await actual[name](...args);
      },
    ]),
  );
  return { ...actual, ...wrapped };
});
jest.mock("@cocalc/server/project-host/spend", () => {
  const actual = jest.requireActual("@cocalc/server/project-host/spend");
  const ledger =
    (name: string) =>
    async (...args: any[]) => {
      mockStep(name);
      if (billingFails) throw new Error("home bay unreachable");
      return await actual[name](...args);
    };
  return {
    ...actual,
    reconcileDedicatedHostPurchaseSessionForAccount: ledger(
      "reconcileDedicatedHostPurchaseSessionForAccount",
    ),
    closeDedicatedHostPurchaseSessionForAccount: ledger(
      "closeDedicatedHostPurchaseSessionForAccount",
    ),
  };
});
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: async (vm: any) =>
    instance === "missing"
      ? { status: "missing", instance: undefined }
      : {
          status: instance,
          instance: {
            instance_id: "stop-instance",
            status: instance,
            public_ip: "192.0.2.9",
            metadata: {
              last_stop_at: vm.provider === "gcp" ? lastStopAt : undefined,
            },
          },
        },
  stopProviderComputeVm: async () => {
    if (instance === "running") {
      instance = "stopped";
      lastStopAt = new Date().toISOString();
    }
    const run = afterProviderStop;
    afterProviderStop = undefined;
    await run?.();
    mockStep(PROVIDER_STOPPED);
  },
  detachNebiusComputeVmForIntentionalStop: async (vm: any) => {
    mockStep("detach");
    if (vm.provider === "nebius") instance = "missing";
  },
  startProviderComputeVm: async () => {
    instance = "running";
  },
  createProviderComputeVm: async () => {
    if (createRefused) throw createRefused;
    instance = "running";
    return { instance_id: "stop-instance", public_ip: "192.0.2.9" };
  },
  deleteProviderComputeVm: async () => {
    instance = "missing";
  },
  releaseProviderComputePublicAddress: async () => mockStep("release address"),
  ensureProviderComputePublicAddress: async () => ({
    id: "addr-1",
    ip: "192.0.2.9",
  }),
  ensureProviderComputePublicAddressAttached: async () => {},
  setProviderComputeMachineType: async () => {},
  ensureProviderComputeSshAccess: async () => {},
  nebiusComputeInstanceReplacementReason: async () => undefined,
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async () => {},
  deleteComputeVmSshIdentity: async () => {},
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  deleteHostDns: async () => {},
  ensureUnproxiedAddressDns: async () => ({ record_id: "dns-1" }),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: async () => {},
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  ...jest.requireActual("@cocalc/server/bay-directory"),
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("@cocalc/server/project-host/admission", () =>
  require("./funding/__tests__/policy-source").mockPolicySource(),
);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RUNNING_USD = 2;
const rate = (hourly: string) => ({
  hourly_cost_usd: hourly,
  provider_hourly_cost_usd: hourly,
  pricing_snapshot: { version: 1, components: [], hourly },
});
const resources = fundingResourceFixtures();
let stopRollout: (() => void) | undefined;

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
  stopRollout = await enableTestSponsorshipRollout();
}, 60_000);
afterAll(async () => {
  try {
    await resources.cleanup();
  } finally {
    stopRollout?.();
    await after();
  }
});
// the run (from `opened`) and its stop, long enough ago for the retries
let opened: number;
let stoppedAt: number;
beforeEach(async () => {
  opened = Date.now() - 6 * HOUR;
  stoppedAt = opened + HOUR;
  instance = "running";
  lastStopAt = new Date(opened - HOUR).toISOString(); // (an earlier run's)
  lostBefore = 0;
  lostAt = undefined;
  billingFails = false;
  createRefused = undefined;
  afterProviderStop = undefined;
  onStep = undefined;
  steps.length = 0;
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_vms");
});
afterEach(() => jest.useRealTimers());

// the clock, faked for dates only (the database and timers are real)
function setTime(at: number) {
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

type Provider = "gcp" | "nebius";

/** A VM ready and billed as running since `opened`, whose owner just asked
 * to stop it (or as `fields` say). */
async function runningVm(
  provider: Provider,
  fields: Partial<ComputeVmRow> = {},
): Promise<ComputeVmRow> {
  const owner = fields.owner_account_id ?? randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id) VALUES ($1) ON CONFLICT DO NOTHING",
    [owner],
  );
  const columns: Record<string, any> = {
    id: randomUUID(),
    owner_account_id: owner,
    owning_bay_id: getConfiguredBayId(),
    name: "stop-test",
    public_hostname: `${randomUUID()}.example`,
    public_ip: "192.0.2.9",
    bootstrap_revision: 2,
    funding_mode: "account-prepaid",
    provider,
    region: provider === "gcp" ? "us-west1" : "eu-north1",
    zone: provider === "gcp" ? "us-west1-a" : null,
    machine_type: "m",
    provider_instance_id: "stop-instance",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    state: "stopping",
    desired_state: "stopped",
    stop_generation: 1,
    ready_at: new Date(opened),
    billing_state: "running",
    billing_updated_at: new Date(opened),
    ...fields,
    metadata: {
      ...(fields.metadata ?? {}),
      billing: {
        stopped_rate: rate("0.25"),
        running_rates: { on_demand: rate(`${RUNNING_USD}`) },
        ...(fields.metadata?.billing ?? {}),
      },
    },
  };
  const names = Object.keys(columns);
  await getPool().query(
    `INSERT INTO compute_vms (${names.join(",")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(",")})`,
    Object.values(columns),
  );
  const vm = (await getComputeVmById(columns.id))!;
  await insertComputeInstance(vm);
  await getPool().query(
    "UPDATE compute_vm_instances SET running_at=$2, ready_at=$2 WHERE vm_id=$1",
    [vm.id, new Date(opened)],
  );
  if (vm.billing_state === "running") {
    await reconcileDedicatedHostPurchaseSessionForAccount({
      account_id: owner,
      host_id: vm.id,
      resource_kind: "compute-vm",
      host_name: `VM: ${vm.name}`,
      host_bay_id: vm.owning_bay_id,
      provider,
      region: vm.region,
      billing_state: "running",
      machine_type: vm.machine_type,
      pricing_model: "on_demand",
      funding_lane:
        vm.funding_mode === "account-postpaid" ? "credit" : "prepaid",
      ...(rate(`${RUNNING_USD}`) as any),
      started_at: new Date(opened),
    });
  }
  steps.length = 0;
  return vm;
}

async function work(vm: ComputeVmRow, action: string, at: number) {
  setTime(at);
  await handleComputeWork({
    id: randomUUID(),
    resource_kind: "vm",
    resource_id: vm.id,
    action,
    idempotency_key: `${action}:${at}`,
  } as any);
}

async function ledger(vm: ComputeVmRow) {
  const { rows } = await getPool().query(
    `SELECT period_start, period_end, cost,
            description->>'billing_state' AS state
       FROM purchases WHERE account_id=$1 AND tag=$2 ORDER BY id`,
    [vm.owner_account_id, `dedicated-host:${vm.id}`],
  );
  return rows.map((row) => ({
    state: row.state,
    from: new Date(row.period_start).valueOf(),
    to: row.period_end == null ? null : new Date(row.period_end).valueOf(),
    ...(row.state === "running" && row.cost != null
      ? { cost: Number(row.cost) }
      : {}),
  }));
}
const charged = (to: number) => [
  {
    state: "running",
    from: opened,
    to,
    cost: Math.round(((to - opened) / HOUR) * RUNNING_USD * 100) / 100,
  },
  { state: "stopped", from: to, to: null },
];

async function instanceStoppedAt(vm: ComputeVmRow, generation = 1) {
  const { rows } = await getPool().query(
    "SELECT stopped_at FROM compute_vm_instances WHERE vm_id=$1 AND generation=$2",
    [vm.id, generation],
  );
  expect(rows).toHaveLength(1);
  return rows[0].stopped_at?.valueOf() ?? null;
}

async function expectSettled(vm: ComputeVmRow, at: number) {
  expect(await ledger(vm)).toEqual(charged(at));
  expect(await instanceStoppedAt(vm)).toBe(at);
  const row = (await getComputeVmById(vm.id))!;
  expect(row).toMatchObject({
    state: "stopped",
    desired_state: "stopped",
    billing_state: "stopped",
    stopped_at: new Date(at),
  });
  expect(row.metadata.pending_stop_settlement).toBeUndefined();
  expect(alertsOf(row)).toEqual([]);
}
const alertsOf = (vm: ComputeVmRow) =>
  (vm.metadata.pending_alerts ?? []).map((a: any) => a.subject);

async function selectedForReconcile(vm: ComputeVmRow) {
  await getPool().query("DELETE FROM compute_resource_work");
  await enqueueComputeReconciliation(1000);
  const { rows } = await getPool().query(
    "SELECT 1 FROM compute_resource_work WHERE resource_id=$1 AND action='reconcile'",
    [vm.id],
  );
  await getPool().query("DELETE FROM compute_resource_work");
  return rows.length > 0;
}

describe.each(["gcp", "nebius"] as const)("%s", (provider) => {
  it.each(["stop", "reconcile"])(
    "a stop (by %s work) is billed from the provider's stop, not from after its slow steps",
    async (action) => {
      const vm = await runningVm(provider, { public_address_id: "addr-1" });
      onStep = (name) => {
        if (name === "detach") setTime(stoppedAt + 5 * MINUTE);
      };
      await work(vm, action, stoppedAt);
      expect(Date.now()).toBe(stoppedAt + 5 * MINUTE);
      await expectSettled(vm, stoppedAt);
    },
  );

  it.each([1, 3])(
    "the stopped-billing call failing %d times: a later reconcile, which selects the VM, bills it from the stop",
    async (failures) => {
      const vm = await runningVm(provider);
      billingFails = true;
      await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(
        "home bay unreachable",
      );
      for (let i = 1; i < failures; i += 1) {
        await expect(
          work(vm, "reconcile", stoppedAt + i * HOUR),
        ).rejects.toThrow("home bay unreachable");
      }
      expect(await ledger(vm)).toEqual([
        { state: "running", from: opened, to: null },
      ]);
      expect(await selectedForReconcile(vm)).toBe(true);
      billingFails = false;
      await work(vm, "reconcile", stoppedAt + failures * HOUR);
      await expectSettled(vm, stoppedAt);
      await work(vm, "reconcile", stoppedAt + (failures + 0.5) * HOUR);
      await expectSettled(vm, stoppedAt);
    },
  );

  // Every write, purchase call and slow provider step of a stop, by itself:
  // the worker is lost before it. The next reconcile, and one more, leave
  // exactly what an undisturbed stop does.
  it("a worker lost before any step of the stop: reconcile settles it from the stop, once", async () => {
    setTime(stoppedAt);
    const undisturbed = await runningVm(provider, {
      public_address_id: "addr-1",
    });
    await work(undisturbed, "stop", stoppedAt);
    const total = steps.length;
    // the stop is recorded first, before even the renewal of the work's lease
    const recording = steps.indexOf(PROVIDER_STOPPED) + 2;
    expect(steps.slice(recording - 1, recording + 1)).toEqual([
      "updateComputeVmIf",
      "renewCurrentComputeWorkLease",
    ]);
    const lost: string[] = [];
    for (let n = 1; n <= total; n += 1) {
      jest.useRealTimers();
      instance = "running";
      lastStopAt = new Date(opened - HOUR).toISOString();
      const vm = await runningVm(provider, { public_address_id: "addr-1" });
      lostBefore = n;
      lostAt = undefined;
      await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(WORKER_LOST);
      lost.push(lostAt!);
      lostBefore = 0;
      const stillRunning = (instance as string) === "running";
      const retriedAt = stoppedAt + 10 * MINUTE;
      await work(vm, "reconcile", retriedAt);
      // (not stopped at all yet, or stopped but not recorded: then known from
      // the provider's own time, or from the observation that found it)
      const at =
        stillRunning || (n <= recording && provider === "nebius")
          ? retriedAt
          : stoppedAt;
      await expectSettled(vm, at);
      await work(vm, "reconcile", retriedAt + HOUR);
      await expectSettled(vm, at);
    }
    expect(lost).toContain("reconcileDedicatedHostPurchaseSessionForAccount");
    expect(lost).toContain("updateComputeInstance");
  }, 120_000);

  it("an unrecorded stop found by a reconcile that is itself lost, at any step: settled from when it was first found", async () => {
    const foundAt = stoppedAt + 10 * MINUTE;
    const at = provider === "gcp" ? stoppedAt : foundAt;
    const interrupted = async () => {
      jest.useRealTimers();
      instance = "running";
      const vm = await runningVm(provider, { public_address_id: "addr-1" });
      setTime(stoppedAt);
      afterProviderStop = () => {
        throw new Error(WORKER_LOST);
      };
      await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(WORKER_LOST);
      steps.length = 0;
      return vm;
    };
    await work(await interrupted(), "reconcile", foundAt);
    const total = steps.length;
    // (from the write after the observation)
    for (let n = 2; n <= total; n += 1) {
      const vm = await interrupted();
      lostBefore = n;
      await expect(work(vm, "reconcile", foundAt)).rejects.toThrow(WORKER_LOST);
      lostBefore = 0;
      await work(vm, n % 2 ? "stop" : "reconcile", foundAt + HOUR);
      await expectSettled(vm, at);
      await work(vm, "reconcile", foundAt + 2 * HOUR);
      await expectSettled(vm, at);
    }
  }, 120_000);

  it("a start after a stop whose billing failed: the stop is settled first, then the new run", async () => {
    const vm = await runningVm(provider);
    billingFails = true;
    await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
    billingFails = false;
    const startedAt = stoppedAt + HOUR;
    setTime(startedAt);
    await start(vm);
    await work(vm, "reconcile", startedAt);
    if (provider === "gcp") await work(vm, "start", startedAt);
    expect(await getComputeVmById(vm.id)).toMatchObject({ state: "ready" });
    expect(await ledger(vm)).toEqual([
      charged(stoppedAt)[0],
      { state: "stopped", from: stoppedAt, to: startedAt },
      { state: "running", from: startedAt, to: null },
    ]);
  });

  it("a start before an unrecorded stop is found: the previous run still ended", async () => {
    const vm = await runningVm(provider);
    afterProviderStop = () => {
      throw new Error(WORKER_LOST);
    };
    await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(WORKER_LOST);
    if (provider === "nebius") instance = "missing";
    const startedAt = stoppedAt + HOUR;
    setTime(startedAt - MINUTE);
    await start(vm);
    await work(vm, "reconcile", startedAt);
    if (provider === "gcp") await work(vm, "start", startedAt);
    expect(await getComputeVmById(vm.id)).toMatchObject({ state: "ready" });
    // (nebius: only this reconcile found it, at the new start)
    const at = provider === "gcp" ? stoppedAt : startedAt;
    expect(await ledger(vm)).toEqual([
      charged(at)[0],
      { state: "stopped", from: at, to: startedAt },
      { state: "running", from: startedAt, to: null },
    ]);
  });
});

async function start(vm: ComputeVmRow) {
  await requestScheduledVmState({
    vm: (await getComputeVmById(vm.id))!,
    desired_state: "running",
    actor_kind: "human",
    idempotency_key: randomUUID(),
  });
}

it("a ready VM whose previous stop is still owed (its restart was lost before billing) is settled by reconcile", async () => {
  const vm = await runningVm("gcp", {
    state: "ready",
    desired_state: "running",
    public_address_id: "addr-1",
    dns_state: "ready",
    metadata: {
      pending_stop_settlement: {
        at: new Date(stoppedAt).toISOString(),
        instance_generation: 1,
      },
    },
  });
  const at = stoppedAt + HOUR;
  await work(vm, "reconcile", at);
  expect((await ledger(vm)).map(({ state, from }) => [state, from])).toEqual([
    ["running", opened],
    ["stopped", stoppedAt],
    ["running", at],
  ]);
  const row = (await getComputeVmById(vm.id))!;
  expect(row.metadata.pending_stop_settlement).toBeUndefined();
  expect(row.stopped_at).toBeNull();
});

it("an owed stop left behind before a newer, billed run (a rollback) is dropped, not billed over that run", async () => {
  const owed = opened - HOUR;
  const vm = await runningVm("gcp", {
    state: "ready",
    desired_state: "running",
    public_address_id: "addr-1",
    dns_state: "ready",
    metadata: {
      pending_stop_settlement: {
        at: new Date(owed).toISOString(),
        instance_generation: 1,
      },
    },
  });
  await work(vm, "reconcile", stoppedAt);
  expect(await ledger(vm)).toEqual([
    { state: "running", from: opened, to: null },
  ]);
  expect(
    (await getComputeVmById(vm.id))!.metadata.pending_stop_settlement,
  ).toBeUndefined();
});

it("a first owed stop is never overwritten by a repeated one", async () => {
  const vm = await runningVm("gcp");
  billingFails = true;
  await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
  lastStopAt = undefined;
  instance = "running"; // (as if it had to be stopped again)
  await expect(work(vm, "stop", stoppedAt + HOUR)).rejects.toThrow();
  billingFails = false;
  await work(vm, "reconcile", stoppedAt + 2 * HOUR);
  await expectSettled(vm, stoppedAt);
});

it.each([
  ["of an earlier run", -2 * HOUR],
  ["in the future", 5 * HOUR],
])(
  "a provider's stop time %s is not used, but the first observation",
  async (_label, offset) => {
    const vm = await runningVm("gcp");
    instance = "stopped";
    lastStopAt = new Date(stoppedAt + offset).toISOString();
    // (lost right after the observation)
    lostBefore = 2;
    await expect(work(vm, "reconcile", stoppedAt)).rejects.toThrow(WORKER_LOST);
    lostBefore = 0;
    await work(vm, "reconcile", stoppedAt + HOUR);
    await expectSettled(vm, stoppedAt);
  },
);

it("an observation of an earlier stop is not taken for this one", async () => {
  const vm = await runningVm("nebius", {
    metadata: {
      provider_observation: {
        state: "stopped",
        stopped_at: new Date(opened - HOUR).toISOString(),
      },
    },
  });
  await work(vm, "stop", stoppedAt);
  await expectSettled(vm, stoppedAt);
});

it("no capacity: the stop is owed with the stopped state, and billed from then after a failed call", async () => {
  const vm = await runningVm("nebius", {
    state: "recovering",
    desired_state: "running",
    metadata: { boot_storage_generation: 1 },
  });
  instance = "missing";
  createRefused = new ComputeCapacityError("m", "eu-north1");
  billingFails = true;
  await expect(work(vm, "reconcile", stoppedAt)).rejects.toThrow(
    "home bay unreachable",
  );
  billingFails = false;
  expect(await getComputeVmById(vm.id)).toMatchObject({
    state: "stopped",
    desired_state: "stopped",
    metadata: { pending_stop_settlement: { at: expect.any(String) } },
  });
  await work(vm, "reconcile", stoppedAt + HOUR);
  expect(await ledger(vm)).toEqual(charged(stoppedAt));
});

it("a VM without boot storage: the running charge ends at the stop, and nothing is billed after it", async () => {
  const vm = await runningVm("gcp", { ready_at: null });
  instance = "missing";
  billingFails = true;
  await expect(work(vm, "reconcile", stoppedAt)).rejects.toThrow();
  billingFails = false;
  await work(vm, "reconcile", stoppedAt + HOUR);
  expect(await ledger(vm)).toEqual([charged(stoppedAt)[0]]);
});

it.each(["gcp", "nebius"] as const)(
  "%s: a funding switch or delete settles an owed stop before it closes the billing",
  async (provider) => {
    for (const action of ["funding_transition", "delete"]) {
      jest.useRealTimers();
      instance = "running";
      const vm = await runningVm(provider);
      billingFails = true;
      await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
      billingFails = false;
      const at = stoppedAt + HOUR;
      setTime(at);
      if (action === "delete") {
        await getPool().query(
          "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
          [vm.id],
        );
        await work(vm, action, at);
      } else {
        await handleComputeWork({
          id: randomUUID(),
          resource_kind: "vm",
          resource_id: vm.id,
          action,
          idempotency_key: "switch",
          payload: { funding_mode: "account-postpaid" },
        } as any);
      }
      expect((await ledger(vm)).slice(0, 2)).toEqual([
        charged(stoppedAt)[0],
        { state: "stopped", from: stoppedAt, to: at },
      ]);
    }
  },
);

it("on the postpaid lane, a stop settled in the next month ends the running charge in its own", async () => {
  opened = Date.parse("2026-11-30T20:00:00Z");
  stoppedAt = opened + 2 * HOUR;
  const vm = await runningVm("gcp", { funding_mode: "account-postpaid" });
  billingFails = true;
  await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
  billingFails = false;
  await work(vm, "reconcile", stoppedAt + 48 * HOUR);
  expect(await ledger(vm)).toEqual(charged(stoppedAt));
});

describe("site-funded", () => {
  const siteFunded = (provider: Provider) =>
    runningVm(provider, {
      funding_mode: "site-funded",
      billing_state: "site-funded-running",
    });
  async function usage(vm: ComputeVmRow) {
    const { rows } = await getPool().query(
      `SELECT usage_kind, started_at, ended_at FROM compute_site_funded_usage
        WHERE resource_id=$1 ORDER BY started_at`,
      [vm.id],
    );
    return rows.map((row) => [
      row.usage_kind,
      row.started_at.valueOf(),
      row.ended_at.valueOf(),
    ]);
  }

  it.each(["gcp", "nebius"] as const)(
    "%s: a failed stop is settled from the stop, once, also when the periodic pass comes first",
    async (provider) => {
      const vm = await siteFunded(provider);
      billingFails = true;
      await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
      billingFails = false;
      // (as the worker marks a VM whose work failed)
      await getPool().query(
        "UPDATE compute_vms SET state='failed' WHERE id=$1",
        [vm.id],
      );
      const at = stoppedAt + HOUR;
      setTime(at);
      await enforceComputeVmFunding();
      expect(await getComputeVmById(vm.id)).toMatchObject({
        billing_state: "site-funded-stopped",
      });
      await work(vm, "reconcile", at + HOUR);
      expect((await usage(vm)).slice(0, 2)).toEqual([
        ["running", opened, stoppedAt],
        ["stopped", stoppedAt, at],
      ]);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        billing_state: "site-funded-stopped",
      });
    },
  );

  it("usage already recorded past the stop is not recorded again, nor its cursor moved back", async () => {
    const vm = await siteFunded("gcp");
    const cursor = new Date(stoppedAt + MINUTE);
    afterProviderStop = () =>
      getPool().query(
        "UPDATE compute_vms SET billing_updated_at=$2 WHERE id=$1",
        [vm.id, cursor],
      );
    await work(vm, "stop", stoppedAt);
    expect(await usage(vm)).toEqual([]);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      billing_state: "site-funded-stopped",
      billing_updated_at: cursor,
    });
  });
});

describe("a VM left stopped but billed as running by an earlier version", () => {
  // (its failed work marked it "failed", or left it "stopped")
  it.each([
    ["stopped", true],
    ["failed", true],
    ["stopped", false],
  ] as const)(
    "%s (stop time known: %s): one alert with the times; billed as stopped from now, never from a guess",
    async (state, known) => {
      const vm = await runningVm("nebius", {
        state,
        stopped_at: known ? new Date(stoppedAt) : null,
      });
      instance = "missing";
      expect(await selectedForReconcile(vm)).toBe(true);
      const at = stoppedAt + 2 * HOUR;
      billingFails = true;
      await expect(work(vm, "reconcile", at - HOUR)).rejects.toThrow();
      billingFails = false;
      await work(vm, "reconcile", at);
      await work(vm, "reconcile", at + HOUR);
      expect(await ledger(vm)).toEqual(charged(at));
      const row = (await getComputeVmById(vm.id))!;
      expect(alertsOf(row)).toEqual([
        expect.stringContaining("was billed as running while stopped"),
      ]);
      expect(row.metadata.pending_alerts[0].body).toContain(
        known ? new Date(stoppedAt).toISOString() : "an unknown time",
      );
      expect(row.stopped_at).toEqual(known ? new Date(stoppedAt) : null);
    },
  );
});

it("only an owed stop makes a stopped Nebius VM that is billed as stopped be reconciled, and clients never see it", async () => {
  const vm = await runningVm("nebius", {
    state: "stopped",
    billing_state: "stopped",
  });
  expect(await selectedForReconcile(vm)).toBe(false);
  const metadata = {
    ...vm.metadata,
    pending_stop_settlement: {
      at: new Date(stoppedAt).toISOString(),
      instance_generation: 1,
    },
  };
  await getPool().query("UPDATE compute_vms SET metadata=$2 WHERE id=$1", [
    vm.id,
    metadata,
  ]);
  expect(await selectedForReconcile(vm)).toBe(true);
  expect(publicComputeVmMetadata(metadata)).not.toHaveProperty(
    "pending_stop_settlement",
  );
});

describe("course-funded", () => {
  // dispatched, running since `opened` (90 s before its stop), last observed
  // running a minute in; $6 an hour
  async function courseVm(provider: Provider) {
    opened = Date.now() - 120_000;
    stoppedAt = opened + 90_000;
    const payer = randomUUID();
    const student = randomUUID();
    resources.add(payer, student);
    await getPool().query(
      "INSERT INTO accounts (account_id) VALUES ($1),($2)",
      [payer, student],
    );
    await getPool().query(
      "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
      [payer],
    );
    const allocation = await withFundingAccountTransaction(payer, (client) =>
      createCourseFundingPoolInTransaction(client, {
        payer_account_id: payer,
        operation_id: randomUUID(),
        terms: {
          course_project_id: randomUUID(),
          course_instance_id: randomUUID(),
          currency: "USD",
          lane: "prepaid",
          amount_usd: "50",
          allow_overcommit: false,
          starts_at: new Date(Date.now() - 1000).toISOString(),
          ends_at: new Date(Date.now() + 24 * HOUR).toISOString(),
          recipients: [{ beneficiary_account_id: student, amount_usd: "50" }],
        },
      }),
    );
    const id = randomUUID();
    const source = {
      kind: "course" as const,
      pool_id: allocation.pool.id,
      grant_id: allocation.grants[0].id,
      payer_account_id: payer,
    };
    const binding = await reserveComputeVmFundingLocal({
      account_id: payer,
      source,
      resource_id: id,
      resource_generation: 1,
      funding_epoch: randomUUID(),
      owner_account_id: student,
      owning_bay_id: getConfiguredBayId(),
      provider,
      hourly_cost_usd: "6",
      storage_hourly_cost_usd: "0.01",
      pricing_snapshot: { provider },
      requested_until: new Date(Date.now() + 25 * MINUTE).toISOString(),
    });
    await checkComputeVmFundingLocal({
      account_id: payer,
      binding,
      dispatch: true,
    });
    await getPool().query(
      "UPDATE compute_funding_reservations SET dispatched_at=$2 WHERE id=$1",
      [binding.reservation_id, new Date(opened - 5 * MINUTE)],
    );
    const vm = await runningVm(provider, {
      id,
      owner_account_id: student,
      billing_state: "course-running",
      metadata: {
        billing: {
          course_funding: {
            source,
            funding_epoch: binding.funding_epoch,
            binding,
          },
        },
        provider_observation: {
          state: "running",
          observed_at: new Date(opened + MINUTE).toISOString(),
        },
      },
    });
    const charge = async () => {
      jest.useRealTimers();
      return Number((await meterCourseVm(vm))!.charged_usd);
    };
    return { vm, charge };
  }

  it.each(["gcp", "nebius"] as const)(
    "%s: a worker lost before any step of the stop: the instance ends at the stop, and is charged until then",
    async (provider) => {
      setTime(Date.now());
      const undisturbed = await courseVm(provider);
      await work(undisturbed.vm, "stop", stoppedAt);
      expect(await undisturbed.charge()).toBe(0.15);
      const total = steps.length;
      const recording = steps.indexOf(PROVIDER_STOPPED) + 2;
      for (let n = 1; n <= total; n += 1) {
        jest.useRealTimers();
        steps.length = 0;
        instance = "running";
        const { vm, charge } = await courseVm(provider);
        lostBefore = n;
        await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(WORKER_LOST);
        lostBefore = 0;
        // metered meanwhile (at most until it was last seen running, or its
        // stop): the final charge below must still follow
        expect([0, 0.1, 0.15]).toContain(await charge());
        const stillRunning = (instance as string) === "running";
        const retriedAt = stoppedAt + 12_000;
        await work(vm, "reconcile", retriedAt);
        const at =
          stillRunning || (n <= recording && provider === "nebius")
            ? retriedAt
            : stoppedAt;
        const expected = at === stoppedAt ? 0.15 : 0.17;
        for (let i = 0; i < 2; i += 1) {
          expect(await instanceStoppedAt(vm)).toBe(at);
          expect(await charge()).toBe(expected);
          const row = (await getComputeVmById(vm.id))!;
          expect(row).toMatchObject({
            state: "stopped",
            billing_state: "course-stopped",
            stopped_at: new Date(at),
          });
          expect(row.metadata.pending_stop_settlement).toBeUndefined();
          await work(vm, "reconcile", retriedAt + 1000);
        }
        // no purchase of the owner's
        expect(await ledger(vm)).toEqual([]);
        // (or the site's exposure limit is reached)
        await resources.cleanup();
      }
    },
    120_000,
  );

  it("deleted while its stop is owed: charged until the stop, not the delete", async () => {
    const { vm, charge } = await courseVm("nebius");
    await getPool().query(
      `UPDATE compute_vms SET desired_state='deleted',
         metadata=metadata || jsonb_build_object('pending_stop_settlement', $2::jsonb)
       WHERE id=$1`,
      [
        vm.id,
        { at: new Date(stoppedAt).toISOString(), instance_generation: 1 },
      ],
    );
    await work(vm, "delete", stoppedAt + 20_000);
    expect(await instanceStoppedAt(vm)).toBe(stoppedAt);
    expect(await charge()).toBe(0.15);
  });
});

it("updateComputeInstance keeps the first stop time", async () => {
  const vm = await runningVm("gcp");
  await updateComputeInstance(vm, { stopped: new Date(stoppedAt) });
  await updateComputeInstance(vm, { stopped: new Date(stoppedAt + HOUR) });
  expect(await instanceStoppedAt(vm)).toBe(stoppedAt);
});
