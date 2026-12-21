/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Giving up after PROVISION_FAILURE_LIMIT failures stops a provider instance
// that a create left behind before the VM is marked stopped and its billing
// stops: such an instance would otherwise keep running, unbilled. Runs the
// real work handler against a small fake provider (a list of instances).

import type { ComputeVmRow } from "./types";

type FakeInstance = { id: string; status: "running" | "stopped" };
let instances: FakeInstance[] = [];
let createCalls = 0;
let createFailures = 0;
let providerStopError: Error | undefined;
let inspectError: Error | undefined;
let vmRow: any;
// one ordered log of provider calls and the writes that follow a stop
const log: string[] = [];
const instanceUpdates: any[] = [];
const events: any[] = [];
const deletedProviderVms: string[] = [];
const desiredStateWrites: string[] = [];
let onProvisionFailureCount: ((count: number) => void) | undefined;

const READINESS_ERROR = "SSH readiness timed out: connection refused";
const STOP_ERROR = "provider stop unavailable";

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    vmRow = { ...vmRow, ...patch };
    if (patch.desired_state) desiredStateWrites.push(patch.desired_state);
    if (patch.state === "stopped") log.push("vm:stopped");
    return vmRow;
  },
  setComputeVmProvisionFailures: async (_id: string, value: any) => {
    const metadata = { ...(vmRow.metadata ?? {}) };
    if (value == null) delete metadata.provision_failures;
    else metadata.provision_failures = value;
    vmRow = { ...vmRow, metadata };
    if (value?.count != null) onProvisionFailureCount?.(value.count);
    return vmRow;
  },
  requestComputeVmStopAfterProvisionFailures: async (
    _id: string,
    error: string,
  ) => {
    if (vmRow.desired_state === "running") {
      vmRow = { ...vmRow, desired_state: "stopped", state: "stopping", error };
      desiredStateWrites.push("stopped");
    }
    return vmRow;
  },
  updateComputeVmProviderObservation: async () => vmRow,
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async (_vm: any, patch: any) => {
    instanceUpdates.push(patch);
    if (patch.terminal_reason) log.push("instance:terminal");
  },
  appendComputeEvent: async (event: any) => {
    events.push(event);
  },
  enqueueComputeWork: async () => undefined,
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
  const { getManagedComputeProviderCapabilities } = jest.requireActual(
    "@cocalc/util/compute-vm-providers",
  );
  return {
    ...jest.requireActual("./provider"),
    inspectProviderComputeVm: async (vm: ComputeVmRow) => {
      if (inspectError) throw inspectError;
      const instance = instances.find((i) => i.id === vm.provider_instance_id);
      if (!instance) return { status: "missing", instance: undefined };
      return {
        status: instance.status,
        instance: {
          instance_id: instance.id,
          public_ip: instance.status === "running" ? "1.2.3.4" : undefined,
          status: instance.status,
        },
      };
    },
    ensureProviderComputePublicAddress: async () => ({
      id: "addr-1",
      ip: "1.2.3.4",
    }),
    releaseProviderComputePublicAddress: async () => undefined,
    // A create of a fixed instance name: it fails while the provider has no
    // capacity for it, else adds the instance; a name in use is refused.
    createProviderComputeVm: async (vm: ComputeVmRow) => {
      createCalls += 1;
      log.push("provider:create");
      if (createFailures > 0) {
        createFailures -= 1;
        throw new Error("provider exploded");
      }
      if (instances.some((i) => i.id === vm.provider_instance_id)) {
        throw new Error(`instance '${vm.provider_instance_id}' already exists`);
      }
      instances.push({ id: vm.provider_instance_id!, status: "running" });
      return { instance_id: vm.provider_instance_id, public_ip: "1.2.3.4" };
    },
    // A stop keeps the instance (stopped) or deletes it, per the provider.
    stopProviderComputeVm: async (vm: ComputeVmRow) => {
      log.push("provider:stop");
      if (providerStopError) throw providerStopError;
      const instance = instances.find((i) => i.id === vm.provider_instance_id);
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
    deleteProviderComputeVm: async (vm: ComputeVmRow) => {
      deletedProviderVms.push(vm.id);
      instances = instances.filter((i) => i.id !== vm.provider_instance_id);
    },
  };
});

