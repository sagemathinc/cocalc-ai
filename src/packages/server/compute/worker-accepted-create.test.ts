/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Once the provider accepts a create, the id it assigned is never lost: it
// is saved on the VM before anything else after the provider's answer can
// fail (the work heartbeat, a read), with transient database errors retried
// in place. A create whose id was never confirmed (its answer, or every
// write of its id, was lost) is resolved at the provider by the instance's
// name, where it was sent, before a stop, a give-up or another create; until
// it is, nothing else is sent and the VM is never marked stopped, and an
// admin is alerted once per generation if the lookup fails. A later stop or
// give-up reaches the new instance by its id, also when the VM still had the
// previous generation's id. Runs the real work handler against a small fake
// provider (a list of instances, created under the VM's instance name).

import type { ComputeVmRow } from "./types";

// `unlisted`: made, but not in the provider's listing yet (listings are
// eventually consistent)
// `deleting`: the previous generation's instance, still listed but never
// adopted by a create
type FakeInstance = {
  id: string;
  name: string;
  status: "running" | "stopped";
  zone?: string | null;
  unlisted?: boolean;
  deleting?: boolean;
};
let instances: FakeInstance[] = [];
let createCalls = 0;
// creates the provider makes, and whose answer is then lost
let createAnswersLost = 0;
// the instance the next create makes is not listed yet
let createUnlisted = false;
// the provider refuses the next create for lack of capacity (after it was
// sent, or before)
let createRefused: boolean | "before-send" = false;
let loseLeaseDuringCreate = false;
// runs inside the provider's create: before it sends (`beforeSend`), or
// after it made the instance
let beforeCreateSends: (() => void) | undefined;
let afterNextRead: (() => void) | undefined;
// runs while the VM's public address is allocated (before the create)
let duringAddress: (() => void) | undefined;
// the provider account of the credentials a create is sent with
let sendAccount: string | undefined = "project-1";
let afterCreateMade: (() => void) | undefined;
let lookupError: Error | undefined;
// runs while a lookup is under way
let duringLookup: (() => void) | undefined;
const lookupScopes: any[] = [];
const lookupExcludes: string[][] = [];
// the next writes of an instance id (by the create's answer, or by a lookup
// by name) fail with this SQLSTATE
let idWriteConflicts:
  | { code: string; times: number; by?: "create" | "name" }
  | undefined;
let alertFailures = 0;
let alertHangs = false;
let releaseHungAlert: (() => void) | undefined;
let alertAttempts = 0;
// the readiness check over SSH succeeds (else it never does)
let sshReady = false;
// the lease is lost while DNS is published
let dnsLosesLease = false;
// the next provider stop fails, retryably
let providerStopFails: Error | undefined;
// the first work heartbeat, or VM read, after a create fails
let heartbeatAfterCreateError: Error | undefined;
let readAfterCreateError: Error | undefined;
let vmRow: any;
const log: string[] = [];
const alerts: any[] = [];
const events: any[] = [];

const READINESS_ERROR = "SSH readiness timed out: connection refused";

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  // as the real one: a failure throws (errorOnFail), and a subject already
  // sent is dropped (dedupBySubject)
  default: async (alert: any) => {
    if (alertHangs) {
      return await new Promise<void>((resolve) => {
        releaseHungAlert = resolve;
      });
    }
    alertAttempts += 1;
    if (alertFailures > 0) {
      alertFailures -= 1;
      throw new Error("messages unavailable");
    }
    if (alerts.some((a) => a.subject === alert.subject)) return;
    alerts.push(alert);
  },
}));
jest.mock("./db", () => {
  const actual = jest.requireActual("./db");
  // as the database does: a write under a lost lease is refused
  const { requireCurrentComputeWorkLease } = jest.requireActual("./work-lease");
  const lastProviderCall = () =>
    [...log].reverse().find((e) => e.startsWith("provider:"));
  const writeVm = (patch: any) => {
    vmRow = { ...vmRow, ...patch };
    log.push(`vm:${Object.keys(patch).sort().join(",")}`);
    return vmRow;
  };
  return {
    ...actual,
    getComputeVmById: async () => {
      if (readAfterCreateError && lastProviderCall() === "provider:create") {
        const err = readAfterCreateError;
        readAfterCreateError = undefined;
        throw err;
      }
      const row = vmRow;
      // an owner write landing right after this read
      const inject = afterNextRead;
      afterNextRead = undefined;
      inject?.();
      return row;
    },
    renewCurrentComputeWorkLease: async () => {
      if (
        heartbeatAfterCreateError &&
        lastProviderCall() === "provider:create"
      ) {
        const err = heartbeatAfterCreateError;
        heartbeatAfterCreateError = undefined;
        throw err;
      }
      // (the work row is not in a database here: a held lease renews, a
      // lost one fails)
      requireCurrentComputeWorkLease();
    },
    updateComputeVm: async (_id: string, patch: any) => {
      requireCurrentComputeWorkLease();
      return writeVm(patch);
    },
    updateComputeVmIf: async (
      _id: string,
      applies: (vm: any) => boolean,
      updates: (vm: any) => any,
    ) => {
      requireCurrentComputeWorkLease();
      if (!applies(vmRow)) return { vm: vmRow, applied: false };
      const patch = updates(vmRow);
      if (
        idWriteConflicts &&
        idWriteConflicts.times > 0 &&
        patch.provider_instance_id &&
        patch.metadata?.provider_create?.resolved_by ===
          (idWriteConflicts.by ?? "create")
      ) {
        idWriteConflicts.times -= 1;
        const { code } = idWriteConflicts;
        throw Object.assign(new Error(`lock conflict ${code}`), { code });
      }
      return { vm: writeVm(patch), applied: true };
    },
    updateComputeVmProviderObservation: async () => vmRow,
    // (the maintenance pass's delivery of queued alerts)
    listComputeVmsWithQueuedAlerts: async () =>
      vmRow?.metadata?.pending_alerts ? [vmRow] : [],
    insertComputeInstance: async () => undefined,
    updateComputeInstance: async () => undefined,
    appendComputeEvent: async (event: any) => {
      events.push(event);
    },
    enqueueComputeWork: async (work: any) => {
      log.push(`enqueue:${work.action}`);
    },
  };
});
// (a delete detaches the VM's volumes; there are none here)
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
  withComputeVmControllerIdentity: async () => {
    if (sshReady) return;
    throw new Error(READINESS_ERROR);
  },
  deleteComputeVmSshIdentity: async () => undefined,
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  ensureUnproxiedAddressDns: async () => {
    if (dnsLosesLease) {
      dnsLosesLease = false;
      const { ComputeWorkLeaseLostError, markCurrentComputeWorkLeaseLost } =
        jest.requireActual("./work-lease");
      markCurrentComputeWorkLeaseLost();
      throw new ComputeWorkLeaseLostError();
    }
    return { record_id: "dns-1" };
  },
  deleteHostDns: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async (opts: any) => {
    log.push(`billing:${opts.billing_state}`);
  },
  closeDedicatedHostPurchaseSessionForAccount: async () => {
    log.push("billing:closed");
  },
}));
jest.mock("./provider", () => {
  const actual = jest.requireActual("./provider");
  const { markCurrentComputeWorkLeaseLost } =
    jest.requireActual("./work-lease");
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
      log.push(`provider:inspect:${vm.provider_instance_id}`);
      const instance = instanceOf(vm);
      if (!instance) return { status: "missing", instance: undefined };
      return {
        status: instance.status,
        instance: {
          instance_id: instance.id,
          public_ip: "1.2.3.4",
          status: instance.status,
        },
      };
    },
    findProviderComputeInstanceIdByName: async (
      vm: ComputeVmRow,
      scope: any,
      exclude: string[] = [],
    ) => {
      log.push("provider:find");
      lookupScopes.push(scope);
      lookupExcludes.push(exclude);
      duringLookup?.();
      if (lookupError) throw lookupError;
      return actual.pickProviderInstanceIdByName(
        instances
          .filter(
            (i) =>
              !i.unlisted &&
              !exclude.includes(i.id) &&
              (!scope?.zone || !i.zone || i.zone === scope.zone),
          )
          .map((i) => ({ instance_id: i.id, name: i.name })),
        nameOf(vm),
      );
    },
    startProviderComputeVm: async (vm: ComputeVmRow) => {
      log.push(`provider:start:${vm.provider_instance_id}`);
      const instance = instanceOf(vm);
      if (instance) instance.status = "running";
    },
    ensureProviderComputePublicAddress: async () => {
      duringAddress?.();
      return { id: "addr-1", ip: "1.2.3.4" };
    },
    releaseProviderComputePublicAddress: async () => undefined,
    ensureProviderComputeSshAccess: async () => undefined,
    // As Nebius: an instance of the VM's name is adopted, else one is made
    // with an id the provider assigns.
    createProviderComputeVm: async (
      vm: ComputeVmRow,
      _volume: unknown,
      opts?: {
        beforeSend?: (sent: { account?: string }) => Promise<void>;
      },
    ) => {
      createCalls += 1;
      beforeCreateSends?.();
      if (createRefused === "before-send") {
        createRefused = false;
        const { ComputeCapacityError } =
          jest.requireActual("./providers/types");
        throw new ComputeCapacityError(vm.machine_type, vm.region);
      }
      await opts?.beforeSend?.({ account: sendAccount });
      log.push("provider:create");
      if (createRefused) {
        createRefused = false;
        const { ComputeCapacityError } =
          jest.requireActual("./providers/types");
        throw new ComputeCapacityError(vm.machine_type, vm.region);
      }
      const name = nameOf(vm);
      let instance = instances.find((i) => i.name === name && !i.deleting);
      if (!instance) {
        instance = {
          // (a GCP instance's id is its name)
          id: vm.provider === "gcp" ? name : `${name}-id-${createCalls}`,
          name,
          status: "running",
          zone: vm.zone,
          unlisted: createUnlisted,
        };
        instances.push(instance);
      }
      afterCreateMade?.();
      if (loseLeaseDuringCreate) markCurrentComputeWorkLeaseLost();
      if (createAnswersLost > 0) {
        createAnswersLost -= 1;
        throw new Error("provider timed out");
      }
      return { instance_id: instance.id, public_ip: "1.2.3.4" };
    },
    // a Nebius stop deletes the instance
    stopProviderComputeVm: async (vm: ComputeVmRow) => {
      log.push(`provider:stop:${vm.provider_instance_id}`);
      if (providerStopFails) {
        const err = providerStopFails;
        providerStopFails = undefined;
        throw err;
      }
      const instance = instanceOf(vm);
      instances = instances.filter((i) => i !== instance);
    },
    detachNebiusComputeVmForIntentionalStop: async () => undefined,
    deleteProviderComputeVm: async (vm: ComputeVmRow) => {
      log.push(`provider:delete:${vm.provider_instance_id}`);
      const instance = instanceOf(vm);
      instances = instances.filter((i) => i !== instance);
    },
  };
});

