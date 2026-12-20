/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM whose stops delete its server is marked stopped ("Server deleted")
// only once its provider has no server of it left (a pilot's Hyperstack
// server in ERROR outlived "stopped" until the next start, and a Nebius
// instance by about 2 minutes); until then it shows as stopping, "cleaning
// up". The inventory pass reports such servers (vm orphans).

let vmRow: any;
const providerCalls: string[] = [];
let leftQueue: (any[] | Error)[] = [];
let mockCapabilities: Record<string, unknown> = {};

jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (id: any) => ({
      ...actual.getManagedComputeProviderCapabilities(id),
      ...mockCapabilities,
    }),
  };
});
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    // (every managed VM provider's switch on, as on a site that uses them)
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
jest.mock("./scheduled-stop", () => {
  const actual = jest.requireActual("./scheduled-stop");
  return {
    ...actual,
    lockedStopIntent: async (id: string, expected: any, opts: any) => {
      const row = await require("./db").getComputeVmById(id);
      return actual.stopIntentHolds(row, expected, opts) ? row : undefined;
    },
  };
});
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  updateComputeVmProviderObservation: async () => vmRow,
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async () => undefined,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  deleteHostDns: async () => undefined,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: async () => ({
    status: "missing",
    instance: undefined,
  }),
  stopProviderComputeVm: async () => {
    providerCalls.push("stop");
  },
  detachNebiusComputeVmForIntentionalStop: async () => {
    providerCalls.push("delete instance");
  },
  providerComputeInstancesLeft: async () => {
    providerCalls.push("list");
    const next = leftQueue.shift();
    if (next instanceof Error) throw next;
    return next ?? [];
  },
  deleteProviderComputeInstanceLeft: async (_vm: any, instance: any) => {
    providerCalls.push(`delete left ${instance.instance_id}`);
  },
  releaseProviderComputePublicAddress: async () => undefined,
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
  updateComputeVmProjectAccessState: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async () => undefined,
}));

import {
  handleComputeWork,
  lingeringProviderInstance,
  RetryableComputeWorkError,
  serverBeingDeleted,
} from "./worker";

function vm(provider: string, overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider,
    region: "NORWAY-1",
    zone: null,
    machine_type: "n3-RTX-A4000x1",
    provider_instance_id: "1217933",
    state: "ready",
    desired_state: "stopped",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    ssh_user: "user",
    public_ip: null,
    home_volume_id: null,
    funding_mode: "account-prepaid",
    error: null,
    metadata: {
      billing: {
        stopped_rate: {
          hourly_cost_usd: "0.010000",
          pricing_snapshot: { version: 1, components: [] },
        },
      },
    },
    ...overrides,
  };
}

const stopWork = () =>
  handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action: "stop",
    idempotency_key: `stop-${Date.now()}`,
  } as any);

beforeEach(() => {
  providerCalls.length = 0;
  leftQueue = [];
  mockCapabilities = {};
});

