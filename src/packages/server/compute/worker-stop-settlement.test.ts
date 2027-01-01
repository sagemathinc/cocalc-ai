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
import {
  closeDedicatedHostPurchaseSessionForAccount,
  reconcileDedicatedHostPurchaseSessionForAccount,
} from "@cocalc/server/project-host/spend";
import {
  deleteVm,
  getVm,
  startVm,
  stopVm,
} from "@cocalc/server/conat/api/compute";
import { createMonthStatements } from "@cocalc/server/purchases/statements/create-statements";
import {
  enqueueComputeReconciliation,
  enqueueExpiredComputeVms,
  getComputeVmById,
  insertComputeInstance,
  nextDeletedComputeVmWithUnclosedBilling,
  updateComputeInstance,
  updateComputeVmProviderObservation,
  enqueueComputeWork,
} from "./db";
import { withFundingAccountTransaction } from "./funding/backing";
import { createCourseFundingPoolInTransaction } from "./funding/pools";
import { meterCourseVm } from "./funding/vm-funding";
import { recoverTerminalCourseVmFunding } from "./funding/vm-worker-recovery";
import {
  checkComputeVmFundingLocal,
  reserveComputeVmFundingLocal,
} from "./funding/vm-reservations";
import {
  processVmPersonalFundingHandoffs,
  switchVmPersonalFunding,
} from "./funding/vm-personal";
import { elapse, observeRunning } from "./funding/__tests__/elapse";
import { fundingResourceFixtures } from "./funding/__tests__/resource-fixtures";
import { enableTestSponsorshipRollout } from "./funding/__tests__/rollout-fixture";
import { ComputeCapacityError } from "./providers/types";
import { beginDelete, STARTED_VM_METADATA_SQL } from "./contract";
import { publicComputeVmMetadata } from "./public";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import { enqueuePersonalTransition } from "./funding/vm-personal-cutover";
import {
  enqueueScheduledComputeStops,
  requestScheduledVmState,
} from "./scheduled-stop";
import {
  INCOMPLETE_STOP_ERROR,
  INCOMPLETE_STOP_RETRY_LIMIT,
} from "./provider-change-modes";
import type { ComputeVmRow } from "./types";
import {
  ComputeWorkLeaseLostError,
  runWithComputeWorkLease,
} from "./work-lease";
import {
  alertUnconfirmedComputeStops,
  closeDeletedComputeVmBilling,
  deliverQueuedComputeAlerts,
  enforceComputeVmFunding,
  handleComputeWork,
  meterComputeVmPublicEgress,
  processComputeWorkWithLease,
  startComputeVmWorker,
} from "./worker";

// the provider's instance, and when it last stopped (reported by GCP only)
let instance: "running" | "stopped" | "missing" = "running";
let lastStopAt: string | undefined;
// the steps of the work so far, and the one before which its worker is lost
const steps: string[] = [];
let lostBefore = 0;
let lostAt: string | undefined;
let billingFails = false;
const billingFailsFor = new Set<string>();
let createRefused: Error | undefined;
let duringCreate: (() => Promise<unknown>) | undefined;
let startRefused: Error | undefined;
// starts and creates sent to the provider
let runsSent = 0;
// runs once, right after the provider stopped the instance
let afterProviderStop: (() => unknown) | undefined;
let onStep: ((name: string) => void) | undefined;
// run once: before a purchase call's own transaction, and while the provider
// answers an inspection (its status, if this returns one)
let beforeLedger: (() => Promise<void>) | undefined;
let beforeInstanceUpdate: (() => Promise<void>) | undefined;
let duringInspection: (() => unknown) | undefined;
let inspected: string | undefined;
// (shut off, but the provider has not completed the stop)
let stopIncomplete = false;
// every stop sent to the provider, and what they throw, if they fail
let stopsSent = 0;
let stopFails: string | undefined;
// the instance is in error, and is deleted without a confirmed stop, where that is allowed
let inError = false;
// after each read of a VM by its id
let onRead: ((id: string) => void) | undefined;
let deletesSent = 0;
let duringDelete: (() => unknown) | undefined;
// whether a delete that fails is a clear refusal, with the instance still there
let deleteRefused = false;
// after each write to the locked VM that leaves a stop owed: since when
const stopsOwed: string[] = [];
// after the instance is gone, while its boot disk is deleted
let duringDiskDelete: (() => unknown) | undefined;
// before each write to the locked VM, until it returns true
let beforeLockedWrite: (() => Promise<unknown>) | undefined;
// admin alerts that were delivered, and whether sending fails
const sentAlerts: { subject: string; body: string }[] = [];
let alertsFail = false;