import {
  ACCEPTED_CREATE_WRITE_ATTEMPTS,
  deliverQueuedComputeAlerts,
  handleComputeWork,
  PROVIDER_CREATE_SETTLE_MS,
  PROVISION_FAILURE_LIMIT,
  PROVISION_FAILURE_SPACING_MS,
  RetryableComputeWorkError,
} from "./worker";
import {
  ComputeWorkLeaseLostError,
  runWithComputeWorkLease,
} from "./work-lease";

const rate = {
  hourly_cost_usd: "0.010000",
  pricing_snapshot: { version: 1, components: [] },
};
const T0 = Date.parse("2026-12-12T00:00:00Z");
const spaced = (i: number) => T0 + i * PROVISION_FAILURE_SPACING_MS;

// A Nebius VM: its instance name is fixed, and the provider assigns each
// generation's instance an id.
function nebiusVm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    machine_type: "m",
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
      provider_instance_name: "box-instance",
      billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
      ...(overrides.metadata ?? {}),
    },
  };
}

// The first create: the VM's id is provisional (its instance name).
const firstCreate = (metadata: any = {}) => nebiusVm({ metadata });
// A replacement generation: the VM was ready, and its previous generation's
// instance (whose id the VM still has) is gone.
const replacement = (metadata: any = {}) =>
  nebiusVm({
    ready_at: new Date(T0 - 3_600_000),
    provider_instance_id: "box-instance-id-prior",
    metadata: { provider_generation_provisioning: false, ...metadata },
  });
const cases = [
  ["the first create", firstCreate, 1],
  ["a replacement generation", replacement, 2],
] as const;

// A work, then the maintenance pass that delivers the alerts it queued.
const work = async (action: string, at: number) => {
  jest.setSystemTime(at);
  try {
    return await handleComputeWork({
      id: "w",
      resource_kind: "vm",
      resource_id: vmRow.id,
      action,
      idempotency_key: `${action}-${at}`,
    } as any);
  } finally {
    await deliverQueuedComputeAlerts();
  }
};
const NEW_ID = "box-instance-id-1";
const providerCalls = () => log.filter((e) => e.startsWith("provider:"));

// The VM, given up on or stopped, stopped the new instance by its id.
function expectNewInstanceStopped() {
  expect(log).toContain(`provider:stop:${NEW_ID}`);
  expect(instances).toEqual([]);
  expect(vmRow).toMatchObject({
    state: "stopped",
    desired_state: "stopped",
    provider_instance_id: NEW_ID,
  });
}

// Reconciles, spaced, until the give-up stopped the VM.
async function reconcileUntilGivenUp(from: number) {
  for (let i = from; i < from + PROVISION_FAILURE_LIMIT + 1; i += 1) {
    if (vmRow.state === "stopped") return;
    await work("reconcile", spaced(i)).catch(() => undefined);
  }
}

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
  createAnswersLost = 0;
  createUnlisted = false;
  createRefused = false;
  loseLeaseDuringCreate = false;
  beforeCreateSends = undefined;
  afterNextRead = undefined;
  duringAddress = undefined;
  sendAccount = "project-1";
  afterCreateMade = undefined;
  lookupError = undefined;
  duringLookup = undefined;
  lookupScopes.length = 0;
  lookupExcludes.length = 0;
  idWriteConflicts = undefined;
  alertFailures = 0;
  alertHangs = false;
  alertAttempts = 0;
  sshReady = false;
  dnsLosesLease = false;
  providerStopFails = undefined;
  heartbeatAfterCreateError = undefined;
  readAfterCreateError = undefined;
  log.length = 0;
  alerts.length = 0;
  events.length = 0;
});
afterEach(() => {
  releaseHungAlert?.();
  releaseHungAlert = undefined;
  jest.useRealTimers();
});

