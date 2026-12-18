/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { randomUUID } from "node:crypto";
import {
  routeCloudVolumeMutation,
  routeComputeOwnerMutation,
  computeOwnerMutationOnBay,
  requireComputeOwnerFreshAuth,
  checkComputeOwnerFreshAuthOnHome,
} from "./owner-resource-mutation";
const mockHome = jest.fn();
const mockResources = jest.fn();
const mockMutate = jest.fn();
const mockRemoteAuth = jest.fn();
const mockAuth = jest.fn();
const mockQuery = jest.fn();
const mockStop = jest.fn();
const mockCloudVolumes = jest.fn();
const mockCloudVolumeApi = jest.fn();
let mockBay = "home";
let mockMulti = true;
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => mockBay,
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: () => mockHome(),
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  isMultiBayCluster: () => mockMulti,
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => ({}),
}));
jest.mock("@cocalc/conat/inter-bay/api", () => ({
  createInterBayAccountLocalClient: () => ({
    computeOwnerMutate: (r) => mockMutate(r),
    computeOwnerCheckFreshAuth: (r) => mockRemoteAuth(r),
  }),
}));
jest.mock("@cocalc/server/conat/socketio/browser-auth-sessions", () => ({
  getBrowserAuthSessionHash: () => "test-session-hash",
}));
jest.mock("@cocalc/server/conat/api/dangerous-session-auth", () => ({
  requireDangerousSessionAuth: (r) => mockAuth(r),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: (...args) => mockQuery(...args) }),
}));
jest.mock("./owner-resource-routing", () => ({
  ...jest.requireActual("./owner-resource-routing"),
  routeComputeOwnerRead: () => true,
  listComputeOwnerResources: (r) => mockResources(r),
  listComputeOwnerCloudVolumesByBay: async (r) => {
    const listed = await mockCloudVolumes(r);
    return Array.isArray(listed)
      ? { volumes: listed, unavailable: [] }
      : listed;
  },
  withLocalComputeResource: (fn) => fn(),
}));
jest.mock("@cocalc/server/conat/api/compute", () => ({
  stopVm: (r) => mockStop(r),
  deleteCloudVolume: (r) => mockCloudVolumeApi("deleteCloudVolume", r),
  renewCloudVolume: (r) => mockCloudVolumeApi("renewCloudVolume", r),
}));

const account_id = randomUUID(),
  id = randomUUID();
