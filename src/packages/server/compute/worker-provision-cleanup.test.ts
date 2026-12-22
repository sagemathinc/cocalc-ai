/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Giving up after PROVISION_FAILURE_LIMIT failures stops a provider instance
// that a create left behind before the VM is marked stopped and its billing
// stops: such an instance would otherwise keep running, unbilled. Only the
// bring-up of the current generation gives up; a session that was ready is
// never stopped automatically, and an owner's newer intent always wins. Runs
// the real work handler against a small fake provider (a list of instances).

import type { ComputeVmRow } from "./types";

type FakeInstance = {
  id: string;
  name: string;
  status: "running" | "stopped";
  ip: string;
  privateIp?: string;
};
let instances: FakeInstance[] = [];
let createCalls = 0;
let createFailures = 0;
// the address the provider gives a new instance (the reserved one is 1.2.3.4)
let createdIp = "1.2.3.4";
// "name": the instance id is its name; "assigned": the provider assigns an
// id unlike the name; "unreported": assigned, but the create does not return it
let instanceIds: "name" | "assigned" | "unreported" = "name";
let providerStopError: Error | undefined;
// the readiness check over SSH succeeds (else it never does)
let readinessOk = false;
// runs once, during the next readiness check
let duringReadinessCheck: (() => void) | undefined;
// the next conditional VM write finds the work's lease lost (as a fenced
// write does once another worker has reclaimed the work)
let leaseLostOnNextLockedWrite = false;
// the next call that bills the VM as stopped fails with this
let stoppedBillingError: Error | undefined;
// the next call closing the VM's purchases fails with this
let closeBillingError: Error | undefined;
let inspectError: Error | undefined;
let vmRow: any;
// one ordered log of provider calls and the writes that follow a stop
const log: string[] = [];
const instanceUpdates: any[] = [];
// the purchase calls that bill the VM: the state and the time billed from
const billingCalls: { billing_state: string; started_at: Date }[] = [];
const events: any[] = [];
const alerts: any[] = [];
let alertAttempts = 0;
let alertFailures = 0;
const deletedProviderVms: string[] = [];
const desiredStateWrites: string[] = [];
// owner writes injected at a given point of the work
// (before the conditional update that records a failure)
let beforeFailureIsRecorded: (() => void) | undefined;
let onGiveUpInspect: (() => void) | undefined;
let onGiveUpRecheck: (() => void) | undefined;
let onProviderStop: (() => void) | undefined;
// the next conditional VM update that would change this metadata key fails
// with this SQLSTATE
// (`times` conflicts in a row, one by default)
let lockConflict: { code: string; writing: string; times?: number } | undefined;

const READINESS_ERROR = "SSH readiness timed out: connection refused";
const STOP_ERROR = "provider stop unavailable";

const givingUp = () => vmRow.metadata?.provision_failures?.stop_requested;

function writeVm(patch: any) {
  vmRow = { ...vmRow, ...patch };
  if (patch.desired_state) desiredStateWrites.push(patch.desired_state);
  if (patch.state === "stopped") log.push("vm:stopped");
  return vmRow;
}

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: async (alert: any) => {
    alertAttempts += 1;
    if (alertFailures > 0) {
      alertFailures -= 1;
      throw new Error("messages unavailable");
    }
    alerts.push(alert);
  },
}));
// any query a mock below misses fails, instead of reaching real SQL
jest.mock("@cocalc/database/pool", () =>
  require("@cocalc/server/test/unmocked-sql").unmockedSqlPoolModule(),
);
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  // (the maintenance pass's delivery of queued alerts)
  listComputeVmsWithQueuedAlerts: async () =>
    vmRow?.metadata?.pending_alerts ? [vmRow] : [],
  getComputeVmById: async () => {
    const row = vmRow;
    // an owner write landing right after the give-up's re-check
    if (givingUp() && log.includes("give-up:inspect") && onGiveUpRecheck) {
      const inject = onGiveUpRecheck;
      onGiveUpRecheck = undefined;
      queueMicrotask(inject);
    }
    return row;
  },
  updateComputeVm: async (_id: string, patch: any) => writeVm(patch),
  updateComputeVmIf: async (
    _id: string,
    applies: (vm: any) => boolean,
    updates: (vm: any) => any,
  ) => {
    const changes = (patch: any, key: string) =>
      patch?.metadata !== undefined &&
      JSON.stringify(patch.metadata[key]) !==
        JSON.stringify(vmRow.metadata?.[key]);
    // (applies and updates have no effects but their result: probing them
    // first finds the write that records a failure)
    if (
      beforeFailureIsRecorded &&
      applies(vmRow) &&
      changes(updates(vmRow), "provision_failures")
    ) {
      const inject = beforeFailureIsRecorded;
      beforeFailureIsRecorded = undefined;
      inject();
    }
    if (leaseLostOnNextLockedWrite) {
      leaseLostOnNextLockedWrite = false;
      const { ComputeWorkLeaseLostError } = jest.requireActual("./work-lease");
      throw new ComputeWorkLeaseLostError();
    }
    if (!applies(vmRow)) return { vm: vmRow, applied: false };
    const patch = updates(vmRow);
    if (lockConflict && changes(patch, lockConflict.writing)) {
      const { code } = lockConflict;
      lockConflict.times = (lockConflict.times ?? 1) - 1;
      if (lockConflict.times <= 0) lockConflict = undefined;
      if (code === "lease-lost") {
        const { ComputeWorkLeaseLostError } =
          jest.requireActual("./work-lease");
        throw new ComputeWorkLeaseLostError();
      }
      throw Object.assign(new Error(`lock conflict ${code}`), { code });
    }
    return { vm: writeVm(patch), applied: true };
  },
  updateComputeVmProviderObservation: async () => vmRow,
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async (_vm: any, patch: any) => {
    instanceUpdates.push(patch);
    if (patch.terminal_reason) log.push("instance:terminal");
  },
  appendComputeEvent: async (event: any) => {
    if (
      event.once &&
      events.some((e) => e.idempotency_key === event.idempotency_key)
    ) {
      return;
    }
    events.push(event);
  },
  enqueueComputeWork: async (work: any) => {
    log.push(`enqueue:${work.action}`);
  },
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  detachComputeVolumeFromVm: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  // the readiness check over SSH never succeeds
  withComputeVmControllerIdentity: async () => {
    const inject = duringReadinessCheck;
    duringReadinessCheck = undefined;
    inject?.();
    if (!readinessOk) throw new Error(READINESS_ERROR);
  },
  deleteComputeVmSshIdentity: async () => undefined,
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  ensureUnproxiedAddressDns: async () => ({ record_id: "dns-1" }),
  deleteHostDns: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async (opts: any) => {
    if (opts.billing_state === "stopped" && stoppedBillingError) {
      const err = stoppedBillingError;
      stoppedBillingError = undefined;
      throw err;
    }
    log.push(`billing:${opts.billing_state}`);
    billingCalls.push({
      billing_state: opts.billing_state,
      started_at: opts.started_at,
    });
  },
  closeDedicatedHostPurchaseSessionForAccount: async () => {
    if (closeBillingError) {
      const err = closeBillingError;
      closeBillingError = undefined;
      throw err;
    }
    log.push("billing:closed");
  },
}));
jest.mock("./provider", () => {
  const actual = jest.requireActual("./provider");
  const { getManagedComputeProviderCapabilities } = jest.requireActual(
    "@cocalc/util/compute-vm-providers",
  );
  const nameOf = (vm: ComputeVmRow) =>
    vm.metadata?.provider_instance_name ?? vm.provider_instance_id;
  // as at the provider: a provisional id (the name) is never looked up
  const instanceOf = (vm: ComputeVmRow) =>
    actual.providerInstanceIdIsProvisional(vm)
      ? undefined
      : instances.find((i) => i.id === vm.provider_instance_id);
  return {
    ...actual,
    inspectProviderComputeVm: async (vm: ComputeVmRow) => {
      if (givingUp()) {
        log.push("give-up:inspect");
        onGiveUpInspect?.();
      }
      if (inspectError) throw inspectError;
      const instance = instanceOf(vm);
      if (!instance) return { status: "missing", instance: undefined };
      return {
        status: instance.status,
        instance: {
          instance_id: instance.id,
          public_ip: instance.status === "running" ? instance.ip : undefined,
          private_ip: instance.privateIp,
          status: instance.status,
        },
      };
    },
    ensureProviderComputePublicAddress: async () => ({
      id: "addr-1",
      ip: "1.2.3.4",
    }),
    releaseProviderComputePublicAddress: async () => undefined,
    // A create of the VM's instance name: it fails while the provider has no
    // capacity for it, else adds the instance; a name in use is refused.
    createProviderComputeVm: async (vm: ComputeVmRow) => {
      createCalls += 1;
      log.push("provider:create");
      if (createFailures > 0) {
        createFailures -= 1;
        throw new Error("provider exploded");
      }
      const name = nameOf(vm);
      if (instances.some((i) => i.name === name)) {
        throw new Error(`instance '${name}' already exists`);
      }
      const id = instanceIds === "name" ? name : `${name}-id-${createCalls}`;
      instances.push({ id, name, status: "running", ip: createdIp });
      return {
        instance_id: instanceIds === "unreported" ? undefined : id,
        public_ip: createdIp,
      };
    },
    // A stop keeps the instance (stopped) or deletes it, per the provider.
    stopProviderComputeVm: async (vm: ComputeVmRow) => {
      log.push("provider:stop");
      onProviderStop?.();
      if (providerStopError) throw providerStopError;
      const instance = instanceOf(vm);
      if (!instance) return;
      if (
        getManagedComputeProviderCapabilities(vm.provider).stopKeepsInstance
      ) {
        instance.status = "stopped";
      } else {
        instances = instances.filter((i) => i !== instance);
      }
    },
    detachNebiusComputeVmForIntentionalStop: async () => undefined,
    // a start of the stopped instance
    nebiusComputeInstanceReplacementReason: async () => undefined,
    setProviderComputeMachineType: async () => undefined,
    ensureProviderComputePublicAddressAttached: async () => undefined,
    ensureProviderComputeSshAccess: async () => undefined,
    startProviderComputeVm: async (vm: ComputeVmRow) => {
      log.push("provider:start");
      const instance = instanceOf(vm);
      if (instance) instance.status = "running";
    },
    deleteProviderComputeVm: async (vm: ComputeVmRow) => {
      deletedProviderVms.push(vm.id);
      instances = instances.filter((i) => i !== instanceOf(vm));
    },
  };
});