describe.each(cases)("%s", (_label, makeVm, generation) => {
  // Each failure lands after the provider accepted the create: the id it
  // assigned is already saved, and the give-up stops the new instance.
  it.each([
    [
      "a lock conflict (40P01) on the id write is retried in place, not counted",
      () => {
        idWriteConflicts = { code: "40P01", times: 1 };
      },
      READINESS_ERROR,
    ],
    [
      "the work heartbeat after the create fails",
      () => {
        heartbeatAfterCreateError = new Error("Connection terminated");
      },
      "Connection terminated",
    ],
    [
      "the VM read after the create fails",
      () => {
        readAfterCreateError = new Error("Connection terminated");
      },
      "Connection terminated",
    ],
  ])("%s: the assigned id is saved first", async (_case, inject, error) => {
    vmRow = makeVm();
    inject();
    await expect(work("provision", spaced(0))).rejects.toThrow(error);
    expect(vmRow.instance_generation).toBe(generation);
    expect(vmRow.provider_instance_id).toBe(NEW_ID);
    expect(vmRow.metadata.provider_create).toMatchObject({
      generation,
      state: "confirmed",
      instance_id: NEW_ID,
      resolved_by: "create",
    });
    // (the lock conflict was retried within the attempt: one failure only,
    // the readiness check's)
    expect(vmRow.metadata.provision_failures.count).toBe(1);
    await reconcileUntilGivenUp(1);
    expect(createCalls).toBe(1);
    expectNewInstanceStopped();
    expect(alerts).toEqual([]);
  });

  it("an id write that conflicts every time: retried later, uncounted, and a stop finds the instance by name", async () => {
    vmRow = makeVm();
    idWriteConflicts = { code: "40001", times: ACCEPTED_CREATE_WRITE_ATTEMPTS };
    const failed = work("provision", spaced(0));
    await expect(failed).rejects.toBeInstanceOf(RetryableComputeWorkError);
    await expect(failed).rejects.toThrow("40001");
    expect(idWriteConflicts.times).toBe(0);
    expect(vmRow.provider_instance_id).not.toBe(NEW_ID);
    expect(vmRow.metadata.provider_create).toMatchObject({
      generation,
      state: "pending",
    });
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(instances.map(({ id }) => id)).toEqual([NEW_ID]);
    // the owner stops it
    vmRow = { ...vmRow, desired_state: "stopped" };
    await work("stop", spaced(1));
    expect(vmRow.metadata.provider_create).toMatchObject({
      state: "confirmed",
      instance_id: NEW_ID,
      resolved_by: "name",
    });
    expectNewInstanceStopped();
  });

  it("a give-up while the create's answer was lost: the instance is found by name and stopped", async () => {
    vmRow = makeVm({
      provision_failures: {
        count: PROVISION_FAILURE_LIMIT - 1,
        last_at: new Date(T0 - 3_600_000).toISOString(),
      },
    });
    createAnswersLost = 1;
    await work("provision", spaced(0));
    expect(log).toContain("provider:find");
    expectNewInstanceStopped();
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    // the id was confirmed, so no unconfirmed-instance alert
    expect(alerts).toEqual([]);
  });

  it("a give-up whose created instance cannot be looked up: one alert, the VM is not marked stopped, and the give-up is kept until the lookup works", async () => {
    vmRow = makeVm({
      provision_failures: {
        count: PROVISION_FAILURE_LIMIT - 1,
        last_at: new Date(T0 - 3_600_000).toISOString(),
      },
    });
    createAnswersLost = 1;
    lookupError = new Error("provider API unavailable");
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "provider API unavailable",
    );
    const expectNotStopped = () => {
      expect(vmRow.desired_state).toBe("stopped");
      expect(vmRow.state).not.toBe("stopped");
      expect(vmRow.metadata.provision_failures.stop_requested).toBe(true);
      expect(vmRow.metadata.provider_create.state).toBe("pending");
      expect(instances.map(({ id }) => id)).toEqual([NEW_ID]);
      expect(log.filter((e) => e.startsWith("provider:stop"))).toEqual([]);
      expect(log).not.toContain("billing:stopped");
    };
    expectNotStopped();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].subject).toContain(`generation ${generation}`);
    expect(alerts[0].subject).toContain(vmRow.id);
    expect(alerts[0].body).toContain("'box-instance'");
    // later passes retry, without alerting again
    for (let i = 1; i <= 2; i += 1) {
      await expect(work("reconcile", spaced(i))).rejects.toThrow(
        "provider API unavailable",
      );
    }
    expectNotStopped();
    expect(alerts).toHaveLength(1);
    // once the provider answers, the give-up finishes
    lookupError = undefined;
    await work("reconcile", spaced(3));
    expectNewInstanceStopped();
    expect(vmRow.metadata.provision_failures).toBeUndefined();
  });

  it("a lost work lease at the id write: the id is saved, the work is rejected, and nothing further happens", async () => {
    vmRow = makeVm();
    loseLeaseDuringCreate = true;
    jest.setSystemTime(spaced(0));
    const failed = runWithComputeWorkLease(
      { id: "w", worker_id: "worker-1", attempt: 1 },
      () =>
        handleComputeWork({
          id: "w",
          resource_kind: "vm",
          resource_id: vmRow.id,
          action: "provision",
          idempotency_key: "provision",
        } as any),
    );
    await expect(failed).rejects.toBeInstanceOf(ComputeWorkLeaseLostError);
    expect(vmRow.provider_instance_id).toBe(NEW_ID);
    expect(vmRow.metadata.provider_create).toMatchObject({
      generation,
      state: "confirmed",
      instance_id: NEW_ID,
    });
    // after the create: its id write, and the reconcile that follows up a
    // create answered after the lease was lost; nothing else
    const afterCreate = log.slice(log.indexOf("provider:create") + 1);
    expect(afterCreate).toEqual([
      "vm:metadata,provider_instance_id",
      "enqueue:reconcile",
    ]);
    expect(vmRow.state).toBe("provisioning");
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(providerCalls()).toEqual(["provider:create"]);
  });
});

describe("a reconcile of a stopped VM whose create's answer was lost", () => {
  it("finds the instance by name and stops it, instead of marking the VM stopped by the previous generation's id", async () => {
    vmRow = replacement();
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "provider timed out",
    );
    expect(vmRow.provider_instance_id).toBe("box-instance-id-prior");
    expect(vmRow.metadata.provider_create.state).toBe("pending");
    // the owner stops the VM; a reconcile picks it up
    vmRow = { ...vmRow, desired_state: "stopped", state: "failed" };
    await work("reconcile", spaced(1));
    expectNewInstanceStopped();
  });

  it("(control) a create that made no instance: not listed after the settle time, the VM is stopped as before", async () => {
    vmRow = replacement();
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    // (the provider never kept the instance)
    instances = [];
    vmRow = { ...vmRow, desired_state: "stopped", state: "failed" };
    // not listed, but too soon to tell: nothing is written
    await expect(work("reconcile", spaced(1))).rejects.toThrow(
      "is not found by its name 'box-instance' yet",
    );
    expect(vmRow.state).toBe("failed");
    expect(vmRow.metadata.provider_create.state).toBe("pending");
    await work("reconcile", spaced(0) + PROVIDER_CREATE_SETTLE_MS);
    expect(vmRow).toMatchObject({ state: "stopped", desired_state: "stopped" });
    expect(vmRow.metadata.provider_create.state).toBe("absent");
    // taken as never made: an alert, once
    expect(alerts).toHaveLength(1);
    expect(alerts[0].subject).toContain("was never listed");
    expect(alerts[0].subject).toContain("generation 2");
    // marked absent: later passes do not look it up again
    log.length = 0;
    await work("reconcile", spaced(0) + PROVIDER_CREATE_SETTLE_MS + 60_000);
    expect(log).not.toContain("provider:find");
  });
});