describe("a stop of a VM whose stops delete the server", () => {
  it("is stopped once the provider lists no server of it", async () => {
    vmRow = vm("hyperstack");
    await stopWork();
    expect(vmRow.state).toBe("stopped");
    expect(providerCalls).toEqual(["stop", "delete instance", "list"]);
  });

  it("deletes a server the stop left (e.g. in ERROR), then is stopped", async () => {
    vmRow = vm("hyperstack");
    leftQueue = [[{ instance_id: "1217933", status: "ERROR" }], []];
    await stopWork();
    expect(providerCalls).toEqual([
      "stop",
      "delete instance",
      "list",
      "delete left 1217933",
      "list",
    ]);
    expect(vmRow.state).toBe("stopped");
  });

  it("stays stopping, cleaning up, while the provider is still deleting it", async () => {
    vmRow = vm("nebius", { provider_instance_id: "computeinstance-1" });
    leftQueue = [
      [{ instance_id: "computeinstance-1", status: "DELETING" }],
      [{ instance_id: "computeinstance-1", status: "DELETING" }],
    ];
    const err = await stopWork().catch((e) => e);
    // the work is retried soon; the VM is not reported stopped
    expect(err).toBeInstanceOf(RetryableComputeWorkError);
    expect(err.failureState).toBe("stopping");
    expect(err.message).toMatch(
      /^Cleaning up: Nebius is still deleting the server \(computeinstance-1 DELETING\)/,
    );
    expect(vmRow.state).toBe("stopping");
    // one being deleted is not deleted again
    expect(providerCalls).not.toContain("delete left computeinstance-1");
  });

  it.each([
    [
      "Hyperstack: the first listing fails",
      "hyperstack",
      "1217933",
      [new Error("Hyperstack API: 503 Service Unavailable")],
      /^Cleaning up: Hyperstack couldn't be asked whether the server is gone; it will be asked again: Hyperstack API: 503/,
    ],
    [
      "Nebius: still DELETING, then the second listing fails",
      "nebius",
      "computeinstance-1",
      [
        [{ instance_id: "computeinstance-1", status: "DELETING" }],
        new Error("Nebius: deadline exceeded"),
      ],
      /^Cleaning up: Nebius couldn't be asked whether the server is gone; it will be asked again: Nebius: deadline exceeded/,
    ],
  ])(
    "stays stopping when the provider can't be asked (%s); only a later empty answer completes the stop",
    async (_what, provider, instance_id, first, message) => {
      vmRow = vm(provider, { provider_instance_id: instance_id });
      leftQueue = [...first];
      const err = await stopWork().catch((e) => e);
      expect(err).toBeInstanceOf(RetryableComputeWorkError);
      expect(err.failureState).toBe("stopping");
      expect(err.message).toMatch(message);
      // never marked stopped, and the server's id is kept for the retry
      expect(vmRow.state).not.toBe("stopped");
      expect(vmRow.provider_instance_id).toBe(instance_id);
      // the retry: the provider answers, nothing left
      leftQueue = [[]];
      await stopWork();
      expect(vmRow.state).toBe("stopped");
    },
  );

  it("reconcile doesn't finalize a stop on the recorded id alone: a same-name server, or no answer, keeps it stopping", async () => {
    // (the stop's retry is queued; reconcile runs first and the recorded id
    //  is gone, but a server of the VM's name is still being deleted)
    vmRow = vm("hyperstack", {
      state: "stopping",
      error:
        "Cleaning up: Hyperstack couldn't be asked whether the server is gone",
    });
    const reconcileWork = () =>
      handleComputeWork({
        id: "r",
        resource_kind: "vm",
        resource_id: vmRow.id,
        action: "reconcile",
        idempotency_key: `reconcile-${Date.now()}-${Math.random()}`,
      } as any);
    leftQueue = [
      [{ instance_id: "1217999", status: "DELETING" }],
      [{ instance_id: "1217999", status: "DELETING" }],
    ];
    let err = await reconcileWork().catch((e) => e);
    expect(err).toBeInstanceOf(RetryableComputeWorkError);
    expect(err.failureState).toBe("stopping");
    expect(vmRow.state).toBe("stopping");
    // (the provider can't be asked: still stopping)
    leftQueue = [new Error("Hyperstack API: timeout")];
    err = await reconcileWork().catch((e) => e);
    expect(err).toBeInstanceOf(RetryableComputeWorkError);
    expect(vmRow.state).toBe("stopping");
    // (confirmed empty: stopped)
    leftQueue = [[]];
    await reconcileWork();
    expect(vmRow.state).toBe("stopped");
  });

  it("(control) a provider whose stops keep the server is not checked", async () => {
    vmRow = vm("gcp", { zone: "us-west1-a", region: "us-west1" });
    await stopWork();
    expect(vmRow.state).toBe("stopped");
    expect(providerCalls).not.toContain("list");
  });
});

describe("servers of known VMs that should not be there", () => {
  it.each([
    [{ state: "stopped", desired_state: "stopped" }, "ERROR", "error_instance"],
    [{ state: "failed", desired_state: "running" }, "ERROR", "error_instance"],
    [
      { state: "stopped", desired_state: "stopped" },
      "ACTIVE",
      "stopped_vm_instance",
    ],
    [
      { state: "stopped", desired_state: "stopped" },
      "STOPPED",
      "stopped_vm_instance",
    ],
    [{ state: "stopped", desired_state: "stopped" }, "TERMINATED", undefined],
    [{ state: "ready", desired_state: "running" }, "ACTIVE", undefined],
    [{ state: "stopping", desired_state: "stopped" }, "ACTIVE", undefined],
  ])("%j with a server %s: %p", (states, status, reason) => {
    expect(
      lingeringProviderInstance({ provider: "hyperstack", ...states } as any, {
        status,
      }),
    ).toBe(reason);
  });

  it("(control) a stopped VM's server is expected where stops keep it", () => {
    expect(
      lingeringProviderInstance(
        { provider: "gcp", state: "stopped", desired_state: "stopped" },
        { status: "TERMINATED" },
      ),
    ).toBeUndefined();
    expect(
      lingeringProviderInstance(
        { provider: "gcp", state: "stopped", desired_state: "stopped" },
        { status: "STOPPED" },
      ),
    ).toBeUndefined();
  });

  it("knows a server being deleted", () => {
    expect(serverBeingDeleted("DELETING")).toBe(true);
    expect(serverBeingDeleted("ERROR")).toBe(false);
  });
});