import {
  deliverQueuedComputeAlerts,
  handleComputeWork,
  PROVISION_FAILURE_LIMIT,
  PER_START_GIVE_UP_ENV,
  PROVISION_FAILURE_SPACING_MS,
  RetryableComputeWorkError,
} from "./worker";
import { ComputeWorkLeaseLostError } from "./work-lease";

// the per-start give-up gate (off by default), on for the tests that need it
const withPerStartGiveUp = () => {
  beforeEach(() => {
    process.env[PER_START_GIVE_UP_ENV] = "1";
  });
  afterEach(() => {
    delete process.env[PER_START_GIVE_UP_ENV];
  });
};

const rate = {
  hourly_cost_usd: "0.010000",
  pricing_snapshot: { version: 1, components: [] },
};

function vm(provider: "gcp" | "nebius", overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider,
    region: provider === "gcp" ? "us-west1" : "eu-north1",
    zone: provider === "gcp" ? "us-west1-a" : null,
    machine_type: "m",
    // the instance's name at the provider, fixed before the create
    provider_instance_id: "box-instance",
    state: "starting",
    desired_state: "running",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    bootstrap_revision: 1,
    ssh_user: "user",
    public_ip: null,
    home_volume_id: null,
    funding_mode: "account-prepaid",
    billing_state: "pending",
    updated_at: new Date(T0),
    ...overrides,
    metadata: {
      billing: {
        stopped_rate: rate,
        running_rates: { on_demand: rate },
      },
      ...(overrides.metadata ?? {}),
    },
  };
}

// A Nebius VM whose id is provisional (its name) until the provider assigns
// one, with a reserved address from before instance-spec addresses.
const nebiusWithReservedAddress = () =>
  vm("nebius", {
    public_address_id: "addr-1",
    metadata: { provider_instance_name: "box-instance" },
  });

// The owner's writes, as the API makes them.
const ownerDeletes = () => {
  vmRow = { ...vmRow, desired_state: "deleted", state: "deleting" };
};
// (from a VM meant to run, the owner stops it first: each request moves
// the start epoch, stop_generation)
const ownerStartsAgain = () => {
  const { provision_failures: _reset, ...metadata } = vmRow.metadata;
  vmRow = {
    ...vmRow,
    stop_generation:
      (vmRow.stop_generation ?? 0) +
      (vmRow.desired_state === "running" ? 2 : 1),
    desired_state: "running",
    state: "starting",
    error: null,
    metadata,
  };
};

const T0 = Date.parse("2026-12-12T00:00:00Z");
const spaced = (i: number) => T0 + i * PROVISION_FAILURE_SPACING_MS;
// A work, then the maintenance pass that delivers the alerts it queued.
const work = async (action: string, at: number, key = `${action}-${at}`) => {
  jest.setSystemTime(at);
  try {
    return await handleComputeWork({
      id: "w",
      resource_kind: "vm",
      resource_id: vmRow.id,
      action,
      idempotency_key: key,
    } as any);
  } finally {
    await deliverQueuedComputeAlerts();
  }
};
const providerStops = () => log.filter((e) => e === "provider:stop").length;
const remaining = () => instances.map(({ id, status }) => ({ id, status }));
const giveUpError = `could not start after ${PROVISION_FAILURE_LIMIT} attempts: Error: ${READINESS_ERROR}`;

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: [
      "nextTick",
      "setImmediate",
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "queueMicrotask",
    ],
  });
  instances = [];
  createCalls = 0;
  createFailures = 0;
  createdIp = "1.2.3.4";
  instanceIds = "name";
  providerStopError = undefined;
  readinessOk = false;
  duringReadinessCheck = undefined;
  leaseLostOnNextLockedWrite = false;
  stoppedBillingError = undefined;
  closeBillingError = undefined;
  inspectError = undefined;
  beforeFailureIsRecorded = undefined;
  onGiveUpInspect = undefined;
  onGiveUpRecheck = undefined;
  onProviderStop = undefined;
  lockConflict = undefined;
  log.length = 0;
  instanceUpdates.length = 0;
  billingCalls.length = 0;
  events.length = 0;
  alerts.length = 0;
  alertAttempts = 0;
  alertFailures = 0;
  deletedProviderVms.length = 0;
  desiredStateWrites.length = 0;
});
afterEach(() => {
  jest.useRealTimers();
  delete process.env[PER_START_GIVE_UP_ENV];
});