describe.each(cases)(
  "%s: an accepted create the provider does not list yet",
  (_label, makeVm, generation) => {
    it("a give-up within the settle time: not marked stopped, the give-up kept, and the instance stopped once it is listed", async () => {
      vmRow = makeVm({
        provision_failures: {
          count: PROVISION_FAILURE_LIMIT - 1,
          last_at: new Date(T0 - 3_600_000).toISOString(),
        },
      });
      createAnswersLost = 1;
      createUnlisted = true;
      await expect(work("provision", spaced(0))).rejects.toThrow(
        "is not found by its name 'box-instance' yet",
      );
      const expectNotStopped = () => {
        expect(vmRow.desired_state).toBe("stopped");
        expect(vmRow.state).not.toBe("stopped");
        expect(vmRow.metadata.provision_failures.stop_requested).toBe(true);
        expect(vmRow.metadata.provider_create).toMatchObject({
          generation,
          state: "pending",
        });
        expect(log.filter((e) => e.startsWith("provider:stop"))).toEqual([]);
        expect(log).not.toContain("billing:stopped");
      };
      expectNotStopped();
      // a later pass, still within the settle time and still not listed
      await expect(work("reconcile", spaced(1))).rejects.toThrow(
        "not found by its name",
      );
      expectNotStopped();
      // not an unresolvable lookup: no alert
      expect(alerts).toEqual([]);
      // the provider lists it now: found by name, and stopped by its id
      instances[0].unlisted = false;
      await work("reconcile", spaced(2));
      expectNewInstanceStopped();
      expect(vmRow.metadata.provider_create).toMatchObject({
        state: "confirmed",
        resolved_by: "name",
      });
      expect(vmRow.metadata.provision_failures).toBeUndefined();
    });

    it("no second create while the first is not listed: reconcile, start and a provision retry wait, then its instance is adopted", async () => {
      vmRow = makeVm();
      createAnswersLost = 1;
      createUnlisted = true;
      await expect(work("provision", spaced(0))).rejects.toThrow(
        "provider timed out",
      );
      expect(createCalls).toBe(1);
      // every path into a create waits, uncounted, through reconcile
      for (const [i, action] of [
        [1, "reconcile"],
        [2, "start"],
        [3, "provision"],
      ] as const) {
        const waiting = work(action, spaced(i));
        await expect(waiting).rejects.toThrow("not found by its name");
        await expect(waiting).rejects.toMatchObject({
          retryAction: "reconcile",
          failureState: null,
        });
      }
      expect(createCalls).toBe(1);
      expect(instances).toHaveLength(1);
      expect(vmRow.metadata.provider_create).toMatchObject({
        generation,
        state: "pending",
      });
      expect(vmRow.metadata.provision_failures.count).toBe(1);
      // listed now: a provision retry adopts it (no create), and reconciles
      instances[0].unlisted = false;
      const adopted = work("provision", spaced(4));
      await expect(adopted).rejects.toMatchObject({ retryAction: "reconcile" });
      expect(createCalls).toBe(1);
      expect(vmRow.provider_instance_id).toBe(NEW_ID);
      // reconcile brings up the adopted instance (its readiness fails here)
      await expect(work("reconcile", spaced(5))).rejects.toThrow(
        READINESS_ERROR,
      );
      expect(createCalls).toBe(1);
      expect(log).toContain(`provider:inspect:${NEW_ID}`);
      // and the owner's stop stops it
      vmRow = { ...vmRow, desired_state: "stopped" };
      await work("stop", spaced(6));
      expectNewInstanceStopped();
    });
  },
);

describe("a create the provider refused for lack of capacity", () => {
  it("made no instance: the create is marked absent, and nothing waits for a listing", async () => {
    vmRow = replacement();
    createRefused = true;
    await work("provision", spaced(0));
    expect(vmRow).toMatchObject({ state: "stopped", desired_state: "stopped" });
    expect(vmRow.metadata.provider_create).toMatchObject({
      state: "absent",
      resolved_by: "refusal",
    });
    await work("reconcile", spaced(1));
    expect(log).not.toContain("provider:find");
  });
});

describe("(scope) a lookup that cannot see the VM's scope", () => {
  it("is a lookup failure: an alert, and the VM is not marked stopped", async () => {
    vmRow = replacement();
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    lookupError = new Error("nebius parentId is required to list instances");
    vmRow = { ...vmRow, desired_state: "stopped", state: "failed" };
    // even past the settle time
    await expect(
      work("reconcile", spaced(0) + PROVIDER_CREATE_SETTLE_MS),
    ).rejects.toThrow("parentId is required");
    expect(vmRow.state).toBe("failed");
    expect(vmRow.metadata.provider_create.state).toBe("pending");
    expect(alerts).toHaveLength(1);
  });
});

describe("one pending create at a time", () => {
  // another worker's create of this generation, sent while this attempt
  // was getting ready to send its own
  const foreignPending = () => {
    vmRow = {
      ...vmRow,
      metadata: {
        ...vmRow.metadata,
        provider_create: {
          generation: vmRow.instance_generation,
          provider: "nebius",
          name: "box-instance",
          state: "pending",
          requested_at: new Date(spaced(0)).toISOString(),
          region: "eu-north1",
          zone: null,
          prior_instance_id: vmRow.provider_instance_id,
        },
      },
    };
  };

  it("a create is not sent while another is pending, and never replaces its mark", async () => {
    vmRow = replacement();
    beforeCreateSends = foreignPending;
    const refused = work("provision", spaced(0));
    await expect(refused).rejects.toThrow("still unresolved; no other is sent");
    await expect(refused).rejects.toMatchObject({ retryAction: "reconcile" });
    expect(log).not.toContain("provider:create");
    expect(instances).toEqual([]);
    expect(vmRow.metadata.provider_create).toMatchObject({
      state: "pending",
      requested_at: new Date(spaced(0)).toISOString(),
    });
  });

  it("a refusal before this attempt sent anything leaves another attempt's pending mark", async () => {
    vmRow = replacement();
    beforeCreateSends = foreignPending;
    createRefused = "before-send";
    await work("provision", spaced(0));
    expect(vmRow.metadata.provider_create).toMatchObject({ state: "pending" });
  });
});

describe("where the create was sent", () => {
  it("GCP: the instance is looked up in the zone the create was sent to, even after the VM's zone changed", async () => {
    vmRow = nebiusVm({
      provider: "gcp",
      region: "us-west1",
      zone: "us-west1-a",
      ready_at: new Date(T0 - 3_600_000),
      metadata: { provider_generation_provisioning: false },
    });
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "provider timed out",
    );
    expect(vmRow.metadata.provider_create).toMatchObject({
      zone: "us-west1-a",
      region: "us-west1",
    });
    // a later placement moved the VM
    vmRow = { ...vmRow, zone: "us-west1-b", desired_state: "stopped" };
    await work("stop", spaced(1));
    expect(lookupScopes).toEqual([
      { region: "us-west1", zone: "us-west1-a", account: "project-1" },
    ]);
  });
});

