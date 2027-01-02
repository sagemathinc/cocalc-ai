import { createHash } from "node:crypto";
import { encryptSecretSettingValue } from "@cocalc/util/secret-settings-crypto";

let assertLocalProjectCollaboratorMock: jest.Mock;
let getLocalProjectAccessStatusMock: jest.Mock;
let assertProjectCollaboratorAccessAllowRemoteMock: jest.Mock;
let resolveProjectReferenceAllowRemoteMock: jest.Mock;
let queryMock: jest.Mock;
let callback2Mock: jest.Mock;
let isAdminMock: jest.Mock;
let dbMock: jest.Mock;
let ensureAccountSecurityStateReadyMock: jest.Mock;
let isAccountBannedCachedMock: jest.Mock;
let listProjectedMyCollaboratorsForAccountMock: jest.Mock;
let getClusterAccountByIdMock: jest.Mock;
let getClusterAccountsByIdsMock: jest.Mock;
let syncProjectedInboundCollabInviteMock: jest.Mock;
let listProjectedInboundCollabInvitesMock: jest.Mock;
let respondProjectedInboundCollabInviteMock: jest.Mock;
let deleteProjectedInboundCollabInviteMock: jest.Mock;
let assertAccountTrustedForProductAccessMock: jest.Mock;
let resolveMembershipForAccountMock: jest.Mock;
let createNotificationEventGraphMock: jest.Mock;
let resolveNotificationTargetHomeBaysMock: jest.Mock;
let appendProjectLogRowBestEffortMock: jest.Mock;
let claimCourseMembershipPackageSeatsForAcceptedInviteMock: jest.Mock;
let getVerifiedEmailAddressForAccountMock: jest.Mock;

// Keep collaborator limits and SQL orchestration real, but do not load the
// storage/transport graph through unrelated exports of their dependencies.
const unexpectedServiceCall = jest.fn((service: string) => {
  throw new Error(
    `Unexpected service call in collaborator unit test: ${service}`,
  );
});

const centralLogMock = jest.fn(async () => undefined);
jest.mock("@cocalc/database/postgres/central-log", () => ({
  __esModule: true,
  default: (...args: any[]) => (centralLogMock as any)(...args),
}));

jest.mock("@cocalc/server/conat/route-client", () => ({
  conatWithProjectRoutingForAccount: () =>
    unexpectedServiceCall("project routing"),
}));

jest.mock("@cocalc/server/membership/usage-status", () => ({
  getMembershipUsageStatusForAccount: () =>
    unexpectedServiceCall("usage status"),
  peekCachedMembershipUsageStatusForAccount: () =>
    unexpectedServiceCall("cached usage status"),
}));

jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  getInterBayBridge: () => unexpectedServiceCall("inter-bay bridge"),
}));

jest.mock("@cocalc/server/inter-bay/directory", () => ({
  resolveProjectBayAcrossCluster: () =>
    unexpectedServiceCall("cluster directory"),
  resolveProjectBayDirect: () => unexpectedServiceCall("bay directory"),
}));

jest.mock("@cocalc/server/inter-bay/fabric", () => ({
  getInterBayFabricClient: () => unexpectedServiceCall("inter-bay fabric"),
}));

jest.mock("@cocalc/conat/inter-bay/api", () => ({
  createInterBayDirectoryClient: () =>
    unexpectedServiceCall("directory client"),
}));

jest.mock("@cocalc/server/conat/project-local-access", () => ({
  __esModule: true,
  assertLocalProjectCollaborator: (...args: any[]) =>
    assertLocalProjectCollaboratorMock(...args),
  getLocalProjectAccessStatus: (...args: any[]) =>
    getLocalProjectAccessStatusMock(...args),
}));

jest.mock("@cocalc/server/conat/project-remote-access", () => ({
  __esModule: true,
  assertProjectCollaboratorAccessAllowRemote: (...args: any[]) =>
    assertProjectCollaboratorAccessAllowRemoteMock(...args),
  resolveProjectReferenceAllowRemote: (...args: any[]) =>
    resolveProjectReferenceAllowRemoteMock(...args),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: queryMock,
    // transaction clients share queryMock so tests can check statement order
    connect: async () => ({
      query: (...args: any[]) => queryMock(...args),
      release: () => undefined,
    }),
  })),
}));

jest.mock("@cocalc/database/settings/site-url", () => ({
  __esModule: true,
  default: jest.fn(async () => "https://example.com"),
}));

jest.mock("@cocalc/server/bay-public-origin", () => ({
  __esModule: true,
  getBayPublicOrigin: jest.fn(async () => "https://example.com"),
  normalizeOrigin: jest.fn((value) => {
    if (!value) return undefined;
    const url = new URL(value);
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  }),
}));

jest.mock("@cocalc/database/settings/secret-settings", () =>
  require("@cocalc/database/settings/secret-settings-test-mock").secretSettingsMock(
    Buffer.alloc(32, 1),
  ),
);

jest.mock("@cocalc/database/postgres/account-collaborator-index", () => ({
  __esModule: true,
  listProjectedMyCollaboratorsForAccount: (...args: any[]) =>
    listProjectedMyCollaboratorsForAccountMock(...args),
}));

jest.mock("@cocalc/database/postgres/notifications-core", () => ({
  __esModule: true,
  createNotificationEventGraph: (...args: any[]) =>
    createNotificationEventGraphMock(...args),
  resolveNotificationTargetHomeBays: (...args: any[]) =>
    resolveNotificationTargetHomeBaysMock(...args),
}));

jest.mock("@cocalc/util/async-utils", () => ({
  __esModule: true,
  callback2: (...args: any[]) => callback2Mock(...args),
}));

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: (...args: any[]) => isAdminMock(...args),
}));

jest.mock("@cocalc/server/accounts/security-state", () => ({
  __esModule: true,
  ensureAccountSecurityStateReady: (...args: any[]) =>
    ensureAccountSecurityStateReadyMock(...args),
  isAccountBannedCached: (...args: any[]) => isAccountBannedCachedMock(...args),
}));

jest.mock("@cocalc/database", () => ({
  __esModule: true,
  db: (...args: any[]) => dbMock(...args),
}));

jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  __esModule: true,
  getClusterAccountById: (...args: any[]) => getClusterAccountByIdMock(...args),
  getClusterAccountsByIds: (...args: any[]) =>
    getClusterAccountsByIdsMock(...args),
}));

jest.mock("@cocalc/server/projects/collab-invite-inbox", () => ({
  __esModule: true,
  syncProjectedInboundCollabInvite: (...args: any[]) =>
    syncProjectedInboundCollabInviteMock(...args),
  listProjectedInboundCollabInvites: (...args: any[]) =>
    listProjectedInboundCollabInvitesMock(...args),
  respondProjectedInboundCollabInvite: (...args: any[]) =>
    respondProjectedInboundCollabInviteMock(...args),
  deleteProjectedInboundCollabInvite: (...args: any[]) =>
    deleteProjectedInboundCollabInviteMock(...args),
}));

jest.mock("@cocalc/server/accounts/trusted-product-access", () => ({
  __esModule: true,
  assertAccountTrustedForProductAccess: (...args: any[]) =>
    assertAccountTrustedForProductAccessMock(...args),
}));

jest.mock("@cocalc/server/accounts/verified-email-address", () => ({
  __esModule: true,
  getVerifiedEmailAddressForAccount: (...args: any[]) =>
    getVerifiedEmailAddressForAccountMock(...args),
}));

jest.mock("@cocalc/server/membership/resolve", () => ({
  __esModule: true,
  resolveMembershipForAccount: (...args: any[]) =>
    resolveMembershipForAccountMock(...args),
}));

jest.mock("@cocalc/server/membership/packages", () => ({
  __esModule: true,
  claimCourseMembershipPackageSeatsForAcceptedInvite: (...args: any[]) =>
    claimCourseMembershipPackageSeatsForAcceptedInviteMock(...args),
}));

jest.mock("@cocalc/backend/logger", () => {
  const factory = jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }));
  return {
    __esModule: true,
    default: factory,
    getLogger: factory,
  };
});

jest.mock("./collab", () => ({
  __esModule: true,
  add_collaborators_to_projects: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/hub/email", () => ({
  __esModule: true,
  send_invite_email: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/accounts/get-email-address", () => ({
  __esModule: true,
  default: jest.fn(async () => null),
}));

jest.mock("@cocalc/server/project-host/control", () => ({
  __esModule: true,
  syncProjectUsersOnHost: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/account/project-feed", () => ({
  __esModule: true,
  publishProjectAccountFeedEventsBestEffort: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/database/postgres/project-events-outbox", () => ({
  __esModule: true,
  appendProjectOutboxEventForProject: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/projects/project-log", () => ({
  __esModule: true,
  appendProjectLogRowBestEffort: (...args: any[]) =>
    appendProjectLogRowBestEffortMock(...args),
}));

