/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting a server and its boot disk for good, with the real Nebius adapter and cloud
// provider. Only the Nebius API client is a stand-in, with instances and disks in memory.

type Item = { id: string; name: string };
const instances = new Map<string, Item>();
const disks = new Map<string, Item>();
const calls: string[] = [];
/** instead of an answer: by "<what>.<call>", or with the id after it */
const fails = new Map<string, unknown>();

const notFound = () => Object.assign(new Error("gone"), { code: 5 });
const api = (what: string, items: Map<string, Item>) => {
  const call = (name: string, id = "") => {
    calls.push(`${what}.${name}${id ? ` ${id}` : ""}`);
    const err =
      fails.get(`${what}.${name} ${id}`) ?? fails.get(`${what}.${name}`);
    if (err) throw err;
  };
  const row = ({ id, name }: Item) => ({ metadata: { id, name } });
  return {
    get: async ({ id }) => {
      call("get", id);
      const item = items.get(id);
      if (!item) throw notFound();
      return row(item);
    },
    // (one on each page)
    list: async ({ pageToken }) => {
      call("list");
      const all = [...items.values()];
      const i = Number(pageToken || 0);
      return {
        items: all.slice(i, i + 1).map(row),
        nextPageToken: i + 1 < all.length ? `${i + 1}` : "",
      };
    },
    delete: async ({ id }) => {
      if (!items.has(id)) throw notFound();
      call("delete", id);
      if (!fails.has(`${what}.ignored`)) items.delete(id);
      return { wait: async () => {} };
    },
  };
};

const mockInstances = api("instances", instances);
const mockDisks = api("disks", disks);
/** the configured project; `mockProjects` are the answers before that */
let mockProject: string | undefined = "project-1";
const mockProjects: string[] = [];
/** the projects in which something was asked */
const mockAsked = new Set<unknown>();
jest.mock("@cocalc/cloud/nebius/client", () => ({
  NebiusClient: class {
    readonly instances = mockInstances;
    readonly disks = mockDisks;
    constructor(private readonly creds: { parentId?: string }) {
      mockAsked.add(creds.parentId);
    }
    parentId = () => this.creds.parentId;
    async [Symbol.asyncDispose]() {}
  },
}));
jest.mock("@cocalc/server/cloud/provider-context", () => ({
  getProviderContext: jest.fn(async () => ({
    creds: { parentId: mockProjects.shift() ?? mockProject },
  })),
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: jest.fn(async () => ({ environment: "development" })),
}));

import {
  canDeleteProviderComputeServerForGood,
  deleteProviderComputeServerForGood,
  replaceProviderComputeInstance,
  setProviderComputePricing,
} from "./provider";
import type { ComputeVmRow } from "./types";

const vm = (metadata = {}, row = {}) =>
  ({
    id: "vm",
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    provider_instance_id: "i-own",
    boot_disk_id: "cocalc-box-boot",
    metadata: {
      provider_instance_name: "cocalc-box",
      runtime: { diskIds: { boot: "d-own", scratch: "d-home" } },
      ...metadata,
    },
    ...row,
  }) as unknown as ComputeVmRow;
const scope = { region: "eu-north1", zone: null, account: "project-1" };
const run = (row = vm(), where: any = scope) =>
  deleteProviderComputeServerForGood(row, where);
const add = (items: Map<string, Item>, id: string, name: string) =>
  items.set(id, { id, name });
const deleted = () => calls.filter((call) => call.includes(".delete"));
const GONE = { boot_disk: "gone" };

beforeEach(() => {
  mockProject = "project-1";
  mockProjects.length = 0;
  mockAsked.clear();
  for (const map of [instances, disks, fails]) map.clear();
  calls.length = 0;
  add(instances, "i-other", "cocalc-box2");
  add(instances, "i-own", "cocalc-box");
  add(disks, "d-other", "cocalc-box2-boot");
  add(disks, "d-home", "cocalc-box-home");
  add(disks, "d-own", "cocalc-box-boot");
});

test("the server, then its disk, and nothing else", async () => {
  expect(await run()).toEqual(GONE);
  expect(deleted()).toEqual(["instances.delete i-own", "disks.delete d-own"]);
  expect([...instances.keys()]).toEqual(["i-other"]);
  expect([...disks.keys()]).toEqual(["d-other", "d-home"]);
  // and again: nothing to do
  expect(await run()).toEqual(GONE);
  expect(deleted()).toHaveLength(2);
});

test("a disk whose id was never recorded is found by its name, on every page", async () => {
  add(disks, "d-left", "CoCalc-Box-Boot");
  expect(await run(vm({ runtime: undefined }))).toEqual(GONE);
  expect([...disks.keys()]).toEqual(["d-other", "d-home"]);
});

