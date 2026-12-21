/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The temporary code block (./hyperstack-block) refuses every Hyperstack
// path although the API key is set AND compute_vm_hyperstack_enabled is on:
// every adapter entry point (getContext, each operation, each volume
// operation, every cloud method), the catalog and admission, and the generic
// inventory, with no Hyperstack call at all. Nothing here replaces the block.

/** every Hyperstack API call (each function of the client is replaced) */
const mockClientCalls: string[] = [];
jest.mock("@cocalc/cloud/hyperstack/client", () => {
  const actual = jest.requireActual("@cocalc/cloud/hyperstack/client");
  const recorded: any = { __esModule: true };
  for (const [name, value] of Object.entries(actual)) {
    recorded[name] =
      typeof value === "function"
        ? async () => {
            mockClientCalls.push(name);
            return [];
          }
        : value;
  }
  return recorded;
});
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    hyperstack_api_key: "synthetic-key",
    compute_vm_hyperstack_enabled: true,
  }),
}));
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
  getComputeVmConfig: async () => ({ environment: "test" }),
}));
// the other providers list nothing here
jest.mock("./gcp", () => {
  const actual = jest.requireActual("./gcp");
  return {
    ...actual,
    gcpComputeProviderAdapter: {
      ...actual.gcpComputeProviderAdapter,
      listInventory: async () => undefined,
    },
  };
});
jest.mock("./nebius", () => {
  const actual = jest.requireActual("./nebius");
  return {
    ...actual,
    nebiusComputeProviderAdapter: {
      ...actual.nebiusComputeProviderAdapter,
      listInventory: async () => undefined,
    },
  };
});

import { hyperstackComputeProviderAdapter as adapter } from "./hyperstack";
import {
  getHyperstackComputeSettings,
  loadHyperstackMachines,
} from "./hyperstack-catalog";
import {
  HYPERSTACK_BLOCKED,
  HyperstackBlockedError,
  assertProviderSwitchedOn,
  computeProviderBlocked,
  isProviderBlockedError,
} from "./hyperstack-switch";
import { isProviderNotFound, listProviderComputeInventory } from "../provider";

const creds = { apiKey: "synthetic-key", prefix: "cocalc-vm" };
const runtime = {
  provider: "hyperstack",
  instance_id: "7",
  ssh_user: "ubuntu",
} as any;
const vm = {
  id: "11111111-1111-4111-8111-111111111111",
  provider: "hyperstack",
  region: "CANADA-1",
  machine_type: "n3-A100x1",
  provider_instance_id: "7",
  metadata: {},
} as any;
const volume = {
  id: "33333333-3333-4333-8333-333333333333",
  provider: "hyperstack",
  region: "CANADA-1",
  provider_disk_id: "cocalc-vol-x",
  metadata: { attached_device: "/dev/vdb" },
} as any;
const spec = {
  name: "cocalc-vm-x",
  region: "CANADA-1",
  metadata: { machine_type: "n3-A100x1" },
} as any;

async function refused(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (err) {
    return err;
  }
  return undefined;
}

beforeEach(() => {
  mockClientCalls.length = 0;
});
afterEach(() => {
  // nothing reached Hyperstack
  expect(mockClientCalls).toEqual([]);
});

it("the site has the key set and Hyperstack turned on", async () => {
  await expect(getHyperstackComputeSettings()).resolves.toEqual({
    apiKey: "synthetic-key",
    enabled: true,
  });
});

