export {};

let queryMock: jest.Mock;
let cloneMock: jest.Mock;
let hostCreateProjectMock: jest.Mock;
let getProjectFileServerClientMock: jest.Mock;
let assertLocalProjectCollaboratorMock: jest.Mock;
let assertProjectCollaboratorAccessAllowRemoteMock: jest.Mock;
let resolveMembershipForAccountMock: jest.Mock;
let computePlacementPermissionMock: jest.Mock;
let getUserHostTierMock: jest.Mock;
let getExplicitHostRoutedClientMock: jest.Mock;
let appendProjectOutboxEventForProjectMock: jest.Mock;
let publishProjectAccountFeedEventsBestEffortMock: jest.Mock;
let assertBayAcceptsProjectOwnershipMock: jest.Mock;
let getMembershipUsageStatusForAccountMock: jest.Mock;
let peekCachedMembershipUsageStatusForAccountMock: jest.Mock;
let resolveProjectBackupRepoAssignmentMock: jest.Mock;
let poolConnectMock: jest.Mock;
let releaseMock: jest.Mock;
let resolveHostBayMock: jest.Mock;
let hostConnectionGetMock: jest.Mock;
let hostControlCreateProjectMock: jest.Mock;
let ensurePlacementMock: jest.Mock;
let selectActiveHostMock: jest.Mock;
let remoteCreateMock: jest.Mock;
let remoteCreateStatusMock: jest.Mock;
let creationHash: string | undefined;
let copyProjectSecretsMock: jest.Mock;
let initializeProjectRootfsStatesMock: jest.Mock;
let cloneProjectRootfsStatesMock: jest.Mock;
let getDefaultRootfsWithoutNetworkMock: jest.Mock;
let insertedProjectId: string | undefined;
let mockWorkspaceProjectRuntime = false;

const ACCOUNT_ID = "6e22d250-68d4-46fb-9851-80fbeaa2d6b6";
const COURSE_PROJECT_ID = "18a627d6-a92e-4dde-a71d-8c1d522f7f79";
const COURSE_MANAGER_ACCOUNT_ID = "bdd948ab-8b7c-46d1-8094-35e9c73f84e5";
const SOURCE_PROJECT_ID = "9a79d9ef-d6a5-4ae1-a215-f594e864637c";
const HOST_ID = "39d74365-65fe-4f13-8efc-ad6b6e58f3ee";
function creationRequest() {
  return {
    source_bay_id: "bay-7",
    operation_id: SOURCE_PROJECT_ID,
    options: {
      account_id: ACCOUNT_ID,
      project_id: SOURCE_PROJECT_ID,
      host_id: HOST_ID,
      start: false,
    },
  };
}
const STAR_ROOTFS_IMAGE =
  "cocalc.local/rootfs/113f7173e66b81668ebf6f460485d38144e1026f50679d22241b272bcefb7e42";
const STAR_ROOTFS_IMAGE_ID = "official-cocalc-star-rootfs";
const CATALOG_ROOTFS_IMAGE =
  "cocalc.local/rootfs/3b5851d22bb2e1cdf6dce416bd61c93227c56acfd54a2a3651632279e6e30fb7";
const CATALOG_ROOTFS_IMAGE_ID = "493a9f2b-07df-4bfa-b98a-7122187d4027";

function isRootfsScanSelectionQuery(sql: string): boolean {
  return (
    sql.includes("SELECT img.image_id") &&
    sql.includes("FROM rootfs_images AS img") &&
    sql.includes("LEFT JOIN rootfs_releases AS rel")
  );
}

// Catalog rows known to these tests. The membership gate binds a selection to
// one catalog row by image_id AND runtime image, so each row carries its image.
const KNOWN_CATALOG_IMAGES: Record<string, string> = {
  "official-cocalc-base": "cocalc.local/rootfs/base",
  [STAR_ROOTFS_IMAGE_ID]: STAR_ROOTFS_IMAGE,
  [CATALOG_ROOTFS_IMAGE_ID]: CATALOG_ROOTFS_IMAGE,
};

function rootfsScanAllowedRows({
  image_id = "official-cocalc-base",
  release_id = null,
  sql = "",
  params = [],
}: {
  image_id?: string;
  release_id?: string | null;
  sql?: string;
  params?: any[];
} = {}) {
  let rows = Object.entries(KNOWN_CATALOG_IMAGES).map(
    ([id, runtime_image]) => ({
      image_id: id,
      runtime_image,
      release_id: id === image_id ? release_id : null,
      official: true,
      prepull: false,
      deleted: false,
      blocked: false,
      scan_status: null,
      scan_tool: null,
      scanned_at: null,
      scan_summary: null,
    }),
  );
  if (sql.includes("img.image_id=$1")) {
    rows = rows.filter((row) => row.image_id === params[0]);
  } else if (Array.isArray(params[0])) {
    rows = rows.filter((row) => params[0].includes(row.runtime_image));
  } else {
    rows = rows.filter((row) => row.image_id === image_id);
  }
  return { rows };
}

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: queryMock,
    connect: poolConnectMock,
  })),
}));

jest.mock("@cocalc/database/postgres/project-events-outbox", () => ({
  __esModule: true,
  appendProjectOutboxEventForProject: (...args: any[]) =>
    appendProjectOutboxEventForProjectMock(...args),
}));

jest.mock("@cocalc/server/account/project-feed", () => ({
  __esModule: true,
  publishProjectAccountFeedEventsBestEffort: (...args: any[]) =>
    publishProjectAccountFeedEventsBestEffortMock(...args),
}));

jest.mock("@cocalc/server/bay-registry", () => ({
  __esModule: true,
  assertBayAcceptsProjectOwnership: (...args: any[]) =>
    assertBayAcceptsProjectOwnershipMock(...args),
}));

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: jest.fn(async () => false),
}));

jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  assertClusterAccountTrustedForProductAccess: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/database/settings/server-settings", () => ({
  __esModule: true,
  getServerSettings: jest.fn(async () => ({
    verify_emails: false,
    email_enabled: false,
    email_backend: "none",
  })),
}));

jest.mock("@cocalc/server/conat/project-local-access", () => ({
  __esModule: true,
  assertLocalProjectCollaborator: (...args: any[]) =>
    assertLocalProjectCollaboratorMock(...args),
}));

jest.mock("@cocalc/server/conat/project-remote-access", () => ({
  __esModule: true,
  assertProjectCollaboratorAccessAllowRemote: (...args: any[]) =>
    assertProjectCollaboratorAccessAllowRemoteMock(...args),
}));

jest.mock("@cocalc/server/conat/file-server-client", () => ({
  __esModule: true,
  getProjectFileServerClient: (...args: any[]) =>
    getProjectFileServerClientMock(...args),
}));

jest.mock("@cocalc/server/conat/route-client", () => ({
  __esModule: true,
  getExplicitHostRoutedClient: (...args: any[]) =>
    getExplicitHostRoutedClientMock(...args),
  getExplicitHostControlClient: (...args: any[]) =>
    getExplicitHostRoutedClientMock(...args),
}));

jest.mock("@cocalc/server/project-host/client", () => ({
  __esModule: true,
  getRoutedHostControlClient: (...args: any[]) =>
    getExplicitHostRoutedClientMock(...args),
}));

jest.mock("@cocalc/conat/project-host/api", () => ({
  __esModule: true,
  createHostControlClient: jest.fn(() => ({
    createProject: (...args: any[]) => hostCreateProjectMock(...args),
  })),
}));

