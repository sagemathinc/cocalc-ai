/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { randomUUID } from "node:crypto";
import {
  computeOwnerResourcesOnBay,
  listComputeOwnerCloudVolumes,
  listComputeOwnerCloudVolumesByBay,
  listComputeOwnerResources,
  listComputeProjectResources,
  routeComputeOwnerRead,
  selectOwnedComputeResource,
} from "./owner-resource-routing";

const mockLocal = jest.fn();
const mockRemote = jest.fn();
const mockRegistry = jest.fn();
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "home",
  getConfiguredClusterBayCatalog: () => [],
}));
jest.mock("@cocalc/server/bay-registry", () => ({
  listClusterBayRegistry: () => mockRegistry(),
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  isMultiBayCluster: () => true,
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => ({}),
}));
jest.mock("@cocalc/conat/inter-bay/api", () => ({
  createInterBayAccountLocalClient: () => ({
    computeOwnerResources: (r) => mockRemote(r),
    computeProjectResources: (r) => mockRemote(r),
  }),
}));
jest.mock("@cocalc/server/conat/api/compute", () => ({
  listVms: (r) => mockLocal(r),
  listVolumes: (r) => mockLocal(r),
  listProjectVms: (r) => mockLocal(r),
  listProjectVolumes: (r) => mockLocal(r),
  listCloudVolumes: (r) => mockLocal(r),
}));

const owner = randomUUID();
const project = randomUUID();
const resource = (bay = "resource") => ({
  id: randomUUID(),
  name: "student-vm",
  owner_account_id: owner,
  owning_bay_id: bay,
  project_id: project,
  deleted_at: null,
});
beforeEach(() => {
  jest.clearAllMocks();
  mockRegistry.mockResolvedValue([{ bay_id: "home" }, { bay_id: "resource" }]);
  mockLocal.mockImplementation(async () => {
    expect(routeComputeOwnerRead()).toBe(false);
    return [];
  });
  mockRemote.mockResolvedValue({ kind: "vm", resources: [] });
});

it("combines authoritative owner resources and keeps local-only execution private", async () => {
  const vm = resource();
  mockRemote.mockResolvedValue({ kind: "vm", resources: [vm] });
  expect(
    await listComputeOwnerResources({ account_id: owner, kind: "vm" }),
  ).toEqual([vm]);
  expect(routeComputeOwnerRead()).toBe(true);
  expect(mockRemote).toHaveBeenCalledWith({ account_id: owner, kind: "vm" });
});

it.each(["owner", "bay", "deleted", "kind", "duplicate"])(
  "rejects a contradictory %s response rather than exposing it",
  async (field) => {
    const vm = resource();
    if (field === "owner") vm.owner_account_id = randomUUID();
    if (field === "bay") vm.owning_bay_id = "other";
    if (field === "deleted") Object.assign(vm, { deleted_at: new Date() });
    mockRemote.mockResolvedValue({
      kind: field === "kind" ? "volume" : "vm",
      resources: field === "duplicate" ? [vm, vm] : [vm],
    });
    await expect(
      listComputeOwnerResources({
        account_id: owner,
        kind: "vm",
        project_id: project,
      }),
    ).rejects.toThrow(/response|ownership/);
  },
);

it("does not turn an unavailable bay into an empty resource list", async () => {
  mockRemote.mockRejectedValue(Error("bay unavailable"));
  await expect(
    listComputeOwnerResources({ account_id: owner, kind: "vm" }),
  ).rejects.toThrow("bay unavailable");
});

it("accepts a VM selected by its project access grant, not just its original project", async () => {
  const vm = { ...resource(), project_id: randomUUID() };
  mockRemote.mockResolvedValue({ kind: "vm", resources: [vm] });
  expect(
    await listComputeOwnerResources({
      account_id: owner,
      kind: "vm",
      project_id: project,
    }),
  ).toEqual([vm]);
});

it("keeps independent volume project filtering intact", async () => {
  mockRemote.mockResolvedValue({
    kind: "volume",
    resources: [{ ...resource(), project_id: randomUUID() }],
  });
  await expect(
    listComputeOwnerResources({
      account_id: owner,
      kind: "volume",
      project_id: project,
    }),
  ).rejects.toThrow(/ownership/);
});

it("uses delegated project discovery without substituting a payer or project collaborator as VM owner", async () => {
  const vm = { ...resource(), owner_account_id: randomUUID() };
  mockRemote.mockResolvedValue({ kind: "vm", resources: [vm] });
  expect(
    await listComputeProjectResources({ project_id: project, kind: "vm" }),
  ).toEqual([vm]);
  expect(mockRemote).toHaveBeenCalledWith({ project_id: project, kind: "vm" });
});