describe("the previous generation's instance is not the new one", () => {
  it("Nebius: an instance found by name with the previous generation's id is not confirmed; the new one is, once listed", async () => {
    vmRow = replacement();
    // the previous generation's instance is still listed (being deleted)
    instances = [
      {
        id: "box-instance-id-prior",
        name: "box-instance",
        status: "running",
        deleting: true,
      },
    ];
    createAnswersLost = 1;
    createUnlisted = true;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    vmRow = { ...vmRow, desired_state: "stopped" };
    await expect(work("stop", spaced(1))).rejects.toThrow("not found");
    expect(vmRow.metadata.provider_create.state).toBe("pending");
    expect(vmRow.provider_instance_id).toBe("box-instance-id-prior");
    // the old one is gone, the new one listed
    instances = instances.filter((i) => !i.deleting);
    instances[0].unlisted = false;
    await work("stop", spaced(2));
    expectNewInstanceStopped();
  });

  it("GCP: the instance id is its name, so the name found is confirmed", async () => {
    vmRow = nebiusVm({
      provider: "gcp",
      region: "us-west1",
      zone: "us-west1-a",
      ready_at: new Date(T0 - 3_600_000),
      metadata: { provider_generation_provisioning: false },
    });
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    expect(vmRow.metadata.provider_create).toMatchObject({
      state: "pending",
      prior_instance_id: "box-instance",
    });
    vmRow = { ...vmRow, desired_state: "stopped" };
    await work("stop", spaced(1));
    expect(vmRow.metadata.provider_create).toMatchObject({
      state: "confirmed",
      instance_id: "box-instance",
    });
    expect(log).toContain("provider:stop:box-instance");
  });
});

describe("the settle time", () => {
  it("counts only lookups that started after it: one that started before and ended after leaves the create pending", async () => {
    vmRow = replacement();
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    instances = []; // (never made)
    vmRow = { ...vmRow, desired_state: "stopped", state: "failed" };
    duringLookup = () => {
      duringLookup = undefined;
      jest.setSystemTime(spaced(0) + PROVIDER_CREATE_SETTLE_MS + 60_000);
    };
    await expect(
      work("reconcile", spaced(0) + PROVIDER_CREATE_SETTLE_MS - 1_000),
    ).rejects.toThrow("not found by its name");
    expect(vmRow.metadata.provider_create.state).toBe("pending");
    expect(vmRow.state).toBe("failed");
  });
});

describe("a create answered late", () => {
  it("after the create was taken as absent and the VM stopped: the id is saved, and a reconcile is queued to stop the instance", async () => {
    vmRow = replacement();
    // while the provider makes the instance, the lease lapses, and another
    // worker takes the create as absent and stops the VM
    afterCreateMade = () => {
      vmRow = {
        ...vmRow,
        desired_state: "stopped",
        state: "stopped",
        metadata: {
          ...vmRow.metadata,
          provider_create: {
            ...vmRow.metadata.provider_create,
            state: "absent",
            resolved_by: "name",
          },
        },
      };
    };
    loseLeaseDuringCreate = true;
    jest.setSystemTime(spaced(0));
    await expect(
      runWithComputeWorkLease(
        { id: "w", worker_id: "worker-1", attempt: 1 },
        () =>
          handleComputeWork({
            id: "w",
            resource_kind: "vm",
            resource_id: vmRow.id,
            action: "provision",
            idempotency_key: "provision",
          } as any),
      ),
    ).rejects.toBeInstanceOf(ComputeWorkLeaseLostError);
    expect(vmRow.provider_instance_id).toBe(NEW_ID);
    expect(vmRow.metadata.provider_create.state).toBe("confirmed");
    expect(log.slice(log.indexOf("provider:create") + 1)).toEqual([
      "vm:metadata,provider_instance_id",
      "enqueue:reconcile",
    ]);
    // the queued reconcile stops it
    await work("reconcile", spaced(1));
    expect(log).toContain(`provider:stop:${NEW_ID}`);
    expect(instances).toEqual([]);
  });

  it("(held lease) for a VM stopped while it was created: a reconcile is queued too", async () => {
    vmRow = replacement();
    afterCreateMade = () => {
      vmRow = { ...vmRow, desired_state: "stopped" };
    };
    await work("provision", spaced(0));
    const afterCreate = log.slice(log.indexOf("provider:create") + 1);
    expect(afterCreate.slice(0, 2)).toEqual([
      "vm:metadata,provider_instance_id",
      "enqueue:reconcile",
    ]);
    expect(log).toContain(`provider:stop:${NEW_ID}`);
  });
});

describe("a stop replayed after the VM was started again", () => {
  it("a lock conflict while a stop resolves the create retries through reconcile; the stop replayed later does not stop the running VM", async () => {
    vmRow = replacement({ dns_state: "ready" });
    vmRow = { ...vmRow, public_ip: "1.2.3.4", dns_state: "ready" };
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    // a billing stop
    vmRow = { ...vmRow, desired_state: "stopped", state: "stopping" };
    idWriteConflicts = { code: "40P01", times: 1, by: "name" };
    const stopping = work("stop", spaced(1));
    await expect(stopping).rejects.toBeInstanceOf(RetryableComputeWorkError);
    await expect(stopping).rejects.toMatchObject({
      retryAction: "reconcile",
      failureState: null,
    });
    expect(log.filter((e) => e.startsWith("provider:stop"))).toEqual([]);
    // the owner starts it again, and it becomes ready on the instance found
    // by name
    vmRow = {
      ...vmRow,
      desired_state: "running",
      state: "ready",
      provider_instance_id: NEW_ID,
      metadata: {
        ...vmRow.metadata,
        provider_create: {
          ...vmRow.metadata.provider_create,
          state: "confirmed",
          instance_id: NEW_ID,
        },
        provider_generation_provisioning: false,
      },
    };
    // the raw stop, replayed
    await work("stop", spaced(2));
    expect(log.filter((e) => e.startsWith("provider:stop"))).toEqual([]);
    expect(instances.map(({ id }) => id)).toEqual([NEW_ID]);
    expect(vmRow).toMatchObject({ desired_state: "running", state: "ready" });
  });
});

describe("admin alert delivery", () => {
  it("a failed send is not recorded: the next failed lookup sends it", async () => {
    vmRow = replacement();
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    vmRow = { ...vmRow, desired_state: "stopped" };
    lookupError = new Error("provider API unavailable");
    alertFailures = 1;
    await expect(work("stop", spaced(1))).rejects.toThrow("unavailable");
    expect(alertAttempts).toBe(1);
    expect(alerts).toEqual([]);
    // not again before its backoff
    await expect(work("stop", spaced(1) + 5_000)).rejects.toThrow(
      "unavailable",
    );
    expect(alertAttempts).toBe(1);
    // then a later pass sends it
    await expect(work("stop", spaced(1) + 20_000)).rejects.toThrow(
      "unavailable",
    );
    expect(alertAttempts).toBe(2);
    expect(alerts).toHaveLength(1);
    // recorded once sent: no more attempts
    await expect(work("stop", spaced(1) + 60_000)).rejects.toThrow(
      "unavailable",
    );
    expect(alertAttempts).toBe(2);
  });
});