const paths: Array<[string, () => unknown]> = [
  ["getContext", () => adapter.getContext("CANADA-1")],
  ["create", () => adapter.cloud.createHost(spec, creds)],
  [
    "attach (cloud)",
    () =>
      adapter.cloud.attachVolume!({ instance_id: "7", volume_id: 9 }, creds),
  ],
  [
    "attach (home volume)",
    () => adapter.volumes!.attachToRunningVm!(vm, volume, creds),
  ],
  ["start", () => adapter.cloud.startHost(runtime, creds)],
  ["stop", () => adapter.cloud.stopHost(runtime, creds)],
  ["stop (instance only)", () => adapter.deleteInstanceOnly!(runtime, creds)],
  ["delete", () => adapter.deleteVm(runtime, creds)],
  ["delete (cloud)", () => adapter.cloud.deleteHost(runtime, creds)],
  ["delete volume", () => adapter.volumes!.delete(volume, creds)],
  [
    "create volume",
    () =>
      adapter.volumes!.ensure(volume, { name: "v", size_gb: 50 } as any, creds),
  ],
  ["inspect volume", () => adapter.volumes!.inspect(volume, creds)],
  ["observe (status)", () => adapter.cloud.getStatus(runtime, creds)],
  ["observe (instance)", () => adapter.cloud.getInstance(runtime, creds)],
  ["list instances", () => adapter.cloud.listInstances!(creds)],
  ["inventory", () => adapter.listInventory({} as any)],
  ["manage (SSH keys)", () => adapter.ensureSshAccess(vm, creds, {} as any)],
  [
    "manage (security)",
    () => adapter.assertInstanceSecurity(vm, {} as any, {} as any, undefined),
  ],
  ["cleanup (orphan address)", () => adapter.deleteOrphanAddress({} as any)],
  [
    "cleanup (orphan boot disk)",
    () => adapter.deleteOrphanBootDisk({} as any, {} as any, "x"),
  ],
];

it.each(paths)("%s is refused", async (_name, call) => {
  const err = await refused(call);
  expect(isProviderBlockedError(err)).toBe(true);
  expect(`${(err as Error).message}`).toBe(HYPERSTACK_BLOCKED);
});

it("every function of the adapter, its volumes and its cloud is refused", async () => {
  const entryPoints: Array<[string, () => unknown]> = [];
  for (const [name, value] of Object.entries(adapter)) {
    if (typeof value === "function") {
      entryPoints.push([name, () => (value as any)()]);
    }
  }
  for (const [name, value] of Object.entries(adapter.volumes ?? {})) {
    if (typeof value === "function") {
      entryPoints.push([`volumes.${name}`, () => (value as any)()]);
    }
  }
  const methods = new Set<string>();
  for (
    let proto = Object.getPrototypeOf(adapter.cloud);
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name !== "constructor") methods.add(name);
    }
  }
  for (const name of methods) {
    entryPoints.push([
      `cloud.${name}`,
      () => (adapter.cloud as any)[name](runtime, creds),
    ]);
  }
  expect(entryPoints.length).toBeGreaterThan(40);
  const notRefused: string[] = [];
  for (const [name, call] of entryPoints) {
    if (!isProviderBlockedError(await refused(call))) notRefused.push(name);
  }
  expect(notRefused).toEqual([]);
});

it("the provider id is compared trimmed and lowercased", () => {
  for (const id of [
    "hyperstack",
    "Hyperstack",
    " HYPERSTACK ",
    "hyperstack\n",
    "\thyperstack\r\n",
  ]) {
    expect(computeProviderBlocked(id)).toBe(true);
  }
  // (only spaces, tabs, carriage returns and newlines are trimmed, as in SQL)
  for (const id of [
    "nebius",
    "gcp",
    "",
    undefined,
    null,
    "hyperstack-x",
    "\u00a0hyperstack",
    "hyperstack\v",
    // (the Kelvin sign: only ASCII A-Z is lowercased, as in SQL)
    "hyperstac\u212a",
  ]) {
    expect(computeProviderBlocked(id)).toBe(false);
  }
});

it("the catalog offers no Hyperstack machine", async () => {
  await expect(loadHyperstackMachines()).resolves.toBeUndefined();
});

it("admission refuses (create, machine choice, start)", async () => {
  const err = await refused(() => assertProviderSwitchedOn("hyperstack"));
  expect(isProviderBlockedError(err)).toBe(true);
  await expect(assertProviderSwitchedOn("nebius")).resolves.toBeUndefined();
});

it("the generic inventory doesn't list Hyperstack (and doesn't fail)", async () => {
  const inventory = await listProviderComputeInventory({
    vms: [vm],
    volumes: [volume],
  });
  expect(inventory.instances).toEqual([]);
  expect(inventory.disks).toEqual([]);
});

it("the refusal never reads as 'not found' (which would mark things gone)", () => {
  expect(isProviderNotFound(new HyperstackBlockedError())).toBe(false);
});