it("requires a complete bounded bay registry", async () => {
  mockRegistry.mockResolvedValue([{ bay_id: "resource" }]);
  await expect(
    listComputeOwnerResources({ account_id: owner, kind: "vm" }),
  ).rejects.toThrow(/incomplete/);
  mockRegistry.mockResolvedValue([
    { bay_id: "home" },
    ...Array.from({ length: 32 }, (_, i) => ({ bay_id: `bay-${i}` })),
  ]);
  await expect(
    listComputeOwnerResources({ account_id: owner, kind: "vm" }),
  ).rejects.toThrow(/bounded/);
  expect(mockRemote).not.toHaveBeenCalled();
});

it("never returns an old local copy of another bay's resource", async () => {
  mockLocal.mockResolvedValue([resource(), resource("home")]);
  const result = await computeOwnerResourcesOnBay({
    account_id: owner,
    kind: "vm",
  });
  expect(result.resources).toHaveLength(1);
  expect(result.resources[0].owning_bay_id).toBe("home");
});

it("supports non-unique display names only when the caller selects an ID", () => {
  const a = resource(),
    b = resource();
  expect(selectOwnedComputeResource([a, b], a.id)).toBe(a);
  expect(() => selectOwnedComputeResource([a, b], a.name)).toThrow(
    /use its ID/,
  );
  expect(() => selectOwnedComputeResource([a, b], "absent")).toThrow(
    /not found/,
  );
});