const vm = {
  id,
  name: "my-vm",
  owner_account_id: account_id,
  owning_bay_id: "resource",
};
beforeEach(() => {
  jest.clearAllMocks();
  mockBay = "home";
  mockMulti = true;
  mockHome.mockResolvedValue({ home_bay_id: "home" });
  mockResources.mockResolvedValue([vm]);
  mockMutate.mockResolvedValue({ ...vm, value: vm });
  mockQuery.mockResolvedValue({ rows: [{ id }] });
  mockAuth.mockResolvedValue(undefined);
  mockRemoteAuth.mockResolvedValue(undefined);
  mockStop.mockResolvedValue(vm);
});
it("routes the resource ID and captured session identity, not an authentication bypass", async () => {
  await routeComputeOwnerMutation("deleteVm", {
    account_id,
    id_or_name: vm.name,
    idempotency_key: randomUUID(),
    browser_id: randomUUID(),
  });
  expect(mockMutate).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "deleteVm",
      account_home_bay: "home",
      opts: expect.objectContaining({
        account_id,
        id_or_name: id,
        session_hash: "test-session-hash",
      }),
    }),
  );
  expect(mockAuth).not.toHaveBeenCalled();
});
it("rejects stale account-home routing before dispatch", async () => {
  mockHome.mockResolvedValue({ home_bay_id: "new-home" });
  await expect(
    routeComputeOwnerMutation("stopVm", {
      account_id,
      id_or_name: id,
      idempotency_key: randomUUID(),
    }),
  ).rejects.toThrow(/home changed/);
  expect(mockMutate).not.toHaveBeenCalled();
});
it("returns non-resource SSH results only with the expected resource identity", async () => {
  const value = [
    {
      fingerprint: "SHA256:test",
      key_type: "ssh-ed25519",
      ssh_public_key: "ssh-ed25519 AAAATEST",
    },
  ];
  mockMutate.mockResolvedValue({ ...vm, value });
  await expect(
    routeComputeOwnerMutation("listVmSshKeys", { account_id, id_or_name: id }),
  ).resolves.toEqual(value);
  mockMutate.mockResolvedValue({ ...vm, id: randomUUID(), value });
  await expect(
    routeComputeOwnerMutation("listVmSshKeys", { account_id, id_or_name: id }),
  ).rejects.toThrow(/authority changed/);
});
it("checks fresh authentication at the current home, not the resource bay", async () => {
  mockBay = "resource";
  await requireComputeOwnerFreshAuth({
    account_id,
    session_hash: "current-session",
  });
  expect(mockRemoteAuth).toHaveBeenCalledWith({
    account_id,
    session_hash: "current-session",
  });
  expect(mockAuth).not.toHaveBeenCalled();
  mockRemoteAuth.mockRejectedValue(Error("revoked session"));
  await expect(
    requireComputeOwnerFreshAuth({
      account_id,
      session_hash: "current-session",
    }),
  ).rejects.toThrow("revoked session");
});
it("does not let the private auth endpoint approve from the wrong bay", async () => {
  mockBay = "resource";
  await expect(
    checkComputeOwnerFreshAuthOnHome({
      account_id,
      session_hash: "current-session",
    }),
  ).rejects.toThrow(/home changed/);
  expect(mockAuth).not.toHaveBeenCalled();
});
it("keeps single-bay fresh authentication unchanged", async () => {
  mockMulti = false;
  await requireComputeOwnerFreshAuth({
    account_id,
    session_hash: "current-session",
  });
  expect(mockHome).not.toHaveBeenCalled();
  expect(mockAuth).toHaveBeenCalledWith({
    account_id,
    session_hash: "current-session",
    require_second_factor: "if_enabled",
  });
});
it("invokes the existing owning-bay stop implementation after its owner check", async () => {
  mockBay = "resource";
  const opts = { account_id, id_or_name: id, idempotency_key: randomUUID() };
  await computeOwnerMutationOnBay({
    method: "stopVm",
    account_home_bay: "home",
    opts,
  });
  expect(mockQuery).toHaveBeenCalledWith(
    expect.stringContaining("owner_account_id=$2 AND owning_bay_id=$3"),
    [id, account_id, "resource"],
  );
  expect(mockStop).toHaveBeenCalledWith(opts);
});
it.each(["missing", "wrong-home", "unknown-method"])(
  "rejects %s at private dispatch",
  async (cause) => {
    mockBay = "resource";
    if (cause === "missing") mockQuery.mockResolvedValue({ rows: [] });
    if (cause === "wrong-home")
      mockHome.mockResolvedValue({ home_bay_id: "new-home" });
    await expect(
      computeOwnerMutationOnBay({
        method: cause === "unknown-method" ? ("createVm" as any) : "stopVm",
        account_home_bay: "home",
        opts: { account_id, id_or_name: id, idempotency_key: randomUUID() },
      }),
    ).rejects.toThrow();
    expect(mockStop).not.toHaveBeenCalled();
  },
);

describe("agent callers across bays", () => {
  const agent_auth = {
    account_id,
    project_id: randomUUID(),
    token_fingerprint: "a".repeat(64),
    issued_at_s: 1,
    expires_at_s: 2,
  };

  it("forwards an agent mutation without adding a second identity, and the resource bay runs it", async () => {
    await routeComputeOwnerMutation("stopVm", {
      agent_auth,
      id_or_name: vm.name,
      idempotency_key: randomUUID(),
    } as any);
    const request = mockMutate.mock.calls[0][0];
    expect(request.opts.agent_auth).toEqual(agent_auth);
    expect(request.opts.account_id).toBeUndefined();
    mockBay = "resource";
    await expect(computeOwnerMutationOnBay(request)).resolves.toBeDefined();
    const ran = mockStop.mock.calls[0][0];
    expect(ran.agent_auth).toEqual(agent_auth);
    expect(ran.account_id).toBeUndefined();
  });

  it("still names the account for an account caller", async () => {
    await routeComputeOwnerMutation("stopVm", {
      account_id,
      id_or_name: vm.name,
      idempotency_key: randomUUID(),
    });
    expect(mockMutate.mock.calls[0][0].opts.account_id).toBe(account_id);
  });
});