function expectProviderFirstStop(opts: {
  stopKeepsInstance: boolean;
  instanceId?: string;
  error?: string;
}) {
  expect(providerStops()).toBe(1);
  // the one instance the accepted create made: stopped, or gone
  expect(remaining()).toEqual(
    opts.stopKeepsInstance
      ? [{ id: opts.instanceId ?? "box-instance", status: "stopped" }]
      : [],
  );
  expect(vmRow).toMatchObject({
    state: "stopped",
    desired_state: "stopped",
    billing_state: "stopped",
    error: opts.error ?? giveUpError,
  });
  expect(vmRow.metadata.provision_failures).toBeUndefined();
  expect(instanceUpdates.filter((u) => u.terminal_reason)).toEqual([
    { deleted: !opts.stopKeepsInstance, terminal_reason: "provision_failed" },
  ]);
  // the provider first; only then the stopped state, billing, terminal
  const stop = log.indexOf("provider:stop");
  expect(stop).toBeLessThan(log.indexOf("vm:stopped"));
  expect(stop).toBeLessThan(log.lastIndexOf("billing:stopped"));
  expect(stop).toBeLessThan(log.indexOf("instance:terminal"));
  expect(log.lastIndexOf("billing:running")).toBeLessThan(stop);
  expect(events.map((e) => e.action)).toContain("provision_failed");
}

// Each provider's stop: GCP keeps the stopped instance, Nebius deletes it.
describe.each([
  ["gcp", "a stop keeps the instance", true],
  ["nebius", "a stop deletes the instance", false],
] as const)("%s (%s)", (provider, _label, stopKeepsInstance) => {
  const expectStoppedOnce = () =>
    expectProviderFirstStop({ stopKeepsInstance });

  it("an accepted create whose readiness keeps failing on later reconciles is stopped at the provider", async () => {
    vmRow = vm(provider);
    await expect(work("provision", spaced(0))).rejects.toThrow(READINESS_ERROR);
    expect(log).toContain("billing:running");
    expect(vmRow.metadata.provision_failures.count).toBe(1);
    // the running instance's readiness check fails in reconcile too, and
    // counts: the third spaced failure gives up
    await expect(work("reconcile", spaced(1))).rejects.toThrow(READINESS_ERROR);
    expect(vmRow.metadata.provision_failures.count).toBe(2);
    expect(vmRow.desired_state).toBe("running");
    for (let i = 2; i <= 4; i += 1) {
      await work("reconcile", spaced(i));
    }
    expect(createCalls).toBe(1);
    expectStoppedOnce();
    expect(alerts).toEqual([]);
  });

  it("two failed creates, then an accepted create whose readiness fails: the instance is stopped", async () => {
    vmRow = vm(provider);
    createFailures = 2;
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "provider exploded",
    );
    await expect(work("reconcile", spaced(1))).rejects.toThrow(
      "provider exploded",
    );
    expect(instances).toEqual([]);
    await work("reconcile", spaced(2));
    expect(createCalls).toBe(3);
    expectStoppedOnce();
  });

  it("a provider stop that throws writes nothing terminal and leaves billing; reconcile finishes the stop", async () => {
    vmRow = vm(provider);
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    providerStopError = new Error(STOP_ERROR);
    await expect(work("reconcile", spaced(2))).rejects.toThrow(STOP_ERROR);
    expect(providerStops()).toBe(1);
    expect(remaining()).toEqual([{ id: "box-instance", status: "running" }]);
    // not meant to run any more, but not stopped and still billed running
    expect(vmRow.desired_state).toBe("stopped");
    expect(vmRow.state).not.toBe("stopped");
    expect(vmRow.billing_state).toBe("running");
    expect(log).not.toContain("billing:stopped");
    expect(log).not.toContain("vm:stopped");
    expect(instanceUpdates.filter((u) => u.terminal_reason)).toEqual([]);
    expect(vmRow.metadata.provision_failures.count).toBe(
      PROVISION_FAILURE_LIMIT,
    );
    // the work runner records the failed work on the VM
    vmRow = { ...vmRow, state: "failed", error: `Error: ${STOP_ERROR}` };
    providerStopError = undefined;
    log.length = 0;
    await work("reconcile", spaced(3));
    expectStoppedOnce();
  });

  it("(control) failed creates leave no instance: no provider stop, as before", async () => {
    vmRow = vm(provider);
    createFailures = PROVISION_FAILURE_LIMIT;
    for (let i = 0; i < PROVISION_FAILURE_LIMIT - 1; i += 1) {
      await expect(
        work(i ? "reconcile" : "provision", spaced(i)),
      ).rejects.toThrow("provider exploded");
    }
    await work("reconcile", spaced(PROVISION_FAILURE_LIMIT - 1));
    expect(providerStops()).toBe(0);
    expect(instances).toEqual([]);
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      billing_state: "stopped",
      error: `could not start after ${PROVISION_FAILURE_LIMIT} attempts: Error: provider exploded`,
    });
    expect(instanceUpdates.filter((u) => u.terminal_reason)).toEqual([
      { deleted: true, terminal_reason: "provision_failed" },
    ]);
    // the instance id was confirmed (it is its name): nothing to check
    expect(alerts).toEqual([]);
  });
});

describe("an instance created with the wrong public address", () => {
  it("GCP: the mismatch and the drift that follows count; the unbilled instance is stopped", async () => {
    vmRow = vm("gcp");
    createdIp = "5.6.7.8";
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "unexpected public IP",
    );
    expect(vmRow.metadata.provision_failures.count).toBe(1);
    await expect(work("reconcile", spaced(1))).rejects.toThrow("drifted");
    expect(vmRow.metadata.provision_failures.count).toBe(2);
    await work("reconcile", spaced(2));
    await work("reconcile", spaced(3));
    expect(createCalls).toBe(1);
    // never billed running; stopped (its disk billed) once stopped
    expect(log).not.toContain("billing:running");
    expectProviderFirstStop({
      stopKeepsInstance: true,
      error: `could not start after ${PROVISION_FAILURE_LIMIT} attempts: Error: running VM public IP drifted from reserved address '1.2.3.4' to '5.6.7.8'`,
    });
  });

  it("Nebius: the id the provider assigned is kept (not the address), so the instance is reached and stopped", async () => {
    vmRow = nebiusWithReservedAddress();
    instanceIds = "assigned";
    createdIp = "5.6.7.8";
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "unexpected public IP",
    );
    expect(vmRow.provider_instance_id).toBe("box-instance-id-1");
    expect(vmRow.public_ip).toBe("1.2.3.4");
    await expect(work("reconcile", spaced(1))).rejects.toThrow("drifted");
    await work("reconcile", spaced(2));
    await work("reconcile", spaced(3));
    expect(createCalls).toBe(1);
    expect(log).not.toContain("billing:running");
    expectProviderFirstStop({
      stopKeepsInstance: false,
      error: `could not start after ${PROVISION_FAILURE_LIMIT} attempts: Error: running VM public IP drifted from reserved address '1.2.3.4' to '5.6.7.8'`,
    });
  });

  it("Nebius: a create that does not report the instance id is retried, not counted", async () => {
    vmRow = nebiusWithReservedAddress();
    instanceIds = "unreported";
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "has not reported its instance id",
    );
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(vmRow.desired_state).toBe("running");
    expect(log).not.toContain("billing:running");
  });
});