describe("a VM made ready by work that then lost its lease", () => {
  // As the worker does with a failed work: a retryable failure sets its
  // state (if any) and queues its retry action; the action is returned.
  async function asWorker(action: string, at: number, lease = false) {
    jest.setSystemTime(at);
    const run = () =>
      handleComputeWork({
        id: "w",
        resource_kind: "vm",
        resource_id: vmRow.id,
        action,
        idempotency_key: `${action}-${at}`,
      } as any);
    try {
      await (lease
        ? runWithComputeWorkLease(
            { id: "w", worker_id: "worker-1", attempt: 1 },
            run,
          )
        : run());
      return undefined;
    } catch (err) {
      if (err instanceof RetryableComputeWorkError) {
        if (err.failureState) {
          vmRow = { ...vmRow, state: err.failureState };
        }
        return err.retryAction ?? action;
      }
      return `failed:${err}`;
    }
  }
  const billing = () => log.filter((e) => e.startsWith("billing:"));

  // never billed yet, or billed stopped from before a restart (a normal
  // stop and start keeps the stopped billing until the VM is ready)
  it.each(["pending", "stopped"])(
    "billing %s: is billed running from the next reconcile, and a stop replayed after a restart does not stop it",
    async (initialBilling) => {
      vmRow = { ...replacement(), billing_state: initialBilling };
      sshReady = true;
      // the create's answer is lost; the instance is listed
      createAnswersLost = 1;
      await expect(work("provision", spaced(0))).rejects.toThrow(
        "provider timed out",
      );
      // a reconcile adopts the instance and marks the VM ready, then loses
      // its lease while publishing DNS: before its running billing
      dnsLosesLease = true;
      expect(await asWorker("reconcile", spaced(1), true)).toMatch(
        "lease was lost",
      );
      expect(vmRow).toMatchObject({
        state: "ready",
        desired_state: "running",
        provider_instance_id: NEW_ID,
        billing_state: initialBilling,
      });
      expect(billing()).toEqual([]);
      // the reclaimed work's reconcile starts the running billing; the
      // periodic reconciles after it keep it
      expect(await asWorker("reconcile", spaced(2))).toBeUndefined();
      expect(billing()).toEqual(["billing:running"]);
      expect(vmRow.billing_state).toBe("running");
      for (let i = 3; i <= 5; i += 1) {
        expect(await asWorker("reconcile", spaced(i))).toBeUndefined();
      }
      expect(billing()).toEqual(["billing:running"]);
      // a billing stop is queued; its provider stop fails, retryably, and
      // the raw stop is queued again
      vmRow = { ...vmRow, desired_state: "stopped" };
      providerStopFails = new RetryableComputeWorkError(
        "provider busy",
        new Date(spaced(6) + 2_000),
      );
      const replay = await asWorker("stop", spaced(6));
      expect(replay).toBe("stop");
      expect(vmRow).toMatchObject({
        desired_state: "stopped",
        state: "recovering",
      });
      // the owner starts it again: a reconcile brings it back, billed running
      vmRow = { ...vmRow, desired_state: "running" };
      expect(await asWorker("reconcile", spaced(7))).toBeUndefined();
      expect(vmRow).toMatchObject({ desired_state: "running", state: "ready" });
      expect(billing().at(-1)).toBe("billing:running");
      // the raw stop replayed: it does not stop the running VM
      expect(await asWorker(replay!, spaced(8))).toBeUndefined();
      expect(vmRow).toMatchObject({ desired_state: "running", state: "ready" });
      expect(instances.map(({ id }) => id)).toEqual([NEW_ID]);
      expect(billing().at(-1)).toBe("billing:running");
      expect(billing()).not.toContain("billing:stopped");
      expect(log.filter((e) => e.startsWith("provider:stop"))).toHaveLength(1);
    },
  );
});

describe("a stop completed while no instance remains", () => {
  it("a VM billed running whose replacement create made nothing: the running charge is settled before it is marked stopped", async () => {
    // ready and billed running; its instance is gone
    vmRow = {
      ...replacement(),
      state: "ready",
      billing_state: "running",
      public_ip: "1.2.3.4",
    };
    // the replacement's create is sent and times out, making nothing
    createAnswersLost = 1;
    afterCreateMade = () => {
      instances = [];
    };
    await expect(work("reconcile", spaced(0))).rejects.toThrow(
      "provider timed out",
    );
    expect(vmRow.instance_generation).toBe(2);
    expect(vmRow.metadata.provider_create.state).toBe("pending");
    // the owner stops it; until the settle time nothing is written
    vmRow = { ...vmRow, desired_state: "stopped" };
    await expect(work("reconcile", spaced(1))).rejects.toThrow("not found");
    expect(vmRow.billing_state).toBe("running");
    log.length = 0;
    await work("reconcile", spaced(0) + PROVIDER_CREATE_SETTLE_MS);
    expect(vmRow).toMatchObject({ state: "stopped", desired_state: "stopped" });
    // the running purchase is closed: the kept boot disk is billed stopped
    expect(log.filter((e) => e.startsWith("billing:"))).toEqual([
      "billing:stopped",
    ]);
    expect(vmRow.billing_state).toBe("stopped");
    expect(log.indexOf("billing:stopped")).toBeLessThan(
      log.indexOf("vm:public_ip,state,stopped_at"),
    );
    // settled once: a later pass makes no billing call
    log.length = 0;
    await work("reconcile", spaced(0) + PROVIDER_CREATE_SETTLE_MS + 60_000);
    expect(log.filter((e) => e.startsWith("billing:"))).toEqual([]);
  });
});

describe("an intent that changed during the lookup", () => {
  // an instance whose create's answer was lost, found by name and stopped
  async function pendingStoppedInstance() {
    vmRow = replacement();
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    instances[0].status = "stopped";
  }

  it("stopped during start's lookup: nothing is started, and the VM is stopped", async () => {
    await pendingStoppedInstance();
    duringLookup = () => {
      vmRow = { ...vmRow, desired_state: "stopped" };
    };
    await work("start", spaced(1));
    expect(log.filter((e) => e.startsWith("provider:start"))).toEqual([]);
    expect(log.filter((e) => e.startsWith("provider:create"))).toHaveLength(1);
    expect(vmRow).toMatchObject({
      desired_state: "stopped",
      state: "stopped",
      provider_instance_id: NEW_ID,
    });
  });

  it("deleted during reconcile's lookup: the instance is deleted, nothing started", async () => {
    await pendingStoppedInstance();
    duringLookup = () => {
      vmRow = { ...vmRow, desired_state: "deleted" };
    };
    await work("reconcile", spaced(1));
    expect(log).toContain(`provider:delete:${NEW_ID}`);
    expect(log).not.toContain("enqueue:start");
    expect(log.filter((e) => e.startsWith("provider:start"))).toEqual([]);
    expect(vmRow).toMatchObject({ desired_state: "deleted", state: "deleted" });
  });
});

describe("an intent that changed during a provision's lookup", () => {
  it("stopped while the pending create is taken as absent: no other create is sent", async () => {
    vmRow = replacement();
    createAnswersLost = 1;
    afterCreateMade = () => {
      instances = []; // (made nothing)
    };
    await expect(work("provision", spaced(0))).rejects.toThrow();
    afterCreateMade = undefined;
    duringLookup = () => {
      vmRow = { ...vmRow, desired_state: "stopped" };
    };
    await work("provision", spaced(0) + PROVIDER_CREATE_SETTLE_MS);
    expect(createCalls).toBe(1);
    expect(vmRow).toMatchObject({ desired_state: "stopped", state: "stopped" });
    expect(vmRow.metadata.provider_create.state).toBe("absent");
  });
});