describe("cloud /home volumes", () => {
  const volume = (bay: string) => ({
    id: randomUUID(),
    owner_account_id: account_id,
    owning_bay_id: bay,
  });

  it.each(["deleteCloudVolume", "renewCloudVolume"] as const)(
    "%s is forwarded to the volume's owning bay with the session, never as an agent",
    async (method) => {
      const v = volume("resource");
      mockCloudVolumes.mockResolvedValue([volume("home"), v]);
      mockMutate.mockResolvedValue({ ...v, value: [] });
      const idempotency_key = randomUUID();
      await expect(
        routeCloudVolumeMutation(method, {
          account_id,
          id: v.id,
          idempotency_key,
          browser_id: randomUUID(),
        }),
      ).resolves.toBe(true);
      expect(mockCloudVolumes).toHaveBeenCalledWith(account_id);
      expect(mockMutate).toHaveBeenCalledWith({
        method,
        account_home_bay: "home",
        opts: {
          account_id,
          id: v.id,
          idempotency_key,
          session_hash: "test-session-hash",
        },
      });
    },
  );

  it("runs locally for a volume this bay owns or one not found", async () => {
    const v = volume("home");
    mockCloudVolumes.mockResolvedValue([v]);
    for (const id of [v.id, randomUUID()]) {
      await expect(
        routeCloudVolumeMutation("deleteCloudVolume", {
          account_id,
          id,
          idempotency_key: randomUUID(),
        }),
      ).resolves.toBe(false);
    }
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it("an unreachable bay matters only when the volume isn't found elsewhere", async () => {
    const v = volume("resource");
    mockCloudVolumes.mockResolvedValue({
      volumes: [v],
      unavailable: [{ bay_id: "other", error: "timeout" }],
    });
    mockMutate.mockResolvedValue({ ...v, value: [] });
    await routeCloudVolumeMutation("renewCloudVolume", {
      account_id,
      id: v.id,
      idempotency_key: randomUUID(),
    });
    expect(mockMutate).toHaveBeenCalled();
    await expect(
      routeCloudVolumeMutation("renewCloudVolume", {
        account_id,
        id: randomUUID(),
        idempotency_key: randomUUID(),
      }),
    ).rejects.toThrow(/Bay other can't be reached/);
  });

  it("rejects an answer from a bay that isn't the volume's", async () => {
    const v = volume("resource");
    mockCloudVolumes.mockResolvedValue([v]);
    mockMutate.mockResolvedValue({ ...v, owning_bay_id: "other", value: [] });
    await expect(
      routeCloudVolumeMutation("renewCloudVolume", {
        account_id,
        id: v.id,
        idempotency_key: randomUUID(),
      }),
    ).rejects.toThrow(/authority changed/);
  });

  it("the owning bay checks the volume's row, then runs the local implementation", async () => {
    mockBay = "resource";
    const vid = randomUUID();
    const opts = { account_id, id: vid, idempotency_key: randomUUID() };
    mockCloudVolumeApi.mockResolvedValue([]);
    const result = await computeOwnerMutationOnBay({
      method: "deleteCloudVolume",
      account_home_bay: "home",
      opts,
    });
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining("FROM compute_cloud_volumes WHERE id=$1"),
      [vid, account_id, "resource"],
    );
    expect(mockCloudVolumeApi).toHaveBeenCalledWith("deleteCloudVolume", opts);
    expect(result).toEqual({
      id: vid,
      owner_account_id: account_id,
      owning_bay_id: "resource",
      value: [],
    });
  });

  it("the owning bay refuses an agent", async () => {
    mockBay = "resource";
    await expect(
      computeOwnerMutationOnBay({
        method: "renewCloudVolume",
        account_home_bay: "home",
        opts: {
          id: randomUUID(),
          idempotency_key: randomUUID(),
          agent_auth: {
            account_id,
            project_id: randomUUID(),
            token_fingerprint: "a".repeat(64),
            issued_at_s: 1,
            expires_at_s: 2,
          },
        } as any,
      }),
    ).rejects.toThrow(/not found or access denied/);
    expect(mockCloudVolumeApi).not.toHaveBeenCalled();
  });
});
