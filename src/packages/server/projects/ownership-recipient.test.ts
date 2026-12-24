const query = jest.fn();
const allowance = jest.fn();
const usage = jest.fn();
const remoteUsage = jest.fn();
const directory = jest.fn();
const remote = jest.fn();
const remoteStatus = jest.fn();
const connect = jest.fn();
const hardDeleteProject = jest.fn();
const remoteClient = jest.fn((_opts: any) => ({
  getOwnershipRecipientStatus: remoteStatus,
  assertOwnershipRecipient: remote,
  getOwnershipUsageCount: remoteUsage,
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query, connect }),
}));
jest.mock("@cocalc/server/projects/hard-delete", () => ({
  hardDeleteProject: (...args) => hardDeleteProject(...args),
}));
jest.mock("@cocalc/server/project-host/control", () => ({
  syncProjectUsersOnHost: jest.fn(),
}));
jest.mock("@cocalc/server/account/feed", () => ({
  publishAccountFeedEventBestEffort: jest.fn(),
}));
jest.mock("@cocalc/server/account/project-feed", () => ({
  publishProjectAccountFeedEventsBestEffort: jest.fn(),
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "home",
}));
jest.mock("@cocalc/server/membership/resolve", () => ({
  resolveMembershipForAccount: (...args) => allowance(...args),
}));
jest.mock("@cocalc/server/membership/effective-limits", () => ({
  getEffectiveMembershipUsageLimits: (resolution) => resolution,
}));
jest.mock("@cocalc/server/membership/project-usage", () => ({
  listUsageProjectsForAccount: (...args) => usage(...args),
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  listConfiguredBaysAuthoritative: async () => [
    { bay_id: "home" },
    { bay_id: "remote" },
  ],
}));
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  getClusterAccountById: (...args) => directory(...args),
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => "fabric",
}));
jest.mock("@cocalc/conat/inter-bay/api", () => ({
  createInterBayAccountLocalClient: (opts) => remoteClient(opts),
}));
import {
  assertOwnershipRecipient,
  assertOwnershipRecipientLocal,
  getOwnershipRecipientStatus,
  getOwnershipRecipientStatusLocal,
} from "./ownership-recipient";
import { disposeOwnedProjectsForAccountDeletion } from "./ownership";

const opts = {
  account_id: "recipient",
  project_id: "project",
  current_usage_account_id: "owner",
  resulting_usage_account_id: "recipient",
};

beforeEach(() => {
  jest.clearAllMocks();
  query.mockResolvedValue({
    rows: [{ deleted: false, banned: false, home_bay_id: "home" }],
  });
  allowance.mockResolvedValue({ max_projects: 3 });
  usage.mockResolvedValue([{ project_id: "existing-local" }]);
  remoteUsage.mockReset().mockResolvedValue(1);
  directory.mockResolvedValue({ home_bay_id: "home" });
});
it.each([{ deleted: true }, { banned: true }, undefined])(
  "rejects inactive recipients %j",
  async (row) => {
    query.mockResolvedValue({ rows: row ? [row] : [] });
    await expect(assertOwnershipRecipientLocal(opts)).rejects.toThrow(
      "active, non-banned",
    );
    expect(allowance).not.toHaveBeenCalled();
  },
);
it("checks project allowance without any admin exception", async () => {
  remoteUsage.mockResolvedValue(2);
  await expect(assertOwnershipRecipient(opts)).rejects.toThrow(
    "project limit reached",
  );
  expect(allowance).toHaveBeenCalledWith("recipient");
  expect(usage).toHaveBeenCalledWith("recipient", undefined, "home");
  expect(remoteUsage).toHaveBeenCalledWith({ account_id: "recipient" });
});
it("routes eligibility and allowance to the recipient's authoritative home", async () => {
  directory.mockResolvedValue({ home_bay_id: "remote" });
  await assertOwnershipRecipient(opts);
  expect(remoteClient).toHaveBeenCalledWith({
    client: "fabric",
    dest_bay: "remote",
  });
  expect(remote).toHaveBeenCalledWith(opts);
  expect(query).not.toHaveBeenCalled();
});
it("fails closed for missing directory entries or stale account homes", async () => {
  directory.mockResolvedValue(null);
  await expect(assertOwnershipRecipient(opts)).rejects.toThrow("not found");
  query.mockResolvedValue({ rows: [{ home_bay_id: "elsewhere" }] });
  await expect(assertOwnershipRecipientLocal(opts)).rejects.toThrow(
    "home changed",
  );
});

it.each([
  {
    current_usage_account_id: "recipient",
    resulting_usage_account_id: "recipient",
  },
  {
    current_usage_account_id: "third-party",
    resulting_usage_account_id: "third-party",
  },
])(
  "does not consume quota for zero attribution delta %j",
  async (attribution) => {
    allowance.mockResolvedValue({ max_projects: 0 });
    await assertOwnershipRecipientLocal({ ...opts, ...attribution });
    expect(query).toHaveBeenCalled();
    expect(allowance).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
  },
);
it("fails closed when a project-owning bay cannot report usage", async () => {
  remoteUsage.mockRejectedValue(new Error("bay unavailable"));
  await expect(assertOwnershipRecipientLocal(opts)).rejects.toThrow(
    "bay unavailable",
  );
});
it("allows a positive delta when cluster-wide allowance remains", async () => {
  await expect(assertOwnershipRecipientLocal(opts)).resolves.toBeUndefined();
  expect(remoteUsage).toHaveBeenCalled();
});