test("after a create that made no server: only the disk", async () => {
  instances.delete("i-own");
  const provisional = vm({}, { provider_instance_id: "cocalc-box" });
  expect(await run(provisional)).toEqual(GONE);
  expect(deleted()).toEqual(["disks.delete d-own"]);
  // (its id is only the name: the API isn't asked for that)
  expect(calls).not.toContain("instances.get cocalc-box");
});

test("a disk that can't be deleted is left, and told; the next call goes on", async () => {
  fails.set("disks.delete", new Error("quota service is down"));
  expect(await run()).toEqual({
    boot_disk: "left",
    error: "quota service is down",
  });
  expect(instances.has("i-own")).toBe(false);
  fails.clear();
  expect(await run()).toEqual(GONE);
});

test("a deletion that the provider only confirms isn't one", async () => {
  fails.set("disks.ignored", true);
  expect(await run()).toEqual({
    boot_disk: "left",
    error: expect.stringContaining("'d-own' still exists"),
  });
  add(instances, "i-own", "cocalc-box");
  fails.set("instances.ignored", true);
  await expect(run()).rejects.toThrow("'i-own' still exists");
});

test("what only sounds like 'not found' is no answer", async () => {
  const upstream = Object.assign(new Error("route not found"), { code: 14 });
  fails.set("instances.get i-own", upstream);
  await expect(run()).rejects.toThrow("route not found");
  expect(deleted()).toEqual([]);
  fails.clear();
  fails.set("disks.get d-own", upstream);
  expect(await run()).toEqual({ boot_disk: "left", error: "route not found" });
  fails.clear();
  fails.set("disks.list", upstream);
  expect(await run()).toMatchObject({ boot_disk: "left" });
  expect(disks.has("d-own")).toBe(true);
});

test("in another account, or an unknown one, nothing is asked or deleted", async () => {
  for (const account of ["project-2", null, undefined]) {
    await expect(run(vm(), { ...scope, account })).rejects.toThrow("account");
  }
  mockProject = undefined;
  await expect(run()).rejects.toThrow("account");
  // (nor if neither is known)
  await expect(run(vm(), { ...scope, account: undefined })).rejects.toThrow(
    "account",
  );
  expect(calls).toEqual([]);
});

test.each([
  ["with the id of its server", {}],
  ["whose create gave no id", { provider_instance_id: "cocalc-box" }],
])(
  "the project is configured anew meanwhile, for a VM %s: only one is ever used",
  async (_, row) => {
    if (row.provider_instance_id) instances.delete("i-own");
    // first the wrong one, though all later answers would be right
    mockProjects.push("project-2");
    await expect(run(vm({}, row))).rejects.toThrow("account 'project-1'");
    expect(mockAsked.size).toBe(0);
    expect(calls).toEqual([]);
    // first the right one
    mockProjects.push("project-1");
    mockProject = "project-2";
    expect(await run(vm({}, row))).toEqual(GONE);
    expect([...mockAsked]).toEqual(["project-1"]);
  },
);

test("another server with the VM's name isn't deleted, nor the disk it may use", async () => {
  add(instances, "i-second", "cocalc-box");
  await expect(run()).rejects.toThrow("another server, 'i-second'");
  expect(deleted()).toEqual(["instances.delete i-own"]);
});

test("a recorded disk with another name isn't deleted", async () => {
  const wrong = vm({ runtime: { diskIds: { boot: "d-home" } } });
  expect(await run(wrong)).toEqual({
    boot_disk: "left",
    error: expect.stringContaining("'cocalc-box-home'"),
  });
  expect(deleted()).toEqual(["instances.delete i-own"]);
  await expect(run(vm({}, { boot_disk_id: null }))).rejects.toThrow("no name");
});

test("a provider that has no such function says so", async () => {
  await expect(run(vm({}, { provider: "gcp" }))).rejects.toThrow(
    "can't delete a server together with the boot disk",
  );
  expect(canDeleteProviderComputeServerForGood("gcp")).toBe(false);
  expect(canDeleteProviderComputeServerForGood("nebius")).toBe(true);
});

test("a server with a cloud /home isn't replaced, nor its price model changed", async () => {
  add(instances, "i-own", "cocalc-box");
  const row = vm({ cloud_home: true });
  await expect(replaceProviderComputeInstance(row)).rejects.toThrow(
    "never replaced",
  );
  for (const model of ["spot", "on_demand"] as const) {
    await expect(setProviderComputePricing(row, model)).rejects.toThrow(
      "never replaced",
    );
  }
  expect(calls).toEqual([]);
  // any other VM's is
  await replaceProviderComputeInstance(vm());
  expect(deleted()).toEqual(["instances.delete i-own"]);
});