jest.mock("@cocalc/server/project-host/placement", () => ({
  __esModule: true,
  computePlacementPermission: (...args: any[]) =>
    computePlacementPermissionMock(...args),
  getUserHostTier: (...args: any[]) => getUserHostTierMock(...args),
}));

jest.mock("@cocalc/server/project-host/access", () => ({
  __esModule: true,
  getHostAccessForAccount: jest.fn(async () => ({
    role: "owner",
    delegated_role: undefined,
    exists: true,
  })),
}));

jest.mock("@cocalc/server/membership/resolve", () => ({
  __esModule: true,
  resolveMembershipForAccount: (...args: any[]) =>
    resolveMembershipForAccountMock(...args),
}));

jest.mock("@cocalc/server/membership/usage-status", () => ({
  __esModule: true,
  getMembershipUsageStatusForAccount: (...args: any[]) =>
    getMembershipUsageStatusForAccountMock(...args),
  peekCachedMembershipUsageStatusForAccount: (...args: any[]) =>
    peekCachedMembershipUsageStatusForAccountMock(...args),
}));

jest.mock("@cocalc/server/inter-bay/directory", () => ({
  __esModule: true,
  resolveHostBay: (...args: any[]) => resolveHostBayMock(...args),
}));

jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  __esModule: true,
  getInterBayBridge: jest.fn(() => ({
    projectControl: jest.fn(() => ({
      create: (...args: any[]) => remoteCreateMock(...args),
      createStatus: (...args: any[]) => remoteCreateStatusMock(...args),
    })),
    hostConnection: jest.fn(() => ({
      get: (...args: any[]) => hostConnectionGetMock(...args),
    })),
    hostControl: jest.fn(() => ({
      createProject: (...args: any[]) => hostControlCreateProjectMock(...args),
    })),
  })),
}));

jest.mock("@cocalc/server/project-backup", () => ({
  __esModule: true,
  resolveProjectBackupRepoAssignment: (...args: any[]) =>
    resolveProjectBackupRepoAssignmentMock(...args),
}));

jest.mock("@cocalc/server/project-host/control", () => ({
  __esModule: true,
  ensurePlacement: (...args: any[]) => ensurePlacementMock(...args),
  selectActiveHost: (...args: any[]) => selectActiveHostMock(...args),
  takeStartProjectPhaseTimings: jest.fn(() => undefined),
}));

jest.mock("@cocalc/server/launchpad/project-runtime", () => ({
  __esModule: true,
  isWorkspaceProjectRuntime: () => mockWorkspaceProjectRuntime,
  assertProjectRuntimeCapability: (capability: string) => {
    if (
      mockWorkspaceProjectRuntime &&
      (capability === "host_placement" || capability === "rootfs")
    ) {
      throw new Error(
        `${capability.replace(/_/g, " ")} is unsupported by the trusted workspace runtime (workspace)`,
      );
    }
  },
}));

jest.mock("@cocalc/server/projects/project-secrets", () => ({
  __esModule: true,
  copyProjectSecrets: (...args: any[]) => copyProjectSecretsMock(...args),
}));

jest.mock("@cocalc/server/projects/default-rootfs", () => ({
  getDefaultRootfsWithoutNetwork: (...args: any[]) =>
    getDefaultRootfsWithoutNetworkMock(...args),
}));

jest.mock("@cocalc/server/projects/rootfs-state", () => ({
  __esModule: true,
  initializeProjectRootfsStates: (...args: any[]) =>
    initializeProjectRootfsStatesMock(...args),
  cloneProjectRootfsStates: (...args: any[]) =>
    cloneProjectRootfsStatesMock(...args),
}));

