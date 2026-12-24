/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { randomUUID } from "node:crypto";
import {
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
const mockExtend = jest.fn();
const mockCloudHome = jest.fn();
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
  withLocalComputeResource: (fn) => fn(),
}));
jest.mock("@cocalc/server/conat/api/compute", () => ({
  stopVm: (r) => mockStop(r),
  extendVmAutoStop: (r) => mockExtend(r),
  saveVmHome: (r) => mockCloudHome("saveVmHome", r),
  stopVmWithoutSaving: (r) => mockCloudHome("stopVmWithoutSaving", r),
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
it("routes an auto-stop extension by the VM's owner, with the generation the caller saw", async () => {
  const opts = {
    account_id,
    id_or_name: vm.name,
    extend_minutes: 60,
    stop_generation: 3,
    idempotency_key: randomUUID(),
  };
  await routeComputeOwnerMutation("extendVmAutoStop", opts);
  const request = mockMutate.mock.calls[0][0];
  expect(request).toMatchObject({
    method: "extendVmAutoStop",
    opts: { ...opts, id_or_name: id },
  });
  mockBay = "resource";
  mockExtend.mockResolvedValue(vm);
  await computeOwnerMutationOnBay(request);
  expect(mockExtend).toHaveBeenCalledWith(request.opts);
  expect(mockQuery).toHaveBeenCalledWith(
    expect.stringContaining("owner_account_id=$2 AND owning_bay_id=$3"),
    [id, account_id, "resource"],
  );
});
it.each(["saveVmHome", "stopVmWithoutSaving"] as const)(
  "runs %s of a cloud /home on the VM's bay, with what the owner was shown",
  async (method) => {
    const opts = {
      account_id,
      id_or_name: vm.name,
      stop_id: randomUUID(),
      last_good_save_at: "2026-12-24T08:00:00.123Z",
      idempotency_key: randomUUID(),
    };
    await routeComputeOwnerMutation(method, opts);
    const request = mockMutate.mock.calls[0][0];
    expect(request).toMatchObject({
      method,
      opts: { ...opts, id_or_name: id },
    });
    mockBay = "resource";
    mockCloudHome.mockResolvedValue(vm);
    await computeOwnerMutationOnBay(request);
    expect(mockCloudHome.mock.calls).toEqual([[method, request.opts]]);
  },
);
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