import {
  handleComputeWork,
  PROVISION_FAILURE_LIMIT,
  PROVISION_FAILURE_SPACING_MS,
} from "./worker";

const rate = {
  hourly_cost_usd: "0.010000",
  pricing_snapshot: { version: 1, components: [] },
};

function vm(provider: "gcp" | "nebius") {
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
    metadata: {
      billing: {
        stopped_rate: rate,
        running_rates: { on_demand: rate },
      },
    },
  };
}

const T0 = Date.parse("2026-12-12T00:00:00Z");
const spaced = (i: number) => T0 + i * PROVISION_FAILURE_SPACING_MS;
const work = (action: string, at: number, key = `${action}-${at}`) => {
  jest.setSystemTime(at);
  return handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action,
    idempotency_key: key,
  } as any);
};
const providerStops = () => log.filter((e) => e === "provider:stop").length;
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
  providerStopError = undefined;
  inspectError = undefined;
  onProvisionFailureCount = undefined;
  log.length = 0;
  instanceUpdates.length = 0;
  events.length = 0;
  deletedProviderVms.length = 0;
  desiredStateWrites.length = 0;
});
afterEach(() => jest.useRealTimers());

// Each provider's stop: GCP keeps the stopped instance, Nebius deletes it.
describe.each([
  ["gcp", "a stop keeps the instance", true],
  ["nebius", "a stop deletes the instance", false],
] as const)("%s (%s)", (provider, _label, stopKeepsInstance) => {
  function expectStoppedOnce() {
    expect(createCalls).toBeGreaterThanOrEqual(1);
    expect(providerStops()).toBe(1);
    // the one instance the accepted create made: stopped, or gone
    if (stopKeepsInstance) {
      expect(instances).toEqual([{ id: "box-instance", status: "stopped" }]);
    } else {
      expect(instances).toEqual([]);
    }
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      billing_state: "stopped",
      error: giveUpError,
    });
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    const terminal = instanceUpdates.filter((u) => u.terminal_reason);
    expect(terminal).toEqual([
      { deleted: !stopKeepsInstance, terminal_reason: "provision_failed" },
    ]);
    // the provider first; only then the stopped state, billing, terminal
    const stop = log.indexOf("provider:stop");
    expect(stop).toBeLessThan(log.indexOf("vm:stopped"));
    expect(stop).toBeLessThan(log.lastIndexOf("billing:stopped"));
    expect(stop).toBeLessThan(log.indexOf("instance:terminal"));
    expect(log.lastIndexOf("billing:running")).toBeLessThan(stop);
    expect(events.map((e) => e.action)).toContain("provision_failed");
  }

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
    expect(instances).toEqual([{ id: "box-instance", status: "running" }]);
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
  });
});

describe("giving up", () => {
  it("stops the instance when the provider cannot be inspected", async () => {
    vmRow = vm("gcp");
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    // the third failure is counted through a provision whose inspection works;
    // the inspection before the stop then fails
    onProvisionFailureCount = (count) => {
      if (count === PROVISION_FAILURE_LIMIT) {
        inspectError = new Error("provider API unavailable");
      }
    };
    await work("reconcile", spaced(2));
    expect(providerStops()).toBe(1);
    expect(instances).toEqual([{ id: "box-instance", status: "stopped" }]);
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      billing_state: "stopped",
    });
  });

  it("a newer delete wins over the stop", async () => {
    vmRow = vm("gcp");
    await expect(work("provision", spaced(0))).rejects.toThrow();
    await expect(work("reconcile", spaced(1))).rejects.toThrow();
    // the owner deletes the VM while its last attempt fails
    onProvisionFailureCount = (count) => {
      if (count === PROVISION_FAILURE_LIMIT) {
        vmRow = { ...vmRow, desired_state: "deleted" };
      }
    };
    await work("reconcile", spaced(2));
    expect(deletedProviderVms).toEqual([vmRow.id]);
    expect(instances).toEqual([]);
    expect(vmRow).toMatchObject({ state: "deleted", desired_state: "deleted" });
    expect(desiredStateWrites).not.toContain("stopped");
    expect(providerStops()).toBe(1); // remove() stops before it deletes
    expect(instanceUpdates).not.toContainEqual(
      expect.objectContaining({ terminal_reason: "provision_failed" }),
    );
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
