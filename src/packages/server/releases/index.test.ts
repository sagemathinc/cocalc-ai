const authorizeAdmin = jest.fn();
const EVIDENCE = { factor_level: "totp" };
const authorizeFreshAdmin = jest.fn(async () => EVIDENCE);
const assertReleaseSite = jest.fn(async () => undefined);
const local = {
  createReleaseLocal: jest.fn(async () => "created"),
  getReleaseLocal: jest.fn(async () => ({
    release: { site: "here.example" },
  })),
  listReleasesLocal: jest.fn(async () => "listed"),
  approveReleaseLocal: jest.fn(async () => ({ release: "r", approval: "a" })),
  appendReleaseEventLocal: jest.fn(async () => "event"),
};
const remote = { create: jest.fn(async () => "remote-create") };
const createClient = jest.fn(() => remote);
let bay = "seed";

jest.mock("@cocalc/server/accounts/usernames", () => ({
  authorizeAdmin: (...args) => authorizeAdmin(...args),
}));
jest.mock("@cocalc/server/release-approvals/authorize", () => ({
  authorizeFreshAdmin: (...args) => authorizeFreshAdmin(...args),
  assertReleaseSite: (...args) => assertReleaseSite(...args),
}));
jest.mock("@cocalc/server/release-approvals/store", () => ({
  assertReleaseApprovalAuthority: () => {
    if (bay !== "seed") throw Error("not the seed");
  },
}));
jest.mock("./store", () => local);
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => bay,
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  getConfiguredClusterSeedBayId: () => "seed",
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => "fabric",
}));
jest.mock("@cocalc/conat/inter-bay/releases", () => ({
  createInterBayReleasesClient: (...args) => createClient(...args),
}));

import { releaseApi, releaseSeedControl } from "./index";

const ACTOR = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  bay = "seed";
  jest.clearAllMocks();
  authorizeAdmin.mockResolvedValue(undefined);
  authorizeFreshAdmin.mockResolvedValue(EVIDENCE);
  assertReleaseSite.mockResolvedValue(undefined);
});

test("approve needs fresh auth from the bound session, checks the release's site and passes the evidence", async () => {
  const result = await releaseSeedControl.approve({
    account_id: ACTOR,
    session_hash: "bound",
    number: 1,
    plan_sha256: "p",
    consumer_account_id: ACTOR,
    reason: "r",
  });
  expect(authorizeFreshAdmin).toHaveBeenCalledWith(ACTOR, "bound");
  expect(assertReleaseSite).toHaveBeenCalledWith("here.example");
  expect(local.approveReleaseLocal).toHaveBeenCalledWith(
    expect.objectContaining({
      account_id: ACTOR,
      number: 1,
      plan_sha256: "p",
      fresh_auth: EVIDENCE,
    }),
  );
  expect(result).toEqual({ release: "r", approval: "a", fresh_auth: EVIDENCE });
  expect(authorizeAdmin).not.toHaveBeenCalled();
});

test("create, get, list and appendEvent need an admin; create checks the site", async () => {
  await releaseSeedControl.create({
    account_id: ACTOR,
    session_hash: null,
    title: "t",
    site: "here.example",
    action: "release.run",
    plan: {},
    commits: {},
    digests: {},
  });
  expect(assertReleaseSite).toHaveBeenCalledWith("here.example");
  await releaseSeedControl.get({ account_id: ACTOR, number: 1 });
  await releaseSeedControl.list({ account_id: ACTOR });
  await releaseSeedControl.appendEvent({
    account_id: ACTOR,
    number: 1,
    kind: "note",
  });
  expect(authorizeAdmin.mock.calls).toEqual([
    [ACTOR],
    [ACTOR],
    [ACTOR],
    [ACTOR],
  ]);
  expect(authorizeFreshAdmin).not.toHaveBeenCalled();
});

test("nothing is written when authorization or the site check fails", async () => {
  authorizeAdmin.mockRejectedValue(Error("Must be an admin"));
  authorizeFreshAdmin.mockRejectedValue(Error("fresh auth is required"));
  for (const method of [
    "create",
    "get",
    "list",
    "approve",
    "appendEvent",
  ] as const) {
    await expect(
      (releaseSeedControl[method] as any)({ account_id: ACTOR, number: 1 }),
    ).rejects.toThrow();
  }
  authorizeAdmin.mockResolvedValue(undefined);
  authorizeFreshAdmin.mockResolvedValue(EVIDENCE);
  assertReleaseSite.mockRejectedValue(Error("site mismatch"));
  for (const method of ["create", "approve"] as const) {
    await expect(
      (releaseSeedControl[method] as any)({
        account_id: ACTOR,
        session_hash: "bound",
        number: 1,
        site: "elsewhere.example",
      }),
    ).rejects.toThrow("site mismatch");
  }
  expect(local.createReleaseLocal).not.toHaveBeenCalled();
  expect(local.approveReleaseLocal).not.toHaveBeenCalled();
  expect(local.listReleasesLocal).not.toHaveBeenCalled();
  expect(local.appendReleaseEventLocal).not.toHaveBeenCalled();
});

test("other bays forward to the seed; the seed control refuses elsewhere", async () => {
  bay = "attached";
  const opts = { account_id: ACTOR, session_hash: "bound" } as any;
  expect(await releaseApi.create(opts)).toBe("remote-create");
  expect(createClient).toHaveBeenCalledWith("fabric", "seed");
  expect(remote.create).toHaveBeenCalledWith(opts);
  await expect(releaseSeedControl.list({ account_id: ACTOR })).rejects.toThrow(
    "not the seed",
  );
  expect(authorizeAdmin).not.toHaveBeenCalled();
});