const WORKER_LOST = "the worker is lost";
const PROVIDER_STOPPED = "(the provider's stop returned)";
const PROVIDER_DELETED = "(the provider's delete returned)";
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
        if (name === "updateComputeInstance") {
          const late = beforeInstanceUpdate;
          beforeInstanceUpdate = undefined;
          await late?.();
        }
        if (name === "updateComputeVmIf" && beforeLockedWrite) {
          const run = beforeLockedWrite;
          beforeLockedWrite = undefined;
          if (!(await run())) beforeLockedWrite = run;
        }
        const result = await actual[name](...args);
        if (name === "updateComputeVmIf") {
          const owed = result.vm?.metadata?.pending_stop_settlement;
          if (owed) stopsOwed.push(owed.at);
        }
        return result;
      },
    ]),
  );
  const getComputeVmById = async (id: string) => {
    const vm = await actual.getComputeVmById(id);
    onRead?.(id);
    return vm;
  };
  return { ...actual, ...wrapped, getComputeVmById };
});
jest.mock("@cocalc/server/project-host/spend", () => {
  const actual = jest.requireActual("@cocalc/server/project-host/spend");
  const ledger =
    (name: string) =>
    async (...args: any[]) => {
      mockStep(name);
      if (billingFails || billingFailsFor.has(args[0].host_id))
        throw new Error("home bay unreachable");
      const late = remoteHome ? undefined : beforeLedger;
      if (late) beforeLedger = undefined;
      await late?.();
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
  inspectProviderComputeVm: async (vm: any) => {
    const status = inspected ?? instance;
    if (status === "throws") throw new Error("the provider can't be asked");
    const answer = {
      status,
      instance:
        status === "missing"
          ? undefined
          : {
              instance_id: "stop-instance",
              status,
              public_ip: "192.0.2.9",
              metadata: {
                last_stop_at: vm.provider === "gcp" ? lastStopAt : undefined,
                provider_stop_incomplete: stopIncomplete,
              },
            },
    };
    const during = duringInspection;
    duringInspection = undefined;
    return (await during?.()) ?? answer;
  },
  stopProviderComputeVm: async (
    _vm: any,
    opts?: { beforeDelete?: boolean },
  ) => {
    stopsSent += 1;
    if (inError && opts?.beforeDelete) return false;
    if (inError) throw new Error("in error");
    if (stopFails) throw new Error(stopFails);
    if (instance === "running") {
      instance = "stopped";
      lastStopAt = new Date().toISOString();
    }
    const run = afterProviderStop;
    afterProviderStop = undefined;
    await run?.();
    mockStep(PROVIDER_STOPPED);
    return true;
  },
  detachNebiusComputeVmForIntentionalStop: async (vm: any) => {
    mockStep("detach");
    if (vm.provider === "nebius") instance = "missing";
  },
  startProviderComputeVm: async () => {
    runsSent += 1;
    if (startRefused) throw startRefused;
    instance = "running";
  },
  createProviderComputeVm: async () => {
    runsSent += 1;
    await duringCreate?.();
    if (createRefused) throw createRefused;
    instance = "running";
    return { instance_id: "stop-instance", public_ip: "192.0.2.9" };
  },
  deleteProviderComputeVm: async (
    _vm: any,
    instanceGone?: () => Promise<void>,
  ) => {
    deletesSent += 1;
    await duringDelete?.();
    instance = "missing";
    await instanceGone?.();
    await duringDiskDelete?.();
    mockStep(PROVIDER_DELETED);
  },
  providerRefusedDelete: async () => deleteRefused,
  getProviderComputePublicEgressBytes: async () => 0,
  releaseProviderComputePublicAddress: async () => mockStep("release address"),
  ensureProviderComputePublicAddress: async () => ({
    id: "addr-1",
    ip: "192.0.2.9",
  }),
  ensureProviderComputePublicAddressAttached: async () => {},
  setProviderComputeMachineType: async () => {},
  nebiusComputeSpotPriceStopCap: async () => undefined,
  replaceProviderComputeInstance: async () => {
    instance = "missing";
  },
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
  default: async (alert: any) => {
    if (alertsFail) throw new Error("no mail");
    sentAlerts.push(alert);
  },
}));
// the owner's home bay, if it isn't this one: its purchase calls then go
// through a (faked) remote client to that bay's own ledger functions
let remoteHome = false;
let remoteSaysNothing = false;
jest.mock("@cocalc/server/bay-directory", () => ({
  ...jest.requireActual("@cocalc/server/bay-directory"),
  resolveAccountHomeBay: async () => ({
    home_bay_id: remoteHome
      ? "bay-remote"
      : require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  ...jest.requireActual("@cocalc/server/inter-bay/fabric"),
  getInterBayFabricClient: () => ({}),
}));
jest.mock("@cocalc/conat/inter-bay/api", () => {
  const actual = jest.requireActual("@cocalc/conat/inter-bay/api");
  const spend = () =>
    jest.requireActual("@cocalc/server/project-host/spend") as any;
  const remote = (name: string) => async (opts: any) => {
    const arrived = JSON.parse(JSON.stringify(opts));
    const late = beforeLedger;
    beforeLedger = undefined;
    await late?.();
    const answer = await spend()[name](arrived);
    return remoteSaysNothing ? undefined : answer;
  };
  return {
    ...actual,
    createInterBayAccountLocalClient: (opts: any) =>
      opts.dest_bay === "bay-remote"
        ? {
            reconcileDedicatedHostPurchaseSession: remote(
              "reconcileDedicatedHostPurchaseSessionLocal",
            ),
            closeDedicatedHostPurchaseSession: remote(
              "closeDedicatedHostPurchaseSessionLocal",
            ),
          }
        : actual.createInterBayAccountLocalClient(opts),
  };
});
// (whose VMs may be started through the API)
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  requireComputeVmStartAllowed: () => {},
}));
// (the owner's fresh sign-in, for a delete through the API)
jest.mock("@cocalc/server/conat/api/dangerous-session-auth", () => ({
  ...jest.requireActual("@cocalc/server/conat/api/dangerous-session-auth"),
  requireDangerousSessionAuth: async () => {},
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  ...require("./funding/__tests__/policy-source").mockPolicySource(),
  // (its account can pay)
  assertDedicatedHostAdmissionForAccount: async () => {},
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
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
const month = (at: number) => new Date(at).getUTCMonth();
// the run (from `opened`) and its stop, long enough ago for the retries
let opened: number;
let stoppedAt: number;
beforeEach(async () => {
  opened = Date.now() - 6 * HOUR;
  // The postpaid lane begins a new charge with each month (UTC), and metering
  // begins anew with it: all of a test is in one month. (A test about the end of a
  // month sets its own dates.)
  while (month(opened - HOUR) !== month(opened + 5 * DAY)) opened -= DAY;
  stoppedAt = opened + HOUR;
  instance = "running";
  lastStopAt = new Date(opened - HOUR).toISOString(); // (an earlier run's)
  lostBefore = 0;
  lostAt = undefined;
  billingFails = false;
  billingFailsFor.clear();
  createRefused = undefined;
  duringCreate = undefined;
  startRefused = undefined;
  runsSent = 0;
  afterProviderStop = undefined;
  onStep = undefined;
  beforeLedger = undefined;
  remoteHome = false;
  remoteSaysNothing = false;
  beforeInstanceUpdate = undefined;
  duringInspection = undefined;
  inspected = undefined;
  stopIncomplete = false;
  stopsSent = 0;
  stopFails = undefined;
  onRead = undefined;
  deletesSent = 0;
  inError = false;
  duringDelete = undefined;
  deleteRefused = false;
  duringDiskDelete = undefined;
  beforeLockedWrite = undefined;
  sentAlerts.length = 0;
  alertsFail = false;
  steps.length = 0;
  stopsOwed.length = 0;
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
  if (action === "delete") {
    // (written before this work is queued, wherever that is)
    await getPool().query(
      "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1 AND desired_state<>'deleted'",
      [vm.id],
    );
  }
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

/** of a VM that was stopped, and then deleted */
const chargedUntil = (stopped: number, deleted: number) => [
  charged(stopped)[0],
  { state: "stopped", from: stopped, to: deleted },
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

/** When the next try of a delete that failed is due: a minute ago, or in a minute, by
 * the clock of the database (which isn't always the faked one). */
async function setNextTry(vm: ComputeVmRow, when: "due" | "later") {
  const { rowCount } = await getPool().query(
    `UPDATE compute_vms SET metadata=jsonb_set(metadata, '{unconfirmed_delete,retry_at}',
       to_jsonb(NOW() + $2::int * interval '1 minute'))
     WHERE id=$1 AND metadata->'unconfirmed_delete' ? 'retry_at'`,
    [vm.id, when === "due" ? -1 : 1],
  );
  expect(rowCount).toBe(1);
}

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

const switchWork = (vm: ComputeVmRow, funding_mode = "account-postpaid") =>
  ({
    id: randomUUID(),
    resource_kind: "vm",
    resource_id: vm.id,
    action: "funding_transition",
    idempotency_key: "switch",
    payload: { funding_mode },
  }) as any;

async function switchFunding(vm: ComputeVmRow, at: number, mode?: string) {
  setTime(at);
  await handleComputeWork(switchWork(vm, mode));
}

/** The switch as its worker left it when it was lost, long enough ago to be
 * taken over. */
async function lostSwitch(vm: ComputeVmRow) {
  await getPool().query(
    `INSERT INTO compute_resource_work (id, resource_kind, resource_id, action,
       idempotency_key, payload, state, attempt, locked_by, locked_at, created_at, updated_at)
     VALUES ($1,'vm',$2,'funding_transition','switch',$3,'in_progress',0,'lost',
       NOW() - interval '1 hour', NOW(), NOW())`,
    [randomUUID(), vm.id, { funding_mode: "account-postpaid" }],
  );
}

// (whatever the faked clock says: the queue goes by the database's)
const realNow = () => performance.timeOrigin + performance.now();

async function workOf(vm: ComputeVmRow) {
  const { rows } = await getPool().query(
    `SELECT action, state, not_before, payload FROM compute_resource_work
      WHERE resource_id=$1 ORDER BY queue_order`,
    [vm.id],
  );
  return rows;
}

/** One piece of work as the worker does it, from its queue: an error is
 * recorded, not thrown. Returns the work's state. */
async function leasedWork(
  vm: ComputeVmRow,
  action: string,
  at: number,
  payload: Record<string, any> = {},
) {
  setTime(at);
  const lease = { id: randomUUID(), worker_id: "worker-1", attempt: 1 };
  await getPool().query(
    `INSERT INTO compute_resource_work (id, resource_kind, resource_id, action,
       idempotency_key, payload, state, attempt, locked_by, locked_at, created_at, updated_at)
     VALUES ($1,'vm',$2,$3,$1::uuid::text,$4,'in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
    [lease.id, vm.id, action, payload],
  );
  await runWithComputeWorkLease(lease, () =>
    processComputeWorkWithLease(
      {
        ...lease,
        resource_kind: "vm",
        resource_id: vm.id,
        action,
        idempotency_key: lease.id,
        payload,
      } as any,
      "worker-1",
    ),
  );
  const { rows } = await getPool().query(
    "SELECT state FROM compute_resource_work WHERE id=$1",
    [lease.id],
  );
  return rows[0].state;
}

/** The real worker, with its own selection of the VMs to reconcile, until
 * all work that is due is done. */
async function workerLoop(vm: ComputeVmRow) {
  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const stop = startComputeVmWorker({ interval_ms: 50, concurrency: 1 });
  try {
    let quiet = 0;
    for (let i = 0; i < 200 && quiet < 6; i += 1) {
      await sleep(100);
      const due = (await workOf(vm)).filter(
        ({ state, not_before }) =>
          state === "in_progress" ||
          (state === "queued" && (not_before?.valueOf() ?? 0) <= realNow()),
      );
      quiet = due.length ? 0 : quiet + 1;
    }
    expect(quiet).toBe(6);
  } finally {
    stop();
    await sleep(300);
  }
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

describe.each(["gcp", "nebius"] as const)(
  "%s: a Spot VM that the provider stops",
  (provider) => {
    const capacity = () => new ComputeCapacityError("m", "eu-north1");
    const spotVm = (fields: Partial<ComputeVmRow> = {}) =>
      runningVm(provider, {
        state: "ready",
        desired_state: "running",
        desired_pricing_model: "spot",
        effective_pricing_model: "spot",
        allow_on_demand_fallback: false,
        ...fields,
        metadata: {
          boot_storage_generation: 1,
          billing: {
            running_rates: {
              spot: rate(`${RUNNING_USD}`),
              on_demand: rate(`${RUNNING_USD}`),
            },
          },
        },
      });
    const interrupt = (at = stoppedAt) => {
      instance = "stopped";
      lastStopAt = new Date(at).toISOString();
      startRefused = createRefused = capacity();
    };

    it("is charged only for its disk until it runs again", async () => {
      const vm = await spotVm();
      interrupt();
      await work(vm, "reconcile", stoppedAt).catch(() => {});
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "recovering",
        desired_state: "running",
      });
      expect(await ledger(vm)).toEqual(charged(stoppedAt));
      // no capacity for a while
      for (const minutes of [10, 60, 120])
        await work(vm, "start", stoppedAt + minutes * MINUTE).catch(() => {});
      expect(await ledger(vm)).toEqual(charged(stoppedAt));
      startRefused = createRefused = undefined;
      const back = stoppedAt + 3 * HOUR;
      await work(vm, "start", back);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "ready",
        billing_state: "running",
      });
      expect(await ledger(vm)).toEqual([
        charged(stoppedAt)[0],
        { state: "stopped", from: stoppedAt, to: back },
        { state: "running", from: back, to: null },
      ]);
      // and again
      interrupt(back + HOUR);
      await work(vm, "reconcile", back + HOUR).catch(() => {});
      expect((await ledger(vm)).slice(2)).toEqual([
        { state: "running", from: back, to: back + HOUR, cost: RUNNING_USD },
        { state: "stopped", from: back + HOUR, to: null },
      ]);
    });

    it("is charged until it stopped, also if that can't be recorded at first", async () => {
      const vm = await spotVm();
      interrupt();
      billingFails = true;
      for (const minutes of [0, 10])
        await work(vm, "reconcile", stoppedAt + minutes * MINUTE).catch(
          () => {},
        );
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "recovering",
        metadata: { pending_stop_settlement: { at: expect.any(String) } },
      });
      expect(await ledger(vm)).toHaveLength(1);
      // (it isn't started again before that, although there is capacity)
      startRefused = createRefused = undefined;
      await work(vm, "start", stoppedAt + 20 * MINUTE).catch(() => {});
      expect(runsSent).toBe(0);
      billingFails = false;
      const back = stoppedAt + HOUR;
      await work(vm, "reconcile", back);
      await work(vm, "start", back);
      expect(runsSent).toBe(1);
      expect(await ledger(vm)).toEqual([
        charged(stoppedAt)[0],
        { state: "stopped", from: stoppedAt, to: back },
        { state: "running", from: back, to: null },
      ]);
    });

    it("on standard capacity: the same", async () => {
      const vm = await spotVm({
        desired_pricing_model: "on_demand",
        effective_pricing_model: "on_demand",
      });
      interrupt();
      await work(vm, "reconcile", stoppedAt).catch(() => {});
      expect(await ledger(vm)).toEqual(charged(stoppedAt));
    });

    it("before it was ever charged as running: nothing is charged", async () => {
      const vm = await spotVm({
        state: "starting",
        ready_at: null,
        billing_state: "pending",
        billing_updated_at: null,
      });
      interrupt();
      await work(vm, "reconcile", stoppedAt).catch(() => {});
      expect(await getComputeVmById(vm.id)).toMatchObject({
        desired_state: "running",
        billing_state: "pending",
      });
      expect(await ledger(vm)).toEqual([]);
    });

    it("then stopped or deleted by its owner: no other charge", async () => {
      for (const action of ["stop", "delete"]) {
        jest.useRealTimers();
        const vm = await spotVm();
        interrupt();
        await work(vm, "reconcile", stoppedAt).catch(() => {});
        await getPool().query(
          "UPDATE compute_vms SET desired_state=$2 WHERE id=$1",
          [vm.id, action === "stop" ? "stopped" : "deleted"],
        );
        const at = stoppedAt + HOUR;
        await work(vm, action, at);
        expect(await ledger(vm)).toEqual(
          action === "stop" ? charged(stoppedAt) : chargedUntil(stoppedAt, at),
        );
      }
    });

    it("whose funding is switched meanwhile: still only its disk", async () => {
      const vm = await spotVm();
      interrupt();
      await work(vm, "reconcile", stoppedAt).catch(() => {});
      await work(vm, "start", stoppedAt + 10 * MINUTE).catch(() => {});
      const at = stoppedAt + HOUR;
      await switchFunding(vm, at);
      expect(await ledger(vm)).toEqual([
        ...chargedUntil(stoppedAt, at),
        { state: "stopped", from: at, to: null },
      ]);
    });

    it("whose funding is switched before its stop could be charged: only its disk", async () => {
      const vm = await spotVm();
      interrupt();
      billingFails = true;
      await work(vm, "reconcile", stoppedAt).catch(() => {});
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "recovering",
        billing_state: "running",
        metadata: { pending_stop_settlement: { at: expect.any(String) } },
      });
      billingFails = false;
      const at = stoppedAt + HOUR;
      await switchFunding(vm, at);
      expect(await ledger(vm)).toEqual([
        ...chargedUntil(stoppedAt, at),
        { state: "stopped", from: at, to: null },
      ]);
      startRefused = createRefused = undefined;
      const back = at + HOUR;
      await work(vm, "start", back);
      expect((await ledger(vm)).slice(2)).toEqual([
        { state: "stopped", from: at, to: back },
        { state: "running", from: back, to: null },
      ]);
    });

    // (every write and purchase call of the switch is once the first that
    //  isn't made; then the switch is tried again, or the pass for VMs on the
    //  site's cost comes first)
    it.each([
      ["account-prepaid", "account-postpaid"],
      ["account-prepaid", "site-funded"],
      ["site-funded", "account-prepaid"],
    ] as const)(
      "whose switch from %s to %s is lost at any step: never charged as running",
      async (from, to) => {
        const at = stoppedAt + HOUR;
        const newVm = async () => {
          jest.useRealTimers();
          await getPool().query("DELETE FROM compute_vms");
          instance = "running";
          const vm = await spotVm(
            from === "site-funded"
              ? { funding_mode: from, billing_state: "site-funded-running" }
              : {},
          );
          interrupt();
          await work(vm, "reconcile", stoppedAt).catch(() => {});
          await work(vm, "start", stoppedAt + MINUTE).catch(() => {});
          const row = (await getComputeVmById(vm.id))!;
          expect(row.desired_state).toBe("running");
          expect(row.state).not.toBe("ready");
          steps.length = 0;
          return vm;
        };
        const running = async (vm: ComputeVmRow) => [
          ...(await ledger(vm))
            .filter(({ state }) => state === "running")
            .map(({ from, to }) => [from, to]),
          ...(await usage(vm))
            .filter(([kind]) => kind === "running")
            .map(([, from, to]) => [from, to]),
        ];
        const sitePass = async (vm: ComputeVmRow, time: number) => {
          setTime(time);
          if ((await getComputeVmById(vm.id))!.funding_mode === "site-funded")
            await enforceComputeVmFunding();
        };
        const first = await newVm();
        await switchFunding(first, at, to);
        const total = steps.length;
        expect(await running(first)).toEqual([[opened, stoppedAt]]);
        for (let n = 1; n <= total; n += 1) {
          const vm = await newVm();
          lostBefore = n;
          await expect(switchFunding(vm, at, to)).rejects.toThrow(WORKER_LOST);
          lostBefore = 0;
          await sitePass(vm, at + 10 * MINUTE);
          await switchFunding(vm, at + 20 * MINUTE, to);
          await sitePass(vm, at + 30 * MINUTE);
          expect(await running(vm)).toEqual([[opened, stoppedAt]]);
          expect((await getComputeVmById(vm.id))!.funding_mode).toBe(to);
        }
      },
      120_000,
    );

    // (the switch is lost at any step while the VM runs; only then it stops)
    it.each([
      ["account-prepaid", "account-postpaid"],
      ["account-prepaid", "site-funded"],
      ["site-funded", "account-prepaid"],
    ] as const)(
      "that ran when its switch from %s to %s was lost: charged as running only until it stopped",
      async (from, to) => {
        const at = stoppedAt - 10 * MINUTE;
        const newVm = async () => {
          jest.useRealTimers();
          await getPool().query("DELETE FROM compute_vms");
          instance = "running";
          startRefused = createRefused = undefined;
          const vm = await spotVm(
            from === "site-funded"
              ? { funding_mode: from, billing_state: "site-funded-running" }
              : {},
          );
          steps.length = 0;
          return vm;
        };
        const ranUntil = async (vm: ComputeVmRow) =>
          Math.max(
            ...(await ledger(vm))
              .filter(({ state }) => state === "running")
              .map(({ to }) => to ?? Infinity),
            ...(await usage(vm))
              .filter(([kind]) => kind === "running")
              .map((row) => row[2] as number),
          );
        await switchFunding(await newVm(), at, to);
        const total = steps.length;
        for (let n = 1; n <= total; n += 1) {
          const vm = await newVm();
          lostBefore = n;
          await expect(switchFunding(vm, at, to)).rejects.toThrow(WORKER_LOST);
          lostBefore = 0;
          interrupt();
          await work(vm, "reconcile", stoppedAt).catch(() => {});
          expect(await ranUntil(vm)).toBeLessThanOrEqual(stoppedAt);
          await switchFunding(vm, stoppedAt + 20 * MINUTE, to);
          expect(await ranUntil(vm)).toBeLessThanOrEqual(stoppedAt);
          expect(await getComputeVmById(vm.id)).toMatchObject({
            funding_mode: to,
            billing_state:
              to === "site-funded" ? "site-funded-stopped" : "stopped",
          });
        }
      },
      120_000,
    );

    // A switch that fails, rather than being lost, isn't tried again by itself.
    // The provider stops the VM before the switch (which doesn't see it) or
    // after it; the next to look at the VM is a reconcile, or a start.
    const NO_SWITCH = "nothing";
    it.each(
      ["the close", "the opening", NO_SWITCH].flatMap((fails) =>
        (["before", "after"] as const).flatMap((when) =>
          (["reconcile", "start"] as const).map(
            (look) => [fails, when, look] as const,
          ),
        ),
      ),
    )(
      "that ran at a switch in which %s failed, stopped %s it, found by a %s: charged as running until its end, and from its next run",
      async (fails, when, look) => {
        const vm = await spotVm();
        const at = stoppedAt + (when === "before" ? 5 : -5) * MINUTE;
        if (when === "before") interrupt();
        if (fails !== NO_SWITCH) {
          onStep = (name) => {
            billingFails =
              name ===
              (fails === "the close"
                ? "closeDedicatedHostPurchaseSessionForAccount"
                : "reconcileDedicatedHostPurchaseSessionForAccount");
          };
          await expect(switchFunding(vm, at)).rejects.toThrow(
            "home bay unreachable",
          );
          onStep = undefined;
          billingFails = false;
          expect(["transitioning", "closed"]).toContain(
            (await getComputeVmById(vm.id))!.billing_state,
          );
        }
        if (when === "after") interrupt();
        const found = stoppedAt + 10 * MINUTE;
        const back = look === "start" ? found : found + HOUR;
        if (look === "start") {
          startRefused = createRefused = undefined;
          // (its last work failed: a start does nothing for a ready VM)
          await getPool().query(
            "UPDATE compute_vms SET state='failed' WHERE id=$1",
            [vm.id],
          );
        }
        await work(vm, look, found).catch(() => {});
        const runs = async () =>
          (await ledger(vm))
            .filter(({ state, from, to }) => state === "running" && from !== to)
            .map(({ from, to }) => [from, to]);
        // (GCP reports when it stopped. The old funding may be closed already.)
        const seen = provider === "gcp" ? stoppedAt : found;
        const first = [opened, fails === "the opening" ? at : seen];
        expect(await runs()).toEqual(
          look === "start" ? [first, [back, null]] : [first],
        );
        if (look === "reconcile") {
          // the switch is asked for again, still without capacity
          if (fails !== NO_SWITCH) {
            await switchFunding(vm, found + 10 * MINUTE);
            expect(await runs()).toEqual([first]);
          }
          startRefused = createRefused = undefined;
          await work(vm, "start", back);
          expect(await runs()).toEqual([first, [back, null]]);
        }
      },
      60_000,
    );

    // As the worker leaves it: the switch's work failed, so the VM is "failed"
    // too, and nothing queues the switch again.
    it.each(
      ["the close", "the write after it", "the opening"].flatMap((fails) =>
        (["before", "after"] as const).map((when) => [fails, when] as const),
      ),
    )(
      "that ran at a switch whose work failed in %s, and stopped %s it: the next look ends its run, without another switch",
      async (fails, when) => {
        const vm = await spotVm();
        const at = stoppedAt + (when === "before" ? 5 : -5) * MINUTE;
        if (when === "before") interrupt();
        const close = "closeDedicatedHostPurchaseSessionForAccount";
        onStep = (name) => {
          billingFails =
            name ===
            (fails === "the close"
              ? close
              : fails === "the opening"
                ? "reconcileDedicatedHostPurchaseSessionForAccount"
                : undefined);
          if (fails === "the write after it" && name === close)
            beforeLockedWrite = async () => {
              beforeLockedWrite = undefined;
              throw new Error("no database");
            };
        };
        expect(
          await leasedWork(vm, "funding_transition", at, {
            funding_mode: "account-postpaid",
          }),
        ).toBe("failed");
        onStep = undefined;
        billingFails = false;
        expect(await getComputeVmById(vm.id)).toMatchObject({
          state: "failed",
          desired_state: "running",
          billing_state:
            fails === "the write after it" ? "closed" : "transitioning",
          metadata: { billing: { switched_while: "running" } },
        });
        if (when === "after") interrupt();
        const found = stoppedAt + 10 * MINUTE;
        await leasedWork(vm, "reconcile", found);
        const seen = provider === "gcp" ? stoppedAt : found;
        const runs = async () =>
          (await ledger(vm))
            .filter(({ state, from, to }) => state === "running" && from !== to)
            .map(({ from, to }) => [from, to]);
        const first = [[opened, fails === "the close" ? seen : at]];
        expect(await runs()).toEqual(first);
        // (the ledger refuses a stop from before the close; that it stopped is
        //  noted all the same)
        const row = (await getComputeVmById(vm.id))!;
        expect(row.metadata.pending_stop_settlement).toBeUndefined();
        expect(
          row.billing_state === "stopped" ||
            row.metadata.billing.switched_while === "stopped",
        ).toBe(true);
        // a switch asked for later, still without capacity
        await leasedWork(vm, "funding_transition", found + HOUR, {
          funding_mode: "account-postpaid",
        });
        expect(await runs()).toEqual(first);
        expect(await getComputeVmById(vm.id)).toMatchObject({
          funding_mode: "account-postpaid",
          billing_state: "stopped",
        });
      },
      60_000,
    );

    it.each(["recovering", "failed"])(
      "whose stop couldn't be charged at first, then started when %s: that stop is recorded and charged once",
      async (state) => {
        const vm = await spotVm();
        interrupt();
        billingFails = true;
        await work(vm, "reconcile", stoppedAt).catch(() => {});
        expect(await getComputeVmById(vm.id)).toMatchObject({
          billing_state: "running",
          metadata: {
            pending_stop_settlement: { at: new Date(stoppedAt).toISOString() },
          },
        });
        billingFails = false;
        await getPool().query("UPDATE compute_vms SET state=$2 WHERE id=$1", [
          vm.id,
          state,
        ]);
        steps.length = stopsOwed.length = 0;
        // (still no capacity)
        await work(vm, "start", stoppedAt + 10 * MINUTE).catch(() => {});
        expect(runsSent).toBe(1);
        expect(stopsOwed).toEqual([]);
        for (const once of [
          "updateComputeInstance",
          "reconcileDedicatedHostPurchaseSessionForAccount",
        ])
          expect(steps.filter((name) => name === once)).toHaveLength(1);
        const row = (await getComputeVmById(vm.id))!;
        expect(row.billing_state).toBe("stopped");
        expect(row.metadata.pending_stop_settlement).toBeUndefined();
        expect(await ledger(vm)).toEqual(charged(stoppedAt));
      },
    );

    // Its stop is owed from when it was seen, 5 minutes after the time that the
    // provider gives for it. That its new instance has a disk is noted only by
    // the look at the provider, after the stop was charged: on GCP nothing is
    // open until then (on Nebius the disk is that of the instance before).
    it("whose stop is owed from later than the provider says, its disk found only at the next start: not billed as running again", async () => {
      const vm = await spotVm({ state: "failed" });
      interrupt();
      const seen = stoppedAt + 5 * MINUTE;
      await getPool().query(
        `UPDATE compute_vms SET metadata=(metadata - 'boot_storage_generation') || $2::jsonb WHERE id=$1`,
        [
          vm.id,
          {
            provider_generation_provisioning: true,
            pending_stop_settlement: {
              at: new Date(seen).toISOString(),
              instance_generation: 1,
            },
            // (Nebius gives no time: then it is that of an earlier look)
            provider_observation: {
              instance_generation: 1,
              stopped_at: new Date(stoppedAt).toISOString(),
            },
          },
        ],
      );
      await work(vm, "start", stoppedAt + 10 * MINUTE).catch(() => {});
      expect(runsSent).toBe(1);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        billing_state: "stopped",
        metadata: {
          boot_storage_generation: 1,
          provider_observation: {
            stopped_at: new Date(stoppedAt).toISOString(),
          },
        },
      });
      const gcp = provider === "gcp";
      expect(await ledger(vm)).toEqual(charged(seen).slice(0, gcp ? 1 : 2));
      const at = stoppedAt + HOUR;
      await switchFunding(vm, at);
      expect(await ledger(vm)).toEqual([
        ...chargedUntil(seen, at).slice(0, gcp ? 1 : 2),
        { state: "stopped", from: at, to: null },
      ]);
      expect(stopsOwed).toEqual([]);
    });

    it("is not started before the end of its run, found only then, is charged", async () => {
      const vm = await spotVm({ state: "failed" });
      interrupt();
      startRefused = createRefused = undefined;
      billingFails = true;
      await expect(work(vm, "start", stoppedAt + 10 * MINUTE)).rejects.toThrow(
        "home bay unreachable",
      );
      expect(runsSent).toBe(0);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        metadata: { pending_stop_settlement: { at: expect.any(String) } },
      });
    });

    // (the instance is started again, or a new one is created)
    it.each(["stopped", "missing"] as const)(
      "whose switch to the site's cost was lost, and that runs again (its instance is %s) before anything else: recorded as stopped until then",
      async (gone) => {
        const vm = await spotVm();
        interrupt();
        await work(vm, "reconcile", stoppedAt).catch(() => {});
        // (the row says that the site pays, but nothing more was billed)
        const at = stoppedAt + HOUR;
        let closed = false;
        onStep = (name) => {
          if (name === "closeDedicatedHostPurchaseSessionForAccount") {
            if (closed) billingFails = true;
            closed = true;
          }
        };
        await expect(switchFunding(vm, at, "site-funded")).rejects.toThrow(
          "home bay unreachable",
        );
        onStep = undefined;
        billingFails = false;
        expect(await getComputeVmById(vm.id)).toMatchObject({
          funding_mode: "site-funded",
          billing_state: "transitioning",
        });
        instance = gone;
        startRefused = createRefused = undefined;
        const back = at + 10 * MINUTE;
        await work(vm, "start", back);
        const next = back + 10 * MINUTE;
        setTime(next);
        await enforceComputeVmFunding();
        expect((await usage(vm)).filter((row) => row[1] !== row[2])).toEqual([
          ["stopped", at, back],
          ["running", back, next],
        ]);
      },
    );

    it("whose switch was lost, and then runs again: charged as running from then", async () => {
      const vm = await spotVm();
      interrupt();
      await work(vm, "reconcile", stoppedAt).catch(() => {});
      const at = stoppedAt + HOUR;
      onStep = (name) => {
        if (name !== "closeDedicatedHostPurchaseSessionForAccount") return;
        onStep = undefined;
        lostBefore = steps.length + 1;
      };
      await expect(switchFunding(vm, at)).rejects.toThrow(WORKER_LOST);
      lostBefore = 0;
      startRefused = createRefused = undefined;
      const back = at + 10 * MINUTE;
      await work(vm, "start", back);
      await switchFunding(vm, back + 10 * MINUTE);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "ready",
        billing_state: "running",
        funding_mode: "account-postpaid",
      });
      const rows = await ledger(vm);
      expect(rows.filter(({ state }) => state === "running")).toEqual([
        charged(stoppedAt)[0],
        expect.objectContaining({ from: back, to: back + 10 * MINUTE }),
        { state: "running", from: back + 10 * MINUTE, to: null },
      ]);
    });

    it("whose switch was lost, and whose new run can't be charged at first: the next try charges it as running", async () => {
      const vm = await spotVm();
      interrupt();
      await work(vm, "reconcile", stoppedAt).catch(() => {});
      const at = stoppedAt + HOUR;
      onStep = (name) => {
        if (name !== "closeDedicatedHostPurchaseSessionForAccount") return;
        onStep = undefined;
        lostBefore = steps.length + 1;
      };
      await expect(switchFunding(vm, at)).rejects.toThrow(WORKER_LOST);
      lostBefore = 0;
      startRefused = createRefused = undefined;
      // (a new instance: charged from its create, before the VM is ready)
      instance = "missing";
      billingFails = true;
      await expect(work(vm, "start", at + 10 * MINUTE)).rejects.toThrow(
        "home bay unreachable",
      );
      expect((await getComputeVmById(vm.id))!.state).toBe("starting");
      billingFails = false;
      const again = at + 20 * MINUTE;
      await switchFunding(vm, again);
      expect((await ledger(vm)).slice(-1)).toEqual([
        { state: "running", from: again, to: null },
      ]);
    });

    it("on the site's cost: no usage is recorded as running meanwhile", async () => {
      const vm = await spotVm({
        funding_mode: "site-funded",
        billing_state: "site-funded-running",
      });
      interrupt();
      await work(vm, "reconcile", stoppedAt).catch(() => {});
      await work(vm, "start", stoppedAt + 10 * MINUTE).catch(() => {});
      for (const hours of [1, 2]) {
        setTime(stoppedAt + hours * HOUR);
        await enforceComputeVmFunding();
      }
      expect(await usage(vm)).toEqual([
        ["running", opened, stoppedAt],
        ["stopped", stoppedAt, stoppedAt + HOUR],
        ["stopped", stoppedAt + HOUR, stoppedAt + 2 * HOUR],
      ]);
    });
  },
);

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
        instance_generation: 1,
        stopped_at: new Date(opened - HOUR).toISOString(),
      },
    },
  });
  await work(vm, "stop", stoppedAt);
  await expectSettled(vm, stoppedAt);
});

it("no capacity: a stop whose billing failed is owed, and billed from then", async () => {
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
    desired_state: "running",
    metadata: { pending_stop_settlement: { at: expect.any(String) } },
  });
  await work(vm, "reconcile", stoppedAt + HOUR);
  expect(await getComputeVmById(vm.id)).toMatchObject({
    state: "stopped",
    desired_state: "stopped",
  });
  expect(await ledger(vm)).toEqual(charged(stoppedAt));
});

describe("no capacity, and meanwhile its owner wants something else", () => {
  /** What the owner does while the provider looks for a machine. */
  const refusedWhile = async (
    act: (vm: ComputeVmRow) => Promise<unknown>,
    provider: "gcp" | "nebius" = "nebius",
  ) => {
    const vm = await runningVm(provider, {
      state: "recovering",
      desired_state: "running",
      metadata: { boot_storage_generation: 1 },
    });
    instance = "missing";
    createRefused = new ComputeCapacityError("m", "eu-north1");
    duringCreate = async () => {
      duringCreate = undefined;
      await act(vm);
    };
    await expect(work(vm, "reconcile", stoppedAt)).rejects.toThrow(
      "no longer wants this start",
    );
    return vm;
  };
  const ask = async (vm: ComputeVmRow, desired_state: "running" | "stopped") =>
    await requestScheduledVmState({
      vm: (await getComputeVmById(vm.id))!,
      desired_state,
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });

  it.each(["gcp", "nebius"] as const)("%s: it is deleted", async (provider) => {
    const vm = await refusedWhile(
      (vm) =>
        getPool().query(
          `UPDATE compute_vms SET desired_state='deleted', state='deleting',
           metadata=metadata || '{"delete_requested":true}' WHERE id=$1`,
          [vm.id],
        ),
      provider,
    );
    expect(await getComputeVmById(vm.id)).toMatchObject({
      desired_state: "deleted",
      state: "deleting",
    });
    await work(vm, "delete", stoppedAt + MINUTE);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      state: "deleted",
      deleted_at: expect.any(Date),
    });
    expect(deletesSent).toBe(1);
  });

  it("it is stopped: it ends as a stop of theirs, without the reason", async () => {
    const vm = await refusedWhile((vm) => ask(vm, "stopped"));
    await work(vm, "reconcile", stoppedAt + MINUTE);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      error: null,
    });
  });

  it("it is stopped and started again: that start is made", async () => {
    const vm = await refusedWhile(async (vm) => {
      await ask(vm, "stopped");
      await ask(vm, "running");
    });
    createRefused = undefined;
    await work(vm, "reconcile", stoppedAt + MINUTE);
    expect(instance).toBe("running");
    expect((await getComputeVmById(vm.id))!.desired_state).toBe("running");
  });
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

it.each(["account-postpaid", "account-prepaid"] as const)(
  "%s: a run over the end of a month is two charges on the postpaid lane, and one on the prepaid",
  async (funding_mode) => {
    const turn = Date.parse("2026-12-01T00:00:00Z");
    opened = turn - HOUR;
    stoppedAt = turn + 2 * HOUR;
    const vm = await runningVm("gcp", { funding_mode });
    await work(vm, "stop", stoppedAt);
    expect(await ledger(vm)).toEqual(
      funding_mode === "account-prepaid"
        ? charged(stoppedAt)
        : [
            { state: "running", from: opened, to: turn, cost: RUNNING_USD },
            {
              state: "running",
              from: turn,
              to: stoppedAt,
              cost: 2 * RUNNING_USD,
            },
            { state: "stopped", from: stoppedAt, to: null },
          ],
    );
  },
);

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

// Two workers settle the same stop: the first is held right before a purchase
// call (or before it uses the row it read), and goes on when the other has
// done everything, and more.
describe("settling that comes late", () => {
  async function owing(fields: Partial<ComputeVmRow> = {}) {
    const vm = await runningVm("gcp", fields);
    billingFails = true;
    await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
    billingFails = false;
    return vm;
  }
  const holds = {
    "a purchase call in flight": (then: () => Promise<void>) => {
      beforeLedger = then;
    },
    "a call in flight to the owner's home bay": (then: () => Promise<void>) => {
      remoteHome = true;
      beforeLedger = then;
    },
    "a copy of the VM read before": (then: () => Promise<void>) => {
      beforeInstanceUpdate = then;
    },
  };

  it.each(
    Object.keys(holds).flatMap((hold) =>
      (["account-prepaid", "account-postpaid"] as const).map(
        (mode) => [hold, mode] as const,
      ),
    ),
  )(
    "%s (%s): changes nothing after the VM's billing was closed",
    async (hold, funding_mode) => {
      const vm = await owing({ funding_mode });
      const at = stoppedAt + HOUR;
      let before: any;
      holds[hold](async () => {
        await getPool().query(
          "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
          [vm.id],
        );
        await work(vm, "delete", at);
        before = await ledger(vm);
        setTime(at + HOUR);
      });
      await work(vm, "reconcile", stoppedAt + MINUTE);
      expect(before).toEqual([
        charged(stoppedAt)[0],
        { state: "stopped", from: stoppedAt, to: at },
      ]);
      expect(await ledger(vm)).toEqual(before);
      expect((await getComputeVmById(vm.id))!.billing_state).toBe("closed");
    },
  );

  it.each(
    Object.keys(holds).flatMap((hold) =>
      [true, false].map((disk) => [hold, disk] as const),
    ),
  )(
    "%s (boot storage: %s): changes nothing after the VM was started again",
    async (hold, disk) => {
      const vm = await owing(disk ? {} : { ready_at: null });
      const startedAt = stoppedAt + HOUR;
      let before: any;
      holds[hold](async () => {
        setTime(startedAt);
        await start(vm);
        await work(vm, "start", startedAt);
        before = await ledger(vm);
      });
      await work(vm, "stop", stoppedAt + MINUTE).catch(() => {});
      expect(before).toEqual([
        charged(stoppedAt)[0],
        ...(disk ? [{ state: "stopped", from: stoppedAt, to: startedAt }] : []),
        { state: "running", from: startedAt, to: null },
      ]);
      expect(await ledger(vm)).toEqual(before);
    },
  );

  it.each(Object.keys(holds))(
    "%s: a later stop that is owed by then stays owed",
    async (hold) => {
      const vm = await owing();
      const startedAt = stoppedAt + HOUR;
      const again = startedAt + HOUR;
      holds[hold](async () => {
        setTime(startedAt);
        await start(vm);
        await work(vm, "start", startedAt);
        await getPool().query(
          "UPDATE compute_vms SET desired_state='stopped' WHERE id=$1",
          [vm.id],
        );
        billingFails = true;
        await expect(work(vm, "stop", again)).rejects.toThrow();
        billingFails = false;
      });
      await work(vm, "stop", stoppedAt + MINUTE).catch(() => {});
      const { metadata } = (await getComputeVmById(vm.id))!;
      expect(metadata.pending_stop_settlement.at).toBe(
        new Date(again).toISOString(),
      );
      await work(vm, "reconcile", again + HOUR);
      expect(await ledger(vm)).toEqual([
        charged(stoppedAt)[0],
        { state: "stopped", from: stoppedAt, to: startedAt },
        expect.objectContaining({ from: startedAt, to: again }),
        { state: "stopped", from: again, to: null },
      ]);
    },
  );

  it.each(Object.keys(holds))(
    "%s, site-funded: changes nothing after the VM was switched to the account",
    async (hold) => {
      const vm = await owing({
        funding_mode: "site-funded",
        billing_state: "site-funded-running",
      });
      const at = stoppedAt + HOUR;
      let before: any;
      const state = async () => ({
        ledger: await ledger(vm),
        usage: await usage(vm),
        row: (({ billing_state, billing_updated_at, funding_mode }) => ({
          billing_state,
          billing_updated_at,
          funding_mode,
        }))((await getComputeVmById(vm.id))!),
      });
      holds[hold](async () => {
        await switchFunding(vm, at, "account-prepaid");
        before = await state();
        setTime(at + HOUR);
      });
      await work(vm, "reconcile", stoppedAt + MINUTE);
      expect(before).toMatchObject({
        ledger: [{ state: "stopped", from: at, to: null }],
        row: { billing_state: "stopped", funding_mode: "account-prepaid" },
      });
      expect(await state()).toEqual(before);
    },
  );

  // (e.g. its month was closed after the stop, before the stop was found)
  it.each([false, true])(
    "a stop refused although the VM is stopped (home bay elsewhere: %s): the charge ends when that is found, with an alert",
    async (elsewhere) => {
      const vm = await owing();
      remoteHome = elsewhere;
      const later = stoppedAt + HOUR;
      await getPool().query(
        "UPDATE purchases SET period_start=$2 WHERE account_id=$1",
        [vm.owner_account_id, new Date(later)],
      );
      await work(vm, "reconcile", later + HOUR);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "stopped",
        billing_state: "running",
      });
      await work(vm, "reconcile", later + 2 * HOUR);
      expect(await ledger(vm)).toEqual([
        expect.objectContaining({ from: later, to: later + 2 * HOUR }),
        { state: "stopped", from: later + 2 * HOUR, to: null },
      ]);
      expect(alertsOf((await getComputeVmById(vm.id))!)).toEqual([
        expect.stringContaining("was billed as running while stopped"),
      ]);
    },
  );

  it("the ledger refuses a VM's period from before what it has, and only that", async () => {
    const vm = await runningVm("gcp");
    const bill = (state: "running" | "stopped", at: number, more = {}) =>
      reconcileDedicatedHostPurchaseSessionForAccount({
        account_id: vm.owner_account_id,
        host_id: vm.id,
        resource_kind: "compute-vm",
        host_name: `VM: ${vm.name}`,
        host_bay_id: vm.owning_bay_id,
        provider: vm.provider,
        region: vm.region,
        billing_state: state,
        funding_lane: "prepaid",
        ...(rate(state === "running" ? `${RUNNING_USD}` : "0.25") as any),
        started_at: new Date(at),
        ...more,
      });
    const close = (at: number, keep_newer?: boolean) =>
      closeDedicatedHostPurchaseSessionForAccount({
        account_id: vm.owner_account_id,
        host_id: vm.id,
        ended_at: new Date(at),
        keep_newer,
      });
    expect(await bill("stopped", opened - 1)).toBe(false);
    expect(await bill("stopped", stoppedAt)).toBe(true);
    expect(await bill("stopped", stoppedAt)).toBe(true); // (repeated)
    expect(await bill("running", stoppedAt - 1)).toBe(false);
    expect(await close(stoppedAt - 1, true)).toBe(false);
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
    expect(await close(stoppedAt + HOUR, true)).toBe(true);
    expect(await bill("stopped", stoppedAt)).toBe(false);
    expect(await ledger(vm)).toEqual([
      charged(stoppedAt)[0],
      { state: "stopped", from: stoppedAt, to: stoppedAt + HOUR },
    ]);
    expect(await bill("running", stoppedAt + HOUR)).toBe(true);
    // (a deleted VM's close leaves nothing, whenever it began)
    expect(await close(stoppedAt)).toBe(true);
    expect((await ledger(vm)).filter(({ to }) => to == null)).toEqual([]);
    // project hosts reopen from their own recorded time, as before
    expect(
      await bill("running", opened, { resource_kind: "project-host" }),
    ).toBe(true);
  });
});

describe("the ledger's answers, with volume terms and across bays", () => {
  const request = (vm: ComputeVmRow, at: number | null, more = {}) =>
    ({
      account_id: vm.owner_account_id,
      host_id: vm.id,
      resource_kind: "compute-vm",
      host_name: `VM: ${vm.name}`,
      host_bay_id: vm.owning_bay_id,
      provider: vm.provider,
      region: vm.region,
      billing_state: "stopped",
      funding_lane: "prepaid",
      ...(rate("0.25") as any),
      started_at: at == null ? null : new Date(at),
      ...more,
    }) as any;

  it.each([false, true])(
    "a VM's period from before the newest one is refused, not moved; one without a start, and a volume's, are moved (home bay elsewhere: %s)",
    async (elsewhere) => {
      remoteHome = elsewhere;
      const vm = await runningVm("gcp", { billing_state: "none" });
      const bill = reconcileDedicatedHostPurchaseSessionForAccount;
      const next = Date.now() + HOUR;
      expect(await bill(request(vm, next))).not.toBe(false);
      const before = await ledger(vm);
      const other = rate("0.5") as any;
      expect(await bill(request(vm, next - 1, other))).toBe(false);
      expect(await ledger(vm)).toEqual(before);
      expect(await bill(request(vm, null, other))).not.toBe(false);
      expect(await ledger(vm)).toEqual([
        { state: "stopped", from: next, to: next },
        { state: "stopped", from: next, to: null },
      ]);
      const volume = { ...vm, id: randomUUID() };
      const kind = { resource_kind: "compute-volume" };
      expect(await bill(request(volume, next, kind))).not.toBe(false);
      expect(
        await bill(request(volume, next - 1, { ...kind, ...other })),
      ).not.toBe(false);
      expect((await ledger(volume))[1]).toMatchObject({ from: next, to: null });
    },
  );

  it.each([false, true])(
    "false means refused, for a VM's late call and for terms that are over (home bay elsewhere: %s)",
    async (elsewhere) => {
      remoteHome = elsewhere;
      const vm = await runningVm("gcp");
      const close = closeDedicatedHostPurchaseSessionForAccount as any;
      const open = reconcileDedicatedHostPurchaseSessionForAccount;
      const id = { account_id: vm.owner_account_id, host_id: vm.id };
      expect(
        await close({
          ...id,
          ended_at: new Date(opened - 1),
          keep_newer: true,
        }),
      ).toBe(false);
      const volume = { ...vm, id: randomUUID() };
      const kind = { resource_kind: "compute-volume" };
      const terms = (at: number) => ({ ...kind, terms_version: new Date(at) });
      const vid = { ...id, host_id: volume.id };
      expect(await open(request(volume, opened, terms(opened + 2)))).toBe(true);
      expect(await close({ ...vid, terms_version: new Date(opened) })).toBe(
        false,
      );
      expect(await open(request(volume, opened, terms(opened)))).toBe(false);
      expect(
        await close({
          ...vid,
          terms_version: new Date(opened + 2),
          terms_ended: true,
        }),
      ).not.toBe(false);
      expect(await open(request(volume, opened, terms(opened + 2)))).toBe(
        false,
      );
    },
  );

  // a home bay from before the results
  it("no answer counts as applied", async () => {
    remoteHome = true;
    remoteSaysNothing = true;
    const vm = await runningVm("gcp");
    await work(vm, "stop", stoppedAt);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      state: "stopped",
      billing_state: "stopped",
    });
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
  });
});

describe("what the provider's answers say about a stop", () => {
  const observation = async (vm: ComputeVmRow) =>
    (await getComputeVmById(vm.id))!.metadata.provider_observation;
  // observed by a reconcile that is lost right after it
  async function observe(vm: ComputeVmRow, at: number) {
    steps.length = 0;
    lostBefore = 2;
    await expect(work(vm, "reconcile", at)).rejects.toThrow(WORKER_LOST);
    lostBefore = 0;
  }

  it("a stop during a slow inspection counts from the provider's time", async () => {
    const vm = await runningVm("gcp");
    duringInspection = () => {
      instance = "stopped";
      lastStopAt = new Date(stoppedAt).toISOString();
      setTime(stoppedAt + MINUTE);
      return {
        status: "stopped",
        instance: { metadata: { last_stop_at: lastStopAt } },
      };
    };
    await work(vm, "reconcile", stoppedAt - MINUTE);
    await expectSettled(vm, stoppedAt);
  });

  it("without the provider's time, a stop counts from the answer, not from the question", async () => {
    const vm = await runningVm("nebius");
    instance = "missing";
    duringInspection = () => setTime(stoppedAt);
    await work(vm, "reconcile", stoppedAt - MINUTE);
    await expectSettled(vm, stoppedAt);
  });

  it("a late answer does not replace a newer one", async () => {
    const vm = await runningVm("nebius", { desired_state: "running" });
    duringInspection = async () => {
      instance = "missing";
      setTime(stoppedAt);
      await updateComputeVmProviderObservation(vm.id, {
        checked_at: new Date(stoppedAt).toISOString(),
        state: "missing",
        instance_generation: 1,
        stopped_at: new Date(stoppedAt).toISOString(),
      });
      setTime(stoppedAt + MINUTE);
      return { status: "starting", instance: { metadata: {} } };
    };
    await work(vm, "reconcile", stoppedAt - MINUTE);
    expect(await observation(vm)).toMatchObject({
      state: "missing",
      stopped_at: new Date(stoppedAt).toISOString(),
    });
  });

  it("an error, or an instance never seen or not identified yet, gives no stop time; a known one is kept", async () => {
    const running = { desired_state: "running" as const };
    const vm = await runningVm("nebius", running);
    inspected = "error";
    await observe(vm, stoppedAt);
    expect(await observation(vm)).toMatchObject({
      state: "error",
      stopped_at: null,
    });
    inspected = "missing";
    const never = await runningVm("nebius", { ...running, ready_at: null });
    await observe(never, stoppedAt);
    expect((await observation(never)).stopped_at).toBeNull();
    const provisional = await runningVm("nebius", {
      provider_instance_id: "cocalc-vm-name",
      metadata: { provider_instance_name: "cocalc-vm-name" },
    });
    await observe(provisional, stoppedAt).catch(() => {});
    expect((await observation(provisional))?.stopped_at ?? null).toBeNull();
    await observe(vm, stoppedAt);
    inspected = "error";
    await observe(vm, stoppedAt + HOUR);
    expect((await observation(vm)).stopped_at).toBe(
      new Date(stoppedAt).toISOString(),
    );
  });

  it("the stop of an earlier generation is not that of a new one, which failed before it was ready", async () => {
    const vm = await runningVm("nebius");
    await work(vm, "stop", stoppedAt);
    await work(vm, "reconcile", stoppedAt + MINUTE);
    const failedAt = stoppedAt + HOUR;
    setTime(failedAt);
    await start(vm);
    createRefused = new ComputeCapacityError("m", "eu-north1");
    billingFails = true;
    await work(vm, "reconcile", failedAt).catch(() => {});
    const row = (await getComputeVmById(vm.id))!;
    expect(row).toMatchObject({ instance_generation: 2, state: "stopped" });
    expect(
      Date.parse(row.metadata.pending_stop_settlement.at),
    ).toBeGreaterThanOrEqual(failedAt);
  });

  it("a stop still owed is settled before the next run begins", async () => {
    const vm = await runningVm("nebius");
    billingFails = true;
    await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
    setTime(stoppedAt + HOUR);
    await start(vm);
    await expect(work(vm, "reconcile", stoppedAt + HOUR)).rejects.toThrow(
      "home bay unreachable",
    );
    expect(instance).toBe("missing");
    expect((await getComputeVmById(vm.id))!.instance_generation).toBe(1);
  });
});

it.each(["gcp", "nebius"] as const)(
  "%s: a funding switch asked for before a lost stop is found: the run is charged until its end, on the old lane",
  async (provider) => {
    const vm = await runningVm(provider);
    afterProviderStop = () => {
      throw new Error(WORKER_LOST);
    };
    await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(WORKER_LOST);
    if (provider === "nebius") instance = "missing";
    const at = stoppedAt + HOUR;
    setTime(at);
    await handleComputeWork({
      id: randomUUID(),
      resource_kind: "vm",
      resource_id: vm.id,
      action: "funding_transition",
      idempotency_key: "switch",
      payload: { funding_mode: "account-postpaid" },
    } as any);
    const end = provider === "gcp" ? stoppedAt : at;
    const rows = await ledger(vm);
    expect(rows[0]).toEqual(charged(end)[0]);
    expect(rows[rows.length - 1]).toEqual({
      state: "stopped",
      from: at,
      to: null,
    });
    expect(await getComputeVmById(vm.id)).toMatchObject({
      state: "stopped",
      billing_state: "stopped",
      funding_mode: "account-postpaid",
    });
  },
);

// What the provider can answer while a switch waits for the VM's stop.
describe("a funding switch while the VM's stop is not confirmed", () => {
  const pendingSwitch = {
    billing: { pending_funding_mode: "account-postpaid" },
  };
  const lostStop = async (fields: Partial<ComputeVmRow> = {}) => {
    const vm = await runningVm("gcp", { metadata: pendingSwitch, ...fields });
    afterProviderStop = () => {
      throw new Error(WORKER_LOST);
    };
    await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(WORKER_LOST);
    return vm;
  };
  const running = [{ state: "running", from: opened, to: null }];
  beforeEach(() => {
    running[0].from = opened;
  });

  // (all but "stopping" are sent the stop again, which fails)
  it.each([
    ["stopping", false],
    ["error", false],
    ["unknown", false],
    ["throws", false],
    ["stopped", true],
  ] as const)(
    "%s (stop incomplete: %s): it waits, with the run still charged on the old lane, and goes on once the stop is confirmed",
    async (status, incomplete) => {
      const vm = await lostStop();
      inspected = status;
      stopIncomplete = incomplete;
      stopFails = "the provider's stop did not return";
      const at = stoppedAt + HOUR;
      await expect(switchFunding(vm, at)).rejects.toThrow(
        "the funding switch waits until the VM has stopped",
      );
      const row = (await getComputeVmById(vm.id))!;
      expect(row).toMatchObject({
        funding_mode: "account-prepaid",
        billing_state: "running",
        stopped_at: null,
      });
      expect(row.metadata.billing.pending_funding_mode).toBe(
        "account-postpaid",
      );
      expect(row.metadata.pending_stop_settlement).toBeUndefined();
      expect(await instanceStoppedAt(vm)).toBeNull();
      expect(await ledger(vm)).toEqual(running);

      inspected = undefined;
      stopIncomplete = false;
      stopFails = undefined;
      lastStopAt = new Date(at + HOUR).toISOString();
      const done = at + 2 * HOUR;
      await switchFunding(vm, done);
      expect(await ledger(vm)).toEqual([
        charged(at + HOUR)[0],
        { state: "stopped", from: at + HOUR, to: done },
        { state: "stopped", from: done, to: null },
      ]);
      const after = (await getComputeVmById(vm.id))!;
      expect(after).toMatchObject({
        funding_mode: "account-postpaid",
        state: "stopped",
        billing_state: "stopped",
      });
      expect(after.metadata.billing.pending_funding_mode ?? null).toBeNull();
    },
  );

  // (at the real time: the queue's delay is the database's)
  it("by the real worker, after the stop was given up as incomplete: the switch waits in the queue, without failing the VM or running again at once", async () => {
    const vm = await lostStop();
    stopIncomplete = true;
    await updateComputeVmProviderObservation(vm.id, {
      incomplete_stop_attempts: INCOMPLETE_STOP_RETRY_LIMIT,
    });
    jest.useRealTimers();
    const from = Date.now();
    await lostSwitch(vm);
    await workerLoop(vm);
    const switches = (await workOf(vm)).filter(
      ({ action }) => action === "funding_transition",
    );
    expect(switches.map(({ state }) => state)).toEqual(["failed", "queued"]);
    expect(switches[1].payload).toEqual({ funding_mode: "account-postpaid" });
    const wait = switches[1].not_before.valueOf() - from;
    expect(wait).toBeGreaterThanOrEqual(10 * MINUTE);
    expect(wait).toBeLessThan(11 * MINUTE);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      funding_mode: "account-prepaid",
      state: "stopping",
      billing_state: "running",
      error: INCOMPLETE_STOP_ERROR,
    });
    expect(await ledger(vm)).toEqual(running);

    // the provider completes the stop; reconciles go on while the switch waits
    stopIncomplete = false;
    const completedAt = from - MINUTE;
    lastStopAt = new Date(completedAt).toISOString();
    await workerLoop(vm);
    expect(await ledger(vm)).toEqual(charged(completedAt));
    await getPool().query(
      "UPDATE compute_resource_work SET not_before=NOW() WHERE resource_id=$1 AND state='queued'",
      [vm.id],
    );
    await workerLoop(vm);
    const rows = await ledger(vm);
    expect(rows).toHaveLength(3);
    expect(rows[1].from).toBe(completedAt);
    // (the clock runs: the new lane opens just after)
    expect(rows[2].from - rows[1].to!).toBeLessThan(5_000);
    expect(rows[2].from).toBeGreaterThanOrEqual(rows[1].to!);
    expect(rows[2]).toMatchObject({ state: "stopped", to: null });
    expect(await getComputeVmById(vm.id)).toMatchObject({
      funding_mode: "account-postpaid",
      billing_state: "stopped",
      error: null,
    });
  }, 60_000);

  it.each([
    "deleted already",
    "being deleted",
    "expired, and deleted by the switch's own check",
    "deleted during the switch's own check",
  ])("a VM %s: its billing is not opened again", async (how) => {
    const vm = await lostStop();
    const at = stoppedAt + HOUR;
    const set = async (sql: string) =>
      await getPool().query(`UPDATE compute_vms SET ${sql} WHERE id=$1`, [
        vm.id,
      ]);
    const wantDeleted = async () => await set("desired_state='deleted'");
    if (how === "deleted already" || how === "being deleted") {
      await wantDeleted();
    }
    if (how === "deleted already") await work(vm, "delete", stoppedAt + MINUTE);
    if (how.startsWith("expired")) {
      await getPool().query(
        "UPDATE compute_vms SET expires_at=$2 WHERE id=$1",
        [vm.id, new Date(at - MINUTE)],
      );
    }
    if (how.startsWith("deleted during")) duringInspection = wantDeleted;
    const before = await ledger(vm);
    await switchFunding(vm, at);
    const row = (await getComputeVmById(vm.id))!;
    expect(row.funding_mode).toBe("account-prepaid");
    if (how === "deleted already" || how === "being deleted") {
      expect(await ledger(vm)).toEqual(before);
    }
    if (how === "deleted already" || how.startsWith("expired")) {
      expect(row).toMatchObject({ state: "deleted", billing_state: "closed" });
      expect((await ledger(vm)).filter(({ to }) => to == null)).toEqual([]);
    }
  });
});

it("a stop that the provider has not completed is no stop: the charge runs until it is, also if its retry is delayed", async () => {
  const vm = await runningVm("nebius");
  const fails = () => {
    throw new Error(WORKER_LOST);
  };
  afterProviderStop = fails;
  await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(WORKER_LOST);
  // (nor is a stop time that an earlier version noted for such an answer)
  const noted = new Date(stoppedAt).toISOString();
  await updateComputeVmProviderObservation(vm.id, {
    state: "stopped",
    checked_at: noted,
    observed_at: noted,
    instance_generation: 1,
    stopped_at: noted,
  });
  stopIncomplete = true;
  afterProviderStop = fails;
  await expect(work(vm, "reconcile", stoppedAt + MINUTE)).rejects.toThrow(
    WORKER_LOST,
  );
  expect(
    (await getComputeVmById(vm.id))!.metadata.provider_observation.stopped_at ??
      null,
  ).toBeNull();
  const at = stoppedAt + HOUR;
  await work(vm, "reconcile", at);
  await expectSettled(vm, at);
});

describe("the error of a stopped VM is why it was stopped, and nothing older", () => {
  const now = async (vm: ComputeVmRow) => (await getComputeVmById(vm.id))!;

  it("failed, then stopped by its owner", async () => {
    const vm = await runningVm("nebius", {
      state: "failed",
      desired_state: "running",
      error: "Error: connect ETIMEDOUT 192.0.2.9:22",
    });
    await requestScheduledVmState({
      vm: await now(vm),
      desired_state: "stopped",
      actor_kind: "user",
      idempotency_key: "stop",
    });
    expect((await now(vm)).error).toBeNull();
    await work(vm, "stop", stoppedAt);
    expect(await now(vm)).toMatchObject({ state: "stopped", error: null });
  });

  it("a stop whose first try failed, and that is found done", async () => {
    const vm = await runningVm("nebius");
    jest.useRealTimers();
    afterProviderStop = () => {
      instance = "missing";
      throw new Error("read ETIMEDOUT");
    };
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "stop",
      idempotency_key: "stop",
    });
    const errors: (string | null)[] = [];
    onStep = (name) => {
      if (name === "updateComputeVmProviderObservation") {
        void now(vm).then(({ error }) => errors.push(error));
      }
    };
    await workerLoop(vm);
    await work(vm, "reconcile", Date.now());
    expect(errors).toContain("Error: read ETIMEDOUT");
    expect(await now(vm)).toMatchObject({ state: "stopped", error: null });
  }, 60_000);

  it("(control) the reason of a stop is kept", async () => {
    const error = "no capacity for m in eu-north1 right now.";
    for (const state of ["stopping", "stopped"] as const) {
      const vm = await runningVm("nebius", { state, error });
      instance = "missing";
      await work(vm, "reconcile", stoppedAt);
      expect(await now(vm)).toMatchObject({ state: "stopped", error });
    }
  });
});

it("a stop already found is settled from then, also while the provider answers with an error", async () => {
  const vm = await runningVm("nebius");
  const noted = new Date(stoppedAt).toISOString();
  await updateComputeVmProviderObservation(vm.id, {
    state: "stopped",
    checked_at: noted,
    observed_at: noted,
    instance_generation: 1,
    stopped_at: noted,
  });
  inspected = "error";
  await work(vm, "reconcile", stoppedAt + HOUR);
  await expectSettled(vm, stoppedAt);
});

// The instance stopped, and before anyone noticed, a new running purchase was
// opened for that same run: it begins after the real stop.
describe.each(["gcp", "nebius"] as const)(
  "%s: a running purchase opened after the real stop",
  (provider) => {
    const wantsStop = async (vm: ComputeVmRow) =>
      await getPool().query(
        "UPDATE compute_vms SET desired_state='stopped' WHERE id=$1",
        [vm.id],
      );
    const providerStops = (at: number) => {
      instance = provider === "gcp" ? "stopped" : "missing";
      lastStopAt = new Date(at).toISOString();
    };
    // as the observation pass records it
    const observed = async (vm: ComputeVmRow, at: number) => {
      const iso = new Date(at).toISOString();
      const { instance_generation } = (await getComputeVmById(vm.id))!;
      await updateComputeVmProviderObservation(vm.id, {
        state: instance,
        checked_at: iso,
        observed_at: iso,
        instance_generation,
        stopped_at: iso,
      });
    };

    it.each([false, true])(
      "by a funding switch (stop observed before it: %s): charged until the reconcile that finds the stop",
      async (seen) => {
        const vm = await runningVm(provider, {
          state: "ready",
          desired_state: "running",
        });
        providerStops(stoppedAt);
        if (seen) await observed(vm, stoppedAt);
        const switchedAt = stoppedAt + HOUR;
        setTime(switchedAt);
        await handleComputeWork({
          id: randomUUID(),
          resource_kind: "vm",
          resource_id: vm.id,
          action: "funding_transition",
          idempotency_key: "switch",
          payload: { funding_mode: "account-postpaid" },
        } as any);
        await wantsStop(vm);
        const foundAt = switchedAt + HOUR;
        await work(vm, "reconcile", foundAt);
        expect(await ledger(vm)).toEqual([
          charged(switchedAt)[0],
          expect.objectContaining({ from: switchedAt, to: foundAt }),
          { state: "stopped", from: foundAt, to: null },
        ]);
      },
    );

    // A restarted VM's instance stops, its slow start then opens the purchase
    // (gcp: once ready; nebius: once created), and the worker is lost before
    // that is on the VM.
    async function openedAfterStop() {
      const vm = await runningVm(provider);
      await work(vm, "stop", stoppedAt);
      const startedAt = stoppedAt + HOUR;
      const ended = startedAt + MINUTE;
      const openedAt = ended + MINUTE;
      setTime(startedAt);
      await start(vm);
      steps.length = 0;
      let billing = false;
      let up = false;
      onStep = (name) => {
        if (
          !up &&
          (provider === "gcp"
            ? name === "appendComputeEvent"
            : instance === "running")
        ) {
          up = true;
          providerStops(ended);
          setTime(openedAt);
        }
        if (billing) {
          billing = false;
          lostBefore = steps.length;
        }
        billing =
          up && name === "reconcileDedicatedHostPurchaseSessionForAccount";
      };
      await expect(
        work(vm, provider === "gcp" ? "start" : "reconcile", startedAt),
      ).rejects.toThrow(WORKER_LOST);
      onStep = undefined;
      lostBefore = 0;
      await observed(vm, ended);
      await wantsStop(vm);
      return { vm, openedAt };
    }

    it("by a start that was lost: reconciling ends the charge", async () => {
      const { vm, openedAt } = await openedAfterStop();
      const before = await ledger(vm);
      const run = before.pop()!;
      expect(run).toEqual({ state: "running", from: openedAt, to: null });
      let endedAt = openedAt + HOUR;
      await work(vm, "reconcile", endedAt);
      if (provider === "gcp") {
        // The observed stop is from before this charge, so the ledger refuses
        // it: the next reconcile ends the charge, with an alert.
        expect(await ledger(vm)).toEqual([...before, run]);
        expect(alertsOf((await getComputeVmById(vm.id))!)).toEqual([]);
        expect(await selectedForReconcile(vm)).toBe(true);
        endedAt += MINUTE;
        await work(vm, "reconcile", endedAt);
      }
      // (nebius: never ready, so it counts as stopped from when it is found)
      const alerts = provider === "gcp" ? 1 : 0;
      const ended = [
        ...before,
        expect.objectContaining({ ...run, to: endedAt }),
        { state: "stopped", from: endedAt, to: null },
      ];
      expect(await ledger(vm)).toEqual(ended);
      const row = (await getComputeVmById(vm.id))!;
      expect(row).toMatchObject({ state: "stopped", billing_state: "stopped" });
      expect(alertsOf(row)).toHaveLength(alerts);

      await work(vm, "reconcile", endedAt + HOUR);
      expect(await ledger(vm)).toEqual(ended);
      expect(alertsOf((await getComputeVmById(vm.id))!)).toHaveLength(alerts);
    });

    it("by a start that was lost: a delete ends the charge", async () => {
      const { vm, openedAt } = await openedAfterStop();
      const before = await ledger(vm);
      const run = before.pop()!;
      const foundAt = openedAt + HOUR;
      await work(vm, "reconcile", foundAt);
      await getPool().query(
        "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
        [vm.id],
      );
      const deletedAt = foundAt + MINUTE;
      await work(vm, "delete", deletedAt);
      const rows = await ledger(vm);
      expect(rows.slice(0, before.length)).toEqual(before);
      expect(rows[before.length]).toMatchObject({
        ...run,
        to: provider === "gcp" ? deletedAt : foundAt,
      });
      expect(rows.filter(({ to }) => !to)).toEqual([]);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "deleted",
        billing_state: "closed",
      });
    });
  },
);

it.each(["running", "stopped"] as const)(
  "a funding switch of a %s VM that closed the old lane, but could not open the new one: the next reconcile does",
  async (state) => {
    const running = state === "running";
    const vm = await runningVm("gcp", {
      state: running ? "ready" : "stopping",
      desired_state: state,
      dns_state: "ready",
      metadata: { boot_storage_generation: 1 },
    });
    if (!running) await work(vm, "stop", stoppedAt);
    const at = stoppedAt + HOUR;
    onStep = (name) => {
      if (name === "reconcileDedicatedHostPurchaseSessionForAccount")
        billingFails = true;
    };
    setTime(at);
    const transition = {
      id: randomUUID(),
      resource_kind: "vm",
      resource_id: vm.id,
      action: "funding_transition",
      idempotency_key: "switch",
      payload: { funding_mode: "account-postpaid" },
    } as any;
    await expect(handleComputeWork(transition)).rejects.toThrow(
      "home bay unreachable",
    );
    onStep = undefined;
    billingFails = false;
    expect((await ledger(vm)).filter(({ to }) => to == null)).toEqual([]);
    await work(vm, "reconcile", at + MINUTE);
    const rows = await ledger(vm);
    expect(rows[rows.length - 1]).toEqual({
      state,
      from: at + MINUTE,
      to: null,
    });
    const row = (await getComputeVmById(vm.id))!;
    expect(row.billing_state).toBe(state);
    expect(alertsOf(row)).toEqual([]);
  },
);

// A switch closes the old lane before it opens the new one. Its worker is
// lost, or its call refused, in between.
describe("a funding switch interrupted, by the real worker and its selection", () => {
  const stoppedVm = async (provider: Provider) => {
    const vm = await runningVm(provider);
    await work(vm, "stop", stoppedAt);
    await expectSettled(vm, stoppedAt);
    steps.length = 0;
    return vm;
  };
  const readyVm = async () =>
    await runningVm("gcp", {
      state: "ready",
      desired_state: "running",
      dns_state: "ready",
      metadata: { boot_storage_generation: 1 },
    });
  const open = async (vm: ComputeVmRow) =>
    (await ledger(vm)).filter(({ to }) => to == null);

  // Without the switch's own work: every write and purchase call of it, by
  // itself, is the last one that isn't made.
  it.each(["stopped", "running"] as const)(
    "a %s VM: lost before any step, it is billed again by the next pass",
    async (state) => {
      const at = stoppedAt + HOUR;
      const newVm = async () => {
        jest.useRealTimers();
        instance = "running";
        return state === "stopped"
          ? await stoppedVm("nebius")
          : await readyVm();
      };
      await switchFunding(await newVm(), at);
      const total = steps.length;
      const left = new Set<string>();
      for (let n = 1; n <= total; n += 1) {
        const vm = await newVm();
        lostBefore = n;
        await expect(switchFunding(vm, at)).rejects.toThrow(WORKER_LOST);
        lostBefore = 0;
        const closed = (await open(vm)).length === 0;
        if (closed) left.add((await getComputeVmById(vm.id))!.billing_state);
        setTime(at + MINUTE);
        await workerLoop(vm);
        const row = (await getComputeVmById(vm.id))!;
        expect(row).toMatchObject({ billing_state: state });
        expect(alertsOf(row)).toEqual([]);
        const rows = await open(vm);
        expect(rows).toEqual([
          expect.objectContaining({
            state,
            ...(closed ? { from: at + MINUTE } : {}),
          }),
        ]);
      }
      // (both before and after the row says that the old lane is closed)
      expect(left).toEqual(new Set(["transitioning", "closed"]));
    },
    120_000,
  );

  it.each([
    ["stopped", "the switch", false],
    ["stopped", "the switch", true],
    ["stopped", "the periodic pass", false],
    ["running", "the switch", false],
    ["running", "the switch", true],
    ["running", "the periodic pass", false],
  ] as const)(
    "a %s VM, repaired by %s of a worker whose clock is behind (home bay elsewhere: %s): billed again from where the old lane ended",
    async (state, by, elsewhere) => {
      const vm =
        state === "stopped" ? await stoppedVm("nebius") : await readyVm();
      remoteHome = elsewhere;
      const at = stoppedAt + HOUR;
      onStep = (name) => {
        if (name !== "closeDedicatedHostPurchaseSessionForAccount") return;
        // the next step, once the old lane is closed
        onStep = undefined;
        lostBefore = steps.length + 1;
      };
      await expect(switchFunding(vm, at)).rejects.toThrow(WORKER_LOST);
      lostBefore = 0;
      expect(await open(vm)).toEqual([]);
      setTime(at - 5 * MINUTE);
      const again = by === "the switch";
      if (again) await lostSwitch(vm);
      await workerLoop(vm);
      expect(await workOf(vm)).toContainEqual(
        expect.objectContaining({
          action: again ? "funding_transition" : "reconcile",
          state: "done",
        }),
      );
      expect(await open(vm)).toEqual([{ state, from: at, to: null }]);
      const row = (await getComputeVmById(vm.id))!;
      expect(row).toMatchObject({
        funding_mode: again ? "account-postpaid" : "account-prepaid",
        billing_state: state,
      });
      // a later pass has nothing to change
      setTime(at + HOUR);
      const before = await ledger(vm);
      await workerLoop(vm);
      expect(await ledger(vm)).toEqual(before);
      expect(alertsOf((await getComputeVmById(vm.id))!)).toEqual([]);
    },
    60_000,
  );

  it("done by a worker whose clock is behind the open charge: that charge is worth nothing, and the new lane begins with it", async () => {
    const vm = await stoppedVm("nebius");
    await switchFunding(vm, stoppedAt - 5 * MINUTE);
    expect(await ledger(vm)).toEqual([
      charged(stoppedAt)[0],
      { state: "stopped", from: stoppedAt, to: stoppedAt },
      { state: "stopped", from: stoppedAt, to: null },
    ]);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      funding_mode: "account-postpaid",
      billing_state: "stopped",
    });
  });

  it("a stop refused while the billing is interrupted: the VM is not said to be billed, and then is", async () => {
    const vm = await stoppedVm("nebius");
    const at = stoppedAt + HOUR;
    await getPool().query(
      "UPDATE purchases SET period_end=$2 WHERE account_id=$1 AND period_end IS NULL",
      [vm.owner_account_id, new Date(at)],
    );
    await getPool().query(
      `UPDATE compute_vms SET billing_state='transitioning',
         metadata=metadata || $2::jsonb WHERE id=$1`,
      [
        vm.id,
        {
          pending_stop_settlement: {
            at: new Date(stoppedAt).toISOString(),
            instance_generation: 1,
          },
        },
      ],
    );
    await work(vm, "reconcile", at + MINUTE);
    expect((await getComputeVmById(vm.id))!.billing_state).toBe(
      "transitioning",
    );
    setTime(at + 2 * MINUTE);
    await workerLoop(vm);
    expect(await open(vm)).toEqual([
      { state: "stopped", from: at + 2 * MINUTE, to: null },
    ]);
    const row = (await getComputeVmById(vm.id))!;
    expect(row.billing_state).toBe("stopped");
    expect(alertsOf(row)).toEqual([]);
  }, 60_000);
});

describe("site-funded", () => {
  const siteFunded = (provider: Provider) =>
    runningVm(provider, {
      funding_mode: "site-funded",
      billing_state: "site-funded-running",
    });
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

  it("a VM that runs on after its work failed is still recorded as running", async () => {
    const vm = await siteFunded("gcp");
    await getPool().query(
      "UPDATE compute_vms SET state='failed',desired_state='running' WHERE id=$1",
      [vm.id],
    );
    for (const hours of [1, 2]) {
      setTime(opened + hours * HOUR);
      await enforceComputeVmFunding();
    }
    expect(await usage(vm)).toEqual([
      ["running", opened, opened + HOUR],
      ["running", opened + HOUR, opened + 2 * HOUR],
    ]);
  });

  // (the pass has read the VMs before: held in this one's purchase call, or
  // in that of one before it)
  it.each(["this VM", "another VM"])(
    "the periodic pass, held at %s while a VM is stopped and switched to the account, leaves its new billing",
    async (heldAt) => {
      const site = {
        owner_account_id: randomUUID(),
        funding_mode: "site-funded" as const,
        billing_state: "site-funded-running",
        state: "ready",
        desired_state: "running" as const,
      };
      if (heldAt === "another VM") await runningVm("gcp", site);
      const vm = await runningVm("gcp", site);
      const at = stoppedAt + HOUR;
      let before: any;
      beforeLedger = async () => {
        await getPool().query(
          "UPDATE compute_vms SET desired_state='stopped' WHERE id=$1",
          [vm.id],
        );
        await work(vm, "stop", stoppedAt);
        await switchFunding(vm, at, "account-prepaid");
        before = await ledger(vm);
        setTime(at + HOUR);
      };
      setTime(stoppedAt - MINUTE);
      await enforceComputeVmFunding();
      expect(before).toEqual([{ state: "stopped", from: at, to: null }]);
      expect(await ledger(vm)).toEqual(before);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        billing_state: "stopped",
        funding_mode: "account-prepaid",
      });
    },
  );

  it("a VM whose stop begins while the pass records another one's usage is left to its stop", async () => {
    const site = (n: string) =>
      runningVm("gcp", {
        owner_account_id: `${n}${randomUUID().slice(1)}`,
        funding_mode: "site-funded",
        state: "ready",
        desired_state: "running",
        billing_state: "site-funded-running",
      });
    // (the pass goes by owner)
    const [first, second] = [await site("0"), await site("f")];
    beforeLedger = async () => {
      await getPool().query(
        "UPDATE compute_vms SET desired_state='stopped', state='stopping' WHERE id=$1",
        [second.id],
      );
    };
    // (nor does the time that the read takes count)
    onRead = (id) => id === first.id && setTime(stoppedAt + MINUTE);
    setTime(stoppedAt);
    await enforceComputeVmFunding();
    onRead = undefined;
    expect(beforeLedger).toBeUndefined();
    expect(await usage(first)).toEqual([["running", opened, stoppedAt]]);
    expect(await usage(second)).toEqual([]);
    await work(second, "stop", stoppedAt + MINUTE);
    expect(await usage(second)).toEqual([
      ["running", opened, stoppedAt + MINUTE],
    ]);
  });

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

describe("a stop that the provider does not confirm", () => {
  const ALERT = "stop is not confirmed";
  const alertsQueued = async (vm: ComputeVmRow) =>
    ((await getComputeVmById(vm.id))!.metadata.pending_alerts ?? []).filter(
      ({ subject }: any) => subject.includes(ALERT),
    );
  const noted = async (vm: ComputeVmRow) =>
    (await getComputeVmById(vm.id))!.metadata.unconfirmed_stop;
  // the worker's reconcile, whatever becomes of it, and its maintenance pass
  async function look(vm: ComputeVmRow, at: number) {
    await work(vm, "reconcile", at).catch(() => {});
    await alertUnconfirmedComputeStops();
  }
  async function askToStop(vm: ComputeVmRow, at: number) {
    setTime(at);
    return await requestScheduledVmState({
      vm: (await getComputeVmById(vm.id))!,
      desired_state: "stopped",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
  }
  // (all that the API's delete writes on the VM)
  const askToDelete = async (vm: ComputeVmRow) =>
    await getPool().query(
      `UPDATE compute_vms SET desired_state='deleted', state='deleting',
       metadata=metadata || '{"delete_requested":true}' WHERE id=$1`,
      [vm.id],
    );
  // how it is not confirmed: the provider's answer, or its stop fails
  const answers = {
    "an error": () => (inspected = "error"),
    "a state that isn't known": () => (inspected = "unknown"),
    'still "stopping"': () => (inspected = "stopping"),
    "an incomplete stop": () => {
      inspected = "stopped";
      stopIncomplete = true;
    },
    "still running": () => (inspected = "running"),
    "no answer": () => (inspected = "throws"),
  };
  const answer = (how: string) => {
    stopIncomplete = false;
    stopFails = "the provider's stop failed";
    answers[how]();
  };
  const confirm = (at: number) => {
    inspected = undefined;
    stopIncomplete = false;
    stopFails = undefined;
    instance = "stopped";
    lastStopAt = new Date(at).toISOString();
  };
  const open = [{ state: "running", from: 0, to: null as number | null }];
  beforeEach(() => {
    open[0].from = opened;
  });

  it.each(Object.keys(answers))(
    "%s: one alert after an hour, and not again; the charge runs on until the stop is confirmed",
    async (how) => {
      const vm = await runningVm("gcp");
      answer(how);
      for (const minutes of [0, 10, 59]) {
        await look(vm, stoppedAt + minutes * MINUTE);
      }
      expect(await alertsQueued(vm)).toEqual([]);
      const since = new Date(stoppedAt).toISOString();
      expect(await noted(vm)).toEqual({ since });
      await look(vm, stoppedAt + HOUR);
      const alerts = await alertsQueued(vm);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].subject).toContain(vm.id);
      expect(alerts[0].body).toContain(`since at least ${since}.`);
      expect(alerts[0].body).toContain(
        how === "no answer"
          ? "last error: Error: the provider can't be asked"
          : `last answer: ${inspected} (`,
      );
      expect(alerts[0].body).toContain('It is billed as "running"');
      for (const hours of [2, 3, 30]) await look(vm, stoppedAt + hours * HOUR);
      expect(await alertsQueued(vm)).toEqual(alerts);
      expect(await ledger(vm)).toEqual(open);

      const stopped = stoppedAt + 4 * HOUR;
      confirm(stopped);
      await look(vm, stoppedAt + 31 * HOUR);
      expect(await ledger(vm)).toEqual(charged(stopped));
      expect(await noted(vm)).toBeUndefined();
      expect(await alertsQueued(vm)).toEqual(alerts);
    },
  );

  it.each(["gcp", "nebius"] as const)(
    "%s: a stop refused in an error state: at the next looks nothing is released, settled or recorded as stopped, until the stop is confirmed",
    async (provider) => {
      const vm = await runningVm(provider, { public_address_id: "addr-1" });
      answer("an error");
      await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(stopFails);
      const untouched = async () => {
        expect(steps).not.toContain("release address");
        expect(steps).not.toContain("detach");
        const row = (await getComputeVmById(vm.id))!;
        expect(row.stopped_at).toBeNull();
        expect(row.state).not.toBe("stopped");
        expect(row.public_ip).toBe(vm.public_ip);
        expect(row.metadata.pending_stop_settlement).toBeUndefined();
        expect(await ledger(vm)).toEqual(open);
      };
      await untouched();
      for (const minutes of [1, 2, 10, 20, 30, 40, 50]) {
        await look(vm, stoppedAt + minutes * MINUTE);
        await untouched();
      }
      const stopped = stoppedAt + 55 * MINUTE;
      confirm(stopped);
      steps.length = 0;
      await look(vm, stopped);
      expect(steps).toContain("release address");
      await expectSettled(vm, stopped);
    },
  );

  // (its stop returned, so its run is settled; its instance still costs the site)
  it("a VM already marked stopped whose instance turns out not to have completed the stop: alerted too", async () => {
    const vm = await runningVm("gcp");
    await work(vm, "stop", stoppedAt);
    await expectSettled(vm, stoppedAt);
    answer("an incomplete stop");
    for (const at of [MINUTE, HOUR, HOUR + MINUTE, 3 * HOUR]) {
      await look(vm, stoppedAt + at);
      // (a repeated stop that fails leaves it "stopping")
      await getPool().query(
        "UPDATE compute_vms SET state='stopped' WHERE id=$1",
        [vm.id],
      );
    }
    const alerts = await alertsQueued(vm);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain('It is billed as "stopped"');
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
  });

  it("confirmed before the hour: no alert, also if its billing then fails for longer", async () => {
    const vm = await runningVm("gcp");
    answer("an error");
    await look(vm, stoppedAt);
    await look(vm, stoppedAt + 59 * MINUTE);
    expect(await noted(vm)).toBeDefined();
    confirm(stoppedAt + 58 * MINUTE);
    billingFails = true;
    for (const hours of [1, 2, 3]) await look(vm, stoppedAt + hours * HOUR);
    expect(await noted(vm)).toBeUndefined();
    billingFails = false;
    await look(vm, stoppedAt + 4 * HOUR);
    expect(await alertsQueued(vm)).toEqual([]);
    expect(await ledger(vm)).toEqual(charged(stoppedAt + 58 * MINUTE));
  });

  it("an ordinary stop, or a VM that isn't asked to stop, or whose stop has its own alert, is not noted", async () => {
    const stopped = await runningVm("gcp");
    await work(stopped, "stop", stoppedAt);
    // (its stop work was lost: a look finds it running, and stops it)
    const found = await runningVm("gcp");
    inspected = "running";
    await work(found, "reconcile", stoppedAt);
    inspected = undefined;
    const running = await runningVm("gcp", {
      state: "ready",
      desired_state: "running",
    });
    const gaveUp = await runningVm("gcp", {
      metadata: { provision_failures: { stop_requested: true } },
    });
    // (seen by the observation pass, but not recorded yet)
    const observed = await runningVm("gcp", {
      metadata: {
        provider_observation: {
          state: "stopped",
          instance_generation: 1,
          stopped_at: new Date(stoppedAt).toISOString(),
        },
      },
    });
    await alertUnconfirmedComputeStops();
    for (const vm of [stopped, found, running, gaveUp, observed]) {
      expect(await noted(vm)).toBeUndefined();
    }
  });

  // (each of its stops fails, or returns without any effect)
  it.each([
    ["stopping", true],
    ["stopping", false],
    ["marked stopped", true],
    ["marked stopped", false],
  ] as const)(
    "a VM %s (its stops fail: %s), answers that change all the time: one time, one alert",
    async (state, fails) => {
      const vm = await runningVm("gcp");
      const marked = state === "marked stopped";
      if (marked) await work(vm, "stop", stoppedAt - MINUTE);
      const all = Object.keys(answers);
      for (let i = 0; i <= 30; i += 1) {
        answer(all[(i + (marked ? 4 : 0)) % all.length]);
        if (!fails) stopFails = undefined;
        await look(vm, stoppedAt + i * 10 * MINUTE);
        expect(await noted(vm)).toMatchObject({
          since: new Date(stoppedAt).toISOString(),
        });
        expect(await alertsQueued(vm)).toHaveLength(i < 6 ? 0 : 1);
      }
      if (marked) expect(await ledger(vm)).toEqual(charged(stoppedAt - MINUTE));
      else if (fails) expect(await ledger(vm)).toEqual(open);
    },
  );

  it("the stop returns, but the VM runs on, with an error among its answers in each hour: alerted after the first", async () => {
    const vm = await runningVm("gcp");
    await work(vm, "stop", stoppedAt - MINUTE);
    for (let i = 0; i <= 12; i += 1) {
      answers[i % 5 === 3 ? "an error" : "still running"]();
      await look(vm, stoppedAt + i * 10 * MINUTE);
      expect(await alertsQueued(vm)).toHaveLength(i < 6 ? 0 : 1);
    }
  });

  it("the repeated stop returns, but the instance stays in error: the charge ends, and admins and the owner are told", async () => {
    const vm = await runningVm("gcp");
    inspected = "error";
    for (let i = 0; i <= 7; i += 1) {
      await look(vm, stoppedAt + i * 10 * MINUTE);
    }
    expect(stopsSent).toBe(3);
    expect(await alertsQueued(vm)).toHaveLength(1);
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
    expect((await getComputeVmById(vm.id))!.error).toBe(INCOMPLETE_STOP_ERROR);

    // the owner asks again: 3 more, and still the same stop
    await askToStop(vm, stoppedAt + 2 * HOUR);
    for (let i = 0; i <= 7; i += 1) {
      await alertUnconfirmedComputeStops();
      await look(vm, stoppedAt + 2 * HOUR + i * 10 * MINUTE);
    }
    expect(stopsSent).toBe(6);
    expect(await noted(vm)).toMatchObject({
      since: new Date(stoppedAt).toISOString(),
    });
    expect(await alertsQueued(vm)).toHaveLength(1);

    inspected = "stopped";
    await look(vm, stoppedAt + 4 * HOUR);
    expect(await noted(vm)).toBeUndefined();
    expect((await getComputeVmById(vm.id))!.error).toBeNull();
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
  });

  it('the stop returns, but the instance stays "stopping": alerted after an hour, and sent again', async () => {
    const vm = await runningVm("gcp");
    await work(vm, "stop", stoppedAt - MINUTE);
    const sent = stopsSent;
    inspected = "stopping";
    for (let i = 0; i <= 5; i += 1) {
      await look(vm, stoppedAt + i * 10 * MINUTE);
    }
    expect(stopsSent).toBe(sent);
    expect(await alertsQueued(vm)).toEqual([]);
    for (let i = 6; i <= 18; i += 1) {
      await look(vm, stoppedAt + i * 10 * MINUTE);
      expect(await alertsQueued(vm)).toHaveLength(1);
    }
    expect(stopsSent).toBe(sent + 3);
    inspected = "stopped";
    await look(vm, stoppedAt + 4 * HOUR);
    expect(await noted(vm)).toBeUndefined();
    expect(await ledger(vm)).toEqual(charged(stoppedAt - MINUTE));
  });

  // its run is settled, so nothing about its billing says that it is open
  it.each([
    ["an error", "still running"],
    ["a state that isn't known", "still running"],
    ["still running", "an error"],
  ])(
    "alerted while billed as stopped, then stopped again by the owner: %s, then %s and a stop that fails: the same stop, sent again",
    async (first, then) => {
      const vm = await runningVm("gcp");
      await work(vm, "stop", stoppedAt - MINUTE);
      inspected = "running";
      for (let i = 0; i <= 7; i += 1) {
        await look(vm, stoppedAt + i * 10 * MINUTE);
      }
      const open = {
        since: new Date(stoppedAt).toISOString(),
        overdue: true,
      };
      expect(await noted(vm)).toEqual(open);
      const again = stoppedAt + 2 * HOUR;
      await askToStop(vm, again);
      let sent = stopsSent;
      const step = async (at: number) => {
        await alertUnconfirmedComputeStops();
        await look(vm, at);
        expect(await noted(vm)).toEqual(open);
        expect(stopsSent).toBe(sent + 1);
        sent = stopsSent;
      };
      answers[first]();
      await step(again);
      await step(again + MINUTE);
      answer(then);
      await step(again + 2 * MINUTE);
      if (then === "still running") await step(again + 3 * MINUTE);
      expect(await alertsQueued(vm)).toHaveLength(1);
      expect(await ledger(vm)).toEqual(charged(stoppedAt - MINUTE));
      confirm(stoppedAt - MINUTE);
      await look(vm, again + HOUR);
      expect(await noted(vm)).toBeUndefined();
    },
  );

  it("the VM runs on, and the owner asks to stop it again: still the same stop", async () => {
    const vm = await runningVm("gcp");
    await work(vm, "stop", stoppedAt - MINUTE);
    inspected = "running";
    await look(vm, stoppedAt);
    await askToStop(vm, stoppedAt + 30 * MINUTE);
    await look(vm, stoppedAt + 30 * MINUTE);
    await look(vm, stoppedAt + HOUR);
    expect(await alertsQueued(vm)).toHaveLength(1);
  });

  it("the repeated stop returned, but its billing fails until after the last try: settled all the same", async () => {
    const vm = await runningVm("gcp");
    inspected = "error";
    billingFails = true;
    for (let i = 0; i < 4; i += 1) await look(vm, stoppedAt + i * MINUTE);
    expect(stopsSent).toBe(3);
    expect(await ledger(vm)).toEqual(open);
    billingFails = false;
    await look(vm, stoppedAt + HOUR);
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
  });

  it.each(["an error", "a state that isn't known", 'still "stopping"'])(
    "%s, once, of a VM that has been stopped for long: no stop is sent, and no alert",
    async (how) => {
      const vm = await runningVm("gcp");
      await work(vm, "stop", stoppedAt);
      const sent = stopsSent;
      await look(vm, stoppedAt + MINUTE);
      for (const hours of [24, 25.5, 48]) {
        answers[how]();
        await look(vm, stoppedAt + hours * HOUR);
        expect(await noted(vm)).toBeDefined();
        inspected = undefined;
        await look(vm, stoppedAt + hours * HOUR + MINUTE);
        expect(await noted(vm)).toBeUndefined();
      }
      expect(stopsSent).toBe(sent);
      expect(await alertsQueued(vm)).toEqual([]);
      await expectSettled(vm, stoppedAt);
    },
  );

  it.each([true, false])(
    "the first stop returns, and the instance is in error from then on (its other stops fail: %s): told after an hour, and nothing more is charged",
    async (fails) => {
      const vm = await runningVm("gcp");
      await work(vm, "stop", stoppedAt);
      inspected = "error";
      if (fails) stopFails = "the provider's stop failed";
      for (let i = 1; i <= 8; i += 1) {
        await look(vm, stoppedAt + i * 10 * MINUTE);
      }
      expect(stopsSent).toBe(4);
      expect(await alertsQueued(vm)).toHaveLength(1);
      expect(await ledger(vm)).toEqual(charged(stoppedAt));
    },
  );

  it("a slow stop, noted, loses its note as soon as a look finds it stopped, before the hour", async () => {
    for (const provider of ["gcp", "nebius"] as const) {
      const vm = await runningVm(provider);
      instance = "running";
      setTime(stoppedAt);
      await alertUnconfirmedComputeStops();
      expect(await noted(vm)).toBeDefined();
      await work(vm, "stop", stoppedAt + MINUTE);
      expect(await selectedForReconcile(vm)).toBe(true);
      await look(vm, stoppedAt + 2 * MINUTE);
      expect(await noted(vm)).toBeUndefined();
      if (provider === "nebius") {
        expect(await selectedForReconcile(vm)).toBe(false);
      }
    }
  });

  it("an alert that can't be delivered at first is sent later, once", async () => {
    const vm = await runningVm("gcp");
    answer("an error");
    await look(vm, stoppedAt);
    await look(vm, stoppedAt + HOUR);
    alertsFail = true;
    await deliverQueuedComputeAlerts();
    expect(await alertsQueued(vm)).toHaveLength(1);
    alertsFail = false;
    for (const hours of [2, 3, 4]) {
      await look(vm, stoppedAt + hours * HOUR);
      await deliverQueuedComputeAlerts();
    }
    expect(sentAlerts.map(({ subject }) => subject)).toEqual([
      expect.stringContaining(ALERT),
    ]);
    expect(await alertsQueued(vm)).toEqual([]);
  });

  // (the second begins before any look, or pass, saw the VM run again)
  it("a second stop of the same instance has its own time and alert", async () => {
    const vm = await runningVm("gcp");
    answer("an error");
    await look(vm, stoppedAt);
    await look(vm, stoppedAt + HOUR);
    const again = stoppedAt + 2 * HOUR;
    setTime(again - MINUTE);
    await start(vm);
    expect(await noted(vm)).toBeUndefined();
    await askToStop(vm, again);
    await look(vm, again);
    await look(vm, again + 59 * MINUTE);
    expect(await alertsQueued(vm)).toHaveLength(1);
    await look(vm, again + HOUR);
    await look(vm, again + 2 * HOUR);
    const alerts = await alertsQueued(vm);
    expect(
      alerts.map(({ body }: any) => /since at least (\S+)\. /.exec(body)![1]),
    ).toEqual([stoppedAt, again].map((at) => new Date(at).toISOString()));
    expect(new Set(alerts.map(({ subject }: any) => subject)).size).toBe(2);
    expect((await getComputeVmById(vm.id))!.instance_generation).toBe(1);
  });

  it.each(["an error", "an incomplete stop", 'still "stopping"'])(
    "%s: the stop is sent again 3 times, and 3 times more if the owner asks again, with the same time and alert",
    async (how) => {
      const vm = await runningVm("gcp");
      answer(how);
      await look(vm, stoppedAt);
      await look(vm, stoppedAt + MINUTE);
      // (one that is still under way is left alone for the hour)
      expect(stopsSent).toBe(how === 'still "stopping"' ? 0 : 2);
      for (let i = 1; i <= 8; i += 1) await look(vm, stoppedAt + i * HOUR);
      expect(stopsSent).toBe(3);
      expect((await getComputeVmById(vm.id))!.error).toBe(
        INCOMPLETE_STOP_ERROR,
      );
      await askToStop(vm, stoppedAt + 9 * HOUR);
      for (let i = 9; i <= 16; i += 1) await look(vm, stoppedAt + i * HOUR);
      expect(stopsSent).toBe(6);
      expect(await noted(vm)).toEqual({
        since: new Date(stoppedAt).toISOString(),
        overdue: true,
      });
      expect(await alertsQueued(vm)).toHaveLength(1);

      // and one that works, asked for by the owner
      stopFails = undefined;
      const works = stoppedAt + 17 * HOUR;
      await askToStop(vm, works);
      await look(vm, works);
      expect(stopsSent).toBe(7);
      expect(await ledger(vm)).toEqual(charged(works));
    },
  );

  it("a provider that says the VM runs, although its stop returned: alerted, and stopped at every look", async () => {
    const vm = await runningVm("gcp");
    inspected = "running";
    for (let i = 0; i <= 7; i += 1) {
      await look(vm, stoppedAt + i * 10 * MINUTE);
      expect(await getComputeVmById(vm.id)).toMatchObject({ state: "stopped" });
    }
    expect(stopsSent).toBe(8);
    const alerts = await alertsQueued(vm);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain('It is billed as "stopped"');
    inspected = undefined;
    await look(vm, stoppedAt + 2 * HOUR);
    expect(await noted(vm)).toBeUndefined();
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
  });

  // (the pass that queues the reconciles runs every 15 seconds)
  it.each([true, false])(
    "by the real worker, a provider that says the VM runs gets one stop per 15 seconds at most (its stop fails: %s)",
    async (fails) => {
      const vm = await runningVm("gcp");
      inspected = "running";
      if (fails) stopFails = "the provider's stop failed";
      setTime(stoppedAt);
      const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
      const worker = startComputeVmWorker({ interval_ms: 50, concurrency: 2 });
      try {
        // (long enough for many turns of the worker, with its clock stopped)
        const sent: number[] = [];
        for (const seconds of [0, 14, 15, 29, 30]) {
          setTime(stoppedAt + seconds * 1000);
          await sleep(1500);
          sent.push(stopsSent);
        }
        expect(sent).toEqual([1, 1, 2, 2, 3]);
      } finally {
        worker();
        await sleep(300);
      }
    },
    30_000,
  );

  it("asked to stop again before it is an hour, between two looks: the time stays", async () => {
    const vm = await runningVm("gcp", { stopped_at: new Date(stoppedAt) });
    answer("an incomplete stop");
    await look(vm, stoppedAt);
    await askToStop(vm, stoppedAt + 30 * MINUTE);
    await alertUnconfirmedComputeStops();
    expect(await noted(vm)).toEqual({
      since: new Date(stoppedAt).toISOString(),
    });
  });

  it("a provider that can't be asked gets no stop blindly", async () => {
    const vm = await runningVm("gcp");
    answer("no answer");
    for (let i = 0; i < 5; i += 1) await look(vm, stoppedAt + i * HOUR);
    expect(stopsSent).toBe(0);
  });

  it("after 3 repeated stops, the owner can delete the VM at once, although the provider's stop fails", async () => {
    const vm = await runningVm("gcp");
    answer("an error");
    for (let i = 0; i < 3; i += 1) await look(vm, stoppedAt + i * MINUTE);
    await askToDelete(vm);
    const at = stoppedAt + 3 * MINUTE;
    await work(vm, "delete", at);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      state: "deleted",
      billing_state: "closed",
    });
    expect(await ledger(vm)).toEqual([
      expect.objectContaining({ from: opened, to: at }),
      { state: "stopped", from: at, to: at },
    ]);
  });

  // the provider's stop fails for good, and a delete is asked for soon
  it.each([
    ["minutes after the stop", true, false],
    ['after "Stop again", its tries begun anew', true, true],
    ["before the stop was noted", false, false],
    ["straight from running", "running", false],
  ] as const)(
    "a delete asked for %s doesn't hang: it goes on an hour after the stop was first seen to fail",
    async (_, notedFirst, again) => {
      const direct = notedFirst === "running";
      const vm = await runningVm(
        "gcp",
        direct ? { state: "ready", desired_state: "running" } : {},
      );
      answer("still running");
      if (notedFirst === true) await look(vm, stoppedAt);
      if (again) {
        answer("an error");
        for (let i = 1; i <= 4; i += 1) await look(vm, stoppedAt + i * MINUTE);
        await askToStop(vm, stoppedAt + 5 * MINUTE);
      }
      await askToDelete(vm);
      const first = notedFirst === true ? stoppedAt : stoppedAt + 6 * MINUTE;
      for (const at of [stoppedAt + 6 * MINUTE, first + HOUR - 1]) {
        // (by its own work, and then by the periodic reconcile)
        await expect(
          work(vm, at === first + HOUR - 1 ? "reconcile" : "delete", at),
        ).rejects.toThrow(stopFails);
        await alertUnconfirmedComputeStops();
        await setNextTry(vm, "due");
        expect(await selectedForReconcile(vm)).toBe(true);
      }
      expect(await noted(vm)).toEqual({ since: new Date(first).toISOString() });
      await work(vm, "reconcile", first + HOUR);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "deleted",
        billing_state: "closed",
      });
      expect((await ledger(vm))[0]).toMatchObject({
        from: opened,
        to: first + HOUR,
      });
    },
  );

  it("a delete that lost its lease during the stop goes no further, also after the hour", async () => {
    const vm = await runningVm("gcp");
    answer("still running");
    await look(vm, stoppedAt);
    await askToDelete(vm);
    stopFails = undefined;
    afterProviderStop = async () => {
      throw new ComputeWorkLeaseLostError();
    };
    await expect(work(vm, "delete", stoppedAt + HOUR)).rejects.toBeInstanceOf(
      ComputeWorkLeaseLostError,
    );
    expect(instance).toBe("stopped");
    expect(await getComputeVmById(vm.id)).toMatchObject({ state: "deleting" });
  });

  describe("and the VM is started again", () => {
    const tries = async (vm: ComputeVmRow) =>
      (await getComputeVmById(vm.id))!.metadata.provider_observation
        ?.incomplete_stop_attempts;
    const nothingLeft = async (vm: ComputeVmRow) => {
      expect(await noted(vm)).toBeUndefined();
      expect(await tries(vm)).toBeUndefined();
    };
    // (all its repeated stops failed)
    async function gaveUp() {
      const vm = await runningVm("gcp", {
        public_address_id: "addr-1",
        dns_state: "ready",
      });
      answer("an error");
      for (let i = 0; i < 4; i += 1) await look(vm, stoppedAt + i * MINUTE);
      expect(stopsSent).toBe(3);
      expect(await tries(vm)).toBe(3);
      expect(await noted(vm)).toBeDefined();
      return vm;
    }
    // a delete, whose stop is refused, has the whole hour and all its tries
    async function deleteWaits(vm: ComputeVmRow, at: number) {
      answer("still running");
      await askToDelete(vm);
      for (const later of [0, HOUR - 1]) {
        await expect(work(vm, "delete", at + later)).rejects.toThrow(stopFails);
        await alertUnconfirmedComputeStops();
        expect(deletesSent).toBe(0);
        expect(await noted(vm)).toEqual({ since: new Date(at).toISOString() });
      }
      expect((await getComputeVmById(vm.id))!.state).toBe("deleting");
      expect(await alertsQueued(vm)).toEqual([]);
      await work(vm, "delete", at + HOUR);
      expect(deletesSent).toBe(1);
      expect((await getComputeVmById(vm.id))!.state).toBe("deleted");
    }

    it.each([
      ["a look finds it running already", true],
      ["before any look", false],
    ] as const)(
      "after its last try, and is deleted (%s): the refused stop holds the delete up as if it was the first",
      async (_, looked) => {
        const vm = await gaveUp();
        const again = stoppedAt + 10 * MINUTE;
        setTime(again);
        await start(vm);
        await nothingLeft(vm);
        if (looked) {
          inspected = "running";
          await work(vm, "reconcile", again);
          expect((await getComputeVmById(vm.id))!.state).toBe("ready");
          await nothingLeft(vm);
        }
        await deleteWaits(vm, again + MINUTE);
      },
    );

    it("after its last try: a scheduled stop has all its tries", async () => {
      const vm = await gaveUp();
      const again = stoppedAt + 10 * MINUTE;
      setTime(again);
      await start(vm);
      inspected = "running";
      await work(vm, "reconcile", again);
      await getPool().query(
        "UPDATE compute_vms SET stop_at=NOW() WHERE id=$1",
        [vm.id],
      );
      expect(await enqueueScheduledComputeStops(100, vm.id)).toBe(1);
      answer("an error");
      const sent = stopsSent;
      for (let i = 1; i <= 5; i += 1) await look(vm, again + i * MINUTE);
      expect(stopsSent).toBe(sent + 3);
      expect(await noted(vm)).toEqual({
        since: new Date(again + MINUTE).toISOString(),
      });
    });

    it.each(["an error", "a state that isn't known", 'still "stopping"'])(
      "while the provider is asked, which answers %s: no stop is sent, nor noted, and a later delete has its own time",
      async (how) => {
        const vm = await runningVm("gcp");
        answer(how);
        duringInspection = () => start(vm);
        await work(vm, "reconcile", stoppedAt);
        expect(stopsSent).toBe(0);
        await nothingLeft(vm);
        expect(await getComputeVmById(vm.id)).toMatchObject({
          desired_state: "running",
          state: "starting",
          error: null,
        });
        await deleteWaits(vm, stoppedAt + 48 * HOUR);
      },
    );

    it.each([
      ["another try is counted", 2],
      ["the last one is given up", 4],
    ])(
      "just before %s: nothing of the stop is written after it, and none is sent",
      async (_, looks) => {
        const vm = await runningVm("gcp");
        answer("an error");
        for (let i = 0; i < looks - 1; i += 1) {
          await look(vm, stoppedAt + i * MINUTE);
        }
        const sent = stopsSent;
        // (after the look's own check of the note)
        let writes = 0;
        const { metadata } = (await getComputeVmById(vm.id))!;
        expect(metadata.unconfirmed_stop).toBeDefined();
        duringInspection = () => {
          beforeLockedWrite = async () => {
            writes += 1;
            if (writes < lockedWritesBefore) return false;
            await start(vm);
            // (this work asks the provider nothing more)
            inspected = "throws";
            return true;
          };
        };
        const lockedWritesBefore = 2;
        await work(vm, "reconcile", stoppedAt + looks * MINUTE);
        expect(beforeLockedWrite).toBeUndefined();
        expect(stopsSent).toBe(sent);
        await nothingLeft(vm);
        expect(await getComputeVmById(vm.id)).toMatchObject({
          desired_state: "running",
          error: null,
        });
      },
    );

    it("by the end of a course's part: nothing is left either", async () => {
      const vm = await gaveUp();
      const client = await getPool().connect();
      try {
        await enqueuePersonalTransition(client, vm.id, "stop", "e", "o");
        expect(await noted(vm)).toBeDefined();
        await enqueuePersonalTransition(client, vm.id, "start", "e", "o");
      } finally {
        client.release();
      }
      await nothingLeft(vm);
    });

    // (its API changes only what the VM is meant to do)
    it.each(["reconcile", "start"])(
      "by an earlier version: cleared by its first work (%s)",
      async (action) => {
        const vm = await gaveUp();
        await getPool().query(
          "UPDATE compute_vms SET desired_state='running', state='starting' WHERE id=$1",
          [vm.id],
        );
        inspected = "running";
        const again = stoppedAt + 10 * MINUTE;
        await work(vm, action, again);
        await nothingLeft(vm);
        await deleteWaits(vm, again + MINUTE);
      },
    );
  });

  it("asked to stop again while the provider is asked: all its tries are still sent", async () => {
    const vm = await runningVm("gcp");
    answer("an error");
    for (let i = 0; i < 2; i += 1) await look(vm, stoppedAt + i * MINUTE);
    duringInspection = () => askToStop(vm, stoppedAt + 2 * MINUTE);
    await look(vm, stoppedAt + 2 * MINUTE);
    expect(stopsSent).toBe(2);
    for (let i = 3; i <= 8; i += 1) await look(vm, stoppedAt + i * MINUTE);
    expect(stopsSent).toBe(5);
    expect(await noted(vm)).toEqual({
      since: new Date(stoppedAt).toISOString(),
    });
  });

  it("a VM that expires while it runs, with a stop that fails: noted, and deleted after an hour", async () => {
    const vm = await runningVm("gcp", {
      state: "ready",
      desired_state: "running",
      expires_at: new Date(stoppedAt),
    });
    answer("still running");
    for (const at of [stoppedAt, stoppedAt + HOUR - 1]) {
      await expect(work(vm, "reconcile", at)).rejects.toThrow(stopFails);
      expect(await noted(vm)).toEqual({
        since: new Date(stoppedAt).toISOString(),
      });
      expect(deletesSent).toBe(0);
    }
    await work(vm, "reconcile", stoppedAt + HOUR);
    expect(deletesSent).toBe(1);
  });

  describe("of a VM that is deleted automatically", () => {
    // (the volume's own row plays no part here)
    const withVolume = { home_volume_id: randomUUID() };
    const how = {
      "it expired": async (vm: ComputeVmRow) => {
        await getPool().query(
          "UPDATE compute_vms SET expires_at=NOW() - interval '1 year' WHERE id=$1",
          [vm.id],
        );
        expect(await enqueueExpiredComputeVms()).toBe(1);
      },
      // (as the billing enforcement does it)
      "no reason is known": async (vm: ComputeVmRow) =>
        await getPool().query(
          "UPDATE compute_vms SET desired_state='deleted', state='deleting', metadata=$2 WHERE id=$1",
          [vm.id, beginDelete(vm).metadata],
        ),
    };
    const refused = async (vm: ComputeVmRow, at: number) => {
      const sent = stopsSent;
      await expect(work(vm, "delete", at)).rejects.toThrow(stopFails);
      await alertUnconfirmedComputeStops();
      expect(stopsSent).toBe(sent + 1);
      expect(deletesSent).toBe(0);
    };
    const running = { state: "ready", desired_state: "running" } as const;

    it.each(Object.keys(how))(
      "%s, and has a volume: it waits, with one alert and one time, and its owner sees that; a delete by the owner goes on",
      async (reason) => {
        const vm = await runningVm("gcp", { ...running, ...withVolume });
        const owner = { account_id: vm.owner_account_id, id_or_name: vm.id };
        answer("an error");
        await how[reason](vm);
        await refused(vm, stoppedAt);
        await refused(vm, stoppedAt + HOUR - 1);
        expect(await alertsQueued(vm)).toEqual([]);
        for (const hours of [1, 2, 30]) {
          if (reason === "it expired") {
            await setNextTry(vm, "due");
            expect(await enqueueExpiredComputeVms()).toBe(1);
          }
          await refused(vm, stoppedAt + hours * HOUR);
        }
        expect(await noted(vm)).toEqual({
          since: new Date(stoppedAt).toISOString(),
          overdue: true,
        });
        const alerts = await alertsQueued(vm);
        expect(alerts).toHaveLength(1);
        expect(alerts[0].body).toContain("is to be deleted automatically");
        const seen = await getVm(owner);
        expect(seen.delete_waits_for_stop).toBe(true);
        expect(seen.stop_unconfirmed).toBeUndefined();
        expect(seen.error).toBe(
          `This VM is to be deleted automatically, but the cloud provider has not confirmed that it stopped. Its owner is charged for it as running until it stops, and from then on only for its disk, until it is gone. The balance can take some time to show the stop. If its owner deletes it, that is not waited for much longer, and what it has not written to its home volume yet can be lost. ${reason === "it expired" ? "" : "To keep the VM, its owner can start it. "}If it is your VM, please make a support request, so that a person can look into it and refund it.`,
        );
        // (admins are told of the stop, not of the delete too)
        expect(
          (await getComputeVmById(vm.id))!.metadata.pending_alerts,
        ).toEqual(alerts);
        expect(await ledger(vm)).toEqual(open);

        await askToDelete(vm);
        expect((await getVm(owner)).delete_waits_for_stop).toBeUndefined();
        if (reason === "it expired") {
          // (its expiry comes again, once the next try is due, and doesn't take
          // the request back)
          await setNextTry(vm, "later");
          expect(await enqueueExpiredComputeVms()).toBe(0);
          await setNextTry(vm, "due");
          expect(await enqueueExpiredComputeVms()).toBe(1);
        }
        const at = stoppedAt + 31 * HOUR;
        await work(vm, "delete", at);
        expect(deletesSent).toBe(1);
        expect((await ledger(vm))[0]).toMatchObject({ from: opened, to: at });
      },
    );

    it.each(Object.keys(how))(
      "%s, and has a volume: deleted as soon as its stop works",
      async (reason) => {
        const vm = await runningVm("gcp", { ...running, ...withVolume });
        answer("still running");
        await how[reason](vm);
        await refused(vm, stoppedAt);
        await refused(vm, stoppedAt + 2 * HOUR);
        stopFails = undefined;
        await work(vm, "reconcile", stoppedAt + 3 * HOUR);
        expect(deletesSent).toBe(1);
        expect((await getComputeVmById(vm.id))!.state).toBe("deleted");
      },
    );

    it.each(Object.keys(how))(
      "%s, and has a volume: once its stop worked, it doesn't wait for a stop, also if the delete then fails",
      async (reason) => {
        const vm = await runningVm("gcp", { ...running, ...withVolume });
        const owner = { account_id: vm.owner_account_id, id_or_name: vm.id };
        answer("an error");
        await how[reason](vm);
        await refused(vm, stoppedAt);
        const waits = await getVm(owner);
        expect(waits.delete_waits_for_stop).toBe(true);
        expect(waits.delete_failed).toBeUndefined();
        // (not at once)
        expect(waits.error).not.toContain("support");
        expect(waits.delete_needs_support).toBeUndefined();
        const refusal = stopFails;
        stopFails = undefined;
        duringDelete = () => {
          throw new Error("not deleted");
        };
        const works = stoppedAt + 30 * MINUTE;
        for (const at of [works, works + HOUR, works + 5 * HOUR]) {
          await expect(work(vm, "delete", at)).rejects.toThrow("not deleted");
          await alertUnconfirmedComputeStops();
          expect(await noted(vm)).toBeUndefined();
          const seen = await getVm(owner);
          expect(seen.delete_waits_for_stop).toBeUndefined();
          expect(seen.delete_failed).toBe(true);
          expect(await alertsQueued(vm)).toEqual([]);
          expect(await ledger(vm)).toEqual(charged(works));
        }
        // a stop that fails after that is a new one, with its own hour
        stopFails = refusal;
        const again = works + 6 * HOUR;
        await expect(work(vm, "delete", again)).rejects.toThrow(stopFails);
        await alertUnconfirmedComputeStops();
        expect(await noted(vm)).toEqual({
          since: new Date(again).toISOString(),
        });
        expect(await alertsQueued(vm)).toEqual([]);
      },
    );

    it.each(Object.keys(how))(
      "%s, and has no volume: it goes on after the hour",
      async (reason) => {
        const vm = await runningVm("gcp", running);
        answer("still running");
        await how[reason](vm);
        await refused(vm, stoppedAt);
        await refused(vm, stoppedAt + HOUR - 1);
        await work(vm, "delete", stoppedAt + HOUR);
        expect(deletesSent).toBe(1);
        expect(await alertsQueued(vm)).toEqual([]);
      },
    );

    it("after all the tries of a stop before: it waits too", async () => {
      const vm = await runningVm("gcp", withVolume);
      answer("an error");
      for (let i = 0; i < 4; i += 1) await look(vm, stoppedAt + i * MINUTE);
      await how["no reason is known"](vm);
      await refused(vm, stoppedAt + 5 * MINUTE);
      await refused(vm, stoppedAt + 2 * HOUR);
      expect(await alertsQueued(vm)).toHaveLength(1);
    });

    it("its owner asked for the delete before it expired: that one goes on after the hour", async () => {
      const vm = await runningVm("gcp", { ...running, ...withVolume });
      answer("still running");
      await askToDelete(vm);
      await refused(vm, stoppedAt);
      await how["it expired"](vm);
      await refused(vm, stoppedAt + HOUR - 1);
      await work(vm, "reconcile", stoppedAt + HOUR);
      expect(deletesSent).toBe(1);
    });

    it("the owner's delete, through the API, is what the VM keeps", async () => {
      const vm = await runningVm("gcp", { ...running, ...withVolume });
      await how["no reason is known"](vm);
      const next = await deleteVm({
        account_id: vm.owner_account_id,
        id_or_name: vm.id,
        idempotency_key: randomUUID(),
      });
      expect(next).toMatchObject({ state: "deleting" });
      for (const key of ["delete_requested", "delete_unsent"]) {
        expect(next.metadata).not.toHaveProperty(key);
      }
      expect((await getComputeVmById(vm.id))!.metadata).toEqual({
        ...vm.metadata,
        delete_unsent: true,
        delete_requested: true,
      });
    });
  });

  // (not an answer: its work fails)
  it("a VM that has been stopped for long, and a check that fails once: failed until the next look, which clears the error", async () => {
    const vm = await runningVm("gcp");
    await work(vm, "stop", stoppedAt);
    await look(vm, stoppedAt + MINUTE);
    const sent = stopsSent;
    answer("no answer");
    setTime(stoppedAt + 24 * HOUR);
    await workerLoop(vm);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("the provider can't be asked"),
    });
    expect(await noted(vm)).toBeUndefined();
    confirm(stoppedAt);
    await look(vm, stoppedAt + 24 * HOUR + MINUTE);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      state: "stopped",
      error: null,
    });
    expect(await noted(vm)).toBeUndefined();
    expect(stopsSent).toBe(sent);
    expect(await alertsQueued(vm)).toEqual([]);
    await expectSettled(vm, stoppedAt);
  }, 60_000);

  it("a Nebius VM whose repeated stop worked is looked at once more, and then no longer", async () => {
    const vm = await runningVm("nebius");
    inspected = "error";
    await look(vm, stoppedAt);
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
    inspected = undefined;
    expect(instance).toBe("missing");
    expect(await selectedForReconcile(vm)).toBe(true);
    await look(vm, stoppedAt + MINUTE);
    expect(await selectedForReconcile(vm)).toBe(false);
    expect(await noted(vm)).toBeUndefined();
    await look(vm, stoppedAt + 2 * HOUR);
    expect(await alertsQueued(vm)).toEqual([]);
  });

  it("by the real worker: noted, and alerted and delivered an hour later", async () => {
    const vm = await runningVm("gcp");
    answer("no answer");
    for (const at of [0, HOUR, HOUR + MINUTE, 2 * HOUR]) {
      setTime(stoppedAt + at);
      await workerLoop(vm);
    }
    expect(
      sentAlerts.filter(({ subject }) => subject.includes(ALERT)),
    ).toHaveLength(1);
    expect(await ledger(vm)).toEqual(open);
  }, 60_000);

  // (the owner's own requests, through the API)
  it("the owner sees it after the hour, and can stop the VM again", async () => {
    const vm = await runningVm("gcp");
    const owner = { account_id: vm.owner_account_id, id_or_name: vm.id };
    const seen = async () => {
      const { error, stop_unconfirmed } = await getVm(owner);
      return { error, stop_unconfirmed };
    };
    answer("an error");
    for (let i = 0; i < 5; i += 1) {
      await look(vm, stoppedAt + i * MINUTE);
    }
    expect(await seen()).toEqual({ error: INCOMPLETE_STOP_ERROR });
    await look(vm, stoppedAt + HOUR);
    expect(await seen()).toEqual({
      error: INCOMPLETE_STOP_ERROR,
      stop_unconfirmed: true,
    });
    // another error, e.g. of the work that failed, is still shown
    await getPool().query("UPDATE compute_vms SET error=$2 WHERE id=$1", [
      vm.id,
      "Error: the work failed",
    ]);
    expect((await seen()).error).toBe(
      `${INCOMPLETE_STOP_ERROR}. Last error: Error: the work failed`,
    );
    const next = await stopVm({ ...owner, idempotency_key: randomUUID() });
    expect(next).toMatchObject({ state: "stopping", stop_unconfirmed: true });
    stopFails = undefined;
    await look(vm, stoppedAt + 2 * HOUR);
    // (until the next look finds it stopped)
    inspected = undefined;
    await look(vm, stoppedAt + 2 * HOUR + MINUTE);
    expect(await seen()).toEqual({ error: null });
    expect(await ledger(vm)).toEqual(charged(stoppedAt + 2 * HOUR));
  });

  it("clients don't see the note", () => {
    expect(
      publicComputeVmMetadata({ unconfirmed_stop: { since: "x" } }),
    ).toEqual({});
  });
});

describe("a VM left stopped but billed as running by an earlier version", () => {
  // (its failed work marked it "failed", or left it "stopped")
  it.each([
    ["stopped", true],
    ["failed", true],
    ["stopped", false],
  ] as const)(
    "%s (stop time known: %s): one alert with the times; billed as stopped from when it was found, also if that fails at first",
    async (state, known) => {
      const vm = await runningVm("nebius", {
        state,
        stopped_at: known ? new Date(stoppedAt) : null,
      });
      instance = "missing";
      expect(await selectedForReconcile(vm)).toBe(true);
      const at = stoppedAt + 2 * HOUR;
      billingFails = true;
      await expect(work(vm, "reconcile", at)).rejects.toThrow();
      billingFails = false;
      // (sent before the billing succeeds: it already has the final times)
      const alerts = (await getComputeVmById(vm.id))!.metadata.pending_alerts;
      expect(alerts).toHaveLength(1);
      expect(alerts[0].subject).toContain(
        "was billed as running while stopped",
      );
      expect(alerts[0].body).toContain(
        `is stopped since ${known ? new Date(stoppedAt).toISOString() : "an unknown time"},`,
      );
      expect(alerts[0].body).toContain(
        `Its running charge ends at ${new Date(at).toISOString()}.`,
      );
      await work(vm, "reconcile", at + HOUR);
      await work(vm, "reconcile", at + 2 * HOUR);
      expect(await ledger(vm)).toEqual(charged(at));
      const row = (await getComputeVmById(vm.id))!;
      expect(row.metadata.pending_alerts).toEqual(alerts);
      expect(row.stopped_at).toEqual(new Date(known ? stoppedAt : at));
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

describe("a deleted VM whose billing was not closed", () => {
  let deletedAt: number;
  beforeEach(async () => {
    deletedAt = stoppedAt + HOUR;
    // (no VMs: the next pass starts from the first one)
    await closeDeletedComputeVmBilling();
  });

  async function remove(vm: ComputeVmRow, at = deletedAt) {
    const row = (await getComputeVmById(vm.id))!;
    if (row.desired_state !== "deleted") {
      await getPool().query(
        "UPDATE compute_vms SET desired_state='deleted', metadata=$2 WHERE id=$1",
        [vm.id, beginDelete(row).metadata],
      );
    }
    steps.length = 0;
    await work(vm, "delete", at);
  }

  /** Deleted, but its billing calls failed; as the worker then leaves it. */
  async function removedUnclosed(
    fields: Partial<ComputeVmRow> = {},
    at = deletedAt,
  ) {
    const vm = await runningVm("gcp", { desired_state: "running", ...fields });
    billingFails = true;
    await expect(remove(vm, at)).rejects.toThrow("home bay unreachable");
    billingFails = false;
    await getPool().query("UPDATE compute_vms SET state='failed' WHERE id=$1", [
      vm.id,
    ]);
    expect(await selectedForReconcile(vm)).toBe(false);
    return vm;
  }

  async function pass(at: number, limit?: number) {
    setTime(at);
    await closeDeletedComputeVmBilling(limit);
  }

  const billed = async (vm: ComputeVmRow) => ({
    ledger: await ledger(vm),
    usage: await usage(vm),
    state: (await getComputeVmById(vm.id))!.billing_state,
    owed: (await getComputeVmById(vm.id))!.metadata.pending_stop_settlement,
  });

  // Every write and purchase call after the deletion is recorded: the delete is
  // lost before it. Then its work comes again a day later; or if the VM is marked
  // deleted, the pass, which is lost too, before each of its own.
  describe.each([
    ["account-prepaid", false],
    ["account-prepaid", true],
    ["account-postpaid", false],
    ["account-postpaid", true],
    ["site-funded", false],
    ["site-funded", true],
  ] as const)("%s (a stop owed: %s)", (funding_mode, stopOwed) => {
    const site = funding_mode === "site-funded";
    const newVm = async () => {
      jest.useRealTimers();
      onStep = undefined;
      instance = "running";
      const vm = await runningVm("gcp", {
        funding_mode,
        desired_state: stopOwed ? "stopped" : "running",
        billing_state: site ? "site-funded-running" : "running",
      });
      if (stopOwed) {
        billingFails = true;
        await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
        billingFails = false;
      }
      return vm;
    };

    it.each([false, true])(
      "lost at any step after the deletion, closed as by an undisturbed delete, once (its first close fails: %s)",
      async (closeFails) => {
        const failFirstClose = () => {
          let done = !closeFails;
          onStep = (name) => {
            if (
              done ||
              !steps.includes(PROVIDER_DELETED) ||
              ![
                "updateComputeVm",
                "closeDedicatedHostPurchaseSessionForAccount",
              ].includes(name)
            )
              return;
            done = true;
            throw new Error("not closed");
          };
        };
        const undisturbed = await newVm();
        failFirstClose();
        await remove(undisturbed);
        const expected = await billed(undisturbed);
        const ends = stopOwed ? stoppedAt : deletedAt;
        expect(expected).toEqual({
          ledger: site ? [] : chargedUntil(ends, deletedAt),
          usage: site
            ? [
                ["running", opened, ends],
                ...(stopOwed ? [["stopped", stoppedAt, deletedAt]] : []),
              ]
            : [],
          state: "closed",
          owed: undefined,
        });
        const total = steps.length;
        // (the one after the deletion's time is written)
        const first = steps.indexOf(PROVIDER_DELETED) + 3;
        expect(steps[first - 2]).toBe("updateComputeVmIf");
        const lost = { "the delete": 0, "the pass": 0 };
        for (let n = first; n <= total; n += 1) {
          let passSteps = 1;
          for (let m = 1; m <= passSteps; m += 1) {
            const vm = await newVm();
            failFirstClose();
            lostBefore = n;
            await expect(remove(vm)).rejects.toThrow(WORKER_LOST);
            onStep = undefined;
            lostBefore = 0;
            const row = (await getComputeVmById(vm.id))!;
            if (!row.deleted_at) {
              lost["the delete"] += 1;
              await work(vm, "reconcile", deletedAt + DAY);
            } else if (row.billing_state !== "closed") {
              lost["the pass"] += 1;
              expect(closeFails).toBe(true);
              steps.length = 0;
              lostBefore = m;
              await pass(deletedAt + HOUR);
              passSteps = Math.max(passSteps, steps.length);
              expect((await billed(vm)).state).not.toBe("closed");
              lostBefore = 0;
              steps.length = 0;
              await pass(deletedAt + 41 * DAY);
              passSteps = Math.max(passSteps, steps.length);
            }
            expect(await billed(vm)).toEqual(expected);
            expect((await getComputeVmById(vm.id))!.deleted_at).toEqual(
              new Date(deletedAt),
            );
            // closed: no later pass does anything
            steps.length = 0;
            await pass(deletedAt + 42 * DAY);
            expect(steps).toEqual([]);
            expect(await billed(vm)).toEqual(expected);
          }
        }
        expect(lost["the delete"]).toBeGreaterThan(3);
        expect(lost["the pass"] > 0).toBe(closeFails);
      },
      120_000,
    );
  });

  it.each(["account-prepaid", "account-postpaid"] as const)(
    "%s: found months later, nothing after the deletion is charged, and no statement had it",
    async (funding_mode) => {
      opened = Date.parse("2026-01-30T00:00:00Z");
      deletedAt = Date.parse("2026-02-02T00:00:00Z");
      setTime(opened);
      const vm = await removedUnclosed({ funding_mode });
      const statements = async (now: string) => {
        setTime(Date.parse(now));
        await createMonthStatements({
          max_statements: 10,
          now: new Date(now),
        });
        const { rows } = await getPool().query(
          "SELECT total_charges FROM statements WHERE account_id=$1 AND interval='month' ORDER BY id",
          [vm.owner_account_id],
        );
        return rows.map((row) => Number(row.total_charges));
      };
      expect(await statements("2026-03-01T01:00:00Z")).toEqual([]);
      expect(await statements("2026-04-01T01:00:00Z")).toEqual([]);
      await pass(Date.parse("2026-04-20T00:00:00Z"));
      const month = Date.parse("2026-02-01T00:00:00Z");
      expect(await ledger(vm)).toEqual(
        funding_mode === "account-prepaid"
          ? chargedUntil(deletedAt, deletedAt)
          : [
              { state: "running", from: opened, to: month, cost: 96 },
              { state: "running", from: month, to: deletedAt, cost: 48 },
              chargedUntil(deletedAt, deletedAt)[1],
            ],
      );
      // (then on the next one, once)
      expect(await statements("2026-05-01T01:00:00Z")).toEqual([144]);
      expect(await statements("2026-06-01T01:00:00Z")).toEqual([144]);
    },
  );

  it("ones that keep failing do not hold up the others, and are still closed at their deletion", async () => {
    const id = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;
    const failing: ComputeVmRow[] = [];
    for (const n of [1, 2, 3])
      failing.push(await removedUnclosed({ id: id(n) }));
    const healthy = await removedUnclosed({ id: id(4) });
    for (const vm of failing) billingFailsFor.add(vm.id);
    const later = deletedAt + DAY;
    await pass(later, 2);
    expect(await ledger(healthy)).toMatchObject([{ to: null }]);
    await pass(later, 2);
    expect(await ledger(healthy)).toEqual(chargedUntil(deletedAt, deletedAt));
    // round again, from the first one
    await pass(later, 2);
    billingFailsFor.clear();
    await pass(later + DAY, 2);
    await pass(later + DAY, 2);
    for (const vm of failing)
      expect(await ledger(vm)).toEqual(chargedUntil(deletedAt, deletedAt));
  });

  it("only deleted VMs with billing to close are touched, and not while their work is unfinished", async () => {
    const course = { billing: { course_funding: { funding_epoch: "e" } } };
    const deleted = { state: "deleted", desired_state: "deleted" };
    const at = { deleted_at: new Date(deletedAt) };
    await runningVm("gcp");
    await runningVm("gcp", { ...deleted, ...at, billing_state: "closed" });
    await runningVm("gcp", {
      ...deleted,
      ...at,
      billing_state: "course-stopped",
      metadata: course,
    });
    expect(await nextDeletedComputeVmWithUnclosedBilling()).toBeUndefined();

    const vm = await removedUnclosed();
    for (const state of ["queued", "in_progress", "failed"]) {
      await getPool().query("DELETE FROM compute_resource_work");
      await getPool().query(
        `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,state)
         VALUES ($1,'vm',$2,'delete',$3,$3), ($4,'vm',$4,'delete','other','queued')`,
        [randomUUID(), vm.id, state, randomUUID()],
      );
      steps.length = 0;
      await pass(deletedAt + HOUR);
      expect(steps.length > 0).toBe(state === "failed");
    }
    expect(await ledger(vm)).toEqual(chargedUntil(deletedAt, deletedAt));
  });

  it.each(["account-prepaid", "site-funded"] as const)(
    "%s: work repeated on a deleted VM keeps its deletion time, where its billing ends",
    async (funding_mode) => {
      const site = funding_mode === "site-funded";
      const vm = await runningVm("gcp", {
        funding_mode,
        desired_state: "running",
        billing_state: site ? "site-funded-running" : "running",
      });
      billingFails = !site;
      if (site) await remove(vm);
      else await expect(remove(vm)).rejects.toThrow();
      billingFails = false;
      await work(vm, "reconcile", deletedAt + DAY);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "deleted",
        deleted_at: new Date(deletedAt),
        billing_state: "closed",
      });
      expect(await ledger(vm)).toEqual(
        site ? [] : chargedUntil(deletedAt, deletedAt),
      );
      expect(await usage(vm)).toEqual(
        site ? [["running", opened, deletedAt]] : [],
      );
    },
  );

  it.each([
    ["account-prepaid", 0],
    ["account-prepaid", 2],
    ["site-funded", 0],
    ["site-funded", 2],
  ] as const)(
    "%s: the run ends when the provider's stop returned, not with a slow delete that fails %s times; the disk is charged as stopped until it is gone",
    async (funding_mode, failures) => {
      const site = funding_mode === "site-funded";
      const vm = await runningVm("gcp", {
        funding_mode,
        state: "ready",
        desired_state: "running",
        billing_state: site ? "site-funded-running" : "running",
      });
      const stopped = deletedAt;
      let last = 0;
      duringDelete = () => {
        last = Date.now() + 10 * MINUTE;
        setTime(last);
        if (deletesSent <= failures) throw new Error("not deleted");
      };
      for (let i = 0; i < failures; i += 1) {
        await expect(
          work(vm, i ? "reconcile" : "delete", stopped + i * HOUR),
        ).rejects.toThrow("not deleted");
        // (meanwhile it is charged as stopped already)
        const row = (await getComputeVmById(vm.id))!;
        expect(row).toMatchObject({
          state: "deleting",
          stopped_at: new Date(stopped),
          billing_state: site ? "site-funded-stopped" : "stopped",
        });
        expect(row.metadata).not.toHaveProperty("pending_stop_settlement");
        expect(await ledger(vm)).toEqual(site ? [] : charged(stopped));
        expect(await instanceStoppedAt(vm)).toBe(stopped);
      }
      await work(vm, "delete", stopped + failures * HOUR);
      expect(last).toBe(stopped + failures * HOUR + 10 * MINUTE);
      expect(await billed(vm)).toEqual({
        ledger: site ? [] : chargedUntil(stopped, last),
        usage: site
          ? [
              ["running", opened, stopped],
              ["stopped", stopped, last],
            ]
          : [],
        state: "closed",
        owed: undefined,
      });
      expect(await instanceStoppedAt(vm)).toBe(stopped);
    },
  );

  it.each([null, "pending", "transitioning"])(
    "an open purchase of a VM whose billing state says %s: the run ends at the stop, the disk at the slow delete",
    async (billing_state) => {
      const vm = await runningVm("gcp", { desired_state: "running" });
      await getPool().query(
        "UPDATE compute_vms SET billing_state=$2 WHERE id=$1",
        [vm.id, billing_state],
      );
      const gone = deletedAt + 2 * DAY;
      duringDelete = () => {
        expect(steps.filter((name) => name.startsWith("reconcileDed"))).toEqual(
          ["reconcileDedicatedHostPurchaseSessionForAccount"],
        );
        setTime(gone);
      };
      await remove(vm);
      expect(await ledger(vm)).toEqual(chargedUntil(deletedAt, gone));
      expect((await billed(vm)).state).toBe("closed");
    },
  );

  // The switch closed nothing: the charge that was open still is. Then the VM's stop
  // can't be charged at first, and its disk is deleted a day after that.
  it.each([
    ["running", "on_demand"],
    ["stopped", "on_demand"],
    ["stopped", "spot"],
  ])(
    "deleted in the middle of a funding switch that found it %s (%s): its run ends once, at its first stop, its disk at the slow delete",
    async (switched_while, pricing) => {
      const vm = await runningVm("gcp", {
        state: "ready",
        desired_state: "running",
        desired_pricing_model: pricing as any,
        effective_pricing_model: pricing as any,
        metadata: { billing: { running_rates: { [pricing]: rate("1") } } },
      });
      const stopped = switched_while === "stopped";
      if (stopped) {
        instance = "stopped";
        if (pricing === "on_demand") {
          await getPool().query(
            "UPDATE compute_vms SET desired_state='stopped', state='stopping' WHERE id=$1",
            [vm.id],
          );
          await work(vm, "stop", stoppedAt);
        } else {
          // (interrupted by the provider, and still without capacity)
          await work(vm, "reconcile", stoppedAt);
        }
      }
      billingFails = true;
      expect(
        await leasedWork(vm, "funding_transition", deletedAt - MINUTE, {
          funding_mode: "account-postpaid",
        }),
      ).not.toBe("done");
      expect(await getComputeVmById(vm.id)).toMatchObject({
        funding_mode: "account-prepaid",
        billing_state: "transitioning",
        metadata: { billing: { switched_while } },
      });
      const gone = deletedAt + DAY;
      duringDelete = () => setTime(gone);
      await expect(remove(vm)).rejects.toThrow("home bay unreachable");
      expect(await ledger(vm)).toHaveLength(stopped ? 2 : 1);
      billingFails = false;
      await work(vm, "delete", gone + HOUR);
      expect(deletesSent).toBe(1);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "deleted",
        billing_state: "closed",
      });
      expect(
        (await ledger(vm)).map(({ state, from, to }) => ({ state, from, to })),
      ).toEqual([
        { state: "running", from: opened, to: stopped ? stoppedAt : deletedAt },
        { state: "stopped", from: stopped ? stoppedAt : deletedAt, to: gone },
      ]);
    },
  );

  it.each([
    ["asked for by a person, with a home volume", true, true],
    ["automatic, without a home volume", false, false],
    ["automatic, with a home volume", false, true],
  ])(
    "an instance in error that can't be stopped, its delete %s: charged as running until it is deleted, not until a stop",
    async (_, requested, volume) => {
      const vm = await runningVm("gcp", {
        state: "ready",
        desired_state: "running",
        ...(requested ? { metadata: { delete_requested: true } } : {}),
      });
      if (volume) {
        await getPool().query(
          "UPDATE compute_vms SET home_volume_id=$2 WHERE id=$1",
          [vm.id, randomUUID()],
        );
      }
      inError = true;
      const gone = deletedAt + 10 * MINUTE;
      if (volume && !requested) {
        // (it waits for the stop: what the VM wrote to its volume could be lost)
        await expect(remove(vm)).rejects.toThrow("in error");
        expect(deletesSent).toBe(0);
        expect(await ledger(vm)).toEqual(
          [charged(deletedAt)[0]].map((x) => ({
            state: x.state,
            from: x.from,
            to: null,
          })),
        );
        return;
      }
      duringDelete = () => {
        setTime(gone);
        if (deletesSent === 1) throw new Error("not deleted");
      };
      await expect(remove(vm)).rejects.toThrow("not deleted");
      expect((await getComputeVmById(vm.id))!).toMatchObject({
        billing_state: "running",
        stopped_at: null,
      });
      await work(vm, "delete", deletedAt + MINUTE);
      expect(await ledger(vm)).toEqual(chargedUntil(gone, gone));
      expect(await billed(vm)).toMatchObject({ state: "closed" });
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "deleted",
        stopped_at: new Date(gone),
        deleted_at: new Date(gone),
      });
    },
  );

  // Its stop is refused, so its run ends when its instance is gone. Its boot disk is
  // deleted after that.
  describe.each([
    "account-prepaid",
    "account-postpaid",
    "site-funded",
  ] as const)(
    "an instance in error that can't be stopped (%s)",
    (funding_mode) => {
      const site = funding_mode === "site-funded";
      const stopped = site ? "site-funded-stopped" : "stopped";
      let gone: number;
      let vm: ComputeVmRow;
      beforeEach(async () => {
        gone = deletedAt + 10 * MINUTE;
        vm = await runningVm("gcp", {
          funding_mode,
          state: "ready",
          desired_state: "running",
          billing_state: site ? "site-funded-running" : "running",
          metadata: { unconfirmed_stop: { since: new Date(stoppedAt) } },
        });
        inError = true;
        duringDelete = () => {
          if (deletesSent === 1) setTime(gone);
        };
      });
      const expectCharged = async (diskGone: number) => {
        expect(await ledger(vm)).toEqual(
          site ? [] : chargedUntil(gone, diskGone),
        );
        expect(await instanceStoppedAt(vm)).toBe(gone);
        expect(await getComputeVmById(vm.id)).toMatchObject({
          state: "deleted",
          billing_state: "closed",
          stopped_at: new Date(gone),
          deleted_at: new Date(diskGone),
        });
      };

      it("whose disk takes long to delete: its run has ended before that", async () => {
        duringDiskDelete = async () => {
          setTime(gone + DAY);
          expect(await getComputeVmById(vm.id)).toMatchObject({
            billing_state: stopped,
            stopped_at: new Date(gone),
          });
          expect(await instanceStoppedAt(vm)).toBe(gone);
        };
        await remove(vm);
        await expectCharged(gone + DAY);
      });

      it.each([false, true])(
        "whose disk isn't deleted before the third try, days later (the billing fails at first: %s)",
        async (fails) => {
          billingFails = fails && !site;
          duringDiskDelete = async () => {
            if (deletesSent === 3) return;
            throw new Error("the disk is busy");
          };
          await expect(remove(vm)).rejects.toThrow("the disk is busy");
          const row = (await getComputeVmById(vm.id))!;
          expect(row.metadata.provider_deleted_at).toBeUndefined();
          expect(row.metadata.unconfirmed_stop).toBeUndefined();
          if (billingFails) {
            expect(row.metadata.pending_stop_settlement).toMatchObject({
              at: new Date(gone).toISOString(),
            });
          } else {
            expect(row).toMatchObject({
              billing_state: stopped,
              stopped_at: new Date(gone),
            });
          }
          billingFails = false;
          await expect(work(vm, "delete", gone + DAY)).rejects.toThrow(
            "the disk is busy",
          );
          inError = false; // (a stop of what is gone returns)
          await work(vm, "delete", gone + 3 * DAY);
          await expectCharged(gone + 3 * DAY);
        },
      );
    },
  );

  it("one without boot storage: only its run is charged", async () => {
    const vm = await runningVm("gcp", {
      desired_state: "running",
      metadata: { provider_generation_provisioning: true },
    });
    await getPool().query(
      "UPDATE compute_vms SET billing_state='pending' WHERE id=$1",
      [vm.id],
    );
    duringDelete = () => setTime(deletedAt + DAY);
    await remove(vm);
    expect(await ledger(vm)).toEqual([charged(deletedAt)[0]]);
  });

  it("one whose billing is closed: its delete begins no charge", async () => {
    const vm = await runningVm("gcp", {
      desired_state: "running",
      billing_state: "closed",
    });
    duringDelete = () => setTime(deletedAt + DAY);
    await remove(vm);
    expect(await billed(vm)).toMatchObject({ ledger: [], state: "closed" });
  });

  it("a VM that never got ready is charged nothing, also if it has a disk", async () => {
    const vm = await runningVm("gcp", {
      desired_state: "running",
      state: "provisioning",
      ready_at: null,
      billing_state: "pending",
      billing_updated_at: null,
      metadata: { boot_storage_generation: 1 },
    } as any);
    duringDelete = () => setTime(deletedAt + DAY);
    await remove(vm);
    expect(await billed(vm)).toMatchObject({ ledger: [], state: "closed" });
  });

  it.each([
    ["account-prepaid", false],
    ["account-prepaid", true],
    ["account-postpaid", false],
    ["site-funded", false],
  ] as const)(
    "%s: deleted at the provider, but its cleanup fails for days: nothing is charged after the deletion (its billing fails too: %s)",
    async (funding_mode, closeFails) => {
      const site = funding_mode === "site-funded";
      const vm = await runningVm("gcp", {
        funding_mode,
        state: "ready",
        desired_state: "running",
        billing_state: site ? "site-funded-running" : "running",
      });
      const gone = deletedAt + 10 * MINUTE;
      duringDelete = () => {
        setTime(gone);
        billingFails = closeFails;
      };
      onStep = (name) => {
        if (name === "release address") throw new Error("no address service");
      };
      const expected = {
        ledger: site ? [] : chargedUntil(deletedAt, gone),
        usage: site
          ? [
              ["running", opened, deletedAt],
              ["stopped", deletedAt, gone],
            ]
          : [],
        state: "closed",
        owed: undefined,
      };
      await expect(remove(vm)).rejects.toThrow("no address service");
      // (from now on the provider can't be asked anything: no try needs that)
      duringDelete = () => {
        throw new Error("the provider can't be reached");
      };
      inspected = "throws";
      stopFails = "the provider can't be reached";
      billingFails = false;
      const row = (await getComputeVmById(vm.id))!;
      expect(row).toMatchObject({ state: "deleting", deleted_at: null });
      expect(publicComputeVmMetadata(row.metadata)).not.toHaveProperty(
        "provider_deleted_at",
      );
      if (closeFails) {
        expect(await ledger(vm)).toEqual(charged(deletedAt));
      } else {
        expect(await billed(vm)).toEqual(expected);
      }
      for (const days of [1, 2]) {
        await expect(
          work(vm, "reconcile", deletedAt + days * DAY),
        ).rejects.toThrow("no address service");
        expect(await billed(vm)).toEqual(expected);
      }
      onStep = undefined;
      await work(vm, "reconcile", deletedAt + 3 * DAY);
      expect(await billed(vm)).toEqual(expected);
      expect(await getComputeVmById(vm.id)).toMatchObject({
        state: "deleted",
        deleted_at: new Date(gone),
        stopped_at: new Date(deletedAt),
      });
      expect(await instanceStoppedAt(vm)).toBe(deletedAt);
      expect([stopsSent, deletesSent]).toEqual([1, 1]);
    },
  );

  it.each([
    ["account-prepaid", "gcp"],
    ["account-prepaid", "nebius"],
    ["site-funded", "gcp"],
  ] as const)(
    "%s, %s: the worker is lost right after the deletion time is stored: the next try closes the billing then, also if the provider and everything else fail",
    async (funding_mode, provider) => {
      const site = funding_mode === "site-funded";
      const vm = await runningVm(provider, {
        funding_mode,
        state: "ready",
        desired_state: "running",
        billing_state: site ? "site-funded-running" : "running",
      });
      const gone = deletedAt + 10 * MINUTE;
      duringDelete = () => {
        setTime(gone);
        // (the delete's own step, the write of the time, then the renewal)
        lostBefore = steps.length + 3;
      };
      await expect(remove(vm)).rejects.toThrow(WORKER_LOST);
      expect(lostAt).toBe("renewCurrentComputeWorkLease");
      expect((await getComputeVmById(vm.id))!).toMatchObject({
        deleted_at: null,
        metadata: { provider_deleted_at: new Date(gone).toISOString() },
      });
      if (!site) expect(await ledger(vm)).toEqual(charged(deletedAt));
      lostBefore = 0;
      duringDelete = () => {
        throw new Error("the provider can't be reached");
      };
      onStep = (name) => {
        if (name === "release address") throw new Error("no address service");
      };
      await expect(work(vm, "reconcile", gone + DAY)).rejects.toThrow(
        "no address service",
      );
      expect(await billed(vm)).toEqual({
        ledger: site ? [] : chargedUntil(deletedAt, gone),
        usage: site
          ? [
              ["running", opened, deletedAt],
              ["stopped", deletedAt, gone],
            ]
          : [],
        state: "closed",
        owed: undefined,
      });
      expect([stopsSent, deletesSent]).toEqual([1, 1]);
    },
  );

  it.each(["account-prepaid", "site-funded"] as const)(
    "%s: egress metered past the deletion before that was stored is finalized all the same",
    async (funding_mode) => {
      const vm = await runningVm("gcp", {
        funding_mode,
        state: "ready",
        desired_state: "running",
        created_at: new Date(opened),
        ...(funding_mode === "site-funded"
          ? { billing_state: "site-funded-running" }
          : {}),
      });
      beforeLockedWrite = async () => {
        if (!deletesSent) return false;
        setTime(deletedAt + 10 * MINUTE);
        await meterComputeVmPublicEgress();
        return true;
      };
      await remove(vm);
      const egress = async () =>
        (await getComputeVmById(vm.id))!.metadata.billing.egress;
      const through = new Date(deletedAt + 5 * MINUTE).toISOString();
      expect(await egress()).toMatchObject({
        metered_through_at: through,
        finalized: false,
      });
      for (const at of [HOUR, 2 * HOUR]) {
        setTime(deletedAt + at);
        await meterComputeVmPublicEgress();
        expect(await egress()).toMatchObject({
          metered_through_at: through,
          finalized: true,
          error: null,
        });
      }
    },
  );

  it("deleted at the provider: its billing is closed before its projects are told, and before a pending create is looked up", async () => {
    const vm = await runningVm("gcp", { state: "ready" });
    const gone = deletedAt + 10 * MINUTE;
    duringDelete = () => {
      setTime(gone);
      billingFails = true;
    };
    onStep = (name) => {
      if (name === "release address") throw new Error("no address service");
    };
    await expect(remove(vm)).rejects.toThrow("no address service");
    billingFails = false;
    await getPool().query(
      `UPDATE compute_vms SET metadata = metadata || $2 WHERE id=$1`,
      [
        vm.id,
        {
          provider_create: {
            state: "pending",
            generation: vm.instance_generation,
            name: "a-name",
            requested_at: new Date(opened).toISOString(),
          },
        },
      ],
    );
    steps.length = 0;
    await expect(work(vm, "reconcile", gone + DAY)).rejects.toThrow(
      "no address service",
    );
    expect(steps.slice(0, 2)).toEqual([
      "updateComputeVmIf",
      "closeDedicatedHostPurchaseSessionForAccount",
    ]);
    expect((await billed(vm)).ledger).toEqual(chargedUntil(deletedAt, gone));
  });

  describe("a delete that the provider refuses", () => {
    const row = async (vm: ComputeVmRow) => (await getComputeVmById(vm.id))!;
    const ready = { state: "ready", desired_state: "running" } as const;
    const REFUSED = "the disk is locked";
    const refuse = (vm: ComputeVmRow, at?: number) =>
      expect(remove(vm, at)).rejects.toThrow(REFUSED);
    const seen = async (vm: ComputeVmRow) =>
      await getVm({ account_id: vm.owner_account_id, id_or_name: vm.id });
    const start = async (vm: ComputeVmRow) =>
      await startVm({
        account_id: vm.owner_account_id,
        id_or_name: vm.id,
        idempotency_key: randomUUID(),
      });
    const CAN_START = "To keep the VM, its owner can start it.";
    const CANT_UNDO = "this VM is being deleted, which can't be undone now";
    // (as the worker does it: the oldest work first)
    const queued = async (vm: ComputeVmRow) =>
      (
        await getPool().query(
          "SELECT action FROM compute_resource_work WHERE resource_id=$1 AND state='queued' ORDER BY queue_order",
          [vm.id],
        )
      ).rows.map(({ action }) => action);
    beforeEach(() => {
      deleteRefused = true;
      duringDelete = () => {
        throw new Error(REFUSED);
      };
    });

    it.each(["gcp", "nebius"] as const)(
      "%s: its owner starts the VM instead, which ends the delete; a later delete begins anew",
      async (provider) => {
        const vm = await runningVm(provider, ready);
        await deleteVm({
          account_id: vm.owner_account_id,
          id_or_name: vm.id,
          idempotency_key: randomUUID(),
        });
        // (not before it was refused)
        await expect(start(vm)).rejects.toThrow(CANT_UNDO);
        await refuse(vm);
        expect(await seen(vm)).toMatchObject({
          delete_failed: true,
          delete_cancelable: true,
          error: expect.stringContaining(CAN_START),
        });
        const started = await start(vm);
        expect(started).toMatchObject({
          desired_state: "running",
          state: "starting",
          error: null,
        });
        for (const field of ["delete_failed", "delete_cancelable"]) {
          expect(started).not.toHaveProperty(field);
        }
        const { metadata } = await row(vm);
        for (const key of [
          "unconfirmed_delete",
          "delete_requested",
          "delete_unsent",
        ]) {
          expect(metadata).not.toHaveProperty(key);
        }
        // (the delete's work, which was queued first, comes before the start's)
        expect(await queued(vm)).toEqual(["delete", "reconcile"]);
        const sent = [stopsSent, deletesSent];
        const later = deletedAt + HOUR;
        setTime(later);
        await handleComputeWork({
          id: randomUUID(),
          resource_kind: "vm",
          resource_id: vm.id,
          action: "delete",
          idempotency_key: "left over",
        } as any);
        expect([stopsSent, deletesSent]).toEqual(sent);
        expect(await row(vm)).toMatchObject({ desired_state: "running" });
        for (const action of ["reconcile", "start", "reconcile"]) {
          await work(vm, action, later);
        }
        expect(await row(vm)).toMatchObject({
          state: "ready",
          desired_state: "running",
          billing_state: "running",
        });
        expect(instance).toBe("running");
        // stopped in between, and charged for that
        expect(await ledger(vm)).toEqual([
          expect.objectContaining({ state: "running", to: deletedAt }),
          { state: "stopped", from: deletedAt, to: later },
          { state: "running", from: later, to: null },
        ]);

        await refuse(vm, later + DAY);
        expect((await row(vm)).metadata.unconfirmed_delete.since).toBe(
          new Date(later + DAY).toISOString(),
        );
      },
    );

    it("the stop is refused too: the VM runs, and a start ends the delete", async () => {
      const vm = await runningVm("gcp", ready);
      stopFails = "no answer";
      await expect(remove(vm)).rejects.toThrow("no answer");
      await start(vm);
      await work(vm, "reconcile", deletedAt + MINUTE);
      expect(await row(vm)).toMatchObject({
        state: "ready",
        desired_state: "running",
      });
      expect(runsSent).toBe(0);
      expect(await ledger(vm)).toEqual([
        { state: "running", from: opened, to: null },
      ]);
    });

    it("no start once the provider may have taken a delete, whatever later ones are answered", async () => {
      const vm = await runningVm("gcp", ready);
      deleteRefused = false;
      await refuse(vm);
      const uncertain = async () => {
        const { delete_failed, delete_cancelable, error, metadata } =
          await seen(vm);
        expect(delete_failed).toBe(true);
        expect(delete_cancelable).toBeUndefined();
        expect(error).not.toContain(CAN_START);
        expect(metadata).not.toHaveProperty("delete_unsent");
        await expect(start(vm)).rejects.toThrow(CANT_UNDO);
        expect((await row(vm)).desired_state).toBe("deleted");
      };
      await uncertain();
      // (also if the next try gets only as far as the stop)
      stopFails = REFUSED;
      await refuse(vm, deletedAt + MINUTE);
      await uncertain();
      stopFails = undefined;
      // (nor after a clear refusal: the first one can still be carried out)
      deleteRefused = true;
      for (const minutes of [2, 3]) {
        await refuse(vm, deletedAt + minutes * MINUTE);
        await uncertain();
      }
      // asked for again by its owner: it began long ago
      await deleteVm({
        account_id: vm.owner_account_id,
        id_or_name: vm.id,
        idempotency_key: randomUUID(),
      });
      await refuse(vm, deletedAt + 4 * MINUTE);
      await uncertain();
    });

    it("refused again and again, and its stop too: a start is possible each time", async () => {
      const vm = await runningVm("gcp", ready);
      for (const [minutes, stopRefused] of [
        [0, false],
        [1, true],
        [2, false],
      ] as const) {
        stopFails = stopRefused ? REFUSED : undefined;
        await refuse(vm, deletedAt + minutes * MINUTE);
        expect(await seen(vm)).toMatchObject({ delete_cancelable: true });
      }
      await start(vm);
    });

    describe("begun or tried by an earlier version, which doesn't say what it sent: no start", () => {
      const cant = async (vm: ComputeVmRow) => {
        expect((await seen(vm)).delete_cancelable).toBeUndefined();
        await expect(start(vm)).rejects.toThrow(CANT_UNDO);
      };
      const old = { since: new Date(1).toISOString(), error: "x" };
      const write = async (vm: ComputeVmRow, metadata: object) =>
        await getPool().query(
          "UPDATE compute_vms SET metadata=metadata||$2::jsonb WHERE id=$1",
          [vm.id, JSON.stringify(metadata)],
        );

      it.each([
        ["with its note", { unconfirmed_delete: old }],
        ["without a note", {}],
      ])("begun, %s", async (_, metadata) => {
        const vm = await runningVm("gcp", {
          state: "deleting",
          desired_state: "deleted",
        });
        await write(vm, metadata);
        await cant(vm);
        for (const minutes of [1, 2]) {
          await refuse(vm, deletedAt + minutes * MINUTE);
          await cant(vm);
        }
      });

      it.each([
        ["the provider refuses", undefined],
        ["its stop fails", REFUSED],
      ])("tried in between; and at the next try %s", async (_, fails) => {
        const vm = await runningVm("gcp", ready);
        await refuse(vm);
        await write(vm, { unconfirmed_delete: old });
        await cant(vm);
        stopFails = fails;
        await refuse(vm, deletedAt + MINUTE);
        await cant(vm);
      });
    });

    it("no start while the provider is asked, nor if the worker is lost then", async () => {
      const vm = await runningVm("gcp", ready);
      await refuse(vm);
      let during: unknown;
      duringDelete = async () => {
        during = await start(vm).catch((err) => err.message);
        throw new ComputeWorkLeaseLostError();
      };
      await expect(remove(vm, deletedAt + MINUTE)).rejects.toThrow();
      expect(during).toBe(CANT_UNDO);
      expect((await seen(vm)).delete_cancelable).toBeUndefined();
      await expect(start(vm)).rejects.toThrow(CANT_UNDO);
    });

    it.each([
      ["works", undefined],
      ["fails", "no answer"],
    ])(
      "started while the delete stops it, and that stop %s: it isn't deleted",
      async (_, fails) => {
        const vm = await runningVm("gcp", ready);
        await refuse(vm);
        const sent = deletesSent;
        if (fails) {
          // (between the failed stop and the note of that)
          instance = "running";
          stopFails = fails;
          onStep = (name) => {
            if (name === "updateComputeVmIf" && stopsSent === 2) {
              onStep = undefined;
              beforeLockedWrite = async () => {
                await start(vm);
                return true;
              };
            }
          };
        } else {
          afterProviderStop = async () => await start(vm);
        }
        await remove(vm, deletedAt + MINUTE);
        expect(deletesSent).toBe(sent);
        const { desired_state, metadata } = await row(vm);
        expect(desired_state).toBe("running");
        expect(metadata).not.toHaveProperty("unconfirmed_delete");
        expect(metadata).not.toHaveProperty("delete_unsent");
      },
    );

    it.each([
      ["an expired VM", { expires_at: new Date(1) }, /lease has expired/],
      [
        "a course's VM",
        { metadata: { billing: { course_funding: { source: {} } } } },
        /./,
      ],
      [
        "a VM that the provider has deleted, by an earlier version,",
        { metadata: { provider_deleted_at: new Date(1).toISOString() } },
        CANT_UNDO,
      ],
    ] as const)("%s can't be started instead", async (_, fields, why) => {
      const vm = await runningVm("gcp", ready);
      await refuse(vm);
      const { metadata } = await row(vm);
      await getPool().query(
        "UPDATE compute_vms SET expires_at=$2, metadata=$3 WHERE id=$1",
        [
          vm.id,
          (fields as any).expires_at ?? null,
          {
            ...metadata,
            ...(fields as any).metadata,
            billing: {
              ...metadata.billing,
              ...(fields as any).metadata?.billing,
            },
          },
        ],
      );
      expect((await seen(vm)).delete_cancelable).toBeUndefined();
      await expect(start(vm)).rejects.toThrow(why);
      expect((await row(vm)).desired_state).toBe("deleted");
    });

    it("an agent can't start it, and nobody can stop it", async () => {
      const vm = await runningVm("gcp", ready);
      await refuse(vm);
      for (const [actor_kind, desired_state] of [
        ["agent", "running"],
        ["human", "stopped"],
      ] as const) {
        await expect(
          requestScheduledVmState({
            vm: await row(vm),
            desired_state,
            stop_after_minutes: 60,
            actor_kind,
            idempotency_key: randomUUID(),
          }),
        ).rejects.toThrow(CANT_UNDO);
      }
    });

    it("tried again less and less often, but at once if a person asks", async () => {
      const vm = await runningVm("gcp", ready);
      const wait = async (at: number) => {
        await refuse(vm, at);
        const { retry_at } = (await row(vm)).metadata.unconfirmed_delete;
        return Date.parse(retry_at) - at;
      };
      expect(await wait(deletedAt)).toBe(0);
      expect(await wait(deletedAt + 10 * MINUTE)).toBe(MINUTE);
      expect(await wait(deletedAt + HOUR)).toBe(6 * MINUTE);
      expect(await wait(deletedAt + 2 * HOUR)).toBe(10 * MINUTE);
      await setNextTry(vm, "due");
      expect(await selectedForReconcile(vm)).toBe(true);
      await setNextTry(vm, "later");
      expect(await selectedForReconcile(vm)).toBe(false);
      await getPool().query(
        "UPDATE compute_vms SET expires_at=NOW() - interval '1 day' WHERE id=$1",
        [vm.id],
      );
      expect(await enqueueExpiredComputeVms()).toBe(0);
      expect(await queued(vm)).toEqual([]);
      await deleteVm({
        account_id: vm.owner_account_id,
        id_or_name: vm.id,
        idempotency_key: randomUUID(),
      });
      expect(await queued(vm)).toEqual(["delete"]);
    });

    it("admins are told once, after an hour, with what the provider's support needs; and again of a later delete", async () => {
      const vm = await runningVm("gcp", {
        ...ready,
        metadata: { provider_instance_name: "cocalc-box" },
      });
      const alerts = async () => (await row(vm)).metadata.pending_alerts ?? [];
      await refuse(vm);
      await refuse(vm, deletedAt + HOUR - 1);
      expect(await alerts()).toEqual([]);
      for (const hours of [1, 2, 30])
        await refuse(vm, deletedAt + hours * HOUR);
      const [alert, ...others] = await alerts();
      expect(others).toEqual([]);
      expect(alert.subject).toContain("not deleted by its provider");
      for (const text of [
        vm.id,
        vm.owner_account_id,
        "gcp",
        "us-west1-a",
        "stop-instance",
        "'cocalc-box'",
        `since ${new Date(deletedAt).toISOString()}`,
        REFUSED,
        'It is billed as "stopped" until it is deleted',
      ]) {
        expect(alert.body).toContain(text);
      }
      await deliverQueuedComputeAlerts();
      expect(sentAlerts).toHaveLength(1);
      await refuse(vm, deletedAt + 31 * HOUR);
      expect(await alerts()).toEqual([]);

      await start(vm);
      const again = deletedAt + 40 * HOUR;
      await refuse(vm, again);
      expect(await alerts()).toEqual([]);
      await refuse(vm, again + HOUR);
      expect(await alerts()).toHaveLength(1);
    });
  });

  describe("what the owner reads while the provider doesn't delete the VM", () => {
    const seen = async (vm: ComputeVmRow) => {
      const { delete_failed, delete_needs_support, error, metadata } =
        await getVm({
          account_id: vm.owner_account_id,
          id_or_name: vm.id,
        });
      expect(metadata).not.toHaveProperty("unconfirmed_delete");
      // (the button and the text go together)
      expect(!!delete_needs_support).toBe(
        /please make a support request/.test(error ?? ""),
      );
      return { delete_failed, error };
    };
    const asks =
      " If it is your VM, please make a support request, so that a person can look into it";
    const ready = { state: "ready", desired_state: "running" } as const;
    const refuse = (vm: ComputeVmRow, at?: number) =>
      expect(remove(vm, at)).rejects.toThrow("the disk is locked");
    beforeEach(() => {
      duringDelete = () => {
        throw new Error("the disk is locked");
      };
    });

    it("asked to make a support request only 15 minutes after the first refusal, whatever was tried since; a start ends that", async () => {
      const vm = await runningVm("gcp", ready);
      const text =
        "The cloud provider has not deleted this VM yet. CoCalc keeps trying. Its owner is charged for its disk until it is gone.";
      const due = `${text}${asks} and refund it.`;
      for (const [minutes, error] of [
        [0, text],
        [14, text],
        [15, due],
        [16, due],
        [24 * 60, due],
      ] as const) {
        await refuse(vm, deletedAt + minutes * MINUTE);
        expect((await seen(vm)).error).toBe(error);
      }
      setTime(deletedAt + 15 * MINUTE - 1);
      expect((await seen(vm)).error).toBe(text);
      // a start, then a delete again
      await getPool().query(
        `UPDATE compute_vms SET desired_state='running', metadata=${STARTED_VM_METADATA_SQL} WHERE id=$1`,
        [vm.id],
      );
      expect((await seen(vm)).delete_failed).toBeUndefined();
      const again = deletedAt + 2 * DAY;
      await refuse(vm, again);
      expect((await seen(vm)).error).toBe(text);
      await refuse(vm, again + 15 * MINUTE);
      expect((await seen(vm)).error).toBe(due);
    });

    it("that it isn't deleted, that its disk is charged, and to ask support for a refund; not once it is deleted", async () => {
      const vm = await runningVm("gcp", ready);
      await refuse(vm);
      setTime(deletedAt + HOUR);
      const told = {
        delete_failed: true,
        error:
          "The cloud provider has not deleted this VM yet. CoCalc keeps trying. Its owner is charged for its disk until it is gone. If it is your VM, please make a support request, so that a person can look into it and refund it.",
      };
      expect(await seen(vm)).toEqual(told);
      const { since } = (await getComputeVmById(vm.id))!.metadata
        .unconfirmed_delete;
      // (also while the next try is going on)
      duringDelete = () => {
        throw new Error("the disk is still locked");
      };
      let during: unknown;
      afterProviderStop = async () => (during = await seen(vm));
      await expect(remove(vm, deletedAt + DAY)).rejects.toThrow("still locked");
      expect(during).toEqual(told);
      expect(await seen(vm)).toEqual(told);
      // (what the provider said is kept for admins only)
      expect(
        (await getComputeVmById(vm.id))!.metadata.unconfirmed_delete,
      ).toEqual({
        since,
        error: "the disk is still locked",
        retry_at: expect.any(String),
      });
      // deleted, but its cleanup fails
      duringDelete = undefined;
      onStep = (name) => {
        if (name === "release address") throw new Error("no address service");
      };
      await expect(remove(vm, deletedAt + 2 * DAY)).rejects.toThrow();
      expect((await seen(vm)).delete_failed).toBeUndefined();
    });

    it("its stop is refused too: that it is charged as running", async () => {
      const vm = await runningVm("gcp", ready);
      stopFails = "no answer";
      await expect(remove(vm)).rejects.toThrow("no answer");
      setTime(deletedAt + HOUR);
      const { delete_failed, error } = await seen(vm);
      expect(delete_failed).toBe(true);
      expect(error).toBe(
        "The cloud provider has not deleted this VM yet. CoCalc keeps trying. Its owner is charged for it as running until it stops, and from then on only for its disk, until it is gone. The balance can take some time to show the stop. To keep the VM, its owner can start it. If it is your VM, please make a support request, so that a person can look into it and refund it.",
      );
    });

    it.each([
      ["site-funded", { funding_mode: "site-funded" }],
      ["never ready", { ready_at: null, billing_state: "pending" }],
    ] as const)("%s: nothing about charges or a refund", async (_, fields) => {
      const vm = await runningVm("gcp", { ...ready, ...fields } as any);
      await refuse(vm);
      setTime(deletedAt + HOUR);
      expect(await seen(vm)).toEqual({
        delete_failed: true,
        error:
          "The cloud provider has not deleted this VM yet. CoCalc keeps trying. If it is your VM, please make a support request, so that a person can look into it.",
      });
    });

    it("the stop returned, but its billing can't be settled: the text says that the balance is behind", async () => {
      const vm = await runningVm("gcp", ready);
      billingFails = true;
      await refuse(vm);
      expect((await getComputeVmById(vm.id))!.billing_state).toBe("running");
      expect((await seen(vm)).error).toContain(
        "Its owner is charged for it as running until it stops, and from then on only for its disk, until it is gone. The balance can take some time to show the stop.",
      );
    });

    it("one without a disk of its own: only its run is charged", async () => {
      const vm = await runningVm("gcp", {
        ...ready,
        metadata: { provider_generation_provisioning: true },
      });
      stopFails = "no answer";
      await expect(remove(vm)).rejects.toThrow("no answer");
      const { error } = await seen(vm);
      expect(error).toContain("charged for it as running until it stops. The");
      expect(error).not.toContain("disk");
    });

    it.each([
      ["the owner's VM", {}, true],
      ["a site-funded one", { funding_mode: "site-funded" }, false],
    ] as const)(
      "an automatic delete that waits for the stop, of %s: a charge is named only if its owner pays",
      async (_, fields, pays) => {
        const vm = await runningVm("gcp", { ...ready, ...fields } as any);
        await getPool().query(
          "UPDATE compute_vms SET home_volume_id=$2, expires_at=$3 WHERE id=$1",
          [vm.id, randomUUID(), new Date(deletedAt - DAY)],
        );
        stopFails = "a secret address";
        await expect(work(vm, "reconcile", deletedAt)).rejects.toThrow();
        setTime(deletedAt + 15 * MINUTE);
        const { delete_waits_for_stop, delete_needs_support, error } =
          await getVm({
            account_id: vm.owner_account_id,
            id_or_name: vm.id,
          });
        expect(delete_waits_for_stop).toBe(true);
        expect(delete_needs_support).toBe(true);
        expect(/charged|refund|balance/.test(error!)).toBe(pays);
        expect(error).toContain("please make a support request");
        expect(error).not.toContain("secret");
      },
    );
  });

  it("a stop that was owed already is settled although the delete's own stop fails", async () => {
    const vm = await runningVm("gcp");
    billingFails = true;
    await expect(work(vm, "stop", stoppedAt)).rejects.toThrow();
    billingFails = false;
    stopFails = "no answer";
    await expect(remove(vm)).rejects.toThrow("no answer");
    expect(await ledger(vm)).toEqual(charged(stoppedAt));
  });

  it("the stop can't be settled: the VM is deleted all the same, and nothing is lost", async () => {
    const vm = await runningVm("gcp", {
      state: "ready",
      desired_state: "running",
    });
    billingFails = true;
    duringDelete = () => {
      expect(steps).toContain(
        "reconcileDedicatedHostPurchaseSessionForAccount",
      );
      billingFails = false;
      setTime(deletedAt + DAY);
    };
    await remove(vm);
    expect(await ledger(vm)).toEqual(chargedUntil(deletedAt, deletedAt + DAY));
  });

  it("a stop owed whose instance record was never written, of a VM marked stopped: it stopped then, not at the delete", async () => {
    const vm = await runningVm("gcp", {
      state: "stopped",
      stopped_at: new Date(stoppedAt),
      metadata: {
        pending_stop_settlement: {
          at: new Date(stoppedAt).toISOString(),
          instance_generation: 1,
        },
      },
    });
    // (nothing can be settled until the last step)
    onStep = (name) => {
      if (name === "updateComputeInstance" && !steps.includes(PROVIDER_DELETED))
        throw new Error("not written");
      if (name.startsWith("closeDed")) throw new Error("not closed");
    };
    duringDelete = () => setTime(deletedAt + HOUR);
    beforeInstanceUpdate = async () => {
      if ((await getComputeVmById(vm.id))!.deleted_at) return;
      throw new Error("not written");
    };
    await expect(remove(vm)).rejects.toThrow("not closed");
    onStep = undefined;
    expect(await instanceStoppedAt(vm)).toBe(stoppedAt);
    await pass(deletedAt + DAY);
    expect(await ledger(vm)).toEqual(chargedUntil(stoppedAt, deletedAt + HOUR));
  });

  it("a stop owed that can never be billed (no price): closed at the stop", async () => {
    const vm = await runningVm("gcp", {
      metadata: { billing: { stopped_rate: null } },
    });
    await expect(work(vm, "stop", stoppedAt)).rejects.toThrow(
      "no stopped pricing snapshot",
    );
    // (closed before the cleanup, which fails)
    onStep = (name) => {
      if (name === "release address") throw new Error("no address service");
    };
    await expect(remove(vm)).rejects.toThrow("no address service");
    expect(await ledger(vm)).toEqual([charged(stoppedAt)[0]]);
    onStep = undefined;
    await work(vm, "reconcile", deletedAt + DAY);
    expect(await ledger(vm)).toEqual([charged(stoppedAt)[0]]);
    expect((await billed(vm)).state).toBe("closed");
  });

  it("a charge that began only after the deletion ends too", async () => {
    const vm = await removedUnclosed();
    await getPool().query(
      "UPDATE purchases SET period_start=$2 WHERE account_id=$1",
      [vm.owner_account_id, new Date(deletedAt + MINUTE)],
    );
    await pass(deletedAt + HOUR);
    // (zero-length: a purchase never ends before it starts)
    const from = deletedAt + MINUTE;
    expect(await ledger(vm)).toMatchObject([{ cost: 0, from, to: from }]);
  });

  it("one that can't be closed for a day is alerted, once", async () => {
    const vm = await removedUnclosed();
    billingFails = true;
    const alerts = async () => alertsOf((await getComputeVmById(vm.id))!);
    await pass(deletedAt + DAY - 1);
    expect(await alerts()).toEqual([]);
    await pass(deletedAt + DAY);
    await pass(deletedAt + 2 * DAY);
    expect(await alerts()).toEqual([
      expect.stringContaining("its billing can't be closed"),
    ]);
  });

  it("the pass has its partial index", async () => {
    const { rows } = await getPool().query(
      "SELECT indexdef FROM pg_indexes WHERE tablename='compute_vms' AND indexname='compute_vms_deleted_unclosed_billing'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toContain("deleted_at IS NOT NULL");
  });
});

describe("course-funded", () => {
  // dispatched, running since `opened` (90 s before its stop), last observed
  // running a minute in; $6 an hour
  async function courseVm(provider: Provider, age = 120_000) {
    opened = Date.now() - age;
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
      created_at: new Date(opened),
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

  it("in error, deleted without a stop: charged until its instance was gone, however often its disk's delete fails", async () => {
    const { vm, charge } = await courseVm("nebius");
    await getPool().query(
      `UPDATE compute_vms SET state='ready', desired_state='deleted',
         metadata=metadata || '{"delete_requested":true}' WHERE id=$1`,
      [vm.id],
    );
    inError = true;
    duringDelete = () => {
      if (deletesSent === 1) setTime(stoppedAt);
    };
    duringDiskDelete = () => {
      if (deletesSent < 3) throw new Error("the disk is busy");
    };
    for (const later of [-1000, 6000]) {
      await expect(work(vm, "delete", stoppedAt + later)).rejects.toThrow(
        "the disk is busy",
      );
      expect(await instanceStoppedAt(vm)).toBe(stoppedAt);
      expect(await charge()).toBe(0.15);
    }
    await work(vm, "delete", stoppedAt + 12_000);
    expect(await instanceStoppedAt(vm)).toBe(stoppedAt);
    expect(await charge()).toBe(0.15);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      state: "deleted",
      stopped_at: new Date(stoppedAt),
      deleted_at: new Date(stoppedAt + 12_000),
    });
  });

  // The answer "running" can arrive after the provider's own stop time, and is
  // metered. The run then ends where it was metered to: a settlement that was
  // refused as older would leave the course's hold open for good.
  it.each([
    ["after the last answer that it runs", 90_000, 0.15],
    ["while that answer was on its way", 59_800, 0.1],
  ])(
    "a stop found later, from %s: the course pays for it, then the storage until the hold ends",
    async (_when, ranMs, expected) => {
      setTime(Date.now());
      const { vm, charge } = await courseVm("gcp");
      const reservation = async () =>
        (
          await getPool().query(
            `SELECT state, pricing_snapshot#>>'{meter,running_until}' AS ran_until
               FROM compute_funding_reservations WHERE resource_id=$1`,
            [vm.id],
          )
        ).rows[0];
      expect(await charge()).toBe(0.1);
      instance = "stopped";
      lastStopAt = new Date(opened + ranMs).toISOString();
      await work(vm, "reconcile", stoppedAt + 12_000);
      expect(await instanceStoppedAt(vm)).toBe(opened + ranMs);
      const ranUntil = new Date(opened + Math.max(ranMs, MINUTE)).toISOString();
      for (let i = 0; i < 2; i += 1) {
        expect(await charge()).toBe(expected);
        expect(await reservation()).toEqual({
          state: "settling",
          ran_until: ranUntil,
        });
      }

      const { payer_account_id } = vm.metadata.billing.course_funding.binding;
      await elapse([payer_account_id, vm.owner_account_id], 80 * 60);
      const row = (await getComputeVmById(vm.id))!;
      const settled = (await meterCourseVm(row, false, {
        bytes: 0,
        complete_through: new Date().toISOString(),
        finalized: false,
      }))!;
      expect((await reservation()).state).toBe("settled");
      expect(Number(settled.committed_usd)).toBe(0);
      // (72 hours of storage at $0.01)
      expect(Number(settled.charged_usd)).toBeCloseTo(expected + 0.72, 6);
    },
  );

  it("a stop not confirmed for an hour: one alert; it is charged until it was last seen running", async () => {
    const { vm, charge } = await courseVm("gcp");
    inspected = "error";
    stopFails = "the provider's stop failed";
    const before = await charge();
    for (const at of [0, HOUR, 2 * HOUR]) {
      await work(vm, "reconcile", stoppedAt + at).catch(() => {});
      await alertUnconfirmedComputeStops();
    }
    const alerts = (await getComputeVmById(vm.id))!.metadata.pending_alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain("It is course-funded");
    expect(await charge()).toBe(before);
  });

  // The course's part ends when the provider deleted the VM. Metered past that, it
  // would pay for a disk that is gone; and a deletion refused as older than the last
  // metering would leave the rest of the hold open for good.
  it.each([
    ["gcp", "while its cleanup fails"],
    ["nebius", "while its cleanup fails"],
    ["gcp", "before its deletion time is stored"],
    ["nebius", "before its deletion time is stored"],
  ] as const)(
    "%s: deleted, and metered %s: the course pays until the deletion, and its hold is closed",
    async (provider, when) => {
      setTime(Date.now());
      const { vm } = await courseVm(provider);
      const { payer_account_id, source } =
        vm.metadata.billing.course_funding.binding;
      const later = async (minutes: number) => {
        jest.useRealTimers();
        await elapse([payer_account_id, vm.owner_account_id], minutes);
        await meterComputeVmPublicEgress();
      };
      const hold = async () => {
        const { rows } = await getPool().query(
          `SELECT r.state, r.spent_usd::float AS spent, g.reserved_usd::float AS reserved,
                  EXTRACT(EPOCH FROM (r.pricing_snapshot#>>'{meter,stopped_until}')::timestamptz
                    - (v.metadata->>'provider_deleted_at')::timestamptz)::float AS after_deletion
             FROM compute_funding_reservations r
             JOIN compute_vms v ON v.id=r.resource_id
             JOIN compute_funding_grants g ON g.id=r.grant_id
            WHERE r.resource_id=$1 AND g.id=$2`,
          [vm.id, source.grant_id],
        );
        return rows[0];
      };
      duringDelete = () => setTime(stoppedAt + 10_000);
      onStep = (name) => {
        if (name === "release address") throw new Error("no address service");
      };
      const early = when !== "while its cleanup fails";
      if (early) {
        beforeLockedWrite = async () => {
          if (!deletesSent) return false;
          jest.useRealTimers();
          await meterCourseVm(vm);
          setTime(stoppedAt + 10_000);
          return true;
        };
      }
      await expect(work(vm, "delete", stoppedAt)).rejects.toThrow(
        "no address service",
      );
      const funding = async () =>
        (await getVm({ account_id: vm.owner_account_id, id_or_name: vm.id }))
          .funding_status!;
      // (not metered since: neither running nor stopped, with its disk still charged)
      expect((await funding()).state).toBe("settling");
      // (at $0.01 an hour, each hour more would be seen)
      for (const minutes of [3 * 60, 5 * 60]) {
        await later(minutes);
        const { state: seen, committed_usd } = await funding();
        expect(seen).toBe(provider === "gcp" ? "settling" : "closed");
        expect(Number(committed_usd) > 0).toBe(provider === "gcp");
        const { state, spent, after_deletion } = await hold();
        expect(spent).toBe(0.15);
        if (early) expect(after_deletion).toBeGreaterThan(1);
        else expect(after_deletion).toBe(0);
        // (gcp: once all of its egress is known)
        expect(state).toBe(provider === "gcp" ? "settling" : "settled");
      }
      expect((await getComputeVmById(vm.id))!.deleted_at).toBeNull();
      onStep = undefined;
      await work(vm, "reconcile", realNow());
      await later(10);
      jest.useRealTimers();
      await recoverTerminalCourseVmFunding();
      expect(await hold()).toMatchObject({
        state: "settled",
        spent: 0.15,
        reserved: 0,
      });
      const row = (await getComputeVmById(vm.id))!;
      expect(row).toMatchObject({ state: "deleted", billing_state: "closed" });
      expect(Number(row.accrued_cost)).toBe(0.15);
      expect(row.metadata.billing.egress.finalized).toBe(true);
      expect(Number(row.metadata.billing.course_funding.committed_usd)).toBe(0);
      expect([stopsSent, deletesSent]).toEqual([1, 1]);
    },
  );

  // The time of the deletion is stored late, and the egress was metered past it
  // meanwhile: there is nothing left to meter, but its end is still recorded.
  it.each(["gcp", "nebius"] as const)(
    "%s: its egress was metered past the deletion before that was stored: it is finalized all the same, and the hold is closed",
    async (provider) => {
      setTime(Date.now());
      const { vm } = await courseVm(provider, 20 * MINUTE);
      duringDelete = () => setTime(stoppedAt + 10_000);
      beforeLockedWrite = async () => {
        if (!deletesSent) return false;
        jest.useRealTimers();
        await meterComputeVmPublicEgress();
        setTime(stoppedAt + 10_000);
        return true;
      };
      await work(vm, "delete", stoppedAt);
      const deleted = (await getComputeVmById(vm.id))!;
      const through = deleted.metadata.billing.egress.metered_through_at;
      expect(Date.parse(through)).toBeGreaterThan(
        deleted.deleted_at!.valueOf(),
      );
      jest.useRealTimers();
      for (let i = 0; i < 2; i += 1) {
        await meterComputeVmPublicEgress();
        const { metadata } = (await getComputeVmById(vm.id))!;
        expect(metadata.billing.egress).toMatchObject({
          finalized: true,
          metered_through_at: through,
          error: null,
        });
        expect(Number(metadata.billing.course_funding.committed_usd)).toBe(0);
      }
      const { rows } = await getPool().query(
        "SELECT state FROM compute_funding_reservations WHERE resource_id=$1",
        [vm.id],
      );
      expect(rows).toEqual([{ state: "settled" }]);
    },
  );

  describe("continued by its owner on their own money", () => {
    /** Runs since a minute ago, on a limit that its owner approved. */
    async function personalVm(provider: Provider) {
      const { vm } = await courseVm(provider);
      const owner = vm.owner_account_id;
      const consent = randomUUID();
      const { funding_epoch } = vm.metadata.billing.course_funding;
      await getPool().query(
        "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-10,'credit',NOW())",
        [owner],
      );
      await getPool().query(
        `UPDATE compute_vms SET state='ready', desired_state='running', boot_disk_id='a-disk',
           metadata=jsonb_set(metadata,'{billing}',(metadata->'billing') || $2::jsonb) WHERE id=$1`,
        [
          vm.id,
          {
            running_rates: { on_demand: rate("6") },
            stopped_rate: rate("0.01"),
          },
        ],
      );
      await getPool().query(
        `INSERT INTO compute_vm_personal_consents (id,payer_account_id,vm_id,operation_id,terms,review,state,version,approval_url,approval_expires_at)
         VALUES ($1,$2,$3,$4,$5,'{}','approved',2,'https://approval.example/a',NOW()+interval '15 minutes')`,
        [
          consent,
          owner,
          vm.id,
          randomUUID(),
          {
            vm_id: vm.id,
            expected_funding_version: funding_epoch,
            home_volume_ids: [],
            lane: "prepaid",
            cap_usd: "10",
            ends_at: new Date(Date.now() + HOUR).toISOString(),
            activation: "immediate",
            fallback_reasons: [],
          },
        ],
      );
      await switchVmPersonalFunding({
        account_id: owner,
        vm_id: vm.id,
        consent_id: consent,
        expected_version: 2,
        expected_funding_version: funding_epoch,
        operation_id: randomUUID(),
      });
      await getPool().query(
        `UPDATE compute_vms SET state='stopped', stopped_at=NOW(), metadata=jsonb_set(metadata,'{billing,egress}',
           jsonb_build_object('metered_through_at',clock_timestamp(),'total_bytes',0)) WHERE id=$1`,
        [vm.id],
      );
      await processVmPersonalFundingHandoffs();
      const row = (await getComputeVmById(vm.id))!;
      const { binding } = row.metadata.billing.course_funding;
      expect(binding.source).toEqual({ kind: "personal", consent_id: consent });
      const { payer_account_id } = vm.metadata.billing.course_funding.binding;
      return {
        row,
        later: (minutes: number) => elapse([payer_account_id, owner], minutes),
      };
    }
    async function runs({
      row,
      later,
    }: Awaited<ReturnType<typeof personalVm>>) {
      await checkComputeVmFundingLocal({
        account_id: row.owner_account_id,
        binding: row.metadata.billing.course_funding.binding,
        dispatch: true,
      });
      await updateComputeInstance(row, { running: true, ready: true });
      await getPool().query(
        "UPDATE compute_vms SET state='ready' WHERE id=$1",
        [row.id],
      );
      await later(1);
      await observeRunning(row.id);
    }
    const seen = async (vm: ComputeVmRow) => {
      const { error, delete_needs_support, funding_status } = await getVm({
        account_id: vm.owner_account_id,
        id_or_name: vm.id,
      });
      return { error, delete_needs_support, funding_status };
    };
    const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
    const NOT_DELETED =
      "The cloud provider has not deleted this VM yet. CoCalc keeps trying.";
    const ASK =
      " If it is your VM, please make a support request, so that a person can look into it";
    // (its times move with elapse)
    const until = async (vm: ComputeVmRow, key: string) =>
      utc(
        (await getComputeVmById(vm.id))!.metadata.billing.course_funding
          .binding[key],
      );
    const refuse = (vm: ComputeVmRow) =>
      expect(work(vm, "delete", realNow()))
        .rejects.toThrow("the disk is locked")
        .then(() => jest.useRealTimers());
    const spent = async (vm: ComputeVmRow) =>
      Number((await meterCourseVm(vm))!.charged_usd);
    beforeEach(() => {
      duringDelete = () => {
        throw new Error("the disk is locked");
      };
    });

    it.each(["gcp", "nebius"] as const)(
      "%s: not deleted: its owner reads that they pay for the disk within that limit, and until when; support is asked for after 15 minutes",
      async (provider) => {
        const vm = await personalVm(provider);
        await runs(vm);
        const { row, later } = vm;
        await refuse(row);
        const pays = async () =>
          `${NOT_DELETED} Its owner is charged for its disk until it is gone, at most until ${await until(row, "storage_delete_at")}, and never more than the limit that they approved.`;
        const first = await spent(row);
        expect(first).toBeGreaterThan(0);
        for (const [minutes, support] of [
          [0, false],
          [14, false],
          [1, true],
        ] as const) {
          await later(minutes);
          const { error, delete_needs_support } = await seen(row);
          expect(error).toBe(
            `${await pays()}${support ? `${ASK} and refund it.` : ""}`,
          );
          expect(!!delete_needs_support).toBe(support);
        }
        // (it is really charged)
        await later(24 * 60);
        const next = await spent(row);
        expect(next - first).toBeCloseTo(0.24, 1);
        expect((await seen(row)).error).toContain("charged for its disk");
        // the approved time is over: no more, but the time before can be refunded
        await later(3 * 24 * 60);
        const over = `${NOT_DELETED} Its owner is not charged for running it or for its disk after ${await until(row, "storage_delete_at")}, when the funding that they approved ended.`;
        expect((await seen(row)).error).toBe(`${over}${ASK} and refund it.`);
        const last = await spent(row);
        await later(24 * 60);
        expect(await spent(row)).toBe(last);
      },
    );

    it("first refused only after the approved time: nothing to refund", async () => {
      const vm = await personalVm("nebius");
      await runs(vm);
      const { row, later } = vm;
      await updateComputeInstance(row, { stopped: true });
      await getPool().query(
        "UPDATE compute_vms SET state='stopped', desired_state='stopped', stopped_at=NOW() WHERE id=$1",
        [row.id],
      );
      await later(4 * 24 * 60);
      await refuse(row);
      const over = `${NOT_DELETED} Its owner is not charged for running it or for its disk after ${await until(row, "storage_delete_at")}, when the funding that they approved ended.`;
      expect((await seen(row)).error).toBe(over);
      await later(15);
      expect((await seen(row)).error).toBe(
        `${over.replace(/after .* UTC/, `after ${await until(row, "storage_delete_at")}`)}${ASK}.`,
      );
    });

    it("its stop is refused too: that its run is charged, and until when", async () => {
      const vm = await personalVm("gcp");
      await runs(vm);
      stopFails = "no answer";
      await expect(work(vm.row, "delete", realNow())).rejects.toThrow(
        "no answer",
      );
      jest.useRealTimers();
      expect((await seen(vm.row)).error).toBe(
        `${NOT_DELETED} Its owner is charged for it as running until it stops, at most until ${await until(vm.row, "authorized_until")}, and from then on only for its disk until it is gone, at most until ${await until(vm.row, "storage_delete_at")}, and never more than the limit that they approved.`,
      );
      // the approved time to run is over, and the stop still isn't confirmed
      await vm.later(30);
      expect((await seen(vm.row)).error).toBe(
        `${NOT_DELETED} Its owner is charged nothing more for running it, and once it has stopped only for its disk until it is gone, at most until ${await until(vm.row, "storage_delete_at")}, and never more than the limit that they approved.${ASK} and refund it.`,
      );
    });

    it("it never ran on that money: nothing about charges or a refund", async () => {
      const { row, later } = await personalVm("nebius");
      await refuse(row);
      await later(15);
      expect((await seen(row)).error).toBe(`${NOT_DELETED}${ASK}.`);
      expect(await spent(row)).toBe(0);
    });

    it("the alert for a stop that isn't confirmed says that its owner funds it", async () => {
      const vm = await personalVm("gcp");
      await runs(vm);
      await getPool().query(
        `UPDATE compute_vms SET desired_state='stopped', state='stopping' WHERE id=$1`,
        [vm.row.id],
      );
      inspected = "error";
      stopFails = "no answer";
      for (const at of [0, HOUR]) {
        await work(vm.row, "reconcile", realNow() + at).catch(() => {});
        await alertUnconfirmedComputeStops();
      }
      const [{ body }] = (await getComputeVmById(vm.row.id))!.metadata
        .pending_alerts;
      expect(body).toContain("It is funded by its owner");
      expect(body).not.toContain("course-funded");
    });
  });

  it("deleted while its stop is owed, and settled by the funding recovery first: charged until the stop", async () => {
    const { vm } = await courseVm("nebius");
    await getPool().query(
      `UPDATE compute_vms SET desired_state='deleted', state='deleted', deleted_at=$3,
         metadata=metadata || jsonb_build_object('pending_stop_settlement', $2::jsonb)
       WHERE id=$1`,
      [
        vm.id,
        { at: new Date(stoppedAt).toISOString(), instance_generation: 1 },
        new Date(stoppedAt + 20_000),
      ],
    );
    await recoverTerminalCourseVmFunding();
    const row = (await getComputeVmById(vm.id))!;
    expect(row.billing_state).toBe("closed");
    expect(Number(row.accrued_cost)).toBe(0.15);
  });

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