describe("a late first answer and a newer create", () => {
  // attempt A's create is sent (and made its instance); meanwhile A's mark
  // was taken as absent and attempt B sent its own create
  const B_ID = "box-instance-id-B";
  const bPending = () => ({
    generation: 2,
    provider: "nebius",
    name: "box-instance",
    state: "pending",
    requested_at: new Date(spaced(0) + 1_000).toISOString(),
    region: "eu-north1",
    zone: null,
    account: "project-1",
    prior_instance_id: "box-instance-id-prior",
  });

  it.each([
    ["A answers while B is pending", false],
    ["B answered before A", true],
  ])(
    "%s: A's instance is kept aside as conflicting, and B's is the VM's",
    async (_label, bAnsweredFirst) => {
      vmRow = replacement();
      afterCreateMade = () => {
        instances.push({ id: B_ID, name: "box-instance", status: "running" });
        vmRow = {
          ...vmRow,
          ...(bAnsweredFirst ? { provider_instance_id: B_ID } : {}),
          metadata: {
            ...vmRow.metadata,
            provider_create: bAnsweredFirst
              ? {
                  ...bPending(),
                  state: "confirmed",
                  instance_id: B_ID,
                  resolved_by: "create",
                }
              : bPending(),
          },
        };
      };
      await expect(work("provision", spaced(0))).rejects.toThrow(
        "a conflicting instance: left running, and alerted",
      );
      expect(vmRow.metadata.conflicting_instances).toEqual([
        expect.objectContaining({
          instance_id: NEW_ID,
          generation: 2,
          account: "project-1",
        }),
      ]);
      expect(vmRow.metadata.provider_create).toMatchObject({
        requested_at: bPending().requested_at,
        state: bAnsweredFirst ? "confirmed" : "pending",
      });
      expect(alerts.map((a) => a.subject)).toEqual([
        expect.stringContaining("has a second provider instance"),
      ]);
      // what an admin must check before deleting it by hand
      expect(alerts[0].body).toContain("NOT stopped or deleted");
      expect(alerts[0].body).toContain("costing money");
      expect(alerts[0].body).toContain(`instance '${NEW_ID}'`);
      expect(alerts[0].body).toContain("account 'project-1'");
      expect(alerts[0].body).toContain("region 'eu-north1'");
      if (!bAnsweredFirst) {
        // B's create resolves by name, past A's instance (and B's readiness
        // check then fails here)
        await work("reconcile", spaced(1)).catch(() => undefined);
      }
      expect(vmRow.provider_instance_id).toBe(B_ID);
      // A's instance is left running (never stopped or deleted here)
      expect(instances.map(({ id }) => id).sort()).toEqual(
        [B_ID, NEW_ID].sort(),
      );
      expect(log).not.toContain(`provider:stop:${NEW_ID}`);
      expect(log).not.toContain(`provider:delete:${NEW_ID}`);
    },
  );

  it("a second conflicting instance with the same id in another zone does not replace the first; the same one is recorded once", async () => {
    // (recorded in this VM's region and account: only the zone differs)
    const same = (instance_id: string, zone: string | null) => ({
      instance_id,
      generation: 1,
      region: "eu-north1",
      account: "project-1",
      zone,
    });
    // (a GCP id is the name, so it is the same in every zone)
    vmRow = replacement();
    afterCreateMade = () => {
      vmRow = {
        ...vmRow,
        metadata: {
          ...vmRow.metadata,
          provider_create: bPending(),
          conflicting_instances: [same(NEW_ID, "zone-a"), same(NEW_ID, null)],
        },
      };
    };
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "a conflicting instance",
    );
    expect(vmRow.metadata.conflicting_instances).toEqual([
      same(NEW_ID, "zone-a"),
      expect.objectContaining({
        instance_id: NEW_ID,
        generation: 2,
        zone: null,
      }),
    ]);
  });

  it("GCP without a zone: the late instance is alerted with what is known, never recorded", async () => {
    vmRow = nebiusVm({
      provider: "gcp",
      region: "us-west1",
      zone: null,
      ready_at: new Date(T0 - 3_600_000),
      provider_instance_id: "box-instance",
      metadata: { provider_generation_provisioning: false },
    });
    afterCreateMade = () => {
      vmRow = {
        ...vmRow,
        metadata: {
          ...vmRow.metadata,
          provider_create: {
            ...bPending(),
            provider: "gcp",
            region: "us-west1",
          },
        },
      };
    };
    // (its id is its name, and the VM's own instance has it too: the record
    // could not tell them apart)
    vmRow = { ...vmRow, provider_instance_id: "box-instance-other" };
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "a conflicting instance",
    );
    expect(vmRow.metadata.conflicting_instances).toBeUndefined();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain("zone 'unknown'");
    expect(alerts[0].body).toContain("is NOT recorded");
  });

  it("GCP: a lookup of a create without a zone excludes no recorded instance", async () => {
    vmRow = nebiusVm({
      provider: "gcp",
      region: "us-west1",
      zone: null,
      instance_generation: 2,
      desired_state: "stopped",
      metadata: {
        provider_create: {
          ...bPending(),
          provider: "gcp",
          region: "us-west1",
          zone: null,
          requested_at: new Date(spaced(0)).toISOString(),
        },
        conflicting_instances: [
          { instance_id: "box-instance", zone: null, generation: 1 },
        ],
      },
    });
    lookupError = new Error("needs its zone");
    await expect(work("stop", spaced(1))).rejects.toThrow("needs its zone");
    expect(lookupExcludes).toEqual([[]]);
  });
});

describe("a queued admin alert", () => {
  it("a delete resolves the create absent; the first send fails, the row is deleted, and a later pass delivers it", async () => {
    vmRow = replacement();
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    instances = []; // (never made)
    vmRow = { ...vmRow, desired_state: "deleted", state: "deleting" };
    alertFailures = 1;
    await work("delete", spaced(0) + PROVIDER_CREATE_SETTLE_MS);
    expect(vmRow).toMatchObject({ state: "deleted", desired_state: "deleted" });
    expect(vmRow.metadata.provider_create.state).toBe("absent");
    expect(alertAttempts).toBe(1);
    expect(alerts).toEqual([]);
    expect(vmRow.metadata.pending_alerts).toHaveLength(1);
    // the maintenance pass, after the backoff: the deleted row's alert is
    // delivered once
    jest.setSystemTime(spaced(0) + PROVIDER_CREATE_SETTLE_MS + 120_000);
    expect(await deliverQueuedComputeAlerts()).toBe(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].subject).toContain("was never listed");
    expect(vmRow.metadata.pending_alerts).toBeUndefined();
    expect(await deliverQueuedComputeAlerts()).toBe(0);
    expect(alertAttempts).toBe(2);
  });

  it("a send that hangs does not hold up a stop: the work only queues the alert", async () => {
    vmRow = replacement();
    createAnswersLost = 1;
    await expect(work("provision", spaced(0))).rejects.toThrow();
    instances = [];
    vmRow = { ...vmRow, desired_state: "stopped", state: "failed" };
    alertHangs = true;
    jest.setSystemTime(spaced(0) + PROVIDER_CREATE_SETTLE_MS);
    const stopped = handleComputeWork({
      id: "w",
      resource_kind: "vm",
      resource_id: vmRow.id,
      action: "reconcile",
      idempotency_key: "reconcile-hang",
    } as any);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      stopped.then(() => "done"),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("held up"), 2_000);
      }),
    ]);
    clearTimeout(timer);
    expect(outcome).toBe("done");
    expect(vmRow).toMatchObject({ state: "stopped", desired_state: "stopped" });
    expect(vmRow.metadata.pending_alerts).toHaveLength(1);
    expect(alertAttempts).toBe(0);
  });
});

