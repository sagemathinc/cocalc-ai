/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const poolQueryMock = jest.fn();
const clientQueryMock = jest.fn();
const releaseMock = jest.fn();
const hardDeleteProjectMock = jest.fn();
const appendProjectOutboxEventForProjectMock = jest.fn();
const assertProjectNotRehomingMock = jest.fn();
const publishAccountFeedEventBestEffortMock = jest.fn();
const publishProjectAccountFeedEventsBestEffortMock = jest.fn();
const syncProjectUsersOnHostMock = jest.fn();

jest.mock("@cocalc/database/postgres/central-log", () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: poolQueryMock,
    connect: jest.fn(async () => ({
      query: clientQueryMock,
      release: releaseMock,
    })),
  })),
}));

jest.mock("@cocalc/server/projects/hard-delete", () => ({
  __esModule: true,
  hardDeleteProject: (...args: any[]) => hardDeleteProjectMock(...args),
}));

jest.mock("@cocalc/database/postgres/project-events-outbox", () => ({
  __esModule: true,
  appendProjectOutboxEventForProject: (...args: any[]) =>
    appendProjectOutboxEventForProjectMock(...args),
}));

jest.mock("@cocalc/database/postgres/project-rehome-fence", () => ({
  __esModule: true,
  assertProjectNotRehoming: (...args: any[]) =>
    assertProjectNotRehomingMock(...args),
}));

jest.mock("@cocalc/server/account/feed", () => ({
  __esModule: true,
  publishAccountFeedEventBestEffort: (...args: any[]) =>
    publishAccountFeedEventBestEffortMock(...args),
}));

jest.mock("@cocalc/server/account/project-feed", () => ({
  __esModule: true,
  publishProjectAccountFeedEventsBestEffort: (...args: any[]) =>
    publishProjectAccountFeedEventsBestEffortMock(...args),
}));

jest.mock("@cocalc/server/project-host/control", () => ({
  __esModule: true,
  syncProjectUsersOnHost: (...args: any[]) =>
    syncProjectUsersOnHostMock(...args),
}));

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
}));

const disposeOwnedProjectsMock = jest.fn();
let otherBays: string[] = [];
jest.mock("@cocalc/server/bay-directory", () => ({
  __esModule: true,
  listConfiguredBaysAuthoritative: async () =>
    ["bay-0", ...otherBays].map((bay_id) => ({ bay_id })),
}));
jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  __esModule: true,
  getInterBayFabricClient: () => "fabric",
}));
jest.mock("@cocalc/conat/inter-bay/api", () => ({
  __esModule: true,
  createInterBayAccountLocalClient: ({ dest_bay }) => ({
    disposeOwnedProjects: async (opts) =>
      await disposeOwnedProjectsMock(dest_bay, opts),
  }),
}));

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const assertOwnershipRecipientMock = jest.fn();
const getOwnershipRecipientStatusMock = jest.fn();
jest.mock("./ownership-recipient", () => ({
  assertOwnershipRecipient: (...args: any[]) =>
    assertOwnershipRecipientMock(...args),
  getOwnershipRecipientStatus: (...args: any[]) =>
    getOwnershipRecipientStatusMock(...args),
}));
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
const COLLABORATOR_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_COLLABORATOR_ID = "44444444-4444-4444-8444-444444444444";

function projectRow(users: Record<string, { group: string }>) {
  return {
    project_id: PROJECT_ID,
    title: "Project",
    users,
    last_active: {},
    usage_account_id: OWNER_ID,
    runtime_sponsor_account_id: OWNER_ID,
  };
}

function ownerOnlyProjectRow() {
  return projectRow({
    [OWNER_ID]: { group: "owner" },
  });
}

// The context the membership audit trigger reads, set in the transaction.
function membershipAuditContext() {
  const call = clientQueryMock.mock.calls.find(
    ([sql]) => sql === "SELECT set_config($1, $2, true)",
  );
  return call == null ? undefined : JSON.parse(call[1][1]);
}