describe("cloud /home volumes", () => {
  const cloudVolume = (bay: string, detached_at: string) => {
    const id = randomUUID();
    const at = new Date(detached_at).toISOString().replace("Z", "000");
    return {
      id,
      role: "home",
      state: "kept",
      owning_bay_id: bay,
      vm_id: randomUUID(),
      vm_name: "vm",
      detached_at,
      last_save_at: null,
      created_at: null,
      delete_requested_at: null,
      cleanup_waiting: false,
      cursor: `${at}|${id}`,
    };
  };

  it("lists each bay's own volumes, newest first, with the owner checked", async () => {
    const local = cloudVolume("home", "2026-12-01T00:00:00Z");
    const remote = cloudVolume("resource", "2026-12-10T00:00:00Z");
    // this bay's list may hold a stale copy of another bay's row
    mockLocal.mockResolvedValue([local, cloudVolume("resource", "2026-12-11")]);
    mockRemote.mockResolvedValue({
      kind: "cloud_volume",
      resources: [{ ...remote, owner_account_id: owner }],
    });
    const listed = await listComputeOwnerCloudVolumes(owner);
    expect(listed.map((v) => v.id)).toEqual([remote.id, local.id]);
    expect(mockRemote).toHaveBeenCalledWith({
      account_id: owner,
      kind: "cloud_volume",
      limit: 500,
    });
    expect(mockLocal).toHaveBeenCalledWith({ account_id: owner, limit: 500 });
  });

  it("pages across bays: each bay's page after the cursor, merged newest first and cut to the limit", async () => {
    const a = cloudVolume("home", "2026-12-05T00:00:00Z");
    const b = cloudVolume("home", "2026-12-02T00:00:00Z");
    const c = cloudVolume("resource", "2026-12-04T00:00:00Z");
    const d = cloudVolume("resource", "2026-12-01T00:00:00Z");
    // each bay answers its rows after the cursor (a is the boundary)
    mockLocal.mockResolvedValue([b]);
    mockRemote.mockResolvedValue({
      kind: "cloud_volume",
      resources: [c, d].map((v) => ({ ...v, owner_account_id: owner })),
    });
    const after = a.cursor;
    const listed = await listComputeOwnerCloudVolumes(owner, {
      after,
      limit: 3,
    });
    expect(listed.map((v) => v.id)).toEqual([c.id, b.id, d.id]);
    expect(mockRemote).toHaveBeenCalledWith({
      account_id: owner,
      kind: "cloud_volume",
      after,
      limit: 3,
    });
    expect(mockLocal).toHaveBeenCalledWith({
      account_id: owner,
      after,
      limit: 3,
    });
    // by id: asked of every bay (the owning bay answers)
    mockLocal.mockResolvedValue([]);
    mockRemote.mockResolvedValue({
      kind: "cloud_volume",
      resources: [{ ...d, owner_account_id: owner }],
    });
    expect(
      (
        await listComputeOwnerCloudVolumesByBay(owner, { id: d.id })
      ).volumes.map((v) => v.id),
    ).toEqual([d.id]);
    expect(mockRemote).toHaveBeenLastCalledWith({
      account_id: owner,
      kind: "cloud_volume",
      id: d.id,
      limit: 500,
    });
    // a bay answering more than the page is rejected
    mockRemote.mockResolvedValue({
      kind: "cloud_volume",
      resources: [c, d].map((v) => ({ ...v, owner_account_id: owner })),
    });
    await expect(
      listComputeOwnerCloudVolumes(owner, { limit: 1 }),
    ).rejects.toThrow(/oversized/);
  });

  it("merges ties by id, and a 1-µs neighbor after them", async () => {
    const at = "2026-12-05T00:00:00.000001";
    const row = (bay: string, id: string, time = at) => ({
      ...cloudVolume(bay, "2026-12-05T00:00:00Z"),
      id,
      cursor: `${time}|${id}`,
      owner_account_id: owner,
    });
    const t1 = row("home", "10000000-0000-4000-8000-000000000000");
    const t2 = row("resource", "20000000-0000-4000-8000-000000000000");
    const t3 = row("home", "30000000-0000-4000-8000-000000000000");
    const older = row(
      "resource",
      "00000000-0000-4000-8000-000000000000",
      "2026-12-05T00:00:00.000000",
    );
    mockLocal.mockResolvedValue([t1, t3]);
    mockRemote.mockResolvedValue({
      kind: "cloud_volume",
      resources: [t2, older],
    });
    expect(
      (await listComputeOwnerCloudVolumes(owner, { limit: 2 })).map(
        (v) => v.id,
      ),
    ).toEqual([t1.id, t2.id]);
    // after the tie's first row
    mockLocal.mockResolvedValue([t3]);
    mockRemote.mockResolvedValue({
      kind: "cloud_volume",
      resources: [t2, older],
    });
    expect(
      (
        await listComputeOwnerCloudVolumes(owner, {
          after: t1.cursor,
          limit: 2,
        })
      ).map((v) => v.id),
    ).toEqual([t2.id, t3.id]);
  });

  it.each([
    ["repeats the boundary", "boundary"],
    ["goes back before the boundary", "stale"],
    ["is out of order", "order"],
    ["has a cursor naming another row", "cursor-id"],
    ["has no cursor", "no-cursor"],
    ["answers another id", "other-id"],
    ["answers more than the id", "extra"],
  ])("rejects a page that %s", async (_, kind) => {
    const a = cloudVolume("resource", "2026-12-05T00:00:00Z");
    const b = cloudVolume("resource", "2026-12-04T00:00:00Z");
    const c = cloudVolume("resource", "2026-12-03T00:00:00Z");
    let rows: any[] = [b, c];
    let page: { id?: string; after?: string } = { after: a.cursor };
    if (kind === "boundary") rows = [a, b];
    if (kind === "stale")
      rows = [cloudVolume("resource", "2026-12-06T00:00:00Z")];
    if (kind === "order") rows = [c, b];
    if (kind === "cursor-id") rows = [{ ...b, cursor: c.cursor }];
    if (kind === "no-cursor") rows = [{ ...b, cursor: undefined }];
    if (kind === "other-id") {
      page = { id: b.id };
      rows = [c];
    }
    if (kind === "extra") {
      page = { id: b.id };
      rows = [b, c];
    }
    mockLocal.mockResolvedValue([]);
    mockRemote.mockResolvedValue({
      kind: "cloud_volume",
      resources: rows.map((v) => ({ ...v, owner_account_id: owner })),
    });
    await expect(listComputeOwnerCloudVolumes(owner, page)).rejects.toThrow(
      /Inconsistent compute resource page/,
    );
  });

  it("rejects an invalid cursor before asking any bay", async () => {
    await expect(
      listComputeOwnerCloudVolumes(owner, { after: "2026-12-05|x" }),
    ).rejects.toThrow(/invalid cloud volume list cursor/);
    expect(mockRemote).not.toHaveBeenCalled();
  });

  it.each(["owner", "bay", "duplicate", "kind"])(
    "rejects a contradictory %s response",
    async (field) => {
      const v = {
        ...cloudVolume("resource", "2026-12-10"),
        owner_account_id: owner,
      };
      if (field === "owner") v.owner_account_id = randomUUID();
      if (field === "bay") v.owning_bay_id = "home";
      mockRemote.mockResolvedValue({
        kind: field === "kind" ? "volume" : "cloud_volume",
        resources: field === "duplicate" ? [v, v] : [v],
      });
      await expect(listComputeOwnerCloudVolumes(owner)).rejects.toThrow(
        /response|ownership/,
      );
    },
  );

  it("does not turn an unavailable bay into an empty list", async () => {
    mockRemote.mockRejectedValue(Error("bay unavailable"));
    await expect(listComputeOwnerCloudVolumes(owner)).rejects.toThrow(
      "bay unavailable",
    );
  });

  it("by bay: the reachable bays' volumes, and which bays were unavailable", async () => {
    const local = cloudVolume("home", "2026-12-01T00:00:00Z");
    mockLocal.mockResolvedValue([local]);
    mockRemote.mockRejectedValue(Error("bay unavailable"));
    const listed = await listComputeOwnerCloudVolumesByBay(owner);
    expect(listed.volumes.map((v) => v.id)).toEqual([local.id]);
    expect(listed.unavailable).toEqual([
      { bay_id: "resource", error: "bay unavailable" },
    ]);
    // a contradictory answer still fails the whole list
    mockRemote.mockResolvedValue({ kind: "volume", resources: [] });
    await expect(listComputeOwnerCloudVolumesByBay(owner)).rejects.toThrow(
      /response/,
    );
  });
});