describe("an intent that changes before the create is sent", () => {
  it.each([
    ["stops", { desired_state: "stopped" }],
    ["deletes", { desired_state: "deleted", state: "deleting" }],
    ["stops and starts again", { stop_generation: 2 }],
  ])(
    "the owner %s after the lookup, before the send: nothing is sent, and reconcile follows",
    async (_label, ownerWrite) => {
      vmRow = { ...replacement(), stop_generation: 0 };
      beforeCreateSends = () => {
        vmRow = { ...vmRow, ...ownerWrite };
      };
      const refused = work("provision", spaced(0));
      await expect(refused).rejects.toThrow("no longer wants this create");
      await expect(refused).rejects.toMatchObject({
        retryAction: "reconcile",
      });
      expect(log).not.toContain("provider:create");
      expect(instances).toEqual([]);
      expect(vmRow.metadata.provider_create).toBeUndefined();
    },
  );

  it("the owner stops right after the provision read the VM: it is not marked provisioning", async () => {
    vmRow = replacement();
    afterNextRead = () => {
      vmRow = { ...vmRow, desired_state: "stopped" };
    };
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "no longer wants this start",
    );
    expect(vmRow.state).not.toBe("provisioning");
    expect(vmRow.instance_generation).toBe(1);
    expect(log).not.toContain("provider:create");
  });

  it("a provision replayed after a stop goes through the stop reconciliation, which stops the live instance", async () => {
    vmRow = replacement();
    await expect(work("provision", spaced(0))).rejects.toThrow(READINESS_ERROR);
    expect(instances.map(({ id }) => id)).toEqual([NEW_ID]);
    vmRow = { ...vmRow, desired_state: "stopped" };
    await work("provision", spaced(1));
    expect(log).toContain(`provider:stop:${NEW_ID}`);
    expect(instances).toEqual([]);
    expect(vmRow).toMatchObject({ state: "stopped", desired_state: "stopped" });
  });
});

describe("the start an attempt was begun for", () => {
  it("GCP: the owner stops and starts again while the address is allocated: nothing is sent, no mark, and reconcile follows", async () => {
    vmRow = nebiusVm({
      provider: "gcp",
      region: "us-west1",
      zone: "us-west1-a",
      stop_generation: 0,
      ready_at: new Date(T0 - 3_600_000),
      metadata: { provider_generation_provisioning: false },
    });
    duringAddress = () => {
      // (each owner request moves the start epoch)
      vmRow = { ...vmRow, stop_generation: 2, desired_state: "running" };
    };
    const refused = work("provision", spaced(0));
    await expect(refused).rejects.toThrow("no longer wants this create");
    await expect(refused).rejects.toMatchObject({ retryAction: "reconcile" });
    expect(log).not.toContain("provider:create");
    expect(instances).toEqual([]);
    expect(vmRow.metadata.provider_create).toBeUndefined();
  });
});

describe("instance identity includes the provider account", () => {
  it("GCP: the same name and zone in two projects are two instances; a late answer from the old project is a conflict", async () => {
    // create A (project-A) was taken as absent, the configured project
    // changed, and create B (project-B) made the VM's instance, with the
    // same name in the same zone
    vmRow = nebiusVm({
      provider: "gcp",
      region: "us-west1",
      zone: "us-west1-a",
      ready_at: new Date(T0 - 3_600_000),
      provider_instance_id: "box-instance",
      metadata: { provider_generation_provisioning: false },
    });
    sendAccount = "project-A";
    afterCreateMade = () => {
      vmRow = {
        ...vmRow,
        provider_instance_id: "box-instance",
        metadata: {
          ...vmRow.metadata,
          provider_create: {
            generation: 2,
            provider: "gcp",
            name: "box-instance",
            state: "confirmed",
            instance_id: "box-instance",
            requested_at: new Date(spaced(0) + 1_000).toISOString(),
            region: "us-west1",
            zone: "us-west1-a",
            account: "project-B",
            prior_instance_id: "box-instance",
          },
        },
      };
    };
    // A's answer arrives late
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "a conflicting instance",
    );
    expect(vmRow.metadata.conflicting_instances).toEqual([
      expect.objectContaining({
        instance_id: "box-instance",
        zone: "us-west1-a",
        account: "project-A",
      }),
    ]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain("account 'project-A'");
    expect(alerts[0].subject).toContain("project-A");
  });

  // attempt A (project-A) answers late, while the mark is attempt B's
  const lateAnswer = (mark: any, conflicts?: any[]) => {
    vmRow = nebiusVm({
      provider: "gcp",
      region: "us-west1",
      zone: "us-west1-a",
      ready_at: new Date(T0 - 3_600_000),
      provider_instance_id: "box-instance",
      metadata: { provider_generation_provisioning: false },
    });
    sendAccount = "project-A";
    afterCreateMade = () => {
      vmRow = {
        ...vmRow,
        metadata: {
          ...vmRow.metadata,
          ...(conflicts ? { conflicting_instances: conflicts } : {}),
          provider_create: {
            generation: 2,
            provider: "gcp",
            name: "box-instance",
            requested_at: new Date(spaced(0) + 1_000).toISOString(),
            region: "us-west1",
            zone: "us-west1-a",
            prior_instance_id: "box-instance",
            ...mark,
          },
        },
      };
    };
  };
  const confirmed = { state: "confirmed", instance_id: "box-instance" };

  it.each([
    ["B is pending", { state: "pending", account: "project-B" }],
    ["B is absent", { state: "absent", account: "project-B" }],
    ["B is pending, account unknown", { state: "pending" }],
    ["B is confirmed, account unknown", confirmed],
    [
      "B is pending in another zone",
      { state: "pending", account: "project-A", zone: "us-west1-b" },
    ],
  ])(
    "GCP: A answers while %s: A's instance is a conflict, not the VM's own",
    async (_label, mark) => {
      lateAnswer(mark);
      await expect(work("provision", spaced(0))).rejects.toThrow(
        "a conflicting instance",
      );
      expect(vmRow.metadata.conflicting_instances).toEqual([
        expect.objectContaining({
          instance_id: "box-instance",
          zone: "us-west1-a",
          account: "project-A",
        }),
      ]);
      expect(vmRow.metadata.provider_create).toMatchObject(mark);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].subject).toContain("project-A");
    },
  );

  it("GCP: neither account is known: no evidence that A's instance is the VM's own", async () => {
    lateAnswer(confirmed);
    sendAccount = undefined;
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "a conflicting instance",
    );
    expect(vmRow.metadata.conflicting_instances).toHaveLength(1);
    expect(alerts).toHaveLength(1);
  });

  it("GCP: A answers while B is pending, then B's create is found: B's is the VM's, and A stays a conflict", async () => {
    lateAnswer({ state: "pending", account: "project-B" });
    await expect(work("provision", spaced(0))).rejects.toThrow(
      "a conflicting instance",
    );
    await work("reconcile", spaced(1)).catch(() => undefined);
    expect(vmRow.metadata.provider_create).toMatchObject({
      state: "confirmed",
      account: "project-B",
    });
    expect(vmRow.metadata.conflicting_instances).toEqual([
      expect.objectContaining({ account: "project-A" }),
    ]);
  });

  it.each([
    ["pending", { state: "pending", account: "project-A" }],
    ["confirmed", { ...confirmed, account: "project-A" }],
  ])(
    "GCP: a newer create %s in the same project and zone has the same instance: it is the VM's own, and no longer a conflict",
    async (_label, mark) => {
      lateAnswer(mark, [
        {
          instance_id: "box-instance",
          generation: 2,
          requested_at: new Date(spaced(0)).toISOString(),
          region: "us-west1",
          zone: "us-west1-a",
          account: "project-A",
          recorded_at: new Date(spaced(0)).toISOString(),
        },
      ]);
      await work("provision", spaced(0)).catch((err) =>
        expect(`${err}`).not.toContain("conflicting instance"),
      );
      expect(vmRow.metadata.conflicting_instances ?? []).toEqual([]);
      expect(alerts).toEqual([]);
    },
  );
});