describe("a session that was ready", () => {
  it("a readiness alert of an earlier ready session, delivered late, does not suppress the next session's", async () => {
    vmRow = vm("gcp", {
      state: "ready",
      ready_at: new Date(T0 - 3_600_000),
      public_ip: "1.2.3.4",
      billing_state: "running",
      metadata: {
        provider_generation_provisioning: false,
        runtime: { private_ip: "10.0.0.1" },
      },
    });
    instances = [
      {
        id: "box-instance",
        name: "box-instance",
        status: "running",
        ip: "1.2.3.4",
        privateIp: "10.0.0.2",
      },
    ];
    // the first session loses readiness; its alert's delivery fails
    alertFailures = 1;
    await expect(work("reconcile", spaced(0))).rejects.toThrow(READINESS_ERROR);
    expect(alerts).toEqual([]);
    // the VM is ready again (a new session); the first alert is delivered
    // only now
    vmRow = {
      ...vmRow,
      ready_at: new Date(spaced(1)),
      metadata: { ...vmRow.metadata, runtime: { private_ip: "10.0.0.1" } },
    };
    jest.setSystemTime(spaced(2));
    await deliverQueuedComputeAlerts();
    expect(alerts).toHaveLength(1);
    // the second session's loss is still alerted
    await expect(work("reconcile", spaced(3))).rejects.toThrow(READINESS_ERROR);
    expect(alerts).toHaveLength(2);
    expect(alerts[0].subject).not.toBe(alerts[1].subject);
  });

  it("is never stopped when its readiness fails: it stays running and billed, with one alert", async () => {
    vmRow = vm("gcp", {
      state: "ready",
      ready_at: new Date(T0 - 3_600_000),
      public_ip: "1.2.3.4",
      billing_state: "running",
      metadata: {
        provider_generation_provisioning: false,
        runtime: { private_ip: "10.0.0.1" },
      },
    });
    // its private address changed, so reconcile checks its readiness again
    instances = [
      {
        id: "box-instance",
        name: "box-instance",
        status: "running",
        ip: "1.2.3.4",
        privateIp: "10.0.0.2",
      },
    ];
    for (let i = 0; i < PROVISION_FAILURE_LIMIT; i += 1) {
      await expect(work("reconcile", spaced(i))).rejects.toThrow(
        READINESS_ERROR,
      );
    }
    expect(vmRow.desired_state).toBe("running");
    expect(vmRow.billing_state).toBe("running");
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(providerStops()).toBe(0);
    expect(log).not.toContain("billing:stopped");
    expect(remaining()).toEqual([{ id: "box-instance", status: "running" }]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].subject).toContain(vmRow.id);
  });

  it("(control) a replacement generation that never becomes ready is stopped", async () => {
    // a VM that was ready, whose instance is gone (e.g. a Nebius stop): the
    // next provision brings up a new generation
    vmRow = vm("nebius", {
      state: "starting",
      ready_at: new Date(T0 - 3_600_000),
      metadata: { provider_generation_provisioning: false },
    });
    await expect(work("provision", spaced(0))).rejects.toThrow(READINESS_ERROR);
    expect(vmRow.instance_generation).toBe(2);
    await expect(work("reconcile", spaced(1))).rejects.toThrow(READINESS_ERROR);
    await work("reconcile", spaced(2));
    expectProviderFirstStop({ stopKeepsInstance: false });
    expect(alerts).toEqual([]);
  });
});

describe("an owner's newer intent wins over the give-up", () => {
  // Three failed creates: no instance, so the give-up only writes rows.
  async function failThreeCreates() {
    vmRow = vm("gcp");
    createFailures = PROVISION_FAILURE_LIMIT;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    desiredStateWrites.length = 0;
    await work("reconcile", spaced(2));
  }
  function expectNothingTerminal() {
    expect(instanceUpdates.filter((u) => u.terminal_reason)).toEqual([]);
    expect(events.map((e) => e.action)).not.toContain("provision_failed");
    expect(log).not.toContain("billing:stopped");
  }
  function expectDeleted() {
    expect(deletedProviderVms).toEqual([vmRow.id]);
    expect(vmRow).toMatchObject({ desired_state: "deleted", state: "deleted" });
    expect(desiredStateWrites.slice(-1)).toEqual(["deleted"]);
    expectNothingTerminal();
  }
  function expectLeftToRun() {
    expect(vmRow).toMatchObject({
      desired_state: "running",
      state: "starting",
      error: null,
    });
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(providerStops()).toBe(0);
    expect(deletedProviderVms).toEqual([]);
    expectNothingTerminal();
  }

  // The owner's request lands after the last attempt failed and before its
  // failure is recorded: nothing is recorded, and the attempt's error
  // propagates as any failed attempt's does.
  async function lastAttemptRacesWith(ownerRequest: () => void) {
    vmRow = vm("gcp");
    createFailures = PROVISION_FAILURE_LIMIT;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    desiredStateWrites.length = 0;
    beforeFailureIsRecorded = ownerRequest;
    await expect(work("reconcile", spaced(2))).rejects.toThrow(
      "provider exploded",
    );
    expect(desiredStateWrites).not.toContain("stopped");
    expectNothingTerminal();
  }

  it("a delete before the failure is recorded: left to the delete", async () => {
    await lastAttemptRacesWith(ownerDeletes);
    expect(vmRow).toMatchObject({ desired_state: "deleted" });
    expect(vmRow.metadata.provision_failures.count).toBe(
      PROVISION_FAILURE_LIMIT - 1,
    );
  });

  it("a stop and new start before the failure is recorded: the new start does not inherit it", async () => {
    await lastAttemptRacesWith(ownerStartsAgain);
    expectLeftToRun();
  });

  it("a delete during the inspection", async () => {
    onGiveUpInspect = ownerDeletes;
    await failThreeCreates();
    expect(log).toContain("give-up:inspect");
    expectDeleted();
  });

  it("a new start during the inspection", async () => {
    onGiveUpInspect = ownerStartsAgain;
    await failThreeCreates();
    expect(log).toContain("give-up:inspect");
    expectLeftToRun();
  });

  it("a delete right after the re-check", async () => {
    onGiveUpRecheck = ownerDeletes;
    await failThreeCreates();
    expectDeleted();
  });

  it("a new start right after the re-check", async () => {
    onGiveUpRecheck = ownerStartsAgain;
    await failThreeCreates();
    expectLeftToRun();
  });

  it("a new start during the inspection of a created instance: it is not stopped", async () => {
    vmRow = vm("gcp");
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    onGiveUpInspect = ownerStartsAgain;
    await work("reconcile", spaced(2));
    expect(providerStops()).toBe(0);
    expect(remaining()).toEqual([{ id: "box-instance", status: "running" }]);
    expect(vmRow).toMatchObject({ desired_state: "running" });
    expectNothingTerminal();
  });

  it("a new start during the provider stop: the stop completes, then the start is queued, with nothing terminal", async () => {
    vmRow = vm("gcp");
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    onProviderStop = ownerStartsAgain;
    await work("reconcile", spaced(2));
    expect(providerStops()).toBe(1);
    expect(vmRow).toMatchObject({ desired_state: "running" });
    expect(log).toContain("enqueue:start");
    expect(instanceUpdates.filter((u) => u.terminal_reason)).toEqual([]);
    expect(events.map((e) => e.action)).not.toContain("provision_failed");
  });
});

describe("giving up", () => {
  it("stops the instance when the provider cannot be inspected", async () => {
    vmRow = vm("gcp");
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    onGiveUpInspect = () => {
      inspectError = new Error("provider API unavailable");
    };
    await work("reconcile", spaced(2));
    expect(providerStops()).toBe(1);
    expect(remaining()).toEqual([{ id: "box-instance", status: "stopped" }]);
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      billing_state: "stopped",
    });
  });

  it("a replay of the same start work does not reset the count", async () => {
    vmRow = vm("gcp");
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    expect(vmRow.metadata.provision_failures.count).toBe(2);
    for (let i = 0; i < 2; i += 1) {
      await expect(work("start", spaced(2 + i), "start-1")).rejects.toThrow(
        READINESS_ERROR,
      );
      expect(vmRow.metadata.provision_failures.count).toBe(2);
    }
    // the next reconcile failure is the last one
    await work("reconcile", spaced(4));
    expect(providerStops()).toBe(1);
    expect(vmRow.desired_state).toBe("stopped");
  });
});

