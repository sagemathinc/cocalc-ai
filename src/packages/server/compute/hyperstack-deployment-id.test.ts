/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A Hyperstack VM made before COCALC_COMPUTE_DEPLOYMENT_ID was set (which
// changes how NEW VM names are made) can still be stopped and deleted: the
// ownership check compares the server's name with the name recorded on the
// VM's row, never with a prefix recomputed now. Real provider layer and
// Hyperstack managed-VM code, against a fake Hyperstack API.

const mockVms = new Map<number, any>();
const mockCalls: string[] = [];
// an error every read by id gives (an upstream failure), when set
let mockReadError: Error | undefined;
const notFound = () =>
  Object.assign(new Error("Virtual machine not_found"), { status: 404 });

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ compute_vm_hyperstack_enabled: true }),
}));
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  ...jest.requireActual("@cocalc/cloud/hyperstack/client"),
  getVirtualMachines: async () => [...mockVms.values()],
  getVirtualMachine: async (id: number) => {
    if (mockReadError) throw mockReadError;
    const vm = mockVms.get(id);
    if (!vm) throw notFound();
    return vm;
  },
  deleteVirtualMachine: async (id: number) => {
    mockCalls.push(`delete ${id}`);
    if (!mockVms.delete(id)) throw notFound();
  },
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: async () => ({ environment: "production" }),
}));
jest.mock("./providers/hyperstack-namespace", () => ({
  ...jest.requireActual("./providers/hyperstack-namespace"),
  requireHyperstackNamespace: async () => ({
    namespace: "abcdef",
    prefix: "cocalc-hs-abcdef",
  }),
}));
jest.mock("./providers/hyperstack-catalog", () => ({
  ...jest.requireActual("./providers/hyperstack-catalog"),
  getHyperstackComputeSettings: async () => ({ apiKey: "k", enabled: true }),
}));

import {
  deleteProviderComputeVm,
  inspectProviderComputeVm,
  stopOrphanProviderComputeInstance,
  stopProviderComputeVm,
} from "./provider";
import { managedComputeVmProviderName } from "./resource-names";

const VM_ID = "0123abcd-0123-4abc-8def-0123456789ab";
const before = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;

function existingVm(name: string, id = 501) {
  mockVms.set(id, {
    id,
    name,
    status: "ACTIVE",
    environment: { name: "cocalc-hs-abcdef-canada-1" },
    volume_attachments: [],
  });
  return {
    id: VM_ID,
    provider: "hyperstack",
    region: "CANADA-1",
    provider_instance_id: String(id),
    ssh_user: "ubuntu",
    state: "ready",
    desired_state: "stopped",
    metadata: { provider_instance_name: name },
  } as any;
}

beforeEach(() => {
  mockReadError = undefined;
  mockVms.clear();
  mockCalls.length = 0;
  delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
});
afterAll(() => {
  if (before == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = before;
});

describe("a Hyperstack VM made before COCALC_COMPUTE_DEPLOYMENT_ID was set", () => {
  it("the variable changes how a new VM is named (so a recomputed prefix would no longer match)", () => {
    const old = managedComputeVmProviderName(VM_ID, "production");
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "deployment-1";
    const now = managedComputeVmProviderName(VM_ID, "production");
    expect(old.startsWith("cocalc-vm-")).toBe(true);
    expect(now.startsWith("cocalc-vm-")).toBe(false);
  });

  it.each([
    ["stop", stopProviderComputeVm],
    ["delete", deleteProviderComputeVm],
  ])("%s still works: the server is deleted", async (_name, entry) => {
    const vm = existingVm(managedComputeVmProviderName(VM_ID, "production"));
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "deployment-1";
    await entry(vm);
    expect(mockCalls).toEqual(["delete 501"]);
    expect(mockVms.has(501)).toBe(false);
  });

  it.each([
    ["stop", stopProviderComputeVm],
    ["delete", deleteProviderComputeVm],
  ])(
    "(control) %s of a server whose name isn't the recorded one: refused, nothing deleted",
    async (_name, entry) => {
      const vm = existingVm(managedComputeVmProviderName(VM_ID, "production"));
      mockVms.get(501).name = "cocalc-vm-someone-else";
      process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "deployment-1";
      await expect(entry(vm)).rejects.toThrow("nothing was done");
      expect(mockCalls).toEqual([]);
      expect(mockVms.has(501)).toBe(true);
    },
  );
});

describe("a Hyperstack upstream error whose message says 'not found' is never taken as absence", () => {
  const upstream = () =>
    Object.assign(new Error("upstream not found"), { status: 503 });

  it("stop: the error propagates (the VM isn't taken as stopped), nothing deleted", async () => {
    const vm = existingVm(managedComputeVmProviderName(VM_ID, "production"));
    mockReadError = upstream();
    await expect(stopProviderComputeVm(vm)).rejects.toThrow(
      "upstream not found",
    );
    expect(mockVms.has(501)).toBe(true);
  });

  it("inspect: the error propagates (never 'missing', which would create a second server)", async () => {
    const vm = existingVm(managedComputeVmProviderName(VM_ID, "production"));
    vm.state = "ready";
    mockReadError = upstream();
    await expect(inspectProviderComputeVm(vm)).rejects.toThrow(
      "upstream not found",
    );
  });

  it("orphan stop: refused (a Hyperstack name is never the generic sweep's orphan), never a no-op success", async () => {
    existingVm(managedComputeVmProviderName(VM_ID, "production"));
    mockReadError = upstream();
    await expect(
      stopOrphanProviderComputeInstance({
        provider: "hyperstack",
        resource_id: "501",
        resource_name: managedComputeVmProviderName(VM_ID, "production"),
        region: "CANADA-1",
      } as any),
    ).rejects.toThrow();
  });

  it("(control) an authoritative 404 on the read by id: the stop is done", async () => {
    const vm = existingVm(managedComputeVmProviderName(VM_ID, "production"));
    mockVms.delete(501);
    await expect(stopProviderComputeVm(vm)).resolves.toBeUndefined();
  });
});