describe("project collaborators local bay access", () => {
  const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
  const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
  const TARGET_ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
  const COURSE_PROJECT_ID = "44444444-4444-4444-8444-444444444444";
  const removeCollaboratorFromProject = jest.fn(async () => "removed");
  const addUserToProject = jest.fn(async () => undefined);
  const whenSentProjectInvite = jest.fn(async () => 0);
  const claimProjectInviteSend = jest.fn(async () => true);
  const sentProjectInvite = jest.fn(async () => undefined);
  const getServerSettingsCached = jest.fn(async () => ({
    organization_email: "help@example.com",
  }));

  function inviteTokenHash(token: string): string {
    const aad = "project_collab_invites.email-token:v2";
    const digest = createHash("sha256")
      .update(aad)
      .update("\0")
      .update(token)
      .digest("base64url");
    return `${aad}:${digest}`;
  }

  function encryptedInviteEmail(email: string): string {
    return encryptSecretSettingValue(
      "project_collab_invites.email",
      email,
      Buffer.alloc(32, 1),
    );
  }

  function encryptedInviteToken(token: string): string {
    return encryptSecretSettingValue(
      "project_collab_invites.token",
      token,
      Buffer.alloc(32, 1),
    );
  }

  function courseInviteTargetQuery(sql: string) {
    if (!sql.includes("SELECT course")) return;
    return {
      rows: [
        {
          course: { type: "student", project_id: COURSE_PROJECT_ID },
        },
      ],
    };
  }

  beforeEach(() => {
    jest.resetModules();
    unexpectedServiceCall.mockClear();
    assertLocalProjectCollaboratorMock = jest.fn(async () => undefined);
    getLocalProjectAccessStatusMock = jest.fn(async () => "local-project-user");
    assertProjectCollaboratorAccessAllowRemoteMock = jest.fn(async () => ({
      project_id: PROJECT_ID,
      title: "Test Project",
      host_id: null,
      owning_bay_id: "bay-0",
      users: {
        [ACCOUNT_ID]: { group: "owner" },
        [TARGET_ACCOUNT_ID]: { group: "collaborator" },
      },
    }));
    resolveProjectReferenceAllowRemoteMock = jest.fn(async () => null);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      return { rows: [] };
    });
    callback2Mock = jest.fn(async (fn, opts) => await fn(opts));
    isAdminMock = jest.fn(async () => false);
    ensureAccountSecurityStateReadyMock = jest.fn(async () => undefined);
    isAccountBannedCachedMock = jest.fn(() => false);
    listProjectedMyCollaboratorsForAccountMock = jest.fn(async () => []);
    getClusterAccountByIdMock = jest.fn(async (account_id: string) => ({
      account_id,
      home_bay_id: "bay-0",
    }));
    getClusterAccountsByIdsMock = jest.fn(async (account_ids: string[]) =>
      account_ids.map((account_id) => ({
        account_id,
        home_bay_id: "bay-0",
      })),
    );
    syncProjectedInboundCollabInviteMock = jest.fn(async () => undefined);
    listProjectedInboundCollabInvitesMock = jest.fn(async () => []);
    respondProjectedInboundCollabInviteMock = jest.fn(async () => undefined);
    deleteProjectedInboundCollabInviteMock = jest.fn(async () => undefined);
    assertAccountTrustedForProductAccessMock = jest.fn(async () => undefined);
    resolveMembershipForAccountMock = jest.fn(async () => ({
      class: "free",
      source: "free",
      entitlements: {},
    }));
    claimCourseMembershipPackageSeatsForAcceptedInviteMock = jest.fn(
      async () => [],
    );
    getVerifiedEmailAddressForAccountMock = jest.fn(async () => undefined);
    createNotificationEventGraphMock = jest.fn(async () => ({
      event: { event_id: "99999999-9999-4999-8999-999999999999" },
      targets: [],
      outbox: [],
    }));
    resolveNotificationTargetHomeBaysMock = jest.fn(async ({ account_ids }) =>
      Object.fromEntries(account_ids.map((id: string) => [id, "bay-0"])),
    );
    appendProjectLogRowBestEffortMock = jest.fn(async () => true);
    removeCollaboratorFromProject.mockClear();
    removeCollaboratorFromProject.mockImplementation(async () => "removed");
    centralLogMock.mockClear();
    addUserToProject.mockClear();
    whenSentProjectInvite.mockClear();
    claimProjectInviteSend.mockClear();
    claimProjectInviteSend.mockImplementation(async () => true);
    sentProjectInvite.mockClear();
    getServerSettingsCached.mockClear();
    dbMock = jest.fn(() => ({
      remove_collaborator_with_outcome: removeCollaboratorFromProject,
      add_user_to_project: addUserToProject,
      when_sent_project_invite: whenSentProjectInvite,
      claim_project_invite_send: claimProjectInviteSend,
      sent_project_invite: sentProjectInvite,
      get_server_settings_cached: getServerSettingsCached,
      account_exists: jest.fn(async ({ email_address }) =>
        email_address === "user@example.com" ? TARGET_ACCOUNT_ID : null,
      ),
    }));
    delete process.env.COCALC_ACCOUNT_COLLABORATOR_INDEX_COLLABORATOR_READS;
  });

  afterEach(() => {
    // Catch even unexpected transport calls whose errors were handled upstream.
    expect(unexpectedServiceCall).not.toHaveBeenCalled();
  });

  it("rejects removing collaborators for wrong-bay projects", async () => {
    assertLocalProjectCollaboratorMock = jest.fn(async () => {
      throw new Error("project belongs to another bay");
    });
    const { removeCollaborator } = await import("./collaborators");
    await expect(
      removeCollaborator({
        account_id: ACCOUNT_ID,
        opts: {
          account_id: TARGET_ACCOUNT_ID,
          project_id: PROJECT_ID,
        },
      }),
    ).rejects.toThrow("project belongs to another bay");
    expect(callback2Mock).not.toHaveBeenCalled();
  });

  it("cancels pending invites created by a removed collaborator", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [
            {
              actor_group: "owner",
              manage_users_owner_only: true,
            },
          ],
        };
      }
      if (
        sql.includes("UPDATE project_collab_invites") &&
        sql.includes("inviter_account_id=$2")
      ) {
        return {
          rows: [
            {
              invite_id: "77777777-7777-4777-8777-777777777777",
              invitee_account_id: ACCOUNT_ID,
            },
            {
              invite_id: "88888888-8888-4888-8888-888888888888",
              invitee_account_id: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { removeCollaborator } = await import("./collaborators");
    await expect(
      removeCollaborator({
        account_id: ACCOUNT_ID,
        opts: {
          account_id: TARGET_ACCOUNT_ID,
          project_id: PROJECT_ID,
        },
      }),
    ).resolves.toBeUndefined();

    // The membership audit records the removal with who did it (support
    // #20986).
    expect(removeCollaboratorFromProject).toHaveBeenCalledWith({
      account_id: TARGET_ACCOUNT_ID,
      project_id: PROJECT_ID,
      audit: { actor_account_id: ACCOUNT_ID, via: "collaborator" },
    });
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("SET status='canceled'"),
      [PROJECT_ID, TARGET_ACCOUNT_ID],
    );
    expect(deleteProjectedInboundCollabInviteMock).toHaveBeenCalledWith({
      invite_id: "77777777-7777-4777-8777-777777777777",
      invitee_account_id: ACCOUNT_ID,
    });
    expect(deleteProjectedInboundCollabInviteMock).toHaveBeenCalledWith({
      invite_id: "88888888-8888-4888-8888-888888888888",
      invitee_account_id: null,
    });
  });

  it("rejects removing other collaborators when owner-only management is enabled", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [
            {
              actor_group: "collaborator",
              manage_users_owner_only: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { removeCollaborator } = await import("./collaborators");
    await expect(
      removeCollaborator({
        account_id: ACCOUNT_ID,
        opts: {
          account_id: TARGET_ACCOUNT_ID,
          project_id: PROJECT_ID,
        },
      }),
    ).rejects.toThrow("only project owners can remove collaborators");
    expect(removeCollaboratorFromProject).not.toHaveBeenCalled();
  });

  it("attributes a role change to the changing manager in one transaction", async () => {
    const statements: string[] = [];
    queryMock = jest.fn(async (sql: string) => {
      statements.push(sql);
      if (sql.includes("AS actor_group")) {
        return { rows: [{ actor_group: "owner" }] };
      }
      if (sql.includes("RETURNING users -> $2::text ->> 'group'")) {
        return { rows: [{ group: "collaborator" }] };
      }
      return { rows: [] };
    });
    const { setProjectUserRole } = await import("./collaborators");
    await setProjectUserRole({
      account_id: ACCOUNT_ID,
      opts: {
        project_id: PROJECT_ID,
        target_account_id: TARGET_ACCOUNT_ID,
        role: "collaborator",
      },
    });
    const audit = statements.indexOf("SELECT set_config($1, $2, true)");
    const update = statements.findIndex((sql) =>
      sql.includes("RETURNING users -> $2::text ->> 'group'"),
    );
    expect(statements.indexOf("BEGIN")).toBeLessThan(audit);
    expect(audit).toBeLessThan(update);
    expect(update).toBeLessThan(statements.indexOf("COMMIT"));
    expect(queryMock).toHaveBeenCalledWith("SELECT set_config($1, $2, true)", [
      "cocalc.membership_audit",
      JSON.stringify({
        actor_account_id: ACCOUNT_ID,
        via: "role-change",
        invite_creator_account_id: null,
      }),
    ]);
  });

  it("does not log a removal when nothing was removed", async () => {
    removeCollaboratorFromProject.mockImplementation(async () => "absent");
    const { removeCollaborator } = await import("./collaborators");
    await removeCollaborator({
      account_id: ACCOUNT_ID,
      opts: {
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
      },
    });
    expect(removeCollaboratorFromProject).toHaveBeenCalled();
    expect(centralLogMock).not.toHaveBeenCalled();
  });

  it("allows collaborators to remove themselves when owner-only management is enabled", async () => {
    const { removeCollaborator } = await import("./collaborators");
    await expect(
      removeCollaborator({
        account_id: ACCOUNT_ID,
        opts: {
          account_id: ACCOUNT_ID,
          project_id: PROJECT_ID,
        },
      }),
    ).resolves.toBeUndefined();

    expect(removeCollaboratorFromProject).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: PROJECT_ID,
      audit: { actor_account_id: ACCOUNT_ID, via: "self" },
    });
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("AS actor_group"),
      expect.anything(),
    );
  });

  it("rejects account invites from collaborators when owner-only management is enabled", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [
            {
              actor_group: "collaborator",
              manage_users_owner_only: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { createCollabInvite } = await import("./collaborators");
    await expect(
      createCollabInvite({
        account_id: ACCOUNT_ID,
        invitee_account_id: TARGET_ACCOUNT_ID,
        project_id: PROJECT_ID,
      }),
    ).rejects.toThrow("only project owners can invite collaborators");
  });

  it("lets an admin directly add a collaborator without joining the project", async () => {
    isAdminMock = jest.fn(async () => true);
    assertLocalProjectCollaboratorMock = jest.fn(async () => {
      throw new Error("user is not a project collaborator");
    });

    const { createCollabInvite } = await import("./collaborators");
    await expect(
      createCollabInvite({
        account_id: ACCOUNT_ID,
        invitee_account_id: TARGET_ACCOUNT_ID,
        project_id: PROJECT_ID,
        direct: true,
      }),
    ).resolves.toEqual({
      created: true,
      invite: expect.objectContaining({
        invitee_account_id: TARGET_ACCOUNT_ID,
        responder_action: "accept",
        status: "accepted",
      }),
    });

    expect(assertLocalProjectCollaboratorMock).not.toHaveBeenCalled();
    expect(addUserToProject).toHaveBeenCalledWith({
      account_id: TARGET_ACCOUNT_ID,
      group: "collaborator",
      project_id: PROJECT_ID,
      audit: { actor_account_id: ACCOUNT_ID, via: "admin-direct-add" },
    });
  });

  it("lets an admin directly add themselves without joining the project", async () => {
    isAdminMock = jest.fn(async () => true);
    assertLocalProjectCollaboratorMock = jest.fn(async () => {
      throw new Error("user is not a project collaborator");
    });

    const { createCollabInvite } = await import("./collaborators");
    await expect(
      createCollabInvite({
        account_id: ACCOUNT_ID,
        invitee_account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        direct: true,
      }),
    ).resolves.toEqual({
      created: true,
      invite: expect.objectContaining({
        invitee_account_id: ACCOUNT_ID,
        responder_action: "accept",
        status: "accepted",
      }),
    });

    expect(assertLocalProjectCollaboratorMock).not.toHaveBeenCalled();
    expect(addUserToProject).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      group: "collaborator",
      project_id: PROJECT_ID,
      audit: { actor_account_id: ACCOUNT_ID, via: "admin-direct-add" },
    });
  });

  it("accepts a trusted home-bay admin check on the owning bay", async () => {
    assertLocalProjectCollaboratorMock = jest.fn(async () => {
      throw new Error("user is not a project collaborator");
    });

    const { createCollabInvite } = await import("./collaborators");
    await expect(
      createCollabInvite({
        account_id: ACCOUNT_ID,
        invitee_account_id: TARGET_ACCOUNT_ID,
        project_id: PROJECT_ID,
        direct: true,
        trusted_admin: true,
      }),
    ).resolves.toEqual({
      created: true,
      invite: expect.objectContaining({
        invitee_account_id: TARGET_ACCOUNT_ID,
        responder_action: "accept",
        status: "accepted",
      }),
    });

    expect(isAdminMock).not.toHaveBeenCalled();
    expect(assertLocalProjectCollaboratorMock).not.toHaveBeenCalled();
    expect(addUserToProject).toHaveBeenCalledWith({
      account_id: TARGET_ACCOUNT_ID,
      group: "collaborator",
      project_id: PROJECT_ID,
      audit: { actor_account_id: ACCOUNT_ID, via: "admin-direct-add" },
    });
  });

  it("uses the internal home-bay product-trust check without requiring a local account row", async () => {
    assertAccountTrustedForProductAccessMock.mockRejectedValue(
      new Error("account not found"),
    );
    const { createCollabInvite } = await import("./collaborators");
    const request = {
      account_id: ACCOUNT_ID,
      invitee_account_id: TARGET_ACCOUNT_ID,
      project_id: PROJECT_ID,
      direct: true,
      trusted_admin: true,
    };
    await expect(createCollabInvite(request)).rejects.toThrow(
      "account not found",
    );
    assertAccountTrustedForProductAccessMock.mockClear();
    await expect(
      createCollabInvite(request, { trustedProductAccessChecked: true }),
    ).resolves.toEqual(expect.objectContaining({ created: true }));
    expect(assertAccountTrustedForProductAccessMock).not.toHaveBeenCalled();
    expect(addUserToProject).toHaveBeenCalledWith({
      account_id: TARGET_ACCOUNT_ID,
      group: "collaborator",
      project_id: PROJECT_ID,
      audit: { actor_account_id: ACCOUNT_ID, via: "admin-direct-add" },
    });
  });

  it("lets a trusted home-bay admin directly add themselves", async () => {
    assertLocalProjectCollaboratorMock = jest.fn(async () => {
      throw new Error("user is not a project collaborator");
    });

    const { createCollabInvite } = await import("./collaborators");
    await expect(
      createCollabInvite({
        account_id: ACCOUNT_ID,
        invitee_account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        direct: true,
        trusted_admin: true,
      }),
    ).resolves.toEqual({
      created: true,
      invite: expect.objectContaining({
        invitee_account_id: ACCOUNT_ID,
        responder_action: "accept",
        status: "accepted",
      }),
    });

    expect(isAdminMock).not.toHaveBeenCalled();
    expect(assertLocalProjectCollaboratorMock).not.toHaveBeenCalled();
    expect(addUserToProject).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      group: "collaborator",
      project_id: PROJECT_ID,
      audit: { actor_account_id: ACCOUNT_ID, via: "admin-direct-add" },
    });
  });

  it("does not let a non-admin project manager directly add a collaborator", async () => {
    const { createCollabInvite } = await import("./collaborators");
    await expect(
      createCollabInvite({
        account_id: ACCOUNT_ID,
        invitee_account_id: TARGET_ACCOUNT_ID,
        project_id: PROJECT_ID,
        direct: true,
      }),
    ).rejects.toThrow("direct collaborator add requires admin privileges");

    expect(assertLocalProjectCollaboratorMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: PROJECT_ID,
    });
    expect(addUserToProject).not.toHaveBeenCalled();
  });

  it("creates pending viewer invites for existing accounts", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("AS existing_group")) {
        return { rows: [{ existing_group: null }] };
      }
      if (sql.includes("FROM project_collab_invite_blocks")) {
        return { rows: [{ blocked: false }] };
      }
      if (
        sql.includes("SELECT invite_id") &&
        sql.includes("status='pending'")
      ) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO project_collab_invites")) {
        return { rows: [] };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: ACCOUNT_ID,
              invitee_account_id: TARGET_ACCOUNT_ID,
              invite_role: "viewer",
              read_policy: { rules: [{ action: "include", path: "." }] },
              status: "pending",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { createCollabInvite } = await import("./collaborators");
    await expect(
      createCollabInvite({
        account_id: ACCOUNT_ID,
        invitee_account_id: TARGET_ACCOUNT_ID,
        invite_role: "viewer",
        project_id: PROJECT_ID,
      }),
    ).resolves.toEqual({
      created: true,
      invite: expect.objectContaining({
        invite_id: inviteId,
        invite_role: "viewer",
        read_policy: expect.objectContaining({ rules: expect.any(Array) }),
      }),
    });

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO project_collab_invites"),
      expect.arrayContaining(["viewer"]),
    );
  });

  it("reuses another manager's pending account invite before checking capacity", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("AS existing_group")) {
        return { rows: [{ existing_group: null }] };
      }
      if (sql.includes("FROM project_collab_invite_blocks")) {
        return { rows: [{ blocked: false }] };
      }
      if (
        sql.includes("SELECT invite_id") &&
        sql.includes("status='pending'")
      ) {
        return { rows: [{ invite_id: inviteId }] };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: ACCOUNT_ID,
              invitee_account_id: TARGET_ACCOUNT_ID,
              invite_role: "collaborator",
              status: "pending",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { createCollabInvite } = await import("./collaborators");
    await expect(
      createCollabInvite({
        account_id: ACCOUNT_ID,
        invitee_account_id: TARGET_ACCOUNT_ID,
        project_id: PROJECT_ID,
      }),
    ).resolves.toEqual({
      created: false,
      invite: expect.objectContaining({ invite_id: inviteId }),
    });
    expect(
      queryMock.mock.calls.some(([sql]) => sql.includes("AS collaborators")),
    ).toBe(false);
    expect(
      queryMock.mock.calls.some(
        ([sql]) =>
          sql.includes("SELECT invite_id") &&
          sql.includes("status='pending'") &&
          sql.includes("inviter_account_id"),
      ),
    ).toBe(false);
  });

  it("reports in-app delivery for existing account invites", async () => {
    const inviteId = "88888888-8888-4888-8888-888888888888";
    queryMock = jest.fn(async (sql: string) => {
      const courseTarget = courseInviteTargetQuery(sql);
      if (courseTarget) return courseTarget;
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("AS existing_group")) {
        return { rows: [{ existing_group: null }] };
      }
      if (sql.includes("FROM project_collab_invite_blocks")) {
        return { rows: [{ blocked: false }] };
      }
      if (
        sql.includes("SELECT invite_id") &&
        sql.includes("status='pending'")
      ) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO project_collab_invites")) {
        return { rows: [] };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: ACCOUNT_ID,
              invitee_account_id: TARGET_ACCOUNT_ID,
              invite_role: "collaborator",
              read_policy: null,
              status: "pending",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { inviteCollaborator } = await import("./collaborators");
    await expect(
      inviteCollaborator({
        account_id: ACCOUNT_ID,
        opts: {
          account_id: TARGET_ACCOUNT_ID,
          invite_context: {
            course_project_id: COURSE_PROJECT_ID,
            student_id: "student-1",
            student_project_id: PROJECT_ID,
          },
          invite_scope: "course_student",
          project_id: PROJECT_ID,
        },
      }),
    ).resolves.toEqual({
      email_available: true,
      email_blocked_reason: null,
      email_sent: false,
      in_app_notification_sent: true,
      manual_delivery_required: false,
    });
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO project_collab_invites"),
      expect.arrayContaining([
        "course_student",
        JSON.stringify({
          course_project_id: COURSE_PROJECT_ID,
          student_id: "student-1",
          student_project_id: PROJECT_ID,
        }),
      ]),
    );
    expect(assertProjectCollaboratorAccessAllowRemoteMock).toHaveBeenCalledWith(
      {
        account_id: ACCOUNT_ID,
        project_id: COURSE_PROJECT_ID,
      },
    );
  });

  it("treats inviting an existing full-access collaborator as idempotent", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("AS existing_group")) {
        return { rows: [{ existing_group: "collaborator" }] };
      }
      return { rows: [] };
    });

    const { inviteCollaborator } = await import("./collaborators");
    await expect(
      inviteCollaborator({
        account_id: ACCOUNT_ID,
        opts: {
          account_id: TARGET_ACCOUNT_ID,
          project_id: PROJECT_ID,
        },
      }),
    ).resolves.toEqual({
      email_available: true,
      email_blocked_reason: null,
      email_sent: false,
      in_app_notification_sent: false,
      manual_delivery_required: false,
    });
  });

  it("rejects email invites from collaborators when owner-only management is enabled", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [
            {
              actor_group: "collaborator",
              manage_users_owner_only: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          email: "Join",
          link2proj: "https://example.com/projects/test",
          project_id: PROJECT_ID,
          title: "Test Project",
          to: "new@example.com",
        },
      }),
    ).rejects.toThrow("only project owners can invite collaborators");
  });

  it("loads collaborators only for local projects", async () => {
    queryMock = jest.fn(async () => ({
      rows: [
        { account_id: ACCOUNT_ID, group: "owner", name: "Owner" },
        {
          account_id: TARGET_ACCOUNT_ID,
          group: "collaborator",
          name: "Collab",
        },
        {
          account_id: "44444444-4444-4444-8444-444444444444",
          group: "viewer",
          name: "Viewer",
        },
      ],
    }));
    const { listCollaborators } = await import("./collaborators");
    await expect(
      listCollaborators({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: ACCOUNT_ID,
        group: "owner",
        name: "Owner",
      }),
      expect.objectContaining({
        account_id: TARGET_ACCOUNT_ID,
        group: "collaborator",
        name: "Collab",
      }),
      expect.objectContaining({
        account_id: "44444444-4444-4444-8444-444444444444",
        group: "viewer",
        name: "Viewer",
      }),
    ]);
    expect(assertProjectCollaboratorAccessAllowRemoteMock).toHaveBeenCalledWith(
      {
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
      },
    );
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it("loads collaborators from remote project references", async () => {
    assertProjectCollaboratorAccessAllowRemoteMock = jest.fn(async () => ({
      project_id: PROJECT_ID,
      title: "Remote Project",
      host_id: "55555555-5555-4555-8555-555555555555",
      owning_bay_id: "bay-7",
      users: {
        [TARGET_ACCOUNT_ID]: { group: "collaborator" },
        [ACCOUNT_ID]: { group: "owner" },
        ["44444444-4444-4444-8444-444444444444"]: { group: "viewer" },
      },
    }));
    getClusterAccountsByIdsMock = jest.fn(async (account_ids: string[]) =>
      account_ids.map((account_id) => ({
        account_id,
        name: account_id === ACCOUNT_ID ? "Remote Owner" : "Remote Collab",
      })),
    );
    const { listCollaborators } = await import("./collaborators");
    await expect(
      listCollaborators({
        account_id: TARGET_ACCOUNT_ID,
        project_id: PROJECT_ID,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: ACCOUNT_ID,
        group: "owner",
        name: "Remote Owner",
      }),
      expect.objectContaining({
        account_id: TARGET_ACCOUNT_ID,
        group: "collaborator",
        name: "Remote Collab",
      }),
      expect.objectContaining({
        account_id: "44444444-4444-4444-8444-444444444444",
        group: "viewer",
        name: "Remote Collab",
      }),
    ]);
    expect(assertProjectCollaboratorAccessAllowRemoteMock).toHaveBeenCalledWith(
      {
        account_id: TARGET_ACCOUNT_ID,
        project_id: PROJECT_ID,
      },
    );
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("uses projected my-collaborator rows when enabled", async () => {
    process.env.COCALC_ACCOUNT_COLLABORATOR_INDEX_COLLABORATOR_READS = "prefer";
    listProjectedMyCollaboratorsForAccountMock = jest.fn(async () => [
      {
        account_id: TARGET_ACCOUNT_ID,
        name: "Collab",
        first_name: "Col",
        last_name: "Lab",
        email_address: null,
        last_active: null,
        shared_projects: 3,
      },
    ]);
    const { listMyCollaborators } = await import("./collaborators");
    await expect(
      listMyCollaborators({
        account_id: ACCOUNT_ID,
        limit: 20,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: TARGET_ACCOUNT_ID,
        shared_projects: 3,
        name: "Collab",
      }),
    ]);
    expect(listProjectedMyCollaboratorsForAccountMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      limit: 20,
      include_email: false,
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("falls back to legacy my-collaborator reads in prefer mode when projection is empty", async () => {
    process.env.COCALC_ACCOUNT_COLLABORATOR_INDEX_COLLABORATOR_READS = "prefer";
    queryMock = jest.fn(async () => ({
      rows: [
        {
          account_id: TARGET_ACCOUNT_ID,
          name: "Legacy Collab",
          shared_projects: 2,
        },
      ],
    }));
    const { listMyCollaborators } = await import("./collaborators");
    await expect(
      listMyCollaborators({
        account_id: ACCOUNT_ID,
        limit: 20,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: TARGET_ACCOUNT_ID,
        shared_projects: 2,
        name: "Legacy Collab",
      }),
    ]);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it("off mode adds collaborators from other bays' projects after the local ones", async () => {
    delete process.env.COCALC_ACCOUNT_COLLABORATOR_INDEX_COLLABORATOR_READS;
    const REMOTE = "66666666-6666-4666-8666-666666666666";
    queryMock = jest.fn(async () => ({
      rows: [
        { account_id: TARGET_ACCOUNT_ID, name: "Local", shared_projects: 2 },
      ],
    }));
    listProjectedMyCollaboratorsForAccountMock = jest.fn(async () => [
      { account_id: TARGET_ACCOUNT_ID, name: "Projected", shared_projects: 3 },
      { account_id: REMOTE, name: "Other Bay", shared_projects: 1 },
    ]);
    const { listMyCollaborators } = await import("./collaborators");
    await expect(
      listMyCollaborators({ account_id: ACCOUNT_ID, limit: 20 }),
    ).resolves.toEqual([
      expect.objectContaining({ account_id: TARGET_ACCOUNT_ID, name: "Local" }),
      expect.objectContaining({ account_id: REMOTE, name: "Other Bay" }),
    ]);
    // One this bay has no name for gets it from the cluster directory.
    listProjectedMyCollaboratorsForAccountMock = jest.fn(async () => [
      {
        account_id: REMOTE,
        name: null,
        first_name: null,
        last_name: null,
        shared_projects: 1,
      },
    ]);
    getClusterAccountsByIdsMock = jest.fn(async () => [
      { account_id: REMOTE, first_name: "Ada", last_name: "Tester" },
    ]);
    await expect(
      listMyCollaborators({ account_id: ACCOUNT_ID, limit: 20 }),
    ).resolves.toEqual([
      expect.objectContaining({ account_id: TARGET_ACCOUNT_ID, name: "Local" }),
      expect.objectContaining({
        account_id: REMOTE,
        name: "Ada Tester",
        first_name: "Ada",
        last_name: "Tester",
      }),
    ]);
    // Without the index, the local list as before.
    listProjectedMyCollaboratorsForAccountMock = jest.fn(async () => {
      throw Error("no index");
    });
    await expect(
      listMyCollaborators({ account_id: ACCOUNT_ID, limit: 20 }),
    ).resolves.toEqual([
      expect.objectContaining({ account_id: TARGET_ACCOUNT_ID, name: "Local" }),
    ]);
  });

  it("off mode counts other bays' projects for local collaborators, and orders and limits after merging", async () => {
    delete process.env.COCALC_ACCOUNT_COLLABORATOR_INDEX_COLLABORATOR_READS;
    const REMOTE = "66666666-6666-4666-8666-666666666666";
    // The local list is already full (limit 1).
    queryMock = jest.fn(async () => ({
      rows: [
        { account_id: TARGET_ACCOUNT_ID, name: "Local", shared_projects: 1 },
      ],
    }));
    // Someone shares more projects with the account on other bays.
    listProjectedMyCollaboratorsForAccountMock = jest.fn(async () => [
      { account_id: REMOTE, name: "Other Bay", shared_projects: 4 },
      { account_id: TARGET_ACCOUNT_ID, name: "Projected", shared_projects: 3 },
    ]);
    const { listMyCollaborators } = await import("./collaborators");
    await expect(
      listMyCollaborators({ account_id: ACCOUNT_ID, limit: 1 }),
    ).resolves.toEqual([
      expect.objectContaining({ account_id: REMOTE, shared_projects: 4 }),
    ]);
    // The local collaborator gets the index's count, which includes the
    // projects on other bays.
    await expect(
      listMyCollaborators({ account_id: ACCOUNT_ID, limit: 20 }),
    ).resolves.toEqual([
      expect.objectContaining({ account_id: REMOTE, shared_projects: 4 }),
      expect.objectContaining({
        account_id: TARGET_ACCOUNT_ID,
        name: "Local",
        shared_projects: 3,
      }),
    ]);
  });

  it.each(["prefer", "only"])(
    "%s mode names projected collaborators this bay has no name for",
    async (mode) => {
      process.env.COCALC_ACCOUNT_COLLABORATOR_INDEX_COLLABORATOR_READS = mode;
      const REMOTE = "66666666-6666-4666-8666-666666666666";
      listProjectedMyCollaboratorsForAccountMock = jest.fn(async () => [
        {
          account_id: REMOTE,
          name: null,
          first_name: null,
          last_name: null,
          shared_projects: 1,
        },
      ]);
      getClusterAccountsByIdsMock = jest.fn(async () => [
        { account_id: REMOTE, first_name: "Ada", last_name: "Tester" },
      ]);
      const { listMyCollaborators } = await import("./collaborators");
      await expect(
        listMyCollaborators({ account_id: ACCOUNT_ID, limit: 20 }),
      ).resolves.toEqual([
        expect.objectContaining({ account_id: REMOTE, name: "Ada Tester" }),
      ]);
    },
  );

  it("uses projection-only collaborator reads in only mode", async () => {
    process.env.COCALC_ACCOUNT_COLLABORATOR_INDEX_COLLABORATOR_READS = "only";
    listProjectedMyCollaboratorsForAccountMock = jest.fn(async () => []);
    const { listMyCollaborators } = await import("./collaborators");
    await expect(
      listMyCollaborators({
        account_id: ACCOUNT_ID,
        limit: 20,
      }),
    ).resolves.toEqual([]);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("includes projected inbound invites for remote accounts", async () => {
    listProjectedInboundCollabInvitesMock = jest.fn(async () => [
      {
        invite_id: "55555555-5555-4555-8555-555555555555",
        project_id: PROJECT_ID,
        project_title: "Remote Project",
        inviter_account_id: TARGET_ACCOUNT_ID,
        inviter_name: "Remote Owner",
        invitee_account_id: ACCOUNT_ID,
        invitee_name: "Invitee",
        invite_source: "account",
        status: "pending",
        created: new Date("2026-04-08T21:00:00Z"),
        updated: new Date("2026-04-08T21:00:00Z"),
        responded: null,
        expires: new Date("2026-05-08T21:00:00Z"),
        shared_projects_count: 0,
        shared_projects_sample: [],
        prior_invites_accepted: 0,
        prior_invites_declined: 0,
      },
    ]);
    const { listCollabInvites } = await import("./collaborators");
    await expect(
      listCollabInvites({
        account_id: ACCOUNT_ID,
        direction: "inbound",
        status: "pending",
        limit: 20,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        invite_id: "55555555-5555-4555-8555-555555555555",
        project_title: "Remote Project",
        invite_source: "account",
        status: "pending",
      }),
    ]);
    expect(listProjectedInboundCollabInvitesMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: undefined,
      status: "pending",
      limit: 20,
    });
  });

  it("lists project-wide pending invites for project collaborators", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: "77777777-7777-4777-8777-777777777777",
              project_id: PROJECT_ID,
              project_title: "Test Project",
              inviter_account_id: TARGET_ACCOUNT_ID,
              inviter_name: "Other Sender",
              invitee_account_id: null,
              invite_source: "email",
              status: "pending",
              created: new Date("2026-04-08T21:00:00Z"),
              updated: new Date("2026-04-08T21:00:00Z"),
              responded: null,
              expires: new Date("2026-04-22T21:00:00Z"),
              shared_projects_count: 0,
              shared_projects_sample: [],
              prior_invites_accepted: 0,
              prior_invites_declined: 0,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { listCollabInvites } = await import("./collaborators");
    await expect(
      listCollabInvites({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        projectWide: true,
        status: "pending",
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        invite_id: "77777777-7777-4777-8777-777777777777",
        inviter_account_id: TARGET_ACCOUNT_ID,
        status: "pending",
      }),
    ]);
    expect(assertLocalProjectCollaboratorMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: PROJECT_ID,
    });
    expect(listProjectedInboundCollabInvitesMock).not.toHaveBeenCalled();
  });

  it("lets a project collaborator revoke another sender's pending invite", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, invitee_account_id",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              status: "pending",
            },
          ],
        };
      }
      if (sql.includes("UPDATE project_collab_invites")) {
        return { rows: [] };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              status: "canceled",
              responder_action: "revoke",
              created: new Date("2026-04-08T21:00:00Z"),
              updated: new Date("2026-04-08T21:01:00Z"),
              responded: new Date("2026-04-08T21:01:00Z"),
              expires: new Date("2026-04-22T21:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { respondCollabInvite } = await import("./collaborators");
    await expect(
      respondCollabInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        action: "revoke",
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        invite_id: inviteId,
        status: "canceled",
        responder_action: "revoke",
      }),
    );
    expect(assertLocalProjectCollaboratorMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: PROJECT_ID,
    });
  });

  it("forwards projected invite responses to the source bay", async () => {
    queryMock = jest.fn(async () => ({ rows: [] }));
    respondProjectedInboundCollabInviteMock = jest.fn(async () => ({
      invite_id: "66666666-6666-4666-8666-666666666666",
      project_id: PROJECT_ID,
      inviter_account_id: TARGET_ACCOUNT_ID,
      invitee_account_id: ACCOUNT_ID,
      invite_source: "account",
      status: "accepted",
      responder_action: "accept",
      created: new Date("2026-04-08T21:00:00Z"),
      updated: new Date("2026-04-08T21:01:00Z"),
      responded: new Date("2026-04-08T21:01:00Z"),
      expires: new Date("2026-05-08T21:00:00Z"),
      shared_projects_count: 0,
      shared_projects_sample: [],
      prior_invites_accepted: 0,
      prior_invites_declined: 0,
    }));
    const { respondCollabInvite } = await import("./collaborators");
    await expect(
      respondCollabInvite({
        account_id: ACCOUNT_ID,
        invite_id: "66666666-6666-4666-8666-666666666666",
        action: "accept",
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        invite_id: "66666666-6666-4666-8666-666666666666",
        status: "accepted",
        responder_action: "accept",
      }),
    );
    expect(respondProjectedInboundCollabInviteMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      invite_id: "66666666-6666-4666-8666-666666666666",
      action: "accept",
      includeEmail: false,
    });
    expect(assertAccountTrustedForProductAccessMock).toHaveBeenCalledWith(
      ACCOUNT_ID,
      "accept collaboration invites",
    );
  });

  it("accepts viewer invites without granting collaborator access", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, invitee_account_id",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              invitee_account_id: ACCOUNT_ID,
              invite_role: "viewer",
              read_policy: { rules: [{ action: "include", path: "." }] },
              status: "pending",
            },
          ],
        };
      }
      if (sql.includes("AS inviter_group")) {
        return {
          rows: [{ inviter_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("AS existing_group")) {
        return { rows: [{ existing_group: null }] };
      }
      if (sql.includes("UPDATE projects")) {
        return { rows: [] };
      }
      if (sql.includes("UPDATE project_collab_invites")) {
        return { rows: [] };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              invitee_account_id: ACCOUNT_ID,
              invite_source: "account",
              invite_role: "viewer",
              read_policy: { rules: [{ action: "include", path: "." }] },
              status: "accepted",
              responder_action: "accept",
              created: new Date("2026-04-08T21:00:00Z"),
              updated: new Date("2026-04-08T21:01:00Z"),
              responded: new Date("2026-04-08T21:01:00Z"),
              expires: new Date("2026-05-08T21:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { respondCollabInvite } = await import("./collaborators");
    await expect(
      respondCollabInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        action: "accept",
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        invite_id: inviteId,
        invite_role: "viewer",
        status: "accepted",
      }),
    );

    expect(addUserToProject).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ACCOUNT_ID,
        group: "viewer",
        project_id: PROJECT_ID,
        // the membership audit: who accepted, and who sent the invite
        audit: {
          actor_account_id: ACCOUNT_ID,
          via: "invite-accept",
          invite_creator_account_id: expect.any(String),
        },
      }),
    );
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("jsonb_set"),
      expect.arrayContaining([PROJECT_ID, ACCOUNT_ID, "viewer"]),
    );
    const { appendProjectOutboxEventForProject } =
      await import("@cocalc/database/postgres/project-events-outbox");
    expect(appendProjectOutboxEventForProject).toHaveBeenCalledWith({
      event_type: "project.membership_changed",
      project_id: PROJECT_ID,
    });
  });

  it("blocks untrusted accounts from accepting projected invites", async () => {
    queryMock = jest.fn(async () => ({ rows: [] }));
    assertAccountTrustedForProductAccessMock = jest.fn(async () => {
      throw new Error("verify");
    });

    const { respondCollabInvite } = await import("./collaborators");
    await expect(
      respondCollabInvite({
        account_id: ACCOUNT_ID,
        invite_id: "66666666-6666-4666-8666-666666666666",
        action: "accept",
      }),
    ).rejects.toThrow("verify");

    expect(respondProjectedInboundCollabInviteMock).not.toHaveBeenCalled();
  });

  it("stores inviter metadata for email-only invites", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: "77777777-7777-4777-8777-777777777777",
              project_id: PROJECT_ID,
              project_title: "Test Project",
              inviter_account_id: ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              status: "pending",
              message: "Please join",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
              responded: null,
              expires: new Date("2026-04-15T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    const result = await inviteCollaboratorWithoutAccount({
      account_id: ACCOUNT_ID,
      opts: {
        project_id: PROJECT_ID,
        title: "Test Project",
        link2proj: "http://localhost:7001/projects/test",
        to: "nobody@example.com",
        email: "<p>Hello</p>",
        message: "Please join",
      },
    });
    expect(result.invites).toEqual([
      expect.objectContaining({
        invite_id: "77777777-7777-4777-8777-777777777777",
        invite_source: "email",
        target_email: "nobody@example.com",
        invite_url: expect.stringMatching(
          /^http:\/\/localhost:7001\/invites\/[^/?#]+$/,
        ),
      }),
    ]);
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO project_collab_invites"),
      expect.arrayContaining([
        expect.any(String),
        PROJECT_ID,
        ACCOUNT_ID,
        "email",
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(String),
        "Please join",
        "project_collab",
      ]),
    );
    expect(assertAccountTrustedForProductAccessMock).toHaveBeenCalledWith(
      ACCOUNT_ID,
      "invite collaborators",
    );
  });

  it("reuses pending email invites before checking creation quotas", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "existing-pending-invite-token";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (
        sql.includes("SELECT invite_id, token_hash, token_ciphertext") &&
        sql.includes("status='pending'")
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              token_hash: inviteTokenHash(token),
              token_ciphertext: encryptedInviteToken(token),
            },
          ],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              status: "pending",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Project",
          link2proj: "https://example.com/project",
          to: "student@example.com",
          email: "<p>Hello</p>",
          send_email: false,
        },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        invites: [expect.objectContaining({ invite_id: inviteId })],
      }),
    );
    expect(
      queryMock.mock.calls.some(
        ([sql]) =>
          sql.includes("COUNT(*)::int AS count") ||
          sql.includes("AS collaborators"),
      ),
    ).toBe(false);
  });

  it("shows the original target email on outgoing email-token invites", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: "77777777-7777-4777-8777-777777777777",
              project_id: PROJECT_ID,
              project_title: "Test Project",
              inviter_account_id: ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              email_ciphertext: encryptedInviteEmail("student@example.com"),
              status: "pending",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
              responded: null,
              expires: new Date("2026-04-15T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { listCollabInvites } = await import("./collaborators");
    await expect(
      listCollabInvites({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        direction: "outbound",
        status: "pending",
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        invite_id: "77777777-7777-4777-8777-777777777777",
        invite_source: "email",
        invitee_email_address: null,
        target_email: "student@example.com",
      }),
    ]);
  });

  it("creates email-only invites when the email backend is unavailable", async () => {
    const emailModule = jest.requireMock("@cocalc/server/hub/email");
    emailModule.send_invite_email.mockImplementationOnce(
      async () => "no email sent, because email_backend is 'none'",
    );
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: "77777777-7777-4777-8777-777777777777",
              project_id: PROJECT_ID,
              project_title: "Test Project",
              inviter_account_id: ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              status: "pending",
              message: "Please join",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
              responded: null,
              expires: new Date("2026-04-15T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Project",
          link2proj: "https://example.com/project",
          to: "nobody@example.com",
          email: "<p>Hello</p>",
          message: "Please join",
          require_email_match: true,
        },
      }),
    ).resolves.toMatchObject({
      email_sent: false,
      email_available: false,
      manual_delivery_required: true,
      email_blocked_reason: "email_not_configured",
      invites: [
        expect.objectContaining({
          invite_url: expect.stringMatching(/\/invites\/[^/?#]+$/),
        }),
      ],
    });
    // The claimed-but-unsent email is released so a later retry can send.
    expect(sentProjectInvite).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: PROJECT_ID,
        to: "nobody@example.com",
        error: expect.stringMatching(/^not sent: /),
      }),
    );
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO project_collab_invites"),
      expect.arrayContaining([
        JSON.stringify({ require_invite_email_match: true }),
      ]),
    );
  });

  it("sends one invite email when two invites race for the same address", async () => {
    const emailModule = jest.requireMock("@cocalc/server/hub/email");
    emailModule.send_invite_email.mockClear();
    claimProjectInviteSend.mockImplementation(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: "77777777-7777-4777-8777-777777777777",
              project_id: PROJECT_ID,
              project_title: "Test Project",
              inviter_account_id: ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              status: "pending",
              message: "Please join",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
              responded: null,
              expires: new Date("2026-04-15T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Project",
          link2proj: "https://example.com/project",
          to: "nobody@example.com",
          email: "<p>Hello</p>",
          message: "Please join",
        },
      }),
    ).resolves.toMatchObject({
      email_sent: false,
      email_blocked_reason: "cooldown",
    });
    expect(claimProjectInviteSend).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: PROJECT_ID,
        to: "nobody@example.com",
        cutoff: expect.any(Date),
      }),
    );
    expect(emailModule.send_invite_email).not.toHaveBeenCalled();
  });
  it("blocks course email invites at the pending-per-course limit", async () => {
    resolveMembershipForAccountMock = jest.fn(async () => ({
      class: "instructor",
      source: "site-license",
      entitlements: {},
      effective_limits: {
        invite_email_recipients_per_batch: 10,
        invite_email_pending_per_project: 100,
        invite_email_pending_per_course: 2,
        invite_email_hourly_count: 100,
        invite_email_daily_count: 100,
        course_max_students_and_pending_invites: 100,
      },
    }));
    queryMock = jest.fn(async (sql: string) => {
      const courseTarget = courseInviteTargetQuery(sql);
      if (courseTarget) return courseTarget;
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("context ->> 'course_project_id'")) {
        return { rows: [{ count: 2 }] };
      }
      if (sql.includes("COUNT(*)::int AS count")) {
        return { rows: [{ count: 0 }] };
      }
      return { rows: [] };
    });

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Course",
          link2proj: "",
          to: "one@example.com",
          email: "<p>Hello</p>",
          invite_scope: "course_student",
          invite_context: {
            course_project_id: "44444444-4444-4444-8444-444444444444",
          },
        },
      }),
    ).rejects.toThrow("course pending email invite limit reached (2/2)");
  });

  it("blocks course email invites at the total course student cap", async () => {
    resolveMembershipForAccountMock = jest.fn(async () => ({
      class: "instructor",
      source: "site-license",
      entitlements: {},
      effective_limits: {
        invite_email_recipients_per_batch: 10,
        invite_email_pending_per_project: 100,
        invite_email_pending_per_course: 100,
        invite_email_hourly_count: 100,
        invite_email_daily_count: 100,
        course_max_students_and_pending_invites: 3,
      },
    }));
    queryMock = jest.fn(async (sql: string) => {
      const courseTarget = courseInviteTargetQuery(sql);
      if (courseTarget) return courseTarget;
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("course ->> 'type' = 'student'")) {
        return { rows: [{ students: 3, pending_invites: 0 }] };
      }
      if (sql.includes("FROM projects AS p")) {
        return {
          rows: [
            {
              usage_account_id: null,
              course: null,
              owner_account_id: ACCOUNT_ID,
            },
          ],
        };
      }
      if (sql.includes("COUNT(*)::int AS count")) {
        return { rows: [{ count: 0 }] };
      }
      return { rows: [] };
    });

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Course",
          link2proj: "",
          to: "student@example.com",
          email: "<p>Hello</p>",
          invite_scope: "course_student",
          invite_context: {
            course_project_id: "44444444-4444-4444-8444-444444444444",
          },
        },
      }),
    ).rejects.toThrow("course student limit reached (3/3)");
  });

  it("uses the course usage owner limit instead of the acting TA limit", async () => {
    const courseOwnerId = "55555555-5555-4555-8555-555555555555";
    resolveMembershipForAccountMock = jest.fn(async (accountId: string) => ({
      class: accountId === courseOwnerId ? "instructor" : "free",
      source: accountId === courseOwnerId ? "site-license" : "free",
      entitlements: {},
      effective_limits: {
        invite_email_recipients_per_batch: 10,
        invite_email_pending_per_project: 100,
        invite_email_pending_per_course: 100,
        invite_email_hourly_count: 100,
        invite_email_daily_count: 100,
        course_max_students_and_pending_invites:
          accountId === courseOwnerId ? 100 : 10,
      },
    }));
    queryMock = jest.fn(async (sql: string) => {
      const courseTarget = courseInviteTargetQuery(sql);
      if (courseTarget) return courseTarget;
      if (sql.includes("AS actor_group")) {
        return {
          rows: [
            { actor_group: "collaborator", manage_users_owner_only: false },
          ],
        };
      }
      if (sql.includes("course ->> 'type' = 'student'")) {
        return { rows: [{ students: 145, pending_invites: 0 }] };
      }
      if (sql.includes("FROM projects AS p")) {
        return {
          rows: [
            {
              usage_account_id: null,
              course: null,
              owner_account_id: courseOwnerId,
            },
          ],
        };
      }
      if (sql.includes("COUNT(*)::int AS count")) {
        return { rows: [{ count: 0 }] };
      }
      return { rows: [] };
    });

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Course",
          link2proj: "",
          to: "student@example.com",
          email: "<p>Hello</p>",
          invite_scope: "course_student",
          invite_context: {
            course_project_id: "44444444-4444-4444-8444-444444444444",
          },
        },
      }),
    ).rejects.toThrow("course student limit reached (145/100)");
    expect(resolveMembershipForAccountMock).not.toHaveBeenCalledWith(
      ACCOUNT_ID,
    );
    expect(resolveMembershipForAccountMock).toHaveBeenCalledWith(courseOwnerId);
  });

  it("uses the course usage owner invite message limit for acting TAs", async () => {
    const courseOwnerId = "55555555-5555-4555-8555-555555555555";
    resolveMembershipForAccountMock = jest.fn(async (accountId: string) => ({
      class: accountId === courseOwnerId ? "instructor" : "free",
      source: accountId === courseOwnerId ? "site-license" : "free",
      entitlements: {},
      effective_limits: {
        invite_email_recipients_per_batch: accountId === courseOwnerId ? 10 : 0,
        invite_email_pending_per_project: accountId === courseOwnerId ? 100 : 1,
        invite_email_pending_per_course: accountId === courseOwnerId ? 100 : 1,
        invite_email_hourly_count: accountId === courseOwnerId ? 100 : 1,
        invite_email_daily_count: accountId === courseOwnerId ? 100 : 1,
        invite_email_custom_message_max_chars:
          accountId === courseOwnerId ? 500 : 300,
        project_max_collaborators_and_pending_invites:
          accountId === courseOwnerId ? 100 : 10,
        course_max_students_and_pending_invites: 1000,
      },
    }));
    queryMock = jest.fn(async (sql: string) => {
      const courseTarget = courseInviteTargetQuery(sql);
      if (courseTarget) return courseTarget;
      if (sql.includes("AS actor_group")) {
        return {
          rows: [
            { actor_group: "collaborator", manage_users_owner_only: false },
          ],
        };
      }
      if (sql.includes("course ->> 'type' = 'student'")) {
        return { rows: [{ students: 145, pending_invites: 0 }] };
      }
      if (sql.includes("AS collaborators")) {
        return { rows: [{ collaborators: 10, pending_invites: 0 }] };
      }
      if (sql.includes("FROM projects AS p")) {
        return {
          rows: [
            {
              usage_account_id: null,
              course: null,
              owner_account_id: courseOwnerId,
            },
          ],
        };
      }
      if (sql.includes("COUNT(*)::int AS count")) {
        return { rows: [{ count: 1 }] };
      }
      return { rows: [] };
    });

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Course",
          link2proj: "",
          to: "student@example.com",
          email: "<p>Hello</p>",
          message: "x".repeat(526),
          invite_scope: "course_student",
          invite_context: {
            course_project_id: "44444444-4444-4444-8444-444444444444",
          },
        },
      }),
    ).rejects.toThrow("invite message is too long (526/500)");
    expect(resolveMembershipForAccountMock).not.toHaveBeenCalledWith(
      ACCOUNT_ID,
    );
    expect(resolveMembershipForAccountMock).toHaveBeenCalledWith(courseOwnerId);
  });

  it("requires course context for course email invites", async () => {
    resolveMembershipForAccountMock = jest.fn(async () => ({
      class: "instructor",
      source: "site-license",
      entitlements: {},
      effective_limits: {
        invite_email_recipients_per_batch: 10,
      },
    }));

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Course",
          link2proj: "",
          to: "student@example.com",
          email: "<p>Hello</p>",
          invite_scope: "course_student",
        },
      }),
    ).rejects.toThrow("course invite context is missing course_project_id");
  });

  it("rejects course policy inheritance for an unrelated target project", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("SELECT course")) {
        return {
          rows: [
            {
              course: {
                type: "student",
                project_id: "55555555-5555-4555-8555-555555555555",
              },
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Unrelated Project",
          link2proj: "",
          to: "student@example.com",
          email: "<p>Hello</p>",
          invite_scope: "course_student",
          invite_context: { course_project_id: COURSE_PROJECT_ID },
        },
      }),
    ).rejects.toThrow("target project does not belong to the specified course");
    expect(resolveMembershipForAccountMock).not.toHaveBeenCalled();
  });

  it("requires course-manager access before inheriting course invite limits", async () => {
    queryMock = jest.fn(async (sql: string) => {
      const courseTarget = courseInviteTargetQuery(sql);
      if (courseTarget) return courseTarget;
      if (sql.includes("AS actor_group")) {
        return {
          rows: [
            { actor_group: "collaborator", manage_users_owner_only: false },
          ],
        };
      }
      return { rows: [] };
    });
    assertProjectCollaboratorAccessAllowRemoteMock = jest.fn(async () => {
      throw new Error("project collaborator access required");
    });

    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");
    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Student Project",
          link2proj: "",
          to: "student@example.com",
          email: "<p>Hello</p>",
          invite_scope: "course_student",
          invite_context: { course_project_id: COURSE_PROJECT_ID },
        },
      }),
    ).rejects.toThrow("project collaborator access required");
    expect(assertProjectCollaboratorAccessAllowRemoteMock).toHaveBeenCalledWith(
      { account_id: ACCOUNT_ID, project_id: COURSE_PROJECT_ID },
    );
    expect(resolveMembershipForAccountMock).not.toHaveBeenCalled();
  });

  it("migrates copied pending invite links to bay-independent token hashes", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "copied-pending-token";
    const legacyHash = "project_collab_invites.email-token:v1:legacy";
    const tokenCiphertext = encryptSecretSettingValue(
      "project_collab_invites.token",
      token,
      Buffer.alloc(32, 1),
    );

    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT project_id, inviter_account_id, token_hash, token_ciphertext",
        )
      ) {
        return {
          rows: [
            {
              project_id: PROJECT_ID,
              inviter_account_id: ACCOUNT_ID,
              token_hash: legacyHash,
              token_ciphertext: tokenCiphertext,
              scope: "project_collab",
              status: "pending",
              created: new Date("2026-04-01T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { copyEmailProjectInviteLink } = await import("./collaborators");
    await expect(
      copyEmailProjectInviteLink({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        invite_base_url: "http://localhost:7001/projects/test",
      }),
    ).resolves.toMatchObject({
      invite_id: inviteId,
      invite_url: "http://localhost:7001/invites/copied-pending-token",
    });

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("SET token_hash=$2"),
      [inviteId, inviteTokenHash(token)],
    );
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO project_collab_invite_directory"),
      expect.arrayContaining([inviteId, PROJECT_ID, inviteTokenHash(token)]),
    );
  });

  it("does not let a non-owner collaborator copy another sender's email invite link", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const tokenCiphertext = encryptSecretSettingValue(
      "project_collab_invites.token",
      "leaked-token",
      Buffer.alloc(32, 1),
    );

    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT project_id, inviter_account_id, token_hash, token_ciphertext",
        )
      ) {
        return {
          rows: [
            {
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              token_hash: inviteTokenHash("leaked-token"),
              token_ciphertext: tokenCiphertext,
              scope: "project_collab",
              status: "pending",
              created: new Date("2026-04-01T00:00:00Z"),
            },
          ],
        };
      }
      if (sql.includes("AS is_owner")) {
        return { rows: [{ is_owner: false }] };
      }
      return { rows: [] };
    });

    const { copyEmailProjectInviteLink } = await import("./collaborators");
    await expect(
      copyEmailProjectInviteLink({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
      }),
    ).rejects.toThrow(
      "only the invite sender or a project owner can copy this invite link",
    );
  });

  function courseInviteContext({
    courseProjectId,
    studentId,
  }: {
    courseProjectId: string;
    studentId: string;
  }) {
    return {
      course_project_id: courseProjectId,
      require_invite_email_match: true,
      student_id: studentId,
      student_project_id: PROJECT_ID,
    };
  }

  // queries for redeeming a pending course_student email invite;
  // `override` can answer (or fail) a statement first
  function courseRedeemQueryMock({
    inviteId,
    token,
    courseProjectId,
    studentId,
    override,
  }: {
    inviteId: string;
    token: string;
    courseProjectId: string;
    studentId: string;
    override?: (sql: string) => any;
  }): jest.Mock {
    return jest.fn(async (sql: string) => {
      const overridden = override?.(sql);
      if (overridden !== undefined) {
        return overridden;
      }
      if (sql.includes("SELECT status, scope")) {
        // the invite row as seen under the lock: unchanged since the checks
        return {
          rows: [
            {
              status: "pending",
              scope: "course_student",
              inviter_account_id: TARGET_ACCOUNT_ID,
              invite_role: "collaborator",
              read_policy: null,
              token_hash: inviteTokenHash(token),
              context: courseInviteContext({ courseProjectId, studentId }),
            },
          ],
        };
      }
      if (sql.includes("AS existing_group")) {
        return { rows: [{ existing_group: null, bound_account_id: null }] };
      }
      if (
        sql.includes("UPDATE project_collab_invites") &&
        sql.includes("RETURNING")
      ) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
              scope: "course_student",
              email_ciphertext: encryptedInviteEmail("invite@example.com"),
              context: courseInviteContext({ courseProjectId, studentId }),
            },
          ],
        };
      }
      if (sql.includes("AS inviter_group")) {
        return {
          rows: [
            {
              inviter_group: "owner",
              manage_users_owner_only: true,
            },
          ],
        };
      }
      if (sql.includes("SELECT EXISTS(")) {
        return { rows: [{ already: false }] };
      }
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, invitee_account_id",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              scope: "course_student",
              status: "pending",
            },
          ],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              scope: "course_student",
              accepted_account_id: ACCOUNT_ID,
              status: "accepted",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
              responded: new Date("2026-04-01T00:00:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });
  }

  function statementIndex(predicate: (sql: string) => boolean): number {
    return queryMock.mock.calls.findIndex(([sql]) => predicate(`${sql}`));
  }

  it("binds accepted course email invites to the student project course field", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "course-invite-token";
    const courseProjectId = "88888888-8888-4888-8888-888888888888";
    const studentId = "99999999-9999-4999-8999-999999999999";
    assertAccountTrustedForProductAccessMock = jest.fn(async () => {
      throw new Error("verify");
    });
    queryMock = courseRedeemQueryMock({
      inviteId,
      token,
      courseProjectId,
      studentId,
    });

    const { redeemEmailProjectInvite } = await import("./collaborators");
    getVerifiedEmailAddressForAccountMock.mockResolvedValue(
      "invite@example.com",
    );
    resolveProjectReferenceAllowRemoteMock.mockResolvedValueOnce({
      project_id: courseProjectId,
      users: { [ACCOUNT_ID]: { group: "collaborator" } },
    });
    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow("Course managers cannot accept student invitations");
    expect(addUserToProject).not.toHaveBeenCalled();

    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        accepted_account_id: ACCOUNT_ID,
        scope: "course_student",
        status: "accepted",
      }),
    );
    // grant, course binding and invite acceptance commit together
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("SET users = jsonb_set"),
      [PROJECT_ID, ACCOUNT_ID, JSON.stringify({ group: "collaborator" })],
    );
    const begin = statementIndex((sql) => sql === "BEGIN");
    const grant = statementIndex((sql) =>
      sql.includes("SET users = jsonb_set"),
    );
    const bind = statementIndex((sql) => sql.includes("SET course=jsonb_set"));
    const accept = statementIndex((sql) =>
      sql.includes("SET status='accepted'"),
    );
    // the acceptance durably records that it granted access, so course
    // reconciliation never treats it as a legacy grant-less acceptance
    expect(
      queryMock.mock.calls.find(([sql]) =>
        sql.includes("SET status='accepted'"),
      )[0],
    ).toContain("'{membership_granted}'");
    const commit = statementIndex((sql) => sql === "COMMIT");
    // the membership audit records who accepted and who sent the invite,
    // set in the same transaction before the grant
    const audit = statementIndex(
      (sql) => sql === "SELECT set_config($1, $2, true)",
    );
    const auditCall = queryMock.mock.calls.find(
      ([sql]) => sql === "SELECT set_config($1, $2, true)",
    );
    expect(JSON.parse(auditCall[1][1])).toEqual({
      actor_account_id: ACCOUNT_ID,
      via: "email-invite-accept",
      invite_creator_account_id: expect.any(String),
    });
    expect(begin).toBeLessThan(audit);
    expect(audit).toBeLessThan(grant);
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(begin).toBeLessThan(grant);
    expect(grant).toBeLessThan(bind);
    expect(bind).toBeLessThan(accept);
    expect(accept).toBeLessThan(commit);
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("jsonb_set"),
      [PROJECT_ID, ACCOUNT_ID],
    );
    expect(assertAccountTrustedForProductAccessMock).not.toHaveBeenCalled();
    expect(
      claimCourseMembershipPackageSeatsForAcceptedInviteMock,
    ).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      invited_email_address: "invite@example.com",
      course_project_id: courseProjectId,
      student_project_id: PROJECT_ID,
      student_id: studentId,
    });
    expect(resolveProjectReferenceAllowRemoteMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: courseProjectId,
      warmRoute: false,
    });
  });

  it("rolls back the membership grant when binding the course project fails", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "course-invite-token";
    const courseProjectId = "88888888-8888-4888-8888-888888888888";
    const studentId = "99999999-9999-4999-8999-999999999999";
    queryMock = courseRedeemQueryMock({
      inviteId,
      token,
      courseProjectId,
      studentId,
      override: (sql) => {
        if (sql.includes("SET course=jsonb_set")) {
          throw new Error("database unavailable");
        }
      },
    });
    getVerifiedEmailAddressForAccountMock.mockResolvedValue(
      "invite@example.com",
    );
    resolveProjectReferenceAllowRemoteMock.mockResolvedValueOnce(null);
    const { redeemEmailProjectInvite } = await import("./collaborators");
    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow("database unavailable");
    expect(
      statementIndex((sql) => sql.includes("SET users = jsonb_set")),
    ).toBeGreaterThanOrEqual(0);
    expect(statementIndex((sql) => sql === "ROLLBACK")).toBeGreaterThanOrEqual(
      0,
    );
    expect(statementIndex((sql) => sql === "COMMIT")).toBe(-1);
    expect(statementIndex((sql) => sql.includes("SET status='accepted'"))).toBe(
      -1,
    );
    expect(
      claimCourseMembershipPackageSeatsForAcceptedInviteMock,
    ).not.toHaveBeenCalled();
  });

  it("does not grant access when the invite stopped being pending before the lock", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "course-invite-token";
    const courseProjectId = "88888888-8888-4888-8888-888888888888";
    const studentId = "99999999-9999-4999-8999-999999999999";
    queryMock = courseRedeemQueryMock({
      inviteId,
      token,
      courseProjectId,
      studentId,
      override: (sql) => {
        if (sql.includes("SELECT status, scope")) {
          return { rows: [{ status: "canceled", scope: "course_student" }] };
        }
      },
    });
    getVerifiedEmailAddressForAccountMock.mockResolvedValue(
      "invite@example.com",
    );
    resolveProjectReferenceAllowRemoteMock.mockResolvedValueOnce(null);
    const { redeemEmailProjectInvite } = await import("./collaborators");
    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow("invite is not pending (status=canceled)");
    expect(statementIndex((sql) => sql.includes("SET users = jsonb_set"))).toBe(
      -1,
    );
    expect(statementIndex((sql) => sql.includes("SET course=jsonb_set"))).toBe(
      -1,
    );
    expect(statementIndex((sql) => sql === "ROLLBACK")).toBeGreaterThanOrEqual(
      0,
    );
  });

  async function redeemCourseInviteWith(
    override: (sql: string) => any,
  ): Promise<unknown> {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "course-invite-token";
    queryMock = courseRedeemQueryMock({
      inviteId,
      token,
      courseProjectId: "88888888-8888-4888-8888-888888888888",
      studentId: "99999999-9999-4999-8999-999999999999",
      override,
    });
    getVerifiedEmailAddressForAccountMock.mockResolvedValue(
      "invite@example.com",
    );
    resolveProjectReferenceAllowRemoteMock.mockResolvedValueOnce(null);
    const { redeemEmailProjectInvite } = await import("./collaborators");
    return await redeemEmailProjectInvite({
      account_id: ACCOUNT_ID,
      invite_id: inviteId,
      token,
    });
  }

  function expectNothingGranted(): void {
    expect(statementIndex((sql) => sql.includes("SET users = jsonb_set"))).toBe(
      -1,
    );
    expect(statementIndex((sql) => sql.includes("SET course=jsonb_set"))).toBe(
      -1,
    );
    expect(statementIndex((sql) => sql.includes("SET status='accepted'"))).toBe(
      -1,
    );
    expect(statementIndex((sql) => sql === "ROLLBACK")).toBeGreaterThanOrEqual(
      0,
    );
  }

  it("rechecks the invite sender under the project lock", async () => {
    let senderChecks = 0;
    await expect(
      redeemCourseInviteWith((sql) => {
        if (sql.includes("AS inviter_group")) {
          senderChecks += 1;
          // allowed at the early check, removed before the lock was taken
          return {
            rows: [
              senderChecks === 1
                ? { inviter_group: "owner", manage_users_owner_only: true }
                : { inviter_group: null, manage_users_owner_only: true },
            ],
          };
        }
      }),
    ).rejects.toThrow("invite sender no longer has access");
    expect(senderChecks).toBe(2);
    expectNothingGranted();
  });

  it("refuses to rebind a student project already linked to another account", async () => {
    await expect(
      redeemCourseInviteWith((sql) => {
        if (sql.includes("AS existing_group")) {
          return {
            rows: [
              { existing_group: null, bound_account_id: TARGET_ACCOUNT_ID },
            ],
          };
        }
      }),
    ).rejects.toThrow("already linked to a different account");
    expectNothingGranted();
  });

  it("accepts again for the account the student project is already linked to", async () => {
    await expect(
      redeemCourseInviteWith((sql) => {
        if (sql.includes("AS existing_group")) {
          return {
            rows: [{ existing_group: null, bound_account_id: ACCOUNT_ID }],
          };
        }
      }),
    ).resolves.toEqual(expect.objectContaining({ status: "accepted" }));
    expect(statementIndex((sql) => sql === "COMMIT")).toBeGreaterThanOrEqual(0);
  });

  it("refuses if the invite changed after the pre-lock checks", async () => {
    await expect(
      redeemCourseInviteWith((sql) => {
        if (sql.includes("SELECT status, scope")) {
          return {
            rows: [
              {
                status: "pending",
                scope: "course_student",
                inviter_account_id: TARGET_ACCOUNT_ID,
                invite_role: "collaborator",
                read_policy: null,
                token_hash: "different",
                context: {},
              },
            ],
          };
        }
      }),
    ).rejects.toThrow("invitation changed while it was being accepted");
    expectNothingGranted();
  });

  it("rejects a protected project invite for a different verified email", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "email-bound-project-invite";
    getVerifiedEmailAddressForAccountMock.mockResolvedValue(
      "other@example.com",
    );
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
              scope: "project_collab",
              email_ciphertext: encryptedInviteEmail("invite@example.com"),
              context: { require_invite_email_match: true },
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { redeemEmailProjectInvite } = await import("./collaborators");
    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow(
      "does not use the verified email address that received this invitation",
    );
    expect(addUserToProject).not.toHaveBeenCalled();
    expect(ensureAccountSecurityStateReadyMock).not.toHaveBeenCalled();
  });

  it("rejects a protected invite when the signed-in email is unverified", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "verified-email-required-token";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
              email_ciphertext: encryptedInviteEmail("invite@example.com"),
              context: { require_invite_email_match: true },
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { previewEmailProjectInvite } = await import("./collaborators");
    await expect(
      previewEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow("requires a verified email address");
    expect(addUserToProject).not.toHaveBeenCalled();
  });

  it("rejects email invite acceptance when the sender is no longer a project collaborator", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "stale-invite-token";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
            },
          ],
        };
      }
      if (sql.includes("AS inviter_group")) {
        return {
          rows: [{ inviter_group: null, manage_users_owner_only: true }],
        };
      }
      return { rows: [] };
    });

    const { redeemEmailProjectInvite } = await import("./collaborators");
    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow("invite sender no longer has access");
    expect(addUserToProject).not.toHaveBeenCalled();
  });

  it("rejects email invite acceptance when owner-only management no longer allows the sender to grant access", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "owner-only-stale-invite-token";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
            },
          ],
        };
      }
      if (sql.includes("AS inviter_group")) {
        return {
          rows: [
            {
              inviter_group: "collaborator",
              manage_users_owner_only: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { redeemEmailProjectInvite } = await import("./collaborators");
    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow("invite sender is no longer allowed");
    expect(addUserToProject).not.toHaveBeenCalled();
  });

  it("rejects email invite acceptance when the sender is banned", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "banned-sender-token";
    isAccountBannedCachedMock = jest.fn((account_id: string) => {
      return account_id === TARGET_ACCOUNT_ID;
    });
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { redeemEmailProjectInvite } = await import("./collaborators");
    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow("invite sender is banned");
    expect(addUserToProject).not.toHaveBeenCalled();
    expect(ensureAccountSecurityStateReadyMock).toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("AS inviter_group"),
      expect.any(Array),
    );
  });

  it("does not let the inviter redeem their own email invite", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "self-redeem-token";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { redeemEmailProjectInvite } = await import("./collaborators");
    await expect(
      redeemEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        token,
      }),
    ).rejects.toThrow("You created this project invitation");
    expect(addUserToProject).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("SET status='accepted'"),
      expect.any(Array),
    );
  });

  it("previews email token invites without adding a collaborator", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "preview-invite-token";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
            },
          ],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              project_title: "Test Project",
              inviter_account_id: TARGET_ACCOUNT_ID,
              inviter_name: "Inviter",
              invitee_account_id: null,
              invite_source: "email",
              status: "pending",
              message: "Please join",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
              responded: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { previewEmailProjectInvite } = await import("./collaborators");
    await expect(
      previewEmailProjectInvite({
        account_id: ACCOUNT_ID,
        invite_id: inviteId,
        project_id: PROJECT_ID,
        token,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        invite_id: inviteId,
        message: "Please join",
        status: "pending",
      }),
    );
    expect(addUserToProject).not.toHaveBeenCalled();
  });

  it("previews email token invites without requiring sign-in", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "preview-public-token";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
            },
          ],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              project_title: "Test Project",
              inviter_account_id: TARGET_ACCOUNT_ID,
              inviter_name: "Inviter",
              invitee_account_id: null,
              invite_source: "email",
              status: "pending",
              message: "Please join",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:00:00Z"),
              responded: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { previewEmailProjectInvite } = await import("./collaborators");
    await expect(
      previewEmailProjectInvite({
        invite_id: inviteId,
        project_id: PROJECT_ID,
        token,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        invite_id: inviteId,
        status: "pending",
      }),
    );
  });

  it("checks email invite tokens before revealing expired status", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "expired",
              token_hash: inviteTokenHash("correct-token"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { previewEmailProjectInvite } = await import("./collaborators");
    await expect(
      previewEmailProjectInvite({
        invite_id: inviteId,
        project_id: PROJECT_ID,
        token: "wrong-token",
      }),
    ).rejects.toThrow("invalid invite token");
    await expect(
      previewEmailProjectInvite({
        invite_id: inviteId,
        project_id: PROJECT_ID,
        token: "correct-token",
      }),
    ).rejects.toThrow("invite is not pending (status=expired)");
  });

  it("declines email token invites without adding a collaborator", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "decline-invite-token";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
            },
          ],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              status: "declined",
              responder_action: "decline",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:01:00Z"),
              responded: new Date("2026-04-01T00:01:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { respondEmailProjectInvite } = await import("./collaborators");
    await expect(
      respondEmailProjectInvite({
        account_id: ACCOUNT_ID,
        action: "decline",
        invite_id: inviteId,
        project_id: PROJECT_ID,
        token,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        invite_id: inviteId,
        responder_action: "decline",
        status: "declined",
      }),
    );
    expect(addUserToProject).not.toHaveBeenCalled();
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("SET status=$2, responder_action=$3"),
      [inviteId, "declined", "decline"],
    );
  });

  it("blocks email token inviters without adding a collaborator", async () => {
    const inviteId = "77777777-7777-4777-8777-777777777777";
    const token = "block-invite-token";
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "SELECT invite_id, project_id, inviter_account_id, status, token_hash",
        )
      ) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              status: "pending",
              token_hash: inviteTokenHash(token),
            },
          ],
        };
      }
      if (sql.includes("FROM project_collab_invites i")) {
        return {
          rows: [
            {
              invite_id: inviteId,
              project_id: PROJECT_ID,
              inviter_account_id: TARGET_ACCOUNT_ID,
              invitee_account_id: null,
              invite_source: "email",
              status: "blocked",
              responder_action: "block",
              created: new Date("2026-04-01T00:00:00Z"),
              updated: new Date("2026-04-01T00:01:00Z"),
              responded: new Date("2026-04-01T00:01:00Z"),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { respondEmailProjectInvite } = await import("./collaborators");
    await expect(
      respondEmailProjectInvite({
        account_id: ACCOUNT_ID,
        action: "block",
        invite_id: inviteId,
        project_id: PROJECT_ID,
        token,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        invite_id: inviteId,
        responder_action: "block",
        status: "blocked",
      }),
    );
    expect(addUserToProject).not.toHaveBeenCalled();
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("project_collab_invite_blocks"),
      [ACCOUNT_ID, TARGET_ACCOUNT_ID],
    );
  });

  it("blocks untrusted accounts from creating email-only invites", async () => {
    assertAccountTrustedForProductAccessMock = jest.fn(async () => {
      throw new Error("verify");
    });
    const { inviteCollaboratorWithoutAccount } =
      await import("./collaborators");

    await expect(
      inviteCollaboratorWithoutAccount({
        account_id: ACCOUNT_ID,
        opts: {
          project_id: PROJECT_ID,
          title: "Test Project",
          link2proj: "https://example.com/project",
          to: "nobody@example.com",
          email: "<p>Hello</p>",
        },
      }),
    ).rejects.toThrow("verify");
  });

  it("requires sign-in before returning project access landing info", async () => {
    const { getProjectAccessLandingInfo } = await import("./collaborators");
    await expect(
      getProjectAccessLandingInfo({ project_id: PROJECT_ID }),
    ).rejects.toThrow("user must be signed in");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("returns only safe project access landing info for signed-in non-members", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("owner_id.account_id AS owner_account_id")) {
        return {
          rows: [
            {
              title: "Private Project",
              users: {
                [TARGET_ACCOUNT_ID]: { group: "owner" },
              },
              owner_account_id: TARGET_ACCOUNT_ID,
              owner_name: "Project Owner",
              owner_first_name: "Project",
              owner_last_name: "Owner",
              owner_profile: { avatar_image_tiny: "avatar.png" },
              invite_id: null,
              invite_role: null,
              invite_read_policy: null,
              request_id: null,
              requested_role: null,
              blocked: false,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { getProjectAccessLandingInfo } = await import("./collaborators");
    await expect(
      getProjectAccessLandingInfo({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
      }),
    ).resolves.toEqual({
      project_id: PROJECT_ID,
      title: "Private Project",
      owner: {
        account_id: TARGET_ACCOUNT_ID,
        name: "Project Owner",
        first_name: "Project",
        last_name: "Owner",
        profile: { avatar_image_tiny: "avatar.png" },
      },
      relationship: "none",
      pending_invite: null,
      pending_request: null,
      blocked: false,
    });
  });

  it.each([
    {
      label: "with a note",
      message: "Please let me view this.",
      expectedBody:
        "Project: **Private Project**\n\nNote from the requester: Please let me view this.",
    },
    {
      label: "without a note",
      message: undefined,
      expectedBody: "Project: **Private Project**",
    },
  ])(
    "lets a non-member request viewer access $label",
    async ({ message, expectedBody }) => {
      const requestId = "88888888-8888-4888-8888-888888888888";
      getClusterAccountByIdMock.mockResolvedValue({
        account_id: ACCOUNT_ID,
        display_name: "Ada Lovelace",
        email_address: "ada@example.com",
        home_bay_id: "bay-0",
      });
      queryMock = jest.fn(async (sql: string) => {
        if (sql.includes("AS current_group")) {
          return {
            rows: [
              {
                title: "Private Project",
                users: {
                  [TARGET_ACCOUNT_ID]: { group: "owner" },
                },
                manage_users_owner_only: false,
                current_group: null,
                blocked: false,
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO project_access_requests")) {
          return { rows: [{ request_id: requestId }] };
        }
        if (sql.includes("FROM project_access_requests r")) {
          return {
            rows: [
              {
                request_id: requestId,
                project_id: PROJECT_ID,
                project_title: "Private Project",
                requester_account_id: ACCOUNT_ID,
                requester_name: "Requester",
                requester_first_name: "Request",
                requester_last_name: "User",
                requester_profile: null,
                requested_role: "viewer",
                read_policy: null,
                message: message ?? null,
                status: "pending",
                source: "project-url",
                created: new Date("2026-05-29T00:00:00Z"),
                updated: new Date("2026-05-29T00:00:00Z"),
                decided: null,
                decided_by_account_id: null,
                decision_message: null,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const { requestProjectAccess } = await import("./collaborators");
      await expect(
        requestProjectAccess({
          account_id: ACCOUNT_ID,
          project_id: PROJECT_ID,
          requested_role: "viewer",
          message,
          source: "project-url",
        }),
      ).resolves.toEqual(
        expect.objectContaining({
          request_id: requestId,
          requested_role: "viewer",
          status: "pending",
        }),
      );
      expect(assertAccountTrustedForProductAccessMock).toHaveBeenCalledWith(
        ACCOUNT_ID,
        "request project access",
      );
      expect(appendProjectLogRowBestEffortMock).toHaveBeenCalledWith(
        expect.objectContaining({
          project_id: PROJECT_ID,
          context: "project-access-request",
          row: expect.objectContaining({
            id: `project-access-request:${requestId}:created`,
            account_id: ACCOUNT_ID,
            event: expect.objectContaining({
              event: "project_access_request_created",
              request_id: requestId,
              requester_account_id: ACCOUNT_ID,
              requested_role: "viewer",
            }),
          }),
        }),
      );
      expect(createNotificationEventGraphMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "account_notice",
          source_project_id: PROJECT_ID,
          actor_account_id: ACCOUNT_ID,
          payload_json: expect.objectContaining({
            title: "Ada Lovelace (ada@example.com) requested viewer access",
            body_markdown: expectedBody,
          }),
          targets: [
            expect.objectContaining({
              target_account_id: TARGET_ACCOUNT_ID,
              dedupe_key: expect.stringContaining(
                `project-access-request:${PROJECT_ID}:${ACCOUNT_ID}:${TARGET_ACCOUNT_ID}`,
              ),
              summary_json: expect.objectContaining({
                action_label: "Review request",
                title: "Ada Lovelace (ada@example.com) requested viewer access",
                body_markdown: expectedBody,
                notice_type: "project_access_request",
                requested_role: "viewer",
              }),
            }),
          ],
        }),
      );
    },
  );

  it("notifies only owners about access requests when collaborator management is owner-only", async () => {
    const ownerAccountId = "44444444-4444-4444-8444-444444444444";
    const collaboratorAccountId = "55555555-5555-4555-8555-555555555555";
    const requestId = "88888888-8888-4888-8888-888888888888";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS current_group")) {
        return {
          rows: [
            {
              title: "Private Project",
              users: {
                [ownerAccountId]: { group: "owner" },
                [collaboratorAccountId]: { group: "collaborator" },
              },
              manage_users_owner_only: true,
              current_group: null,
              blocked: false,
            },
          ],
        };
      }
      if (
        sql.includes("SELECT request_id") &&
        sql.includes("FROM project_access_requests")
      ) {
        return { rows: [] };
      }
      if (sql.includes("retry_count")) {
        return { rows: [{ retry_count: 0, daily_count: 0 }] };
      }
      if (sql.includes("INSERT INTO project_access_requests")) {
        return { rows: [{ request_id: requestId }] };
      }
      if (sql.includes("FROM project_access_requests r")) {
        return {
          rows: [
            {
              request_id: requestId,
              project_id: PROJECT_ID,
              project_title: "Private Project",
              requester_account_id: ACCOUNT_ID,
              requester_name: "Requester",
              requester_first_name: "Request",
              requester_last_name: "User",
              requester_profile: null,
              requested_role: "viewer",
              read_policy: null,
              message: "Please let me view this.",
              status: "pending",
              source: "project-url",
              created: new Date("2026-05-29T00:00:00Z"),
              updated: new Date("2026-05-29T00:00:00Z"),
              decided: null,
              decided_by_account_id: null,
              decision_message: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { requestProjectAccess } = await import("./collaborators");
    await requestProjectAccess({
      account_id: ACCOUNT_ID,
      project_id: PROJECT_ID,
      requested_role: "viewer",
      message: "Please let me view this.",
      source: "project-url",
    });

    expect(resolveNotificationTargetHomeBaysMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_ids: [ownerAccountId],
      }),
    );
    expect(createNotificationEventGraphMock).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: [
          expect.objectContaining({
            target_account_id: ownerAccountId,
          }),
        ],
      }),
    );
    expect(
      createNotificationEventGraphMock.mock.calls[0]?.[0]?.targets,
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target_account_id: collaboratorAccountId,
        }),
      ]),
    );
  });

  it("updates existing pending project access requests without sending another notification", async () => {
    const requestId = "88888888-8888-4888-8888-888888888888";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS current_group")) {
        return {
          rows: [
            {
              title: "Private Project",
              users: {
                [TARGET_ACCOUNT_ID]: { group: "owner" },
              },
              manage_users_owner_only: false,
              current_group: null,
              blocked: false,
            },
          ],
        };
      }
      if (
        sql.includes("SELECT request_id") &&
        sql.includes("FROM project_access_requests")
      ) {
        return { rows: [{ request_id: requestId }] };
      }
      if (sql.includes("INSERT INTO project_access_requests")) {
        return { rows: [{ request_id: requestId }] };
      }
      if (sql.includes("FROM project_access_requests r")) {
        return {
          rows: [
            {
              request_id: requestId,
              project_id: PROJECT_ID,
              project_title: "Private Project",
              requester_account_id: ACCOUNT_ID,
              requester_name: "Requester",
              requester_first_name: "Request",
              requester_last_name: "User",
              requester_profile: null,
              requested_role: "collaborator",
              read_policy: null,
              message: "Updated message.",
              status: "pending",
              source: "project-url",
              created: new Date("2026-05-29T00:00:00Z"),
              updated: new Date("2026-05-29T00:05:00Z"),
              decided: null,
              decided_by_account_id: null,
              decision_message: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { requestProjectAccess } = await import("./collaborators");
    await expect(
      requestProjectAccess({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        requested_role: "collaborator",
        message: "Updated message.",
        source: "project-url",
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        request_id: requestId,
        requested_role: "collaborator",
        status: "pending",
      }),
    );
    expect(appendProjectLogRowBestEffortMock).not.toHaveBeenCalled();
    expect(createNotificationEventGraphMock).not.toHaveBeenCalled();
  });

  it("enforces project access request retry cooldowns", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS current_group")) {
        return {
          rows: [
            {
              title: "Private Project",
              users: {
                [TARGET_ACCOUNT_ID]: { group: "owner" },
              },
              manage_users_owner_only: false,
              current_group: null,
              blocked: false,
            },
          ],
        };
      }
      if (
        sql.includes("SELECT request_id") &&
        sql.includes("FROM project_access_requests")
      ) {
        return { rows: [] };
      }
      if (sql.includes("retry_count")) {
        return { rows: [{ retry_count: 1, daily_count: 1 }] };
      }
      return { rows: [] };
    });

    const { requestProjectAccess } = await import("./collaborators");
    await expect(
      requestProjectAccess({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        requested_role: "viewer",
      }),
    ).rejects.toThrow("project access request cooldown active");
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO project_access_requests"),
      expect.any(Array),
    );
  });

  it("only lets existing viewers request collaborator access", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS current_group")) {
        return {
          rows: [{ current_group: "viewer", blocked: false }],
        };
      }
      return { rows: [] };
    });

    const { requestProjectAccess } = await import("./collaborators");
    await expect(
      requestProjectAccess({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        requested_role: "viewer",
      }),
    ).rejects.toThrow("viewers can only request collaborator access");
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO project_access_requests"),
      expect.any(Array),
    );
  });

  it("blocks project access requests from blocked accounts", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS current_group")) {
        return {
          rows: [{ current_group: null, blocked: true }],
        };
      }
      return { rows: [] };
    });

    const { requestProjectAccess } = await import("./collaborators");
    await expect(
      requestProjectAccess({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        requested_role: "collaborator",
      }),
    ).rejects.toThrow(
      "project is not accepting access requests from this account",
    );
  });

  it("approves pending collaborator access requests using collaborator-management authority", async () => {
    const requestId = "88888888-8888-4888-8888-888888888888";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_access_requests")) {
        return {
          rows: [
            {
              request_id: requestId,
              project_id: PROJECT_ID,
              requester_account_id: TARGET_ACCOUNT_ID,
              requested_role: "collaborator",
              read_policy: null,
              message: null,
              status: "pending",
              source: "project-url",
              created: new Date("2026-05-29T00:00:00Z"),
              updated: new Date("2026-05-29T00:00:00Z"),
            },
          ],
        };
      }
      if (sql.includes("AS actor_group")) {
        return {
          rows: [{ actor_group: "owner", manage_users_owner_only: false }],
        };
      }
      if (sql.includes("UPDATE project_access_requests")) {
        return { rows: [] };
      }
      if (sql.includes("FROM project_access_requests r")) {
        return {
          rows: [
            {
              request_id: requestId,
              project_id: PROJECT_ID,
              project_title: "Private Project",
              requester_account_id: TARGET_ACCOUNT_ID,
              requester_name: "Requester",
              requester_first_name: "Request",
              requester_last_name: "User",
              requester_profile: null,
              requested_role: "collaborator",
              read_policy: null,
              message: null,
              status: "approved",
              source: "project-url",
              created: new Date("2026-05-29T00:00:00Z"),
              updated: new Date("2026-05-29T00:01:00Z"),
              decided: new Date("2026-05-29T00:01:00Z"),
              decided_by_account_id: ACCOUNT_ID,
              decision_message: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { respondProjectAccessRequest } = await import("./collaborators");
    await expect(
      respondProjectAccessRequest({
        account_id: ACCOUNT_ID,
        project_id: PROJECT_ID,
        request_id: requestId,
        action: "approve",
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        request_id: requestId,
        status: "approved",
        requested_role: "collaborator",
      }),
    );
    expect(addUserToProject).toHaveBeenCalledWith({
      account_id: TARGET_ACCOUNT_ID,
      group: "collaborator",
      project_id: PROJECT_ID,
      audit: { actor_account_id: ACCOUNT_ID, via: "access-request-approve" },
    });
    expect(appendProjectLogRowBestEffortMock).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: PROJECT_ID,
        context: "project-access-request",
        row: expect.objectContaining({
          id: `project-access-request:${requestId}:approved`,
          account_id: ACCOUNT_ID,
          event: expect.objectContaining({
            event: "project_access_request_approved",
            request_id: requestId,
            requester_account_id: TARGET_ACCOUNT_ID,
            requested_role: "collaborator",
            role: "collaborator",
          }),
        }),
      }),
    );
    expect(createNotificationEventGraphMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "account_notice",
        source_project_id: PROJECT_ID,
        actor_account_id: ACCOUNT_ID,
        targets: [
          expect.objectContaining({
            target_account_id: TARGET_ACCOUNT_ID,
            summary_json: expect.objectContaining({
              action_label: "Open project",
              notice_type: "project_access_request_decision",
              status: "approved",
            }),
          }),
        ],
      }),
    );
  });
});