describe("a give-up without a confirmed instance id", () => {
  it("alerts once that an instance may exist under its name", async () => {
    vmRow = nebiusWithReservedAddress();
    createFailures = PROVISION_FAILURE_LIMIT;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    await work("reconcile", spaced(2));
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      provider_instance_id: "box-instance",
    });
    // a later pass does not alert again
    await work("reconcile", spaced(3));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].subject).toContain(vmRow.id);
    expect(alerts[0].body).toContain("'box-instance'");
    expect(alerts[0].body).toContain(vmRow.owner_account_id);
    expect(alerts[0].body).toContain("check the provider console");
  });

  it("(control) a confirmed id sends no alert", async () => {
    vmRow = nebiusWithReservedAddress();
    instanceIds = "assigned";
    await expect(work("provision", spaced(0))).rejects.toThrow(READINESS_ERROR);
    await expect(work("reconcile", spaced(1))).rejects.toThrow(READINESS_ERROR);
    await work("reconcile", spaced(2));
    expectProviderFirstStop({ stopKeepsInstance: false });
    expect(alerts).toEqual([]);
  });
});

describe.each(["40P01", "40001"])(
  "a lock conflict (SQLSTATE %s) in a conditional VM update",
  (code) => {
    it("makes the work retryable and is not counted", async () => {
      vmRow = vm("gcp");
      createFailures = PROVISION_FAILURE_LIMIT;
      await expect(work("provision", spaced(0))).rejects.toThrow();
      await expect(work("reconcile", spaced(1))).rejects.toThrow();
      const before = vmRow.metadata.provision_failures;
      // the last attempt's count (and stop request) conflicts
      lockConflict = { code, writing: "provision_failures" };
      const failed = work("reconcile", spaced(2));
      await expect(failed).rejects.toBeInstanceOf(RetryableComputeWorkError);
      await expect(failed).rejects.toThrow(code);
      expect(vmRow.metadata.provision_failures).toEqual(before);
      expect(vmRow.desired_state).toBe("running");
      expect(providerStops()).toBe(0);
      // the retry gives up as usual
      await work("reconcile", spaced(3));
      expect(vmRow).toMatchObject({
        state: "stopped",
        desired_state: "stopped",
      });
    });
  },
);

describe("admin alerts", () => {
  it("an alert that could not be sent is tried again on the next occurrence", async () => {
    vmRow = vm("gcp", {
      state: "ready",
      ready_at: new Date(T0 - 3_600_000),
      public_ip: "1.2.3.4",
      billing_state: "running",
      metadata: {
        provider_generation_provisioning: false,
        runtime: { private_ip: "10.0.0.1" },
      },
    });
    instances = [
      {
        id: "box-instance",
        name: "box-instance",
        status: "running",
        ip: "1.2.3.4",
        privateIp: "10.0.0.2",
      },
    ];
    alertFailures = 1;
    for (let i = 0; i < 3; i += 1) {
      await expect(work("reconcile", spaced(i))).rejects.toThrow(
        READINESS_ERROR,
      );
    }
    expect(alertAttempts).toBe(2);
    expect(alerts).toHaveLength(1);
    // delivered once its send worked, recorded by its occurrence
    expect(vmRow.metadata.delivered_alerts).toEqual([
      expect.stringMatching(/^readiness_lost_alerted_generation:1:/),
    ]);
    expect(vmRow.metadata.pending_alerts).toBeUndefined();
  });

  it("an unconfirmed instance id alerts even when the inspection fails", async () => {
    vmRow = nebiusWithReservedAddress();
    createFailures = PROVISION_FAILURE_LIMIT;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    onGiveUpInspect = () => {
      inspectError = new Error("provider API unavailable");
    };
    await work("reconcile", spaced(2));
    expect(vmRow).toMatchObject({ desired_state: "stopped", state: "stopped" });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain("'box-instance'");
  });

  it("a lock conflict on the unconfirmed-instance alert is retried, and the alert is not lost", async () => {
    vmRow = nebiusWithReservedAddress();
    createFailures = PROVISION_FAILURE_LIMIT;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    // the count and stop request apply; the alert's queue write conflicts
    lockConflict = { code: "40P01", writing: "pending_alerts" };
    await expect(work("reconcile", spaced(2))).rejects.toBeInstanceOf(
      RetryableComputeWorkError,
    );
    expect(alerts).toEqual([]);
    expect(vmRow.desired_state).toBe("stopped");
    expect(instanceUpdates.filter((u) => u.terminal_reason)).toEqual([]);
    // the retry finishes the give-up, alerting once
    await work("reconcile", spaced(3));
    expect(vmRow).toMatchObject({ desired_state: "stopped", state: "stopped" });
    expect(instanceUpdates.filter((u) => u.terminal_reason)).toEqual([
      { deleted: true, terminal_reason: "provision_failed" },
    ]);
    expect(alerts).toHaveLength(1);
  });
});

it("an accepted create whose instance is gone by the give-up still bills its boot disk as stopped", async () => {
  vmRow = vm("gcp");
  // the first create is accepted (readiness never comes); its instance is
  // gone before any inspection, and later creates fail
  await expect(work("provision", spaced(0))).rejects.toThrow(READINESS_ERROR);
  instances = [];
  createFailures = 100;
  await expect(work("reconcile", spaced(1))).rejects.toThrow();
  await work("reconcile", spaced(2));
  expect(vmRow).toMatchObject({ desired_state: "stopped", state: "stopped" });
  expect(billingCalls.filter((c) => c.billing_state === "stopped")).toEqual([
    { billing_state: "stopped", started_at: new Date(spaced(2)) },
  ]);
});

describe("recording an accepted create's boot storage", () => {
  // Recording that an accepted create has boot storage is best effort,
  // and comes after the assigned id is saved.
  it("Nebius: a lock conflict recording boot storage after an accepted create is not a failure: the VM comes up", async () => {
    vmRow = nebiusWithReservedAddress();
    instanceIds = "assigned";
    readinessOk = true;
    // two creates fail; the third is accepted, and recording that it has
    // boot storage conflicts once (counted, it would be the give-up)
    createFailures = 2;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    lockConflict = { code: "40P01", writing: "boot_storage_generation" };
    await work("reconcile", spaced(2));
    expect(lockConflict).toBeUndefined(); // the conflict happened
    expect(createCalls).toBe(3);
    expect(vmRow.provider_instance_id).toBe("box-instance-id-3");
    expect(vmRow).toMatchObject({ state: "ready", desired_state: "running" });
    expect(providerStops()).toBe(0);
    expect(vmRow.metadata.boot_storage_generation).toBeUndefined();
    // the next inspection that finds the instance records it
    await work("reconcile", spaced(3));
    expect(vmRow.metadata.boot_storage_generation).toBe(
      vmRow.instance_generation,
    );
  });

  it("Nebius: a lost lease recording boot storage leaves the assigned id saved", async () => {
    vmRow = nebiusWithReservedAddress();
    instanceIds = "assigned";
    lockConflict = { code: "lease-lost", writing: "boot_storage_generation" };
    await expect(work("provision", spaced(0))).rejects.toThrow(
      ComputeWorkLeaseLostError,
    );
    expect(lockConflict).toBeUndefined(); // the lease was lost there
    expect(vmRow.provider_instance_id).toBe("box-instance-id-1");
  });

  it("Nebius replacement: a give-up after a conflict recording boot storage stops the new instance, by its id, never the prior one", async () => {
    // ready before (generation 1, its instance since deleted); a new
    // generation is provisioned while the VM still holds the prior id
    vmRow = vm("nebius", {
      provider_instance_id: "box-instance-id-old",
      ready_at: new Date(T0 - 3_600_000),
      metadata: { provider_instance_name: "box-instance" },
    });
    instanceIds = "assigned";
    createFailures = 2;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    expect(vmRow.instance_generation).toBe(2);
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    // the third create is accepted; recording its boot storage conflicts
    // (not counted); its readiness check then fails: the third failure
    lockConflict = { code: "40P01", writing: "boot_storage_generation" };
    await work("reconcile", spaced(2));
    expect(lockConflict).toBeUndefined(); // the conflict happened
    expect(createCalls).toBe(3);
    // the new instance's id was kept; the give-up reached and stopped it
    // (a Nebius stop deletes it), never the prior id
    expect(vmRow.provider_instance_id).toBe("box-instance-id-3");
    expect(log).toContain("provider:stop");
    expect(remaining()).toEqual([]);
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      billing_state: "stopped",
      error: giveUpError,
    });
    expect(billingCalls.filter((c) => c.billing_state === "stopped")).toEqual([
      { billing_state: "stopped", started_at: new Date(spaced(2)) },
    ]);
  });
});