describe("the status of an account", () => {
  it.each([
    [{}, "active"],
    [{ banned: true }, "banned"],
    [{ deleted: true, banned: true }, "deleted"],
  ])("is read from the row on its home bay: %j is %s", async (row, status) => {
    query.mockResolvedValue({ rows: [{ home_bay_id: "home", ...row }] });
    expect(await getOwnershipRecipientStatus("a")).toBe(status);
  });

  it("is 'deleted' when it moved away and was deleted there, though an old row is here", async () => {
    // the old row still names the account, with its new home
    directory.mockResolvedValue({ home_bay_id: "remote" });
    query.mockResolvedValue({
      rows: [{ deleted: false, banned: false, home_bay_id: "remote" }],
    });
    remoteStatus.mockResolvedValue("deleted");
    expect(await getOwnershipRecipientStatus("a")).toBe("deleted");
    expect(remoteClient).toHaveBeenCalledWith({
      client: "fabric",
      dest_bay: "remote",
    });
    expect(remoteStatus).toHaveBeenCalledWith({ account_id: "a" });
    expect(query).not.toHaveBeenCalled();
  });

  it.each(["deleted", "active", "banned"])(
    "is what its home bay says if the directory doesn't have it: %s",
    async (status) => {
      directory.mockResolvedValue(null);
      query.mockResolvedValue({ rows: [{ home_bay_id: "remote" }] });
      remoteStatus.mockResolvedValue(status);
      expect(await getOwnershipRecipientStatus("a")).toBe(status);
    },
  );

  it("is an error if the directory doesn't have it and no bay, one bay too few, or two bays answer", async () => {
    directory.mockResolvedValue(null);
    query.mockResolvedValue({ rows: [] });
    remoteStatus.mockResolvedValue("not-home");
    await expect(getOwnershipRecipientStatus("a")).rejects.toThrow("known");
    query.mockResolvedValue({ rows: [{ home_bay_id: "home", deleted: true }] });
    remoteStatus.mockRejectedValue(new Error("offline"));
    await expect(getOwnershipRecipientStatus("a")).rejects.toThrow("offline");
    remoteStatus.mockResolvedValue("active");
    await expect(getOwnershipRecipientStatus("a")).rejects.toThrow("known");
  });

  it.each(["deleted", "active", "banned"])(
    "is an error if two bays say that they are its home, also if both say %s",
    async (status) => {
      directory.mockResolvedValue(null);
      query.mockResolvedValue({
        rows: [
          {
            home_bay_id: "home",
            deleted: status === "deleted",
            banned: status === "banned",
          },
        ],
      });
      remoteStatus.mockResolvedValue(status);
      await expect(getOwnershipRecipientStatus("a")).rejects.toThrow("known");
    },
  );

  it.each([undefined, null, "", "other"])(
    "is an error if its home bay answers %j",
    async (status) => {
      directory.mockResolvedValue({ home_bay_id: "remote" });
      remoteStatus.mockResolvedValue(status);
      await expect(getOwnershipRecipientStatus("a")).rejects.toThrow("known");
    },
  );

  it.each(["deleted", "active"])(
    "stops the deletion of the owner's account if two bays say %s: the project isn't transferred or deleted",
    async (status) => {
      const owner = "11111111-1111-4111-8111-111111111111";
      const collaborator = "22222222-2222-4222-8222-222222222222";
      const project = {
        project_id: "33333333-3333-4333-8333-333333333333",
        users: {
          [owner]: { group: "owner" },
          [collaborator]: { group: "collaborator" },
        },
      };
      directory.mockResolvedValue(null);
      query.mockImplementation(async (sql: string) => ({
        rows: sql.includes("FROM accounts")
          ? [{ home_bay_id: "home", deleted: status === "deleted" }]
          : [project],
      }));
      remoteStatus.mockResolvedValue(status);
      await expect(
        disposeOwnedProjectsForAccountDeletion(owner),
      ).rejects.toThrow(`the status of account ${collaborator} isn't known`);
      expect(hardDeleteProject).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    },
  );

  it("is an error when it isn't known", async () => {
    directory.mockResolvedValue({ home_bay_id: "remote" });
    remoteStatus.mockRejectedValue(new Error("offline"));
    await expect(getOwnershipRecipientStatus("a")).rejects.toThrow("offline");
    directory.mockRejectedValue(new Error("seed offline"));
    await expect(getOwnershipRecipientStatus("a")).rejects.toThrow(
      "seed offline",
    );
    // moved while asking: the directory's bay is no longer the home bay
    directory.mockResolvedValue({ home_bay_id: "home" });
    query.mockResolvedValue({ rows: [{ home_bay_id: "remote" }] });
    expect(await getOwnershipRecipientStatusLocal("a")).toBe("not-home");
    await expect(getOwnershipRecipientStatus("a")).rejects.toThrow("known");
    query.mockResolvedValue({ rows: [] });
    expect(await getOwnershipRecipientStatusLocal("a")).toBe("not-home");
    await expect(getOwnershipRecipientStatus("a")).rejects.toThrow("known");
  });
});