describe("projects.createProject clone routing", () => {
  beforeEach(() => {
    creationHash = undefined;
    remoteCreateStatusMock = jest.fn(async () => null);
    jest.resetModules();
    delete process.env.COCALC_SETUP_PROFILE;
    mockWorkspaceProjectRuntime = false;
    insertedProjectId = undefined;
    cloneMock = jest.fn(async () => undefined);
    hostCreateProjectMock = jest.fn(async () => undefined);
    getProjectFileServerClientMock = jest.fn(async () => ({
      clone: (...args: any[]) => cloneMock(...args),
    }));
    assertLocalProjectCollaboratorMock = jest.fn(async () => undefined);
    assertProjectCollaboratorAccessAllowRemoteMock = jest.fn(async () => ({
      project_id: COURSE_PROJECT_ID,
      owning_bay_id: "bay-0",
      users: {
        [ACCOUNT_ID]: { group: "collaborator" },
        [COURSE_MANAGER_ACCOUNT_ID]: { group: "owner" },
        "e4af072b-7ad9-42cf-9768-4f164543a8de": { group: "viewer" },
      },
    }));
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    getMembershipUsageStatusForAccountMock = jest.fn(async () => ({
      total_storage_bytes: 0,
    }));
    peekCachedMembershipUsageStatusForAccountMock = jest.fn(() => ({
      total_storage_bytes: 0,
    }));
    computePlacementPermissionMock = jest.fn(() => ({ can_place: true }));
    getUserHostTierMock = jest.fn(() => 0);
    getExplicitHostRoutedClientMock = jest.fn(async () => ({
      id: "mock-conat-client",
      createProject: (...args: any[]) => hostControlCreateProjectMock(...args),
    }));
    appendProjectOutboxEventForProjectMock = jest.fn(async () => "event-id");
    publishProjectAccountFeedEventsBestEffortMock = jest.fn(
      async () => undefined,
    );
    assertBayAcceptsProjectOwnershipMock = jest.fn(async () => undefined);
    resolveProjectBackupRepoAssignmentMock = jest.fn(async () => ({
      backup_repo_id: null,
    }));
    resolveHostBayMock = jest.fn(async () => null);
    hostConnectionGetMock = jest.fn(async () => ({
      host_id: HOST_ID,
      bay_id: "bay-7",
      region: "us-west1",
      can_place: true,
      status: "running",
      online: true,
    }));
    hostControlCreateProjectMock = jest.fn(async () => ({
      project_id: insertedProjectId,
      state: { state: "stopped" },
    }));
    ensurePlacementMock = jest.fn(async () => ({ host_id: HOST_ID }));
    selectActiveHostMock = jest.fn(async () => ({
      id: HOST_ID,
      bay_id: "bay-0",
    }));
    remoteCreateMock = jest.fn(async ({ options }) => ({
      project_id: options.project_id,
      project: { ...options, owning_bay_id: "bay-7" },
    }));
    copyProjectSecretsMock = jest.fn(async () => ({
      copied: ["API_KEY"],
      conflicts: [],
      missing: [],
    }));
    initializeProjectRootfsStatesMock = jest.fn(async () => undefined);
    cloneProjectRootfsStatesMock = jest.fn(async () => undefined);
    getDefaultRootfsWithoutNetworkMock = jest.fn(async () => null);
    releaseMock = jest.fn();
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (
        sql.startsWith("ALTER TABLE projects") ||
        sql.startsWith("SELECT pg_advisory_xact_lock")
      )
        return { rows: [] };
      if (sql.startsWith("SELECT creation_request_hash")) {
        return {
          rows: creationHash
            ? [
                {
                  creation_request_hash: creationHash,
                  users: { [ACCOUNT_ID]: { group: "owner" } },
                },
              ]
            : [],
        };
      }
      if (sql.startsWith("UPDATE projects SET creation_request_hash")) {
        creationHash = params[1];
        return { rowCount: 1 };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (
        sql.includes(
          "SELECT project_id FROM deleted_projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "SELECT project_id FROM projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes("SELECT runtime_image") &&
        sql.includes("FROM rootfs_images") &&
        sql.includes("WHERE image_id=$1")
      ) {
        expect(params).toEqual([CATALOG_ROOTFS_IMAGE_ID]);
        return { rows: [{ runtime_image: CATALOG_ROOTFS_IMAGE }] };
      }
      if (
        sql.includes("SELECT COUNT(*)::BIGINT AS count") &&
        sql.includes("COALESCE(users -> $1::text ->> 'group', '') = 'owner'")
      ) {
        return { rows: [{ count: "0" }] };
      }
      if (
        sql.includes(
          "SELECT host_id, region, rootfs_image, rootfs_image_id, owning_bay_id, backup_repo_id FROM projects WHERE project_id=$1",
        )
      ) {
        expect(params).toEqual([SOURCE_PROJECT_ID]);
        return {
          rows: [
            {
              host_id: HOST_ID,
              region: "wnam",
              rootfs_image: "cocalc.local/rootfs/base",
              rootfs_image_id: "official-cocalc-base",
              owning_bay_id: "bay-3",
              backup_repo_id: null,
            },
          ],
        };
      }
      if (
        sql.includes("SELECT runtime_image AS image") &&
        sql.includes("FROM project_rootfs_states") &&
        sql.includes("state_role='current'")
      ) {
        expect(params).toEqual([SOURCE_PROJECT_ID]);
        return { rows: [] };
      }
      if (isRootfsScanSelectionQuery(sql)) {
        return rootfsScanAllowedRows({ sql, params });
      }
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        expect(params).toEqual([HOST_ID]);
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              last_seen: new Date(),
              deleted: null,
              region: "us-west1",
              bay_id: "bay-0",
              tier: 0,
              metadata: {
                owner: ACCOUNT_ID,
                collaborators: [],
                machine: { cloud: "gcp" },
              },
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO projects ")) {
        insertedProjectId = params[0];
        if (params[5] === CATALOG_ROOTFS_IMAGE_ID) {
          expect(params[4]).toBe(CATALOG_ROOTFS_IMAGE);
        }
        expect(params[7]).toBe(HOST_ID);
        expect(params[8]).toBe("wnam");
        expect(params[9]).toBe("bay-0");
        return { rowCount: 1 };
      }
      if (sql === "DELETE FROM projects WHERE project_id=$1") {
        return { rowCount: 1 };
      }
      if (sql === "SELECT set_config($1, $2, true)") {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO project_rootfs_states")) {
        expect(params[0]).toBe(insertedProjectId);
        if (params[2] === CATALOG_ROOTFS_IMAGE_ID) {
          expect(params[1]).toBe(CATALOG_ROOTFS_IMAGE);
        } else {
          expect(params[1]).toBe(SOURCE_PROJECT_ID);
        }
        return { rowCount: 1 };
      }
      if (
        sql.includes("FROM project_rootfs_states") &&
        sql.includes(
          "ORDER BY CASE state_role WHEN 'current' THEN 0 ELSE 1 END",
        )
      ) {
        expect(params).toEqual([insertedProjectId]);
        return {
          rows: [
            {
              project_id: insertedProjectId,
              state_role: "current",
              runtime_image: "cocalc.local/rootfs/base",
              release_id: null,
              image_id: "official-cocalc-base",
              set_by_account_id: null,
              created: new Date(),
              updated: new Date(),
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));
  });

  it("creates on the selected host's bay when the account bay has no hosts", async () => {
    selectActiveHostMock.mockResolvedValue({ id: HOST_ID, bay_id: "bay-7" });
    resolveHostBayMock.mockResolvedValue({ bay_id: "bay-7", epoch: 1 });
    const { createProjectWithBootstrap } = await import("./create");
    const result = await createProjectWithBootstrap({
      account_id: ACCOUNT_ID,
      title: "Remote onboarding",
      start: false,
    });

    expect(selectActiveHostMock).toHaveBeenCalledWith(
      expect.objectContaining({ account_id: ACCOUNT_ID, bay_id: "bay-0" }),
    );
    expect(remoteCreateMock).toHaveBeenCalledTimes(1);
    expect(remoteCreateMock).toHaveBeenCalledWith({
      source_bay_id: "bay-0",
      operation_id: expect.any(String),
      options: expect.objectContaining({
        project_id: result.project_id,
        host_id: HOST_ID,
        account_id: ACCOUNT_ID,
        title: "Remote onboarding",
      }),
    });
    expect(result.project?.owning_bay_id).toBe("bay-7");
    expect(poolConnectMock).not.toHaveBeenCalled();
    expect(initializeProjectRootfsStatesMock).not.toHaveBeenCalled();
    expect(hostControlCreateProjectMock).not.toHaveBeenCalled();
    expect(appendProjectOutboxEventForProjectMock).not.toHaveBeenCalled();
  });

  describe("without a named image", () => {
    const CATALOG_DEFAULT = {
      image: CATALOG_ROOTFS_IMAGE,
      image_id: CATALOG_ROOTFS_IMAGE_ID,
    };
    const insertedImage = () => {
      const params = queryMock.mock.calls.find(([sql]) =>
        sql.startsWith("INSERT INTO projects "),
      )[1];
      return { image: params[4], image_id: params[5] };
    };

    it("uses the default for projects without internet access everywhere", async () => {
      getDefaultRootfsWithoutNetworkMock.mockResolvedValue(CATALOG_DEFAULT);
      const createProject = (await import("./create")).default;
      const project_id = await createProject({ account_id: ACCOUNT_ID });
      expect(getDefaultRootfsWithoutNetworkMock).toHaveBeenCalledWith({
        users: { [ACCOUNT_ID]: { group: "owner" } },
        course: null,
      });
      expect(insertedImage()).toEqual(CATALOG_DEFAULT);
      expect(selectActiveHostMock).toHaveBeenCalledWith(
        expect.objectContaining({ rootfs_image: CATALOG_ROOTFS_IMAGE }),
      );
      expect(initializeProjectRootfsStatesMock).toHaveBeenCalledWith(
        expect.objectContaining({ project_id, ...CATALOG_DEFAULT }),
      );
      expect(hostControlCreateProjectMock).toHaveBeenCalledWith(
        expect.objectContaining({ image: CATALOG_ROOTFS_IMAGE }),
      );
    });

    it("lets the bay of the host choose, and sends only a named image", async () => {
      getDefaultRootfsWithoutNetworkMock.mockResolvedValue(CATALOG_DEFAULT);
      resolveHostBayMock.mockResolvedValue({ bay_id: "bay-7", epoch: 1 });
      const createProject = (await import("./create")).default;
      await createProject({ account_id: ACCOUNT_ID });
      const filledIn = remoteCreateMock.mock.calls[0][0].options;
      expect(filledIn.rootfs_image).toBeUndefined();
      expect(filledIn.rootfs_image_id).toBeUndefined();

      await createProject({
        account_id: ACCOUNT_ID,
        rootfs_image: CATALOG_ROOTFS_IMAGE,
        rootfs_image_id: CATALOG_ROOTFS_IMAGE_ID,
      });
      expect(remoteCreateMock.mock.calls[1][0].options).toMatchObject({
        rootfs_image: CATALOG_ROOTFS_IMAGE,
        rootfs_image_id: CATALOG_ROOTFS_IMAGE_ID,
      });
    });

    it("uses this bay's default for a project from another bay", async () => {
      getDefaultRootfsWithoutNetworkMock.mockResolvedValue(CATALOG_DEFAULT);
      const { createProjectOnOwningBay } = await import("./create");
      await createProjectOnOwningBay(creationRequest());
      expect(getDefaultRootfsWithoutNetworkMock).toHaveBeenCalledTimes(1);
      expect(insertedImage()).toEqual(CATALOG_DEFAULT);
    });

    it("goes on without the default if the account may not select it", async () => {
      const refused = {
        image: CATALOG_ROOTFS_IMAGE,
        image_id: "not-in-this-catalog",
      };
      getDefaultRootfsWithoutNetworkMock.mockResolvedValue(refused);
      const createProject = (await import("./create")).default;
      await createProject({ account_id: ACCOUNT_ID });
      // the row, the image state and what the host gets: neither name nor id
      expect(insertedImage()).toEqual({ image: "", image_id: null });
      expect(initializeProjectRootfsStatesMock).toHaveBeenCalledTimes(1);
      const state = initializeProjectRootfsStatesMock.mock.calls[0][0];
      expect(state.image || null).toBeNull();
      expect(state.image_id ?? null).toBeNull();
      expect(hostControlCreateProjectMock).toHaveBeenCalledTimes(1);
      expect(
        JSON.stringify(hostControlCreateProjectMock.mock.calls[0]),
      ).not.toMatch(new RegExp(`${refused.image}|${refused.image_id}`));

      queryMock.mockClear();
      await expect(
        createProject({
          account_id: ACCOUNT_ID,
          rootfs_image: refused.image,
          rootfs_image_id: refused.image_id,
        }),
      ).rejects.toThrow();
      expect(
        queryMock.mock.calls.some(([sql]) =>
          sql.startsWith("INSERT INTO projects "),
        ),
      ).toBe(false);
    });

    it("stays without one if there is no such default", async () => {
      const createProject = (await import("./create")).default;
      await createProject({ account_id: ACCOUNT_ID });
      expect(insertedImage().image_id).toBeNull();
      expect(insertedImage().image || null).toBeNull();
    });

    it("doesn't ask for a named image, an image id or a clone", async () => {
      getDefaultRootfsWithoutNetworkMock.mockRejectedValue(new Error("asked"));
      const createProject = (await import("./create")).default;
      for (const opts of [
        { rootfs_image: CATALOG_ROOTFS_IMAGE },
        { rootfs_image_id: CATALOG_ROOTFS_IMAGE_ID },
        { src_project_id: SOURCE_PROJECT_ID },
      ]) {
        await createProject({ account_id: ACCOUNT_ID, ...opts }).catch(
          (err) => {
            expect(`${err}`).not.toContain("asked");
          },
        );
      }
      expect(getDefaultRootfsWithoutNetworkMock).not.toHaveBeenCalled();
    });

    it("copies a project without an image as one without an image", async () => {
      getDefaultRootfsWithoutNetworkMock.mockResolvedValue(CATALOG_DEFAULT);
      const query = queryMock.getMockImplementation()!;
      queryMock.mockImplementation(async (sql: string, params: any[]) => {
        const result = await query(sql, params);
        if (sql.startsWith("SELECT host_id, region, rootfs_image")) {
          const row = { ...result.rows[0], owning_bay_id: "bay-0" };
          return {
            rows: [{ ...row, rootfs_image: null, rootfs_image_id: null }],
          };
        }
        return result;
      });
      const createProject = (await import("./create")).default;
      await createProject({
        account_id: ACCOUNT_ID,
        src_project_id: SOURCE_PROJECT_ID,
      });
      expect(insertedImage().image_id).toBeNull();
      expect(insertedImage().image || null).toBeNull();
      expect(getDefaultRootfsWithoutNetworkMock).not.toHaveBeenCalled();
    });

    it("doesn't ask in the workspace runtime, which has no images", async () => {
      mockWorkspaceProjectRuntime = true;
      const createProject = (await import("./create")).default;
      await createProject({ account_id: ACCOUNT_ID }).catch(() => undefined);
      expect(getDefaultRootfsWithoutNetworkMock).not.toHaveBeenCalled();
    });
  });

  it("does not create a local row when remote creation fails", async () => {
    resolveHostBayMock.mockResolvedValue({ bay_id: "bay-7", epoch: 1 });
    remoteCreateMock.mockRejectedValue(
      new Error("remote creation unavailable"),
    );
    const createProject = (await import("./create")).default;
    await expect(
      createProject({ account_id: ACCOUNT_ID, start: false }),
    ).rejects.toThrow("remote creation unavailable");
    expect(remoteCreateMock).toHaveBeenCalledTimes(1);
    expect(poolConnectMock).not.toHaveBeenCalled();
  });

  it("rejects forwarded creation if the selected host belongs to another bay", async () => {
    resolveHostBayMock.mockResolvedValue({ bay_id: "bay-7", epoch: 1 });
    const { createProjectOnOwningBay } = await import("./create");
    await expect(createProjectOnOwningBay(creationRequest())).rejects.toThrow(
      "rehome the project first",
    );
    expect(remoteCreateMock).not.toHaveBeenCalled();
    expect(poolConnectMock).not.toHaveBeenCalled();
  });

  it("creates a forwarded project locally on the host's owning bay", async () => {
    const { createProjectOnOwningBay } = await import("./create");
    const result = await createProjectOnOwningBay(creationRequest());
    expect(result.project_id).toBe(SOURCE_PROJECT_ID);
    const insert = queryMock.mock.calls.find(([sql]) =>
      sql.startsWith("INSERT INTO projects "),
    );
    expect(insert[1][7]).toBe(HOST_ID);
    expect(insert[1][9]).toBe("bay-0");
    expect(remoteCreateMock).not.toHaveBeenCalled();
    const { assertClusterAccountTrustedForProductAccess } =
      await import("@cocalc/server/inter-bay/accounts");
    expect(assertClusterAccountTrustedForProductAccess).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      action: "create projects",
    });
    expect(appendProjectOutboxEventForProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: SOURCE_PROJECT_ID,
        default_bay_id: "bay-0",
      }),
    );
  });

  it("stores disabled automatic schedules in the creating insert", async () => {
    const { createProjectOnOwningBay } = await import("./create");
    const request = creationRequest();
    await createProjectOnOwningBay({
      ...request,
      options: {
        ...request.options,
        disable_auto_snapshots: true,
        disable_auto_backups: true,
      },
    });
    const insert = queryMock.mock.calls.find(([sql]) =>
      sql.startsWith("INSERT INTO projects "),
    );
    expect(insert[0]).toContain("snapshots, backups");
    expect(JSON.parse(insert[1][11])).toEqual({
      frequent: 4,
      daily: 7,
      weekly: 4,
      monthly: 2,
      disabled: true,
    });
    expect(JSON.parse(insert[1][12])).toEqual({
      frequent: 0,
      daily: 1,
      weekly: 3,
      monthly: 4,
      disabled: true,
    });
  });

  it("leaves the automatic schedules unset (defaults) unless asked", async () => {
    const { createProjectOnOwningBay } = await import("./create");
    await createProjectOnOwningBay(creationRequest());
    const insert = queryMock.mock.calls.find(([sql]) =>
      sql.startsWith("INSERT INTO projects "),
    );
    expect(insert[1][11]).toBeNull();
    expect(insert[1][12]).toBeNull();
  });

  it("forwards the schedule options with a creation on another bay", async () => {
    selectActiveHostMock.mockResolvedValue({ id: HOST_ID, bay_id: "bay-7" });
    resolveHostBayMock.mockResolvedValue({ bay_id: "bay-7", epoch: 1 });
    const { createProjectWithBootstrap } = await import("./create");
    await createProjectWithBootstrap({
      account_id: ACCOUNT_ID,
      title: "Staging",
      start: false,
      disable_auto_snapshots: true,
      disable_auto_backups: true,
    });
    expect(remoteCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          disable_auto_snapshots: true,
          disable_auto_backups: true,
        }),
      }),
    );
  });

  it("refuses a malformed schedule option before placement", async () => {
    const { createProjectWithBootstrap } = await import("./create");
    await expect(
      createProjectWithBootstrap({
        account_id: ACCOUNT_ID,
        title: "Bad",
        disable_auto_backups: "yes" as any,
      }),
    ).rejects.toThrow("disable_auto_backups must be a boolean");
    expect(selectActiveHostMock).not.toHaveBeenCalled();
    expect(poolConnectMock).not.toHaveBeenCalled();
  });

  it("fails before insertion when there is no eligible host", async () => {
    selectActiveHostMock.mockResolvedValue(undefined);
    const createProject = (await import("./create")).default;
    await expect(
      createProject({ account_id: ACCOUNT_ID, start: false }),
    ).rejects.toThrow("no running project-host available");
    expect(poolConnectMock).not.toHaveBeenCalled();
    expect(remoteCreateMock).not.toHaveBeenCalled();
  });

  it("reconciles a caller deadline while the committed destination is still registering its host", async () => {
    const { createProjectOnOwningBay, getProjectCreationStatus } =
      await import("./create");
    const { createWithReconciliation } = await import("./create-request");
    let release!: () => void;
    let entered!: () => void;
    const registering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    hostControlCreateProjectMock.mockImplementation(async () => {
      entered();
      await held;
    });
    const request = creationRequest();
    let destinationWork!: ReturnType<typeof createProjectOnOwningBay>;
    const create = jest.fn(async () => {
      destinationWork = createProjectOnOwningBay(request);
      await registering;
      // The destination outlives the source RPC deadline.
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error("408: timeout waiting for create reply");
    });
    const status = jest.fn(getProjectCreationStatus);
    try {
      const recovered = await createWithReconciliation(request, {
        create,
        createStatus: status,
      });
      expect(recovered.project_id).toBe(SOURCE_PROJECT_ID);
      // An exact retry also returns immediately, even with the host call held.
      const replay = await createProjectOnOwningBay(request);
      expect(replay.project_id).toBe(SOURCE_PROJECT_ID);
      expect(
        queryMock.mock.calls.filter(([sql]) =>
          sql.startsWith("INSERT INTO projects "),
        ),
      ).toHaveLength(1);
      expect(appendProjectOutboxEventForProjectMock).toHaveBeenCalledTimes(1);
      expect(hostControlCreateProjectMock).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(status).toHaveBeenCalledWith(request);
    } finally {
      release();
      await destinationWork;
    }
  });

  it("recovers a lost final reply without redoing initialization", async () => {
    const { createProjectOnOwningBay, getProjectCreationStatus } =
      await import("./create");
    const { createWithReconciliation } = await import("./create-request");
    const request = creationRequest();
    const result = await createWithReconciliation(request, {
      create: async (r) => {
        await createProjectOnOwningBay(r);
        throw new Error("reply lost");
      },
      createStatus: getProjectCreationStatus,
    });
    expect(result.project_id).toBe(SOURCE_PROJECT_ID);
    expect(hostControlCreateProjectMock).toHaveBeenCalledTimes(1);
    expect(initializeProjectRootfsStatesMock).toHaveBeenCalledTimes(1);
  });

  it.each(["operation_id", "account_id", "host_id", "title"])(
    "rejects an altered %s on a committed retry",
    async (field) => {
      const { createProjectOnOwningBay } = await import("./create");
      const request = creationRequest();
      await createProjectOnOwningBay(request);
      const other = "a105a927-5b1d-4e63-a4d6-f0fb8a9bf252";
      const changed =
        field === "operation_id"
          ? { ...request, operation_id: other }
          : { ...request, options: { ...request.options, [field]: other } };
      await expect(createProjectOnOwningBay(changed)).rejects.toThrow(
        field === "operation_id" ? "invalid inter-bay" : "conflicts",
      );
      expect(hostControlCreateProjectMock).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves the committed receipt when post-commit initialization fails", async () => {
    initializeProjectRootfsStatesMock.mockRejectedValue(
      new Error("initialization unavailable"),
    );
    const { createProjectOnOwningBay, getProjectCreationStatus } =
      await import("./create");
    const request = creationRequest();
    await expect(createProjectOnOwningBay(request)).resolves.toMatchObject({
      project_id: SOURCE_PROJECT_ID,
    });
    await expect(getProjectCreationStatus(request)).resolves.toMatchObject({
      project_id: SOURCE_PROJECT_ID,
    });
    expect(
      queryMock.mock.calls.some(([sql]) =>
        sql.startsWith("DELETE FROM projects"),
      ),
    ).toBe(false);
  });

  it("does not delete an acknowledged project when all host registration attempts fail", async () => {
    const delay = jest
      .spyOn(require("awaiting"), "delay")
      .mockResolvedValue(undefined);
    hostControlCreateProjectMock.mockRejectedValue(
      new Error("host unavailable"),
    );
    try {
      const { createProjectOnOwningBay, getProjectCreationStatus } =
        await import("./create");
      const request = creationRequest();
      await expect(createProjectOnOwningBay(request)).resolves.toMatchObject({
        project_id: SOURCE_PROJECT_ID,
      });
      await expect(getProjectCreationStatus(request)).resolves.toMatchObject({
        project_id: SOURCE_PROJECT_ID,
      });
      expect(hostControlCreateProjectMock).toHaveBeenCalledTimes(4);
      expect(
        queryMock.mock.calls.some(([sql]) =>
          sql.startsWith("DELETE FROM projects"),
        ),
      ).toBe(false);
    } finally {
      delay.mockRestore();
    }
  });

  it("does not forward creation when the remote host denies placement", async () => {
    resolveHostBayMock.mockResolvedValue({ bay_id: "bay-7", epoch: 1 });
    hostConnectionGetMock.mockResolvedValue({
      host_id: HOST_ID,
      bay_id: "bay-7",
      status: "running",
      online: true,
      can_place: false,
    });
    const createProject = (await import("./create")).default;
    await expect(
      createProject({ account_id: ACCOUNT_ID, host_id: HOST_ID }),
    ).rejects.toThrow("not allowed to place a project on that host");
    expect(remoteCreateMock).not.toHaveBeenCalled();
    expect(poolConnectMock).not.toHaveBeenCalled();
  });

  it.each(["draining", "stopped_billing_blocked"])(
    "refuses explicit placement on a host whose billing enforcement is %s",
    async (state) => {
      const defaultQuery = queryMock;
      queryMock = jest.fn(async (sql: string, params: any[]) => {
        const result = await defaultQuery(sql, params);
        if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
          return {
            rows: result.rows.map((row) => ({
              ...row,
              metadata: {
                ...row.metadata,
                billing: { enforcement: { state } },
              },
            })),
          };
        }
        return result;
      });
      const createProject = (await import("./create")).default;
      // A drain moves only the projects it found when it started, so a
      // project placed here now would be left on a host about to stop.
      await expect(
        createProject({
          account_id: ACCOUNT_ID,
          host_id: HOST_ID,
          start: false,
        }),
      ).rejects.toThrow(`billing enforcement is ${state}`);
      expect(
        queryMock.mock.calls.some(([sql]) =>
          `${sql}`.startsWith("INSERT INTO projects "),
        ),
      ).toBe(false);
    },
  );

  it("refuses the insert when a drain starts after the placement check", async () => {
    const defaultQuery = queryMock;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      const result = await defaultQuery(sql, params);
      if (sql.includes("FOR SHARE")) {
        return {
          rows: result.rows.map((row) => ({
            ...row,
            metadata: {
              ...row.metadata,
              billing: { enforcement: { state: "draining" } },
            },
          })),
        };
      }
      return result;
    });
    const createProject = (await import("./create")).default;
    await expect(
      createProject({ account_id: ACCOUNT_ID, host_id: HOST_ID, start: false }),
    ).rejects.toThrow("billing enforcement is draining");
    const calls = queryMock.mock.calls.map(([sql]) => `${sql}`);
    const lockAt = calls.findIndex((sql) => sql.includes("FOR SHARE"));
    expect(lockAt).toBeGreaterThan(calls.indexOf("BEGIN"));
    expect(calls).toContain("ROLLBACK");
    expect(calls.some((sql) => sql.startsWith("INSERT INTO projects "))).toBe(
      false,
    );
  });

  it("refuses a non-admin create that pairs an arbitrary OCI image with a borrowed catalog id", async () => {
    const createProject = (await import("./create")).default;

    await expect(
      createProject({
        title: "Forged catalog id",
        description: "desc",
        account_id: ACCOUNT_ID,
        host_id: HOST_ID,
        rootfs_image: "docker.io/attacker/anything:latest",
        rootfs_image_id: CATALOG_ROOTFS_IMAGE_ID,
        start: false,
      }),
    ).rejects.toThrow(
      "arbitrary remote OCI root filesystem images are disabled for non-admin accounts",
    );
    expect(initializeProjectRootfsStatesMock).not.toHaveBeenCalled();
    expect(hostControlCreateProjectMock).not.toHaveBeenCalled();
  });

  it("resolves a managed rootfs image id to the runtime image during project creation", async () => {
    const createProject = (await import("./create")).default;

    const project_id = await createProject({
      title: "Catalog image test",
      description: "desc",
      account_id: ACCOUNT_ID,
      host_id: HOST_ID,
      rootfs_image_id: CATALOG_ROOTFS_IMAGE_ID,
      start: false,
    });

    expect(project_id).toBe(insertedProjectId);
    expect(initializeProjectRootfsStatesMock).toHaveBeenCalledWith({
      project_id,
      image: CATALOG_ROOTFS_IMAGE,
      image_id: CATALOG_ROOTFS_IMAGE_ID,
      set_by_account_id: ACCOUNT_ID,
    });
    expect(hostControlCreateProjectMock).toHaveBeenCalledWith({
      project_id,
      title: "Catalog image test",
      users: { [ACCOUNT_ID]: { group: "owner" } },
      image: CATALOG_ROOTFS_IMAGE,
      start: false,
      runtime_lifecycle_revision: 0,
    });
  });

  it("atomically initializes course metadata and manager access", async () => {
    const createProject = (await import("./create")).default;

    const project_id = await createProject({
      title: "Course student project",
      description: "desc",
      account_id: ACCOUNT_ID,
      host_id: HOST_ID,
      course: {
        type: "student",
        project_id: COURSE_PROJECT_ID,
        path: "/home/user/classes/math.course",
        datastore: false,
        account_id: "f54f208f-cf5e-4191-b425-f3352c58de06",
      },
    });

    expect(project_id).toBe(insertedProjectId);
    expect(assertProjectCollaboratorAccessAllowRemoteMock).toHaveBeenCalledWith(
      {
        account_id: ACCOUNT_ID,
        project_id: COURSE_PROJECT_ID,
      },
    );
    const insertCall = queryMock.mock.calls.find(([sql]) =>
      sql.startsWith("INSERT INTO projects "),
    );
    expect(insertCall).toBeDefined();
    expect(JSON.parse(insertCall[1][3])).toEqual({
      [ACCOUNT_ID]: { group: "owner" },
      [COURSE_MANAGER_ACCOUNT_ID]: { group: "collaborator" },
    });
    // the membership audit records the managers as added by the creator
    const auditCall = queryMock.mock.calls.find(
      ([sql]) => sql === "SELECT set_config($1, $2, true)",
    );
    expect(JSON.parse(auditCall[1][1])).toEqual({
      actor_account_id: ACCOUNT_ID,
      via: "project-create",
      invite_creator_account_id: null,
    });
    expect(queryMock.mock.calls.indexOf(auditCall)).toBeLessThan(
      queryMock.mock.calls.indexOf(insertCall),
    );
    expect(insertCall[1][10]).toEqual({
      type: "student",
      project_id: COURSE_PROJECT_ID,
      path: "classes/math.course",
      datastore: false,
      account_id: "f54f208f-cf5e-4191-b425-f3352c58de06",
    });
    expect(hostControlCreateProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id,
        users: {
          [ACCOUNT_ID]: { group: "owner" },
          [COURSE_MANAGER_ACCOUNT_ID]: { group: "collaborator" },
        },
      }),
    );
  });

  it("rejects course initialization when the caller cannot manage the course", async () => {
    assertProjectCollaboratorAccessAllowRemoteMock = jest.fn(async () => {
      throw new Error("project collaborator access required");
    });
    const createProject = (await import("./create")).default;

    await expect(
      createProject({
        title: "Unauthorized course project",
        description: "desc",
        account_id: ACCOUNT_ID,
        host_id: HOST_ID,
        course: {
          type: "student",
          project_id: COURSE_PROJECT_ID,
          path: "math.course",
          datastore: false,
        },
      }),
    ).rejects.toThrow("project collaborator access required");
    expect(
      queryMock.mock.calls.some(([sql]) =>
        sql.startsWith("INSERT INTO projects "),
      ),
    ).toBe(false);
  });

  it("uses the routed project file server client for src_project_id clones", async () => {
    const createProject = (await import("./create")).default;
    const project_id = await createProject({
      title: "Clone test",
      description: "desc",
      account_id: ACCOUNT_ID,
      src_project_id: SOURCE_PROJECT_ID,
      rootfs_image: "cocalc.local/rootfs/base",
      start: false,
    });

    expect(typeof project_id).toBe("string");
    expect(assertLocalProjectCollaboratorMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: SOURCE_PROJECT_ID,
    });
    expect(getProjectFileServerClientMock).toHaveBeenCalledWith({
      project_id: SOURCE_PROJECT_ID,
    });
    expect(cloneMock).toHaveBeenCalledWith({
      project_id,
      src_project_id: SOURCE_PROJECT_ID,
    });
    expect(copyProjectSecretsMock).toHaveBeenCalledWith({
      source_project_id: SOURCE_PROJECT_ID,
      target_project_id: project_id,
      account_id: ACCOUNT_ID,
      exclude_names: ["SSH_PRIVATE_KEY"],
    });
    expect(hostControlCreateProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id,
        start: false,
      }),
    );
  });

  it("uses the official Star RootFS as the server-side default in the Star profile", async () => {
    process.env.COCALC_SETUP_PROFILE = "star";
    let insertedRootfsImage: string | null = null;
    let insertedRootfsImageId: string | null = null;
    const defaultQuery = queryMock;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return await defaultQuery(sql, params);
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (
        sql.includes(
          "SELECT project_id FROM deleted_projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "SELECT project_id FROM projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes("SELECT COUNT(*)::BIGINT AS count") &&
        sql.includes("COALESCE(users -> $1::text ->> 'group', '') = 'owner'")
      ) {
        return { rows: [{ count: "0" }] };
      }
      if (
        sql.includes("SELECT runtime_image") &&
        sql.includes("FROM rootfs_images") &&
        sql.includes("WHERE image_id=$1")
      ) {
        expect(params).toEqual([STAR_ROOTFS_IMAGE_ID]);
        return { rows: [{ runtime_image: STAR_ROOTFS_IMAGE }] };
      }
      if (isRootfsScanSelectionQuery(sql)) {
        return rootfsScanAllowedRows({
          image_id: STAR_ROOTFS_IMAGE_ID,
          sql,
          params,
        });
      }
      if (sql.startsWith("INSERT INTO projects ")) {
        insertedProjectId = params[0];
        insertedRootfsImage = params[4];
        insertedRootfsImageId = params[5];
        return { rowCount: 1 };
      }
      if (sql.includes("INSERT INTO project_rootfs_states")) {
        expect(params[0]).toBe(insertedProjectId);
        expect(params[2]).toBe(STAR_ROOTFS_IMAGE);
        expect(params[4]).toBe(STAR_ROOTFS_IMAGE_ID);
        return { rowCount: 1 };
      }
      // the membership audit context (projects/create.ts)
      if (sql === "SELECT set_config($1, $2, true)") return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });

    const createProject = (await import("./create")).default;
    const project_id = await createProject({
      title: "Star default RootFS test",
      description: "desc",
      account_id: ACCOUNT_ID,
      start: false,
    });

    expect(typeof project_id).toBe("string");
    expect(insertedRootfsImage).toBe(STAR_ROOTFS_IMAGE);
    expect(insertedRootfsImageId).toBe(STAR_ROOTFS_IMAGE_ID);
    expect(initializeProjectRootfsStatesMock).toHaveBeenCalledWith({
      project_id,
      image: STAR_ROOTFS_IMAGE,
      image_id: STAR_ROOTFS_IMAGE_ID,
      set_by_account_id: ACCOUNT_ID,
    });
    expect(selectActiveHostMock).toHaveBeenCalledWith(
      expect.objectContaining({ account_id: ACCOUNT_ID }),
    );
  });

  it("keeps new workspace-runtime projects hostless", async () => {
    mockWorkspaceProjectRuntime = true;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (
        sql.includes(
          "SELECT project_id FROM deleted_projects WHERE project_id=$1 LIMIT 1",
        ) ||
        sql.includes(
          "SELECT project_id FROM projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes("SELECT COUNT(*)::BIGINT AS count") &&
        sql.includes("COALESCE(users -> $1::text ->> 'group', '') = 'owner'")
      ) {
        return { rows: [{ count: "0" }] };
      }
      if (isRootfsScanSelectionQuery(sql)) {
        return rootfsScanAllowedRows({ sql, params });
      }
      if (sql.startsWith("INSERT INTO projects ")) {
        insertedProjectId = params[0];
        expect(params[7]).toBeNull();
        return { rowCount: 1 };
      }
      if (sql.includes("INSERT INTO project_rootfs_states")) {
        return { rowCount: 1 };
      }
      // the membership audit context (projects/create.ts)
      if (sql === "SELECT set_config($1, $2, true)") return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });

    const createProject = (await import("./create")).default;
    const project_id = await createProject({
      title: "Workspace runtime project",
      description: "",
      account_id: ACCOUNT_ID,
      start: false,
    });

    expect(project_id).toBe(insertedProjectId);
    expect(ensurePlacementMock).not.toHaveBeenCalled();
    expect(hostControlCreateProjectMock).not.toHaveBeenCalled();
  });

  it.each([
    ["RootFS", { rootfs_image: "cocalc.local/rootfs/base" }, "rootfs"],
    ["host", { host_id: HOST_ID }, "host placement"],
  ])(
    "rejects an explicit %s selection in workspace runtime",
    async (_label, explicit, expected) => {
      mockWorkspaceProjectRuntime = true;
      const createProject = (await import("./create")).default;

      await expect(
        createProject({
          title: "Unsupported workspace option",
          description: "",
          account_id: ACCOUNT_ID,
          start: false,
          ...explicit,
        }),
      ).rejects.toThrow(
        `${expected} is unsupported by the trusted workspace runtime (workspace)`,
      );
      expect(queryMock).not.toHaveBeenCalled();
    },
  );

  it("validates the cloned current RootFS state before copying files", async () => {
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (
        sql.includes(
          "SELECT project_id FROM deleted_projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "SELECT project_id FROM projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes("SELECT COUNT(*)::BIGINT AS count") &&
        sql.includes("COALESCE(users -> $1::text ->> 'group', '') = 'owner'")
      ) {
        return { rows: [{ count: "0" }] };
      }
      if (
        sql.includes(
          "SELECT host_id, region, rootfs_image, rootfs_image_id, owning_bay_id, backup_repo_id FROM projects WHERE project_id=$1",
        )
      ) {
        return {
          rows: [
            {
              host_id: HOST_ID,
              region: "wnam",
              rootfs_image: "buildpack-deps:noble-scm",
              rootfs_image_id: "official-cocalc-base",
              owning_bay_id: "bay-3",
              backup_repo_id: null,
            },
          ],
        };
      }
      if (
        sql.includes("SELECT runtime_image AS image") &&
        sql.includes("FROM project_rootfs_states") &&
        sql.includes("state_role='current'")
      ) {
        return {
          rows: [
            {
              image: "docker.io/library/ubuntu:latest",
              image_id: null,
            },
          ],
        };
      }
      if (isRootfsScanSelectionQuery(sql)) {
        return { rows: [] };
      }
      if (sql.includes("COALESCE(official, false) OR COALESCE(prepull")) {
        return { rows: [] };
      }
      // the membership audit context (projects/create.ts)
      if (sql === "SELECT set_config($1, $2, true)") return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {
        usage_limits: {
          rootfs_oci_images: false,
        },
      },
    }));
    const createProject = (await import("./create")).default;

    await expect(
      createProject({
        title: "Clone test",
        description: "desc",
        account_id: ACCOUNT_ID,
        src_project_id: SOURCE_PROJECT_ID,
        rootfs_image: "cocalc.local/rootfs/base",
        rootfs_image_id: "official-cocalc-base",
        start: false,
      }),
    ).rejects.toThrow(
      "arbitrary remote OCI root filesystem images are disabled",
    );

    expect(getProjectFileServerClientMock).not.toHaveBeenCalled();
    expect(cloneMock).not.toHaveBeenCalled();
    expect(hostControlCreateProjectMock).not.toHaveBeenCalled();
  });

  it("fails clone creation when project secrets cannot be copied", async () => {
    copyProjectSecretsMock = jest.fn(async () => {
      throw new Error("secret copy failed");
    });
    const createProject = (await import("./create")).default;

    await expect(
      createProject({
        title: "Clone test",
        description: "desc",
        account_id: ACCOUNT_ID,
        src_project_id: SOURCE_PROJECT_ID,
        rootfs_image: "cocalc.local/rootfs/base",
        start: false,
      }),
    ).rejects.toThrow("failed to copy project secrets for clone");

    expect(queryMock).toHaveBeenCalledWith(
      "DELETE FROM projects WHERE project_id=$1",
      [insertedProjectId],
    );
    expect(hostControlCreateProjectMock).not.toHaveBeenCalled();
  });

  it("blocks project creation when the owner already reached max_projects", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (
        sql.includes("SELECT") &&
        sql.includes("p.project_id") &&
        sql.includes("FROM candidates c JOIN projects AS p USING (project_id)")
      ) {
        return {
          rows: [
            {
              project_id: "project-1",
              host_id: null,
              provisioned: false,
              owner_account_id: ACCOUNT_ID,
              usage_account_id: null,
              course: null,
            },
            {
              project_id: "project-2",
              host_id: null,
              provisioned: false,
              owner_account_id: ACCOUNT_ID,
              usage_account_id: null,
              course: null,
            },
          ],
        };
      }
      if (
        sql.includes(
          "SELECT project_id FROM deleted_projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "SELECT project_id FROM projects WHERE project_id=$1 LIMIT 1",
        )
      ) {
        return { rows: [] };
      }
      // the membership audit context (projects/create.ts)
      if (sql === "SELECT set_config($1, $2, true)") return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    });
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: { usage_limits: { max_projects: 2 } },
    }));
    const createProject = (await import("./create")).default;
    await expect(
      createProject({
        title: "Blocked",
        description: "",
        account_id: ACCOUNT_ID,
        start: false,
      }),
    ).rejects.toThrow("project limit reached (2/2)");
  });

  it("blocks clone creation when the owner already reached the hard total storage cap", async () => {
    getMembershipUsageStatusForAccountMock = jest.fn(async () => ({
      total_storage_bytes: 100,
    }));
    peekCachedMembershipUsageStatusForAccountMock = jest.fn(() => ({
      total_storage_bytes: 100,
    }));
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: { usage_limits: { total_storage_hard_bytes: 100 } },
    }));
    const createProject = (await import("./create")).default;
    await expect(
      createProject({
        title: "Blocked clone",
        description: "",
        account_id: ACCOUNT_ID,
        src_project_id: SOURCE_PROJECT_ID,
        start: false,
      }),
    ).rejects.toThrow("total account storage hard cap reached");
  });

  it("blocks project creation when the owner already reached the soft total storage cap", async () => {
    getMembershipUsageStatusForAccountMock = jest.fn(async () => ({
      total_storage_bytes: 100,
    }));
    peekCachedMembershipUsageStatusForAccountMock = jest.fn(() => ({
      total_storage_bytes: 100,
    }));
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: { usage_limits: { total_storage_soft_bytes: 100 } },
    }));
    const createProject = (await import("./create")).default;
    await expect(
      createProject({
        title: "Blocked project",
        description: "",
        account_id: ACCOUNT_ID,
        start: false,
      }),
    ).rejects.toThrow("total account storage soft cap reached");
  });

  it("rejects clone creation when the source project belongs to another bay", async () => {
    assertLocalProjectCollaboratorMock = jest.fn(async () => {
      throw new Error("project belongs to another bay");
    });
    const createProject = (await import("./create")).default;
    await expect(
      createProject({
        title: "Clone test",
        description: "desc",
        account_id: ACCOUNT_ID,
        src_project_id: SOURCE_PROJECT_ID,
        rootfs_image: "cocalc.local/rootfs/base",
        start: false,
      }),
    ).rejects.toThrow("project belongs to another bay");
    expect(getProjectFileServerClientMock).not.toHaveBeenCalled();
    expect(cloneMock).not.toHaveBeenCalled();
    expect(hostCreateProjectMock).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "creates a project on a remote host (stale local tombstone: %s)",
    async (tombstone) => {
      queryMock = jest.fn(async (sql: string, params: any[]) => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
          return { rows: [], rowCount: null };
        }
        if (
          sql.includes(
            "SELECT project_id FROM deleted_projects WHERE project_id=$1 LIMIT 1",
          )
        ) {
          return { rows: [] };
        }
        if (
          sql.includes(
            "SELECT project_id FROM projects WHERE project_id=$1 LIMIT 1",
          )
        ) {
          return { rows: [] };
        }
        if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
          expect(params).toEqual([HOST_ID]);
          return {
            rows: tombstone
              ? [
                  {
                    id: HOST_ID,
                    bay_id: "bay-7",
                    status: "running",
                    last_seen: new Date(0),
                    metadata: {},
                  },
                ]
              : [],
          };
        }
        if (sql.startsWith("INSERT INTO projects ")) {
          insertedProjectId = params[0];
          expect(params[7]).toBe(HOST_ID);
          expect(params[8]).toBe("wnam");
          expect(params[9]).toBe("bay-0");
          return { rowCount: 1 };
        }
        if (isRootfsScanSelectionQuery(sql)) {
          return rootfsScanAllowedRows({
            image_id: "official-cocalc-base",
            sql,
            params,
          });
        }
        if (
          sql.includes("SELECT release_id") &&
          sql.includes("FROM rootfs_images")
        ) {
          expect(params).toEqual(["cocalc.local/rootfs/base"]);
          return { rows: [{ release_id: "release-base" }] };
        }
        if (
          sql.includes("SELECT release_id") &&
          sql.includes("FROM rootfs_releases")
        ) {
          expect(params).toEqual(["cocalc.local/rootfs/base"]);
          return { rows: [] };
        }
        if (sql.includes("INSERT INTO project_rootfs_states")) {
          return { rowCount: 1 };
        }
        if (
          sql.includes("FROM project_rootfs_states") &&
          sql.includes(
            "ORDER BY CASE state_role WHEN 'current' THEN 0 ELSE 1 END",
          )
        ) {
          return {
            rows: [
              {
                project_id: insertedProjectId,
                state_role: "current",
                runtime_image: "cocalc.local/rootfs/base",
                release_id: null,
                image_id: null,
                set_by_account_id: null,
                created: new Date(),
                updated: new Date(),
              },
            ],
          };
        }
        // the membership audit context (projects/create.ts)
        if (sql === "SELECT set_config($1, $2, true)") return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      });
      poolConnectMock = jest.fn(async () => ({
        query: queryMock,
        release: releaseMock,
      }));
      resolveHostBayMock = jest.fn(async () => ({
        bay_id: "bay-7",
        epoch: 1,
      }));
      hostConnectionGetMock = jest.fn(async ({ account_id, host_id }) => {
        expect(account_id).toBe(ACCOUNT_ID);
        expect(host_id).toBe(HOST_ID);
        return {
          host_id: HOST_ID,
          bay_id: "bay-7",
          region: "us-west1",
          can_place: true,
          status: "running",
          online: true,
        };
      });

      const createProject = (await import("./create")).default;
      const project_id = await createProject({
        title: "Remote host placement",
        description: "",
        account_id: ACCOUNT_ID,
        host_id: HOST_ID,
        rootfs_image: "cocalc.local/rootfs/base",
        start: false,
      });

      expect(typeof project_id).toBe("string");
      expect(resolveHostBayMock).toHaveBeenCalledWith(HOST_ID);
      expect(hostConnectionGetMock).toHaveBeenCalledTimes(1);
      expect(remoteCreateMock).toHaveBeenCalledWith({
        source_bay_id: "bay-0",
        operation_id: expect.any(String),
        options: {
          account_id: ACCOUNT_ID,
          host_id: HOST_ID,
          rootfs_image: "cocalc.local/rootfs/base",
          project_id,
          start: false,
          title: "Remote host placement",
          description: "",
        },
      });
      expect(hostControlCreateProjectMock).not.toHaveBeenCalled();
      expect(poolConnectMock).not.toHaveBeenCalled();
    },
  );
});