it("a start whose lease is lost after the owner stops it meanwhile is abandoned, not followed by more work", async () => {
  // stopped after being ready; the owner starts it again
  vmRow = vm("gcp", {
    state: "starting",
    desired_state: "running",
    ready_at: new Date(T0 - 7_200_000),
    stopped_at: new Date(T0 - 3_600_000),
    stop_generation: 2,
    metadata: { runtime: {} },
  });
  instances = [
    {
      id: "box-instance",
      name: "box-instance",
      status: "stopped",
      ip: "1.2.3.4",
    },
  ];
  readinessOk = true;
  // during its readiness check the owner stops it, and the work is
  // reclaimed: its ready write finds the lease lost
  duringReadinessCheck = () => {
    vmRow = {
      ...vmRow,
      desired_state: "stopped",
      state: "stopping",
      stop_generation: 3,
    };
    leaseLostOnNextLockedWrite = true;
  };
  await expect(work("start", spaced(0))).rejects.toBeInstanceOf(
    ComputeWorkLeaseLostError,
  );
  expect(log).toContain("provider:start");
  // the new owner of the work stops it; this one does nothing more
  expect(providerStops()).toBe(0);
});

describe("boot storage found by an inspection", () => {
  const stoppedBilling = () =>
    billingCalls.filter((c) => c.billing_state === "stopped");
  const running = () => [
    {
      id: "box-instance",
      name: "box-instance",
      status: "running",
      ip: "1.2.3.4",
    },
  ];

  it("a reconcile's inspection that found the instance: its disk is billed after it is gone", async () => {
    vmRow = vm("gcp");
    // an instance exists (no create of this worker's was accepted); the
    // reconcile finds it, and its readiness check fails
    instances = running();
    await expect(work("reconcile", spaced(0))).rejects.toThrow(READINESS_ERROR);
    // then it is gone, and the creates fail: given up with no instance
    instances = [];
    createFailures = 100;
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    await work("reconcile", spaced(2));
    expect(vmRow).toMatchObject({ desired_state: "stopped", state: "stopped" });
    expect(stoppedBilling()).toEqual([
      { billing_state: "stopped", started_at: new Date(spaced(2)) },
    ]);
  });

  it("the give-up's own inspection that found the instance: its disk is billed", async () => {
    vmRow = vm("gcp");
    // creates fail (no reconcile ever inspects); an instance exists
    instances = running();
    createFailures = 100;
    for (let i = 0; i < PROVISION_FAILURE_LIMIT - 1; i += 1) {
      await expect(work("provision", spaced(i))).rejects.toThrow();
    }
    await work("provision", spaced(PROVISION_FAILURE_LIMIT - 1));
    expect(providerStops()).toBe(1);
    expect(vmRow).toMatchObject({ desired_state: "stopped", state: "stopped" });
    expect(stoppedBilling()).toEqual([
      {
        billing_state: "stopped",
        started_at: new Date(spaced(PROVISION_FAILURE_LIMIT - 1)),
      },
    ]);
  });
});

describe("a give-up whose stopped billing fails", () => {
  // (no create was ever accepted: no boot storage, so its billing only
  // closes, and opens nothing)
  it.each(["gcp", "nebius"] as const)(
    "%s: before any create, is finished by later reconciles, opens nothing, recorded once",
    async (provider) => {
      vmRow = vm(provider);
      createFailures = PROVISION_FAILURE_LIMIT;
      await expect(work("provision", spaced(0))).rejects.toThrow();
      await expect(work("reconcile", spaced(1))).rejects.toThrow();
      closeBillingError = new Error("purchases unavailable");
      await expect(work("reconcile", spaced(2))).rejects.toThrow(
        "purchases unavailable",
      );
      expect(vmRow.billing_state).toBe("pending");
      // still marked, so reconcile finishes it
      expect(vmRow.metadata.provision_failures.stop_requested).toBe(true);
      expect(events.map((e) => e.action)).not.toContain("provision_failed");
      for (let i = 3; i <= 5; i += 1) {
        await work("reconcile", spaced(i));
      }
      expect(vmRow).toMatchObject({
        state: "stopped",
        desired_state: "stopped",
        billing_state: "stopped",
        error: `could not start after ${PROVISION_FAILURE_LIMIT} attempts: Error: provider exploded`,
      });
      expect(vmRow.metadata.provision_failures).toBeUndefined();
      expect(
        events.filter((e) => e.action === "provision_failed"),
      ).toHaveLength(1);
      expect(providerStops()).toBe(0);
      expect(billingCalls).toEqual([]);
      expect(log).toContain("billing:closed");
    },
  );

  it.each(["gcp", "nebius"] as const)(
    "%s: before any create, whose billing succeeds at once, opens nothing",
    async (provider) => {
      vmRow = vm(provider);
      createFailures = PROVISION_FAILURE_LIMIT;
      await expect(work("provision", spaced(0))).rejects.toThrow();
      await expect(work("reconcile", spaced(1))).rejects.toThrow();
      await work("reconcile", spaced(2));
      expect(vmRow).toMatchObject({
        state: "stopped",
        desired_state: "stopped",
        billing_state: "stopped",
      });
      expect(vmRow.metadata.provision_failures).toBeUndefined();
      expect(billingCalls).toEqual([]);
      expect(log).toContain("billing:closed");
    },
  );

  it.each(["gcp", "nebius"] as const)(
    "%s: with an instance stopped at the provider, too",
    async (provider) => {
      vmRow = vm(provider);
      await expect(work("provision", spaced(0))).rejects.toThrow();
      await expect(work("reconcile", spaced(1))).rejects.toThrow();
      stoppedBillingError = new Error("purchases unavailable");
      await expect(work("reconcile", spaced(2))).rejects.toThrow(
        "purchases unavailable",
      );
      expect(vmRow.billing_state).toBe("running");
      expect(vmRow.metadata.provision_failures.stop_requested).toBe(true);
      for (let i = 3; i <= 5; i += 1) {
        await work("reconcile", spaced(i));
      }
      expect(vmRow).toMatchObject({
        state: "stopped",
        desired_state: "stopped",
        billing_state: "stopped",
        error: giveUpError,
      });
      expect(vmRow.metadata.provision_failures).toBeUndefined();
      expect(
        events.filter((e) => e.action === "provision_failed"),
      ).toHaveLength(1);
    },
  );
});

describe("an owner's restart of a VM that was ready, by default", () => {
  it("that never comes up only alerts, and is never stopped", async () => {
    vmRow = vm("gcp", {
      state: "stopped",
      desired_state: "stopped",
      ready_at: new Date(T0 - 7_200_000),
      stopped_at: new Date(T0 - 3_600_000),
      billing_state: "stopped",
      stop_generation: 2,
      metadata: { provider_generation_provisioning: false, runtime: {} },
    });
    instances = [
      {
        id: "box-instance",
        name: "box-instance",
        status: "stopped",
        ip: "1.2.3.4",
      },
    ];
    const { provision_failures: _reset, ...metadata } = vmRow.metadata;
    vmRow = {
      ...vmRow,
      desired_state: "running",
      state: "starting",
      stop_generation: 3,
      metadata: { ...metadata, start_awaiting_ready: true },
    };
    await expect(work("start", spaced(0), "start-1")).rejects.toThrow(
      READINESS_ERROR,
    );
    for (let i = 1; i <= PROVISION_FAILURE_LIMIT + 1; i += 1) {
      await expect(work("reconcile", spaced(i))).rejects.toThrow(
        READINESS_ERROR,
      );
    }
    expect(vmRow).toMatchObject({ desired_state: "running" });
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(providerStops()).toBe(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].subject).toContain("lost readiness");
  });
});

