/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Once the provider accepts a create, the id it assigned is never lost: it
// is saved on the VM before anything else after the provider's answer can
// fail (the work heartbeat, a read), with transient database errors retried
// in place. A create whose id was never confirmed (its answer, or every
// write of its id, was lost) is resolved at the provider by the instance's
// name before a stop or a give-up; if it cannot be, the VM is never marked
// stopped, and an admin is alerted once per generation. A later stop or
// give-up reaches the new instance by its id, also when the VM still had the
// previous generation's id. Runs the real work handler against a small fake
// provider (a list of instances, created under the VM's instance name).

import type { ComputeVmRow } from "./types";

// `unlisted`: made, but not in the provider's listing yet (listings are
// eventually consistent)
type FakeInstance = {
  id: string;
  name: string;
  status: "running";
  unlisted?: boolean;
};
let instances: FakeInstance[] = [];
let createCalls = 0;
// creates the provider makes, and whose answer is then lost
let createAnswersLost = 0;
// the instance the next create makes is not listed yet
let createUnlisted = false;
// the provider refuses the next create for lack of capacity
let createRefused = false;
let loseLeaseDuringCreate = false;
let lookupError: Error | undefined;
// the next writes of the id the create returned fail with this SQLSTATE
let idWriteConflicts: { code: string; times: number } | undefined;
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
  default: async (alert: any) => {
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
      return vmRow;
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
      return await actual.renewCurrentComputeWorkLease();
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
        patch.metadata?.provider_create?.resolved_by === "create"
      ) {
        idWriteConflicts.times -= 1;
        const { code } = idWriteConflicts;
        throw Object.assign(new Error(`lock conflict ${code}`), { code });
      }
      return { vm: writeVm(patch), applied: true };
    },
    updateComputeVmProviderObservation: async () => vmRow,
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
    throw new Error(READINESS_ERROR);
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
    findProviderComputeInstanceIdByName: async (vm: ComputeVmRow) => {
      log.push("provider:find");
      if (lookupError) throw lookupError;
      return instances.find((i) => i.name === nameOf(vm) && !i.unlisted)?.id;
    },
    ensureProviderComputePublicAddress: async () => ({
      id: "addr-1",
      ip: "1.2.3.4",
    }),
    releaseProviderComputePublicAddress: async () => undefined,
    // As Nebius: an instance of the VM's name is adopted, else one is made
    // with an id the provider assigns.
    createProviderComputeVm: async (
      vm: ComputeVmRow,
      _volume: unknown,
      opts?: { beforeSend?: () => Promise<void> },
    ) => {
      createCalls += 1;
      await opts?.beforeSend?.();
      log.push("provider:create");
      if (createRefused) {
        createRefused = false;
        const { ComputeCapacityError } =
          jest.requireActual("./providers/types");
        throw new ComputeCapacityError(vm.machine_type, vm.region);
      }
      const name = nameOf(vm);
      let instance = instances.find((i) => i.name === name);
      if (!instance) {
        instance = {
          id: `${name}-id-${createCalls}`,
          name,
          status: "running",
          unlisted: createUnlisted,
        };
        instances.push(instance);
      }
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

const work = (action: string, at: number) => {
  jest.setSystemTime(at);
  return handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action,
    idempotency_key: `${action}-${at}`,
  } as any);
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
  lookupError = undefined;
  idWriteConflicts = undefined;
  heartbeatAfterCreateError = undefined;
  readAfterCreateError = undefined;
  log.length = 0;
  alerts.length = 0;
  events.length = 0;
});
afterEach(() => jest.useRealTimers());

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
    // after the create: its id write, and nothing else
    const afterCreate = log.slice(log.indexOf("provider:create") + 1);
    expect(afterCreate).toEqual(["vm:metadata,provider_instance_id"]);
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
      "is not listed by its name 'box-instance' yet",
    );
    expect(vmRow.state).toBe("failed");
    expect(vmRow.metadata.provider_create.state).toBe("pending");
    await work("reconcile", spaced(0) + PROVIDER_CREATE_SETTLE_MS);
    expect(vmRow).toMatchObject({ state: "stopped", desired_state: "stopped" });
    expect(vmRow.metadata.provider_create.state).toBe("absent");
    expect(alerts).toEqual([]);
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
        "is not listed by its name 'box-instance' yet",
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
      await expect(work("reconcile", spaced(1))).rejects.toThrow("not listed");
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

    it("a VM meant to run is not held up within the settle time: reconcile goes on to its next create", async () => {
      vmRow = makeVm();
      createAnswersLost = 1;
      createUnlisted = true;
      await expect(work("provision", spaced(0))).rejects.toThrow(
        "provider timed out",
      );
      // meant to run: reconcile goes on (its next create adopts the
      // instance by name)
      await expect(work("reconcile", spaced(1))).rejects.toThrow(
        READINESS_ERROR,
      );
      expect(vmRow.provider_instance_id).toBe(NEW_ID);
      expect(instances).toHaveLength(1);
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
