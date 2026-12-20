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
const notFound = () =>
  Object.assign(new Error("Virtual machine not_found"), { status: 404 });

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ compute_vm_hyperstack_enabled: true }),
}));
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  ...jest.requireActual("@cocalc/cloud/hyperstack/client"),
  getVirtualMachines: async () => [...mockVms.values()],
  getVirtualMachine: async (id: number) => {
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

import { deleteProviderComputeVm, stopProviderComputeVm } from "./provider";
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