it("each ready session's readiness loss is its own alert, within a generation", async () => {
  // ready (generation 1); it loses readiness, is ready again, and loses it
  // again: two alerts, with subjects that differ (deduplicated by subject)
  vmRow = vm("gcp");
  readinessOk = true;
  await work("provision", spaced(0));
  expect(vmRow.state).toBe("ready");
  readinessOk = false;
  instances[0].privateIp = "10.0.0.9";
  await expect(work("reconcile", spaced(1))).rejects.toThrow(READINESS_ERROR);
  readinessOk = true;
  await work("reconcile", spaced(2));
  expect(vmRow.state).toBe("ready");
  readinessOk = false;
  instances[0].privateIp = "10.0.0.10";
  await expect(work("reconcile", spaced(3))).rejects.toThrow(READINESS_ERROR);
  const subjects = alerts
    .map((a: any) => a.subject)
    .filter((subject: string) => subject.includes("lost readiness"));
  expect(subjects).toHaveLength(2);
  expect(new Set(subjects).size).toBe(2);
  expect(subjects.every((s: string) => s.includes("(generation 1,"))).toBe(
    true,
  );
});

describe("an owner's restart of a VM that was ready, with the per-start gate on", () => {
  withPerStartGiveUp();
  // a GCP VM that was ready, then stopped: its instance is kept, stopped
  function stoppedAfterReady() {
    vmRow = vm("gcp", {
      state: "stopped",
      desired_state: "stopped",
      ready_at: new Date(T0 - 3_600_000),
      billing_state: "stopped",
      stop_generation: 2,
      metadata: { provider_generation_provisioning: false, runtime: {} },
    });
    instances = [
      {
        id: "box-instance",
        name: "box-instance",
        status: "stopped",
        ip: "1.2.3.4",
      },
    ];
  }
  // the start request's own write (requestScheduledVmState)
  const ownerRestarts = () => {
    const { provision_failures: _reset, ...metadata } = vmRow.metadata;
    vmRow = {
      ...vmRow,
      desired_state: "running",
      state: "starting",
      error: null,
      stop_generation: vmRow.stop_generation + 1,
      metadata: { ...metadata, start_awaiting_ready: true },
    };
  };

  it("that never comes up gives up after the limit, stopping the instance first", async () => {
    stoppedAfterReady();
    ownerRestarts();
    await expect(work("start", spaced(0), "start-1")).rejects.toThrow(
      READINESS_ERROR,
    );
    // the instance runs again, but is billed as running only once ready
    expect(log).toContain("provider:start");
    expect(vmRow.billing_state).toBe("stopped");
    for (let i = 1; i <= 2; i += 1) {
      await expect(work("reconcile", spaced(i))).rejects.toThrow(
        READINESS_ERROR,
      );
      expect(vmRow.metadata.provision_failures.count).toBe(i);
    }
    // a replay of the same start work neither resets nor adds
    await expect(work("start", spaced(3), "start-1")).rejects.toThrow(
      READINESS_ERROR,
    );
    expect(vmRow.metadata.provision_failures.count).toBe(2);
    await work("reconcile", spaced(4));
    expectProviderFirstStop({ stopKeepsInstance: true });
    expect(alerts).toEqual([]);
    // never ready, so never billed as running
    expect(billingCalls.filter((c) => c.billing_state === "running")).toEqual(
      [],
    );
  });

  it("that comes up is billed as running from when it is ready; losing readiness later in the same start only alerts", async () => {
    stoppedAfterReady();
    ownerRestarts();
    // started at spaced(0), not ready yet; ready at spaced(1)
    await expect(work("start", spaced(0), "start-1")).rejects.toThrow(
      READINESS_ERROR,
    );
    expect(vmRow.billing_state).toBe("stopped");
    readinessOk = true;
    await work("reconcile", spaced(1));
    expect(vmRow).toMatchObject({ state: "ready", billing_state: "running" });
    expect(billingCalls.filter((c) => c.billing_state === "running")).toEqual([
      { billing_state: "running", started_at: new Date(spaced(1)) },
    ]);
    expect(vmRow.metadata.start_awaiting_ready).toBeUndefined();
    // later, its private address changes and its readiness check fails
    readinessOk = false;
    instances[0].privateIp = "10.0.0.9";
    for (let i = 2; i <= PROVISION_FAILURE_LIMIT + 1; i += 1) {
      await expect(work("reconcile", spaced(i))).rejects.toThrow(
        READINESS_ERROR,
      );
    }
    expect(vmRow).toMatchObject({
      desired_state: "running",
      billing_state: "running",
    });
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(providerStops()).toBe(0);
    expect(alerts).toHaveLength(1);
  });
});

// As on main: a stopped-billing call that failed is billed, when retried,
// from the retry's own time (backdating it to the provider's stop is left
// to a ledger with receipts and fences).
describe("a give-up's stopped billing, retried, bills from the retry", () => {
  const HOUR = 3_600_000;
  const stoppedBilling = () =>
    billingCalls.filter((c) => c.billing_state === "stopped");

  it.each(["gcp", "nebius"] as const)(
    "%s: a stopped-billing call retried an hour later bills from then",
    async (provider) => {
      vmRow = vm(provider);
      await expect(work("provision", spaced(0))).rejects.toThrow();
      await expect(work("reconcile", spaced(1))).rejects.toThrow();
      stoppedBillingError = new Error("purchases unavailable");
      // the provider stops the instance at spaced(2)
      await expect(work("reconcile", spaced(2))).rejects.toThrow(
        "purchases unavailable",
      );
      expect(stoppedBilling()).toEqual([]);
      await work("reconcile", spaced(2) + HOUR);
      expect(stoppedBilling()).toEqual([
        { billing_state: "stopped", started_at: new Date(spaced(2) + HOUR) },
      ]);
      expect(vmRow).toMatchObject({
        state: "stopped",
        billing_state: "stopped",
        stopped_at: new Date(spaced(2)),
      });
      expect(vmRow.metadata.provision_failures).toBeUndefined();
    },
  );

  it("a restart's give-up bills from the retry, and keeps the earlier stopped_at, as main", async () => {
    process.env[PER_START_GIVE_UP_ENV] = "1";
    // stopped at T0 - 1 h, restarted at spaced(0), never ready
    vmRow = vm("gcp", {
      state: "stopped",
      desired_state: "stopped",
      ready_at: new Date(T0 - 2 * HOUR),
      stopped_at: new Date(T0 - HOUR),
      billing_state: "stopped",
      stop_generation: 2,
      metadata: { provider_generation_provisioning: false, runtime: {} },
    });
    instances = [
      {
        id: "box-instance",
        name: "box-instance",
        status: "stopped",
        ip: "1.2.3.4",
      },
    ];
    const { provision_failures: _reset, ...metadata } = vmRow.metadata;
    vmRow = {
      ...vmRow,
      desired_state: "running",
      state: "starting",
      stop_generation: 3,
      metadata: { ...metadata, start_awaiting_ready: true },
    };
    await expect(work("start", spaced(0), "start-1")).rejects.toThrow(
      READINESS_ERROR,
    );
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    await expect(work("reconcile", spaced(2))).rejects.toThrow();
    stoppedBillingError = new Error("purchases unavailable");
    await expect(work("reconcile", spaced(3))).rejects.toThrow(
      "purchases unavailable",
    );
    await work("reconcile", spaced(3) + HOUR);
    expect(stoppedBilling()).toEqual([
      { billing_state: "stopped", started_at: new Date(spaced(3) + HOUR) },
    ]);
    expect(vmRow).toMatchObject({
      state: "stopped",
      billing_state: "stopped",
      stopped_at: new Date(T0 - HOUR),
    });
  });
});

