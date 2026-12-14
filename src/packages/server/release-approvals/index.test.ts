const authorizeAdmin = jest.fn();
const local = {
  createReleaseApprovalLocal: jest.fn(async () => "created"),
  consumeReleaseApprovalLocal: jest.fn(async () => "consumed"),
  revokeReleaseApprovalLocal: jest.fn(async () => "revoked"),
  getReleaseApprovalLocal: jest.fn(async () => "got"),
  listReleaseApprovalsLocal: jest.fn(async () => "listed"),
};
const remote = {
  create: jest.fn(async () => "remote-create"),
  consume: jest.fn(),
  revoke: jest.fn(),
  get: jest.fn(),
  list: jest.fn(),
};
const createClient = jest.fn(() => remote);
let bay = "seed";

jest.mock("@cocalc/server/accounts/usernames", () => ({
  authorizeAdmin: (...args) => authorizeAdmin(...args),
}));
jest.mock("./store", () => ({
  ...local,
  assertReleaseApprovalAuthority: () => {
    if (bay !== "seed") throw Error("not the seed");
  },
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => bay,
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  getConfiguredClusterSeedBayId: () => "seed",
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => "fabric",
}));
jest.mock("@cocalc/conat/inter-bay/release-approvals", () => ({
  createInterBayReleaseApprovalsClient: (...args) => createClient(...args),
}));

import { releaseApprovalApi, releaseApprovalSeedControl } from "./index";

const ACTOR = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  bay = "seed";
  jest.clearAllMocks();
  authorizeAdmin.mockResolvedValue(undefined);
});

test("create and revoke require admin fresh auth from the bound session", async () => {
  await releaseApprovalSeedControl.create({
    account_id: ACTOR,
    session_hash: "bound",
    binding: {} as any,
    reason: "r",
    consumer_account_id: ACTOR,
  });
  expect(authorizeAdmin).toHaveBeenLastCalledWith(ACTOR, "bound", true);
  await releaseApprovalSeedControl.revoke({
    account_id: ACTOR,
    session_hash: null,
    approval_id: "a",
    reason: "r",
  });
  // no session (an API key): passed as missing, which fresh auth refuses
  expect(authorizeAdmin).toHaveBeenLastCalledWith(ACTOR, undefined, true);
});

test("consume, get and list require admin", async () => {
  await releaseApprovalSeedControl.consume({
    account_id: ACTOR,
    approval_id: "a",
    binding: {} as any,
  });
  await releaseApprovalSeedControl.get({ account_id: ACTOR, approval_id: "a" });
  await releaseApprovalSeedControl.list({ account_id: ACTOR });
  expect(authorizeAdmin.mock.calls).toEqual([[ACTOR], [ACTOR], [ACTOR]]);
});

test("nothing is written when authorization fails", async () => {
  authorizeAdmin.mockRejectedValue(Error("Must be an admin"));
  for (const method of [
    "create",
    "consume",
    "revoke",
    "get",
    "list",
  ] as const) {
    await expect(
      (releaseApprovalSeedControl[method] as any)({
        account_id: ACTOR,
        approval_id: "a",
        binding: {},
        reason: "r",
      }),
    ).rejects.toThrow("Must be an admin");
  }
  for (const fn of Object.values(local)) expect(fn).not.toHaveBeenCalled();
});

test("the seed control refuses to run on another bay", async () => {
  bay = "attached";
  await expect(
    releaseApprovalSeedControl.consume({
      account_id: ACTOR,
      approval_id: "a",
      binding: {} as any,
    }),
  ).rejects.toThrow("not the seed");
  expect(authorizeAdmin).not.toHaveBeenCalled();
});

test("other bays forward to the seed with the actor and bound session", async () => {
  bay = "attached";
  const opts = {
    account_id: ACTOR,
    session_hash: "bound",
    binding: {} as any,
    reason: "r",
    consumer_account_id: ACTOR,
  };
  expect(await releaseApprovalApi.create(opts)).toBe("remote-create");
  expect(createClient).toHaveBeenCalledWith("fabric", "seed");
  expect(remote.create).toHaveBeenCalledWith(opts);
  expect(local.createReleaseApprovalLocal).not.toHaveBeenCalled();
});

test("the seed handles its own calls locally", async () => {
  expect(await releaseApprovalApi.list({ account_id: ACTOR, limit: 5 })).toBe(
    "listed",
  );
  expect(createClient).not.toHaveBeenCalled();
});