describe("project ownership", () => {
  beforeEach(() => {
    jest.resetModules();
    poolQueryMock.mockReset();
    otherBays = [];
    clientQueryMock.mockReset();
    releaseMock.mockReset();
    hardDeleteProjectMock.mockReset();
    appendProjectOutboxEventForProjectMock.mockReset();
    assertProjectNotRehomingMock.mockReset();
    publishAccountFeedEventBestEffortMock.mockReset();
    publishProjectAccountFeedEventsBestEffortMock.mockReset();
    syncProjectUsersOnHostMock.mockReset();
    assertProjectNotRehomingMock.mockResolvedValue(undefined);
    appendProjectOutboxEventForProjectMock.mockResolvedValue(undefined);
    publishAccountFeedEventBestEffortMock.mockResolvedValue(undefined);
    publishProjectAccountFeedEventsBestEffortMock.mockResolvedValue(undefined);
    syncProjectUsersOnHostMock.mockResolvedValue(undefined);
    assertOwnershipRecipientMock.mockReset().mockResolvedValue(undefined);
    getOwnershipRecipientStatusMock.mockReset().mockResolvedValue("active");
  });

  function mockLockedProject(overrides: Record<string, any> = {}) {
    clientQueryMock.mockImplementation(async (sql: string) => ({
      rows: sql.includes("FOR UPDATE")
        ? [
            {
              ...projectRow({
                [OWNER_ID]: { group: "owner", hide: true } as any,
                [COLLABORATOR_ID]: { group: "collaborator" },
              }),
              ...overrides,
            },
          ]
        : [],
    }));
  }

  const explicitOptions = {
    account_id: OWNER_ID,
    project_id: PROJECT_ID,
    from_account_id: OWNER_ID,
    to_account_id: COLLABORATOR_ID,
  };

  it("explicit transfer retains old owner metadata, refreshes both members, and audits the actor", async () => {
    mockLockedProject();
    const { transferProjectOwnershipExplicitly } = await import("./ownership");
    await transferProjectOwnershipExplicitly(explicitOptions);
    const update = clientQueryMock.mock.calls.find(([sql]) =>
      sql.includes("UPDATE projects"),
    );
    expect(JSON.parse(update![1][1])).toEqual({
      [OWNER_ID]: { group: "collaborator", hide: true },
      [COLLABORATOR_ID]: { group: "owner" },
    });
    expect(assertOwnershipRecipientMock).toHaveBeenCalledWith({
      account_id: COLLABORATOR_ID,
      project_id: PROJECT_ID,
      current_usage_account_id: OWNER_ID,
      resulting_usage_account_id: COLLABORATOR_ID,
    });
    expect(publishAccountFeedEventBestEffortMock).not.toHaveBeenCalled();
    expect(publishProjectAccountFeedEventsBestEffortMock).toHaveBeenCalled();
    expect(syncProjectUsersOnHostMock).toHaveBeenCalledWith({
      project_id: PROJECT_ID,
    });
    const audit = clientQueryMock.mock.calls.find(([sql]) =>
      sql.includes("INSERT INTO central_log"),
    );
    expect(JSON.parse(audit![1][2])).toMatchObject({
      actor_account_id: OWNER_ID,
      from_account_id: OWNER_ID,
      to_account_id: COLLABORATOR_ID,
      old_owner_retained: true,
    });
    expect(clientQueryMock.mock.calls.at(-1)).toEqual(["COMMIT"]);
    // the membership audit attributes the role changes to the owner
    expect(membershipAuditContext()).toEqual({
      actor_account_id: OWNER_ID,
      via: "ownership-transfer",
      invite_creator_account_id: null,
    });
  });

  it("preserves independently assigned usage and runtime sponsors", async () => {
    mockLockedProject({
      usage_account_id: OTHER_COLLABORATOR_ID,
      runtime_sponsor_account_id: OTHER_COLLABORATOR_ID,
    });
    const { transferProjectOwnershipExplicitly } = await import("./ownership");
    await expect(
      transferProjectOwnershipExplicitly(explicitOptions),
    ).resolves.toMatchObject({
      usage_account_id: OTHER_COLLABORATOR_ID,
      runtime_sponsor_account_id: OTHER_COLLABORATOR_ID,
    });
  });

  it.each([
    { usage_account_id: COLLABORATOR_ID },
    {
      usage_account_id: null,
      course: { type: "student", account_id: OTHER_COLLABORATOR_ID },
    },
  ])("passes effective attribution to recipient preflight %j", async (row) => {
    mockLockedProject(row);
    const { transferProjectOwnershipExplicitly } = await import("./ownership");
    await transferProjectOwnershipExplicitly(explicitOptions);
    const payer = row.usage_account_id ?? row.course!.account_id;
    expect(assertOwnershipRecipientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        current_usage_account_id: payer,
        resulting_usage_account_id: payer,
      }),
    );
  });

  it("rolls back instead of silently losing the durable audit", async () => {
    mockLockedProject();
    const query = clientQueryMock.getMockImplementation()!;
    clientQueryMock.mockImplementation(async (sql: string, ...args: any[]) => {
      if (sql.includes("INSERT INTO central_log"))
        throw new Error("audit unavailable");
      return query(sql, ...args);
    });
    const { transferProjectOwnershipExplicitly } = await import("./ownership");
    await expect(
      transferProjectOwnershipExplicitly(explicitOptions),
    ).rejects.toThrow("audit unavailable");
    expect(clientQueryMock).toHaveBeenCalledWith("ROLLBACK");
    expect(clientQueryMock).not.toHaveBeenCalledWith("COMMIT");
    expect(
      publishProjectAccountFeedEventsBestEffortMock,
    ).not.toHaveBeenCalled();
  });

  it("rejects nonowners with 403 without opening a transaction", async () => {
    const { transferProjectOwnershipExplicitly } = await import("./ownership");
    await expect(
      transferProjectOwnershipExplicitly({
        ...explicitOptions,
        account_id: COLLABORATOR_ID,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(clientQueryMock).not.toHaveBeenCalled();
  });

  it("permits an explicitly trusted admin and records the real actor", async () => {
    mockLockedProject();
    const { transferProjectOwnershipExplicitly } = await import("./ownership");
    await transferProjectOwnershipExplicitly({
      ...explicitOptions,
      account_id: OTHER_COLLABORATOR_ID,
      trusted_admin: true,
    });
    const audit = clientQueryMock.mock.calls.find(([sql]) =>
      sql.includes("INSERT INTO central_log"),
    );
    expect(JSON.parse(audit![1][2])).toMatchObject({
      actor_account_id: OTHER_COLLABORATOR_ID,
      authorized_as_admin: true,
    });
    expect(membershipAuditContext()).toMatchObject({
      actor_account_id: OTHER_COLLABORATOR_ID,
      via: "admin-ownership-transfer",
    });
  });

  it.each([
    [{ deleted: true }, "deleted project"],
    [{ owning_bay_id: "another-bay" }, "not owned by this bay"],
    [
      {
        users: {
          [OWNER_ID]: { group: "collaborator" },
          [COLLABORATOR_ID]: { group: "owner" },
        },
      },
      "current project owner",
    ],
    [
      { users: { [OWNER_ID]: { group: "owner" } } },
      "must be a project collaborator",
    ],
    [
      {
        users: {
          [OWNER_ID]: { group: "owner" },
          [COLLABORATOR_ID]: { group: "viewer" },
        },
      },
      "must be a project collaborator",
    ],
  ])("rejects invalid locked project state %j", async (row, message) => {
    mockLockedProject(row as Record<string, any>);
    const { transferProjectOwnershipExplicitly } = await import("./ownership");
    await expect(
      transferProjectOwnershipExplicitly(explicitOptions),
    ).rejects.toThrow(message as string);
    expect(
      clientQueryMock.mock.calls.some(([sql]) =>
        sql.includes("UPDATE projects"),
      ),
    ).toBe(false);
    expect(clientQueryMock).toHaveBeenCalledWith("ROLLBACK");
    expect(
      publishProjectAccountFeedEventsBestEffortMock,
    ).not.toHaveBeenCalled();
  });

  it("rolls back when recipient allowance or eligibility fails", async () => {
    mockLockedProject();
    assertOwnershipRecipientMock.mockRejectedValue(
      new Error("project limit reached"),
    );
    const { transferProjectOwnershipExplicitly } = await import("./ownership");
    await expect(
      transferProjectOwnershipExplicitly(explicitOptions),
    ).rejects.toThrow("project limit reached");
    expect(
      clientQueryMock.mock.calls.some(([sql]) =>
        sql.includes("UPDATE projects"),
      ),
    ).toBe(false);
    expect(appendProjectOutboxEventForProjectMock).not.toHaveBeenCalled();
  });

  it("transfers ownership and moves owner-derived attribution", async () => {
    clientQueryMock.mockImplementation(async (sql: string, params?: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [] };
      }
      if (`${sql}`.includes("SELECT") && `${sql}`.includes("FOR UPDATE")) {
        return {
          rows: [
            projectRow({
              [OWNER_ID]: { group: "owner" },
              [COLLABORATOR_ID]: { group: "collaborator" },
            }),
          ],
        };
      }
      if (`${sql}`.includes("UPDATE projects")) {
        const users = JSON.parse(params?.[1]);
        expect(users[OWNER_ID]).toBeUndefined();
        expect(users[COLLABORATOR_ID].group).toBe("owner");
        expect(params?.[2]).toBe(COLLABORATOR_ID);
        expect(params?.[3]).toBe(COLLABORATOR_ID);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    });

    const { transferProjectOwnership } = await import("./ownership");
    await expect(
      transferProjectOwnership({
        project_id: PROJECT_ID,
        from_account_id: OWNER_ID,
        to_account_id: COLLABORATOR_ID,
      }),
    ).resolves.toMatchObject({
      project_id: PROJECT_ID,
      from_account_id: OWNER_ID,
      to_account_id: COLLABORATOR_ID,
      usage_account_id: COLLABORATOR_ID,
      runtime_sponsor_account_id: COLLABORATOR_ID,
    });

    expect(appendProjectOutboxEventForProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: "project.membership_changed",
        project_id: PROJECT_ID,
      }),
    );
    expect(publishAccountFeedEventBestEffortMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: OWNER_ID,
        event: expect.objectContaining({ type: "project.remove" }),
      }),
    );
  });

  it("chooses the most recently active collaborator for ownership transfer", async () => {
    const { chooseProjectOwnershipTransferTarget } =
      await import("./ownership");
    await expect(
      chooseProjectOwnershipTransferTarget(
        {
          [OWNER_ID]: { group: "owner" },
          [OTHER_COLLABORATOR_ID]: { group: "collaborator" },
          [COLLABORATOR_ID]: { group: "collaborator" },
        },
        OWNER_ID,
        {
          [OTHER_COLLABORATOR_ID]: "2026-05-16T12:00:00.000Z",
          [COLLABORATOR_ID]: "2026-05-16T11:00:00.000Z",
        },
      ),
    ).resolves.toBe(OTHER_COLLABORATOR_ID);
  });

  it("uses account id as the transfer tie-breaker when activity is unavailable", async () => {
    const { chooseProjectOwnershipTransferTarget } =
      await import("./ownership");
    await expect(
      chooseProjectOwnershipTransferTarget(
        {
          [OWNER_ID]: { group: "owner" },
          [OTHER_COLLABORATOR_ID]: { group: "collaborator" },
          [COLLABORATOR_ID]: { group: "collaborator" },
        },
        OWNER_ID,
      ),
    ).resolves.toBe(COLLABORATOR_ID);
  });

  describe("a new owner", () => {
    const choose = async (statuses: Record<string, string>) => {
      getOwnershipRecipientStatusMock.mockImplementation(
        async (account_id) => statuses[account_id] ?? "deleted",
      );
      const { chooseProjectOwnershipTransferTarget } =
        await import("./ownership");
      // OTHER_COLLABORATOR_ID was active last
      return await chooseProjectOwnershipTransferTarget(
        {
          [OWNER_ID]: { group: "owner" },
          [COLLABORATOR_ID]: { group: "collaborator" },
          [OTHER_COLLABORATOR_ID]: { group: "collaborator" },
        },
        OWNER_ID,
        {
          [OTHER_COLLABORATOR_ID]: "2026-05-16T12:00:00.000Z",
          [COLLABORATOR_ID]: "2026-05-16T11:00:00.000Z",
        },
      );
    };

    it("is never a deleted account", async () => {
      expect(await choose({ [COLLABORATOR_ID]: "active" })).toBe(
        COLLABORATOR_ID,
      );
      expect(await choose({})).toBeUndefined();
    });

    it("is a banned account only if there is nobody else", async () => {
      const banned = { [OTHER_COLLABORATOR_ID]: "banned" };
      expect(await choose({ ...banned, [COLLABORATOR_ID]: "active" })).toBe(
        COLLABORATOR_ID,
      );
      expect(await choose(banned)).toBe(OTHER_COLLABORATOR_ID);
    });

    it("is needed to leave: a project isn't deleted instead of transferred", async () => {
      getOwnershipRecipientStatusMock.mockResolvedValue("deleted");
      poolQueryMock.mockResolvedValueOnce({
        rows: [
          projectRow({
            [OWNER_ID]: { group: "owner" },
            [COLLABORATOR_ID]: { group: "collaborator" },
          }),
        ],
      });
      const { leaveOrDeleteProjectForAccount } = await import("./ownership");
      await expect(
        leaveOrDeleteProjectForAccount({
          account_id: OWNER_ID,
          project_id: PROJECT_ID,
        }),
      ).resolves.toMatchObject({
        action: "error",
        error: expect.stringContaining("collaborators"),
      });
      expect(hardDeleteProjectMock).not.toHaveBeenCalled();
    });

    it("is not chosen, and nothing is deleted, if the accounts can't be looked up", async () => {
      getOwnershipRecipientStatusMock.mockRejectedValue(
        new Error("home offline"),
      );
      poolQueryMock.mockResolvedValueOnce({
        rows: [
          projectRow({
            [OWNER_ID]: { group: "owner" },
            [COLLABORATOR_ID]: { group: "collaborator" },
          }),
        ],
      });
      const { leaveOrDeleteProjectForAccount } = await import("./ownership");
      await expect(
        leaveOrDeleteProjectForAccount({
          account_id: OWNER_ID,
          project_id: PROJECT_ID,
        }),
      ).resolves.toMatchObject({
        action: "error",
        error: expect.stringContaining("home offline"),
      });
      expect(hardDeleteProjectMock).not.toHaveBeenCalled();
    });
  });

  describe("with projects on other bays, account deletion", () => {
    const remote = {
      project_id: PROJECT_ID,
      action: "transferred",
      new_owner_account_id: COLLABORATOR_ID,
    };

    beforeEach(() => {
      otherBays = ["bay-1", "bay-2"];
      // nothing on this bay, also no entry in the account's project list
      poolQueryMock.mockResolvedValue({ rows: [] });
      disposeOwnedProjectsMock.mockReset();
    });

    it("asks every bay", async () => {
      disposeOwnedProjectsMock.mockImplementation(async (bay) =>
        bay === "bay-1" ? [remote] : [],
      );
      const { disposeOwnedProjectsForAccountDeletion } =
        await import("./ownership");
      await expect(
        disposeOwnedProjectsForAccountDeletion(OWNER_ID),
      ).resolves.toEqual([remote]);
      expect(disposeOwnedProjectsMock.mock.calls).toEqual([
        ["bay-1", { account_id: OWNER_ID, source_bay_id: "bay-0" }],
        ["bay-2", { account_id: OWNER_ID, source_bay_id: "bay-0" }],
      ]);
    });

    it("fails if a bay doesn't answer, and another try does the rest", async () => {
      const left = { "bay-1": [{ ...remote }], "bay-2": [{ ...remote }] };
      let offline = "bay-2";
      disposeOwnedProjectsMock.mockImplementation(async (bay) => {
        if (bay === offline) throw new Error("offline");
        return left[bay].splice(0);
      });
      const { disposeOwnedProjectsForAccountDeletion } =
        await import("./ownership");
      await expect(
        disposeOwnedProjectsForAccountDeletion(OWNER_ID),
      ).rejects.toThrow("bay bay-2: Error: offline");
      expect(left).toEqual({ "bay-1": [], "bay-2": [remote] });

      offline = "";
      await expect(
        disposeOwnedProjectsForAccountDeletion(OWNER_ID),
      ).resolves.toEqual([remote]);
      expect(left).toEqual({ "bay-1": [], "bay-2": [] });
    });

    it("can be checked first, which changes nothing", async () => {
      disposeOwnedProjectsMock.mockResolvedValue([]);
      const { assertCanDisposeOwnedProjects } = await import("./ownership");
      await assertCanDisposeOwnedProjects(OWNER_ID);
      expect(disposeOwnedProjectsMock.mock.calls).toEqual(
        otherBays.map((bay) => [
          bay,
          { account_id: OWNER_ID, check_only: true },
        ]),
      );
      disposeOwnedProjectsMock.mockRejectedValue(new Error("no such method"));
      await expect(assertCanDisposeOwnedProjects(OWNER_ID)).rejects.toThrow(
        "nothing was changed",
      );
    });
  });

  it("hard-deletes owner-only projects during account deletion", async () => {
    poolQueryMock.mockResolvedValueOnce({
      rows: [ownerOnlyProjectRow()],
    });
    hardDeleteProjectMock.mockResolvedValueOnce({
      project_id: PROJECT_ID,
    });

    const { disposeOwnedProjectsForAccountDeletion } =
      await import("./ownership");
    await expect(
      disposeOwnedProjectsForAccountDeletion(OWNER_ID),
    ).resolves.toEqual([
      {
        project_id: PROJECT_ID,
        action: "hard_deleted",
      },
    ]);
    expect(hardDeleteProjectMock).toHaveBeenCalledWith({
      project_id: PROJECT_ID,
      account_id: OWNER_ID,
    });
  });

  it("attributes a collaborator leaving to themself for the membership audit", async () => {
    poolQueryMock.mockResolvedValueOnce({
      rows: [
        projectRow({
          [OWNER_ID]: { group: "owner" },
          [COLLABORATOR_ID]: { group: "collaborator" },
        }),
      ],
    });
    mockLockedProject();
    const { leaveOrDeleteProjectsForAccount } = await import("./ownership");
    await expect(
      leaveOrDeleteProjectsForAccount({
        account_id: COLLABORATOR_ID,
        project_ids: [PROJECT_ID],
      }),
    ).resolves.toEqual([{ project_id: PROJECT_ID, action: "removed_self" }]);
    expect(membershipAuditContext()).toEqual({
      actor_account_id: COLLABORATOR_ID,
      via: "self-leave",
      invite_creator_account_id: null,
    });
  });

  it("can hard-delete legacy soft-deleted owner-only project rows", async () => {
    poolQueryMock.mockResolvedValueOnce({
      rows: [ownerOnlyProjectRow()],
    });
    hardDeleteProjectMock.mockResolvedValueOnce({
      op_id: "55555555-5555-4555-8555-555555555555",
    });

    const { leaveOrDeleteProjectsForAccount } = await import("./ownership");
    await expect(
      leaveOrDeleteProjectsForAccount({
        account_id: OWNER_ID,
        project_ids: [PROJECT_ID],
        hardDeleteOwnedProject: async () => ({
          op_id: "55555555-5555-4555-8555-555555555555",
        }),
      }),
    ).resolves.toEqual([
      {
        project_id: PROJECT_ID,
        action: "hard_delete_queued",
        op_id: "55555555-5555-4555-8555-555555555555",
      },
    ]);

    const [sql] = poolQueryMock.mock.calls[0];
    expect(`${sql}`).not.toContain("deleted IS NOT TRUE");
    expect(hardDeleteProjectMock).not.toHaveBeenCalled();
  });
});
