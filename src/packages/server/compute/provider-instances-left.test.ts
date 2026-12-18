/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The servers of a VM still at its provider after a stop: by recorded id,
// and by name (a server whose id was never recorded), never one gone.

const calls: string[] = [];
let byId: any;
let listed: any[] = [];

const adapter = {
  id: "hyperstack",
  capabilities: {
    label: "Hyperstack",
    stopKeepsInstance: false,
    provisionalInstanceIds: false,
  },
  getContext: async () => ({ config: {}, creds: { apiKey: "k" } }),
  runtimeMetadata: () => ({}),
  cloud: {
    getInstance: async (runtime: any) => {
      calls.push(`get ${runtime.instance_id}`);
      return byId;
    },
    listInstances: async (_creds: any, opts: any) => {
      calls.push(`list ${opts.namePrefix}`);
      return listed;
    },
  },
  deleteInstanceOnly: async (runtime: any) => {
    calls.push(
      `delete ${runtime.instance_id} provisional=${runtime.metadata.provisional_instance_id}`,
    );
  },
};

jest.mock("./providers", () => ({
  getComputeProviderAdapter: () => adapter,
  listComputeProviderAdapters: () => [adapter],
}));

import {
  deleteProviderComputeInstanceLeft,
  detachNebiusComputeVmForIntentionalStop,
  providerComputeInstancesLeft,
} from "./provider";

const vm: any = {
  id: "11111111-1111-4111-8111-111111111111",
  provider: "hyperstack",
  region: "NORWAY-1",
  provider_instance_id: "1217933",
  ssh_user: "user",
  metadata: { provider_instance_name: "cocalc-vm-1111" },
};

beforeEach(() => {
  calls.length = 0;
  byId = undefined;
  listed = [];
});

describe("providerComputeInstancesLeft", () => {
  it("finds the recorded server and any other of the VM's name, once each", async () => {
    byId = { instance_id: "1217933", name: "cocalc-vm-1111", status: "ERROR" };
    listed = [
      { instance_id: "1217933", name: "cocalc-vm-1111", status: "ERROR" },
      // a create that failed before its id was recorded
      { instance_id: "1217999", name: "cocalc-vm-1111", status: "ACTIVE" },
      // (control) a longer name with the same prefix is another VM's
      { instance_id: "5", name: "cocalc-vm-11112", status: "ACTIVE" },
      // (control) gone
      { instance_id: "6", name: "cocalc-vm-1111", status: "DELETED" },
    ];
    expect(
      (await providerComputeInstancesLeft(vm)).map((i) => i.instance_id),
    ).toEqual(["1217933", "1217999"]);
    expect(calls).toEqual(["get 1217933", "list cocalc-vm-1111"]);
  });

  it("a VM whose server was never created is looked up by name only", async () => {
    await providerComputeInstancesLeft({
      ...vm,
      provider_instance_id: "cocalc-vm-1111",
    });
    expect(calls).toEqual(["list cocalc-vm-1111"]);
  });

  it("deletes a server left behind by its own id", async () => {
    await deleteProviderComputeInstanceLeft(vm, { instance_id: "1217999" });
    expect(calls).toEqual(["delete 1217999 provisional=false"]);
  });
});

describe("a stop of a VM whose id is still its instance name (a create that failed)", () => {
  const unnamed: any = {
    ...vm,
    provider_instance_id: "cocalc-vm-1111",
  };

  it("deletes nothing by id (the name is no server id), and its confirmation finds nothing left", async () => {
    await detachNebiusComputeVmForIntentionalStop(unnamed);
    expect(await providerComputeInstancesLeft(unnamed)).toEqual([]);
    expect(calls).toEqual(["list cocalc-vm-1111"]);
  });

  it("finds a server the create left under the name, and deletes it by its real id", async () => {
    listed = [
      { instance_id: "1217999", name: "cocalc-vm-1111", status: "ERROR" },
    ];
    await detachNebiusComputeVmForIntentionalStop(unnamed);
    const left = await providerComputeInstancesLeft(unnamed);
    expect(left.map((i) => i.instance_id)).toEqual(["1217999"]);
    await deleteProviderComputeInstanceLeft(unnamed, left[0]);
    expect(calls).toEqual([
      "list cocalc-vm-1111",
      expect.stringMatching(/^delete 1217999 /),
    ]);
  });

  it("(control) a recorded numeric id is deleted by id", async () => {
    await detachNebiusComputeVmForIntentionalStop(vm);
    expect(calls).toEqual([expect.stringMatching(/^delete 1217933 /)]);
  });
});