// No stored time is ever a billing start: every stopped billing call bills
// from its own time (the VM's stopped_at, the give-up's failure time and the
// provider's stop are records only).
describe("a stopped purchase starts at its billing call", () => {
  const HOUR = 3_600_000;
  const stoppedBilling = () =>
    billingCalls.filter((c) => c.billing_state === "stopped");

  it("a normal stop, with an earlier stopped_at", async () => {
    vmRow = vm("gcp", {
      state: "ready",
      desired_state: "stopped",
      ready_at: new Date(T0 - 2 * HOUR),
      stopped_at: new Date(T0 - HOUR),
      billing_state: "running",
      metadata: { runtime: {} },
    });
    instances = [
      {
        id: "box-instance",
        name: "box-instance",
        status: "running",
        ip: "1.2.3.4",
      },
    ];
    await work("stop", spaced(5));
    expect(providerStops()).toBe(1);
    expect(stoppedBilling()).toEqual([
      { billing_state: "stopped", started_at: new Date(spaced(5)) },
    ]);
  });

  it("a give-up with no instance (an accepted create's, now gone), its billing retried an hour later", async () => {
    vmRow = vm("gcp", { metadata: { boot_storage_generation: 1 } });
    createFailures = 100;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    stoppedBillingError = new Error("purchases unavailable");
    await expect(work("reconcile", spaced(2))).rejects.toThrow(
      "purchases unavailable",
    );
    expect(vmRow.metadata.provision_failures?.stop_requested).toBe(true);
    await work("reconcile", spaced(2) + HOUR);
    expect(stoppedBilling()).toEqual([
      { billing_state: "stopped", started_at: new Date(spaced(2) + HOUR) },
    ]);
    expect(vmRow.metadata.provision_failures).toBeUndefined();
  });
});

describe("a give-up whose stopped billing keeps failing", () => {
  const HOUR = 3_600_000;
  const pendingAlerts = () =>
    alerts.filter((a: any) => a.subject.includes("still unfinished"));

  it("alerts once it has been unfinished for an hour, and only once", async () => {
    vmRow = vm("gcp");
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    const retry = async (at: number) => {
      stoppedBillingError = new Error("purchases unavailable");
      await expect(work("reconcile", at)).rejects.toThrow(
        "purchases unavailable",
      );
    };
    await retry(spaced(2)); // given up at spaced(2); billing fails
    await retry(spaced(2) + HOUR / 2);
    expect(pendingAlerts()).toHaveLength(0);
    await retry(spaced(2) + HOUR + 1_000);
    expect(pendingAlerts()).toHaveLength(1);
    expect(pendingAlerts()[0].subject).toContain(vmRow.id);
    await retry(spaced(2) + 2 * HOUR);
    expect(pendingAlerts()).toHaveLength(1);
    // the first retry that succeeds finishes it
    await work("reconcile", spaced(2) + 3 * HOUR);
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(vmRow.billing_state).toBe("stopped");
  });

  // given up at spaced(2), its stopped billing failing
  async function unfinishedGiveUp() {
    vmRow = vm("gcp");
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    stoppedBillingError = new Error("purchases unavailable");
    await expect(work("reconcile", spaced(2))).rejects.toThrow(
      "purchases unavailable",
    );
    expect(vmRow.metadata.provision_failures?.stop_requested).toBe(true);
  }

  it("alerts exactly once while the provider inspection keeps failing", async () => {
    await unfinishedGiveUp();
    inspectError = new Error("provider API unavailable");
    for (const at of [HOUR / 2, 2 * HOUR, 3 * HOUR, 30 * HOUR]) {
      await expect(work("reconcile", spaced(2) + at)).rejects.toThrow(
        "provider API unavailable",
      );
    }
    expect(pendingAlerts()).toHaveLength(1);
  });

  it("alerts exactly once while the provider reports the stop still in progress", async () => {
    await unfinishedGiveUp();
    instances[0].status = "stopping";
    for (const at of [HOUR / 2, 2 * HOUR, 3 * HOUR, 30 * HOUR]) {
      await work("reconcile", spaced(2) + at);
    }
    expect(vmRow.metadata.provision_failures?.stop_requested).toBe(true);
    expect(pendingAlerts()).toHaveLength(1);
  });

  it("a failed send is tried again by the next reconcile", async () => {
    await unfinishedGiveUp();
    inspectError = new Error("provider API unavailable");
    alertFailures = 1;
    await expect(work("reconcile", spaced(2) + 2 * HOUR)).rejects.toThrow();
    expect(pendingAlerts()).toHaveLength(0);
    expect(
      vmRow.metadata.provision_failures.alerted_unfinished,
    ).toBeUndefined();
    await expect(work("reconcile", spaced(2) + 3 * HOUR)).rejects.toThrow();
    expect(pendingAlerts()).toHaveLength(1);
    expect(alertAttempts).toBe(2);
  });

  it("alerts when it is finished late (the retry that succeeds)", async () => {
    await unfinishedGiveUp();
    await work("reconcile", spaced(2) + 2 * HOUR);
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(vmRow.billing_state).toBe("stopped");
    expect(pendingAlerts()).toHaveLength(1);
  });

  it("each instance generation's give-up gets its own alert", async () => {
    await unfinishedGiveUp();
    await work("reconcile", spaced(2) + 2 * HOUR);
    expect(pendingAlerts()).toHaveLength(1);
    // a later generation of the same VM is given up too, and stays
    // unfinished
    vmRow = {
      ...vmRow,
      instance_generation: vmRow.instance_generation + 1,
      desired_state: "stopped",
      state: "stopped",
      metadata: {
        ...vmRow.metadata,
        provision_failures: {
          count: PROVISION_FAILURE_LIMIT,
          last_at: new Date(spaced(2) + 3 * HOUR).toISOString(),
          last_error: "Error: provider exploded",
          stop_requested: true,
        },
      },
    };
    inspectError = new Error("provider API unavailable");
    await expect(work("reconcile", spaced(2) + 5 * HOUR)).rejects.toThrow(
      "provider API unavailable",
    );
    const subjects = pendingAlerts().map((a: any) => a.subject);
    expect(subjects).toHaveLength(2);
    // (admin alerts are deduplicated by subject)
    expect(new Set(subjects).size).toBe(2);
    expect(subjects[0]).toContain("(generation 1,");
    expect(subjects[1]).toContain("(generation 2,");
  });
});

it("a stop and new start during a readiness check: the old check does not mark the new start ready", async () => {
  vmRow = vm("gcp", { stop_generation: 1 });
  readinessOk = true;
  duringReadinessCheck = () => {
    // the owner stops (stop_generation 2) and starts again (3)
    const { provision_failures: _reset, ...metadata } = vmRow.metadata;
    vmRow = {
      ...vmRow,
      desired_state: "running",
      state: "starting",
      stop_generation: 3,
      metadata: { ...metadata, start_awaiting_ready: true },
    };
  };
  await work("provision", spaced(0));
  expect(vmRow.state).not.toBe("ready");
  expect(vmRow.ready_at).toBeUndefined();
  expect(vmRow.metadata.start_awaiting_ready).toBe(true);
});
