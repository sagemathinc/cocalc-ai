/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export {};

import { DEFAULT_PROJECT_IMAGE } from "@cocalc/util/db-schema/defaults";

let queryMock: jest.Mock;
let createHostControlClientMock: jest.Mock;
let getExplicitHostRoutedClientMock: jest.Mock;
let notifyProjectHostUpdateMock: jest.Mock;
let sshKeysMock: jest.Mock;
let maybeAutoGrowHostDiskForReservationFailureMock: jest.Mock;
let appendProjectOutboxEventForProjectMock: jest.Mock;
let publishProjectAccountFeedEventsBestEffortMock: jest.Mock;
let poolConnectMock: jest.Mock;
let releaseMock: jest.Mock;
let resolveHostBayMock: jest.Mock;
let getCurrentProjectRootfsBindingMock: jest.Mock;
let assertCanRestoreProvisionedProjectStorageMock: jest.Mock;
let cancelStaleProjectStartLrosMock: jest.Mock;
let resolveMembershipForAccountMock: jest.Mock;
let countsTowardManagedCpuBudgetForHostMock: jest.Mock;
let isAdminMock: jest.Mock;
let interBayHostListMock: jest.Mock;
let interBayHostControlCreateProjectMock: jest.Mock;
let interBayHostControlStartProjectMock: jest.Mock;
let getLroMock: jest.Mock;
let getProjectSecretsRuntimeCacheMock: jest.Mock;

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
  getLogger: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    query: (...args: any[]) => queryMock(...args),
    connect: (...args: any[]) => poolConnectMock(...args),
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

jest.mock("@cocalc/conat/project-host/api", () => ({
  __esModule: true,
  createHostControlClient: (...args: any[]) =>
    createHostControlClientMock(...args),
}));

jest.mock("@cocalc/server/conat/route-client", () => ({
  __esModule: true,
  getExplicitHostRoutedClient: (...args: any[]) =>
    getExplicitHostRoutedClientMock(...args),
  getExplicitHostControlClient: (...args: any[]) =>
    getExplicitHostRoutedClientMock(...args),
}));

jest.mock("../conat/route-project", () => ({
  __esModule: true,
  notifyProjectHostUpdate: (...args: any[]) =>
    notifyProjectHostUpdateMock(...args),
}));

jest.mock("../projects/get-ssh-keys", () => ({
  __esModule: true,
  default: (...args: any[]) => sshKeysMock(...args),
}));

jest.mock("./auto-grow", () => ({
  __esModule: true,
  maybeAutoGrowHostDiskForReservationFailure: (...args: any[]) =>
    maybeAutoGrowHostDiskForReservationFailureMock(...args),
}));

jest.mock("@cocalc/server/inter-bay/directory", () => ({
  __esModule: true,
  resolveHostBayAcrossCluster: (...args: any[]) => resolveHostBayMock(...args),
}));

jest.mock("@cocalc/server/cluster-config", () => ({
  __esModule: true,
  getConfiguredClusterBayIdsForStaticEnumerationOnly: jest.fn(() => [
    "bay-0",
    "bay-9",
  ]),
}));

jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  __esModule: true,
  getInterBayBridge: jest.fn(() => ({
    hostConnection: jest.fn(() => ({
      list: (...args: any[]) => interBayHostListMock(...args),
    })),
    hostControl: jest.fn(() => ({
      createProject: (...args: any[]) =>
        interBayHostControlCreateProjectMock(...args),
      startProject: (...args: any[]) =>
        interBayHostControlStartProjectMock(...args),
      startProjectIdempotent: (...args: any[]) =>
        interBayHostControlStartProjectMock(...args),
    })),
  })),
}));

jest.mock("@cocalc/server/projects/rootfs-state", () => ({
  __esModule: true,
  getCurrentProjectRootfsBinding: (...args: any[]) =>
    getCurrentProjectRootfsBindingMock(...args),
}));

jest.mock("@cocalc/server/projects/project-secrets", () => ({
  __esModule: true,
  getProjectSecretsRuntimeCache: (...args: any[]) =>
    getProjectSecretsRuntimeCacheMock(...args),
}));

jest.mock("./run-quota", () => ({
  __esModule: true,
  applyHostRuntimePolicyToRunQuota: jest.fn(
    async (run_quota: unknown) => run_quota ?? {},
  ),
}));

jest.mock("@cocalc/server/membership/project-limits", () => ({
  __esModule: true,
  assertCanRestoreProvisionedProjectStorage: (...args: any[]) =>
    assertCanRestoreProvisionedProjectStorageMock(...args),
}));

jest.mock("@cocalc/server/projects/start-lro-cleanup", () => ({
  __esModule: true,
  cancelStaleProjectStartLros: (...args: any[]) =>
    cancelStaleProjectStartLrosMock(...args),
}));

jest.mock("@cocalc/server/lro/lro-db", () => ({
  __esModule: true,
  getLro: (...args: any[]) => getLroMock(...args),
}));

jest.mock("@cocalc/server/membership/resolve", () => ({
  __esModule: true,
  resolveMembershipForAccount: (...args: any[]) =>
    resolveMembershipForAccountMock(...args),
}));

jest.mock("@cocalc/server/membership/managed-cpu-scope", () => ({
  __esModule: true,
  countsTowardManagedCpuBudgetForHost: (...args: any[]) =>
    countsTowardManagedCpuBudgetForHostMock(...args),
}));

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: (...args: any[]) => isAdminMock(...args),
}));

describe("startProjectOnHost placement", () => {
  beforeEach(() => {
    jest.resetModules();
    notifyProjectHostUpdateMock = jest.fn(async () => undefined);
    getExplicitHostRoutedClientMock = jest.fn(async () => ({
      client: "router",
    }));
    sshKeysMock = jest.fn(async () => ({
      key: { value: "ssh-ed25519 AAAATEST user@test" },
    }));
    maybeAutoGrowHostDiskForReservationFailureMock = jest.fn(async () => ({
      grown: false,
      reason: "auto-grow disabled",
    }));
    appendProjectOutboxEventForProjectMock = jest.fn(async () => "event-id");
    publishProjectAccountFeedEventsBestEffortMock = jest.fn(
      async () => undefined,
    );
    getCurrentProjectRootfsBindingMock = jest.fn(async () => undefined);
    assertCanRestoreProvisionedProjectStorageMock = jest.fn(
      async () => undefined,
    );
    cancelStaleProjectStartLrosMock = jest.fn(async () => 0);
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: { features: { project_host_tier: 0 } },
    }));
    countsTowardManagedCpuBudgetForHostMock = jest.fn(async () => true);
    isAdminMock = jest.fn(async () => false);
    interBayHostControlCreateProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    interBayHostControlStartProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    getLroMock = jest.fn(async () => undefined);
    getProjectSecretsRuntimeCacheMock = jest.fn(async () => ({
      generation: 0,
      secrets: {},
    }));
    releaseMock = jest.fn();
    resolveHostBayMock = jest.fn(async (host_id: string) => ({
      bay_id: host_id === "host-2" ? "bay-7" : "bay-0",
      epoch: 0,
    }));
    interBayHostListMock = jest.fn(async () => []);
  });

  it("binds users and the lifecycle revision in one project snapshot", async () => {
    const projectQueries: string[] = [];
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes("FROM projects") &&
        sql.includes("WHERE project_id=$1")
      ) {
        projectQueries.push(sql);
        return {
          rows: [
            {
              title: "Atomic snapshot",
              users: { viewer: { group: "read_only" } },
              image: "cocalc.local/rootfs/atomic",
              host_id: "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: {},
              run_quota_revision: "3",
              runtime_lifecycle_revision: "9",
              env: {},
              autostart_enabled: true,
            },
          ],
        };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { loadProject } = await import("./control");
    await expect(loadProject("proj-1")).resolves.toMatchObject({
      users: { viewer: { group: "read_only" } },
      runtime_lifecycle_revision: 9,
    });

    expect(projectQueries).toHaveLength(1);
    expect(projectQueries[0]).toContain("users");
    expect(projectQueries[0]).toContain("runtime_lifecycle_revision");
  });

  it("only uses shared pool hosts for automatic placement without an account", async () => {
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        expect(params).toEqual(["bay-0"]);
        expect(sql).toContain(
          "metadata #>> '{runtime_synthetic_probe,quarantined}' IS DISTINCT FROM 'true'",
        );
        expect(sql).toContain(
          "metadata #>> '{public_route_probe,quarantined}' IS DISTINCT FROM 'true'",
        );
        return {
          rows: [
            {
              id: "private-host",
              bay_id: "bay-0",
              name: "Private Host",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: null,
              metadata: { owner: "owner-account", machine: {} },
              delegated_access_role: null,
            },
            {
              id: "pool-host",
              bay_id: "bay-0",
              name: "Pool Host",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
              delegated_access_role: null,
            },
          ],
        };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { selectActiveHost } = await import("./control");
    await expect(selectActiveHost({ bay_id: "bay-0" })).resolves.toMatchObject({
      id: "pool-host",
    });
    expect(resolveMembershipForAccountMock).not.toHaveBeenCalled();
  });

  it("filters automatic placement by account host access and membership tier", async () => {
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: { features: { project_host_tier: 0 } },
    }));
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        expect(params).toEqual(["bay-0", "account-1"]);
        return {
          rows: [
            {
              id: "high-tier-host",
              bay_id: "bay-0",
              name: "High Tier Host",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 2,
              metadata: { machine: {} },
              delegated_access_role: null,
            },
            {
              id: "owned-private-host",
              bay_id: "bay-0",
              name: "Owned Private Host",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: null,
              metadata: { owner: "account-1", machine: {} },
              delegated_access_role: null,
            },
          ],
        };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { selectActiveHost } = await import("./control");
    await expect(
      selectActiveHost({ bay_id: "bay-0", account_id: "account-1" }),
    ).resolves.toMatchObject({
      id: "owned-private-host",
      tier: undefined,
    });
  });

  it("falls back to remote shared pool hosts for automatic placement", async () => {
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: { features: { project_host_tier: 0 } },
    }));
    interBayHostListMock = jest.fn(async ({ catalog }) =>
      catalog
        ? [
            {
              id: "remote-pool-host",
              bay_id: "bay-9",
              name: "Remote Pool Host",
              owner: "host-owner",
              region: "us-west1",
              size: "standard",
              gpu: false,
              status: "running",
              tier: 0,
              scope: "pool",
              access_role: "pool",
              can_place: true,
              pressure: { zone: "normal" },
            },
          ]
        : [],
    );
    let placementQuery = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        placementQuery += 1;
        if (placementQuery === 1) {
          expect(params).toEqual(["bay-1", "account-1"]);
          expect(sql).toContain("COALESCE(bay_id");
          return {
            rows: [
              {
                id: "same-bay-other-region",
                bay_id: "bay-1",
                name: "Same Bay Other Region",
                region: "europe-west1",
                public_url: null,
                internal_url: null,
                ssh_server: null,
                tier: 0,
                metadata: { machine: {} },
                delegated_access_role: null,
              },
            ],
          };
        }
        expect(params).toEqual(["account-1"]);
        expect(sql).not.toContain("COALESCE(bay_id");
        expect(sql).toContain("tier IS NOT NULL");
        return { rows: [] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { selectActiveHost } = await import("./control");
    await expect(
      selectActiveHost({
        bay_id: "bay-1",
        account_id: "account-1",
        project_region: "wnam",
      }),
    ).resolves.toMatchObject({
      id: "remote-pool-host",
      bay_id: "bay-9",
      tier: 0,
    });
    expect(placementQuery).toBe(2);
    expect(interBayHostListMock).toHaveBeenCalledWith({
      account_id: "account-1",
      catalog: true,
    });
  });

  it("falls back to the nearest available project region only when requested", async () => {
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: { features: { project_host_tier: 0 } },
    }));
    interBayHostListMock = jest.fn(async () => []);
    let placementQuery = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        placementQuery += 1;
        if (placementQuery === 1) {
          expect(params).toEqual(["bay-1", "account-1"]);
          return {
            rows: [
              {
                id: "same-bay-far-region",
                bay_id: "bay-1",
                name: "Same Bay Far Region",
                region: "europe-west1",
                public_url: null,
                internal_url: null,
                ssh_server: null,
                tier: 0,
                metadata: { machine: {} },
                delegated_access_role: null,
              },
            ],
          };
        }
        expect(params).toEqual(["account-1"]);
        expect(sql).not.toContain("COALESCE(bay_id");
        expect(sql).toContain("tier IS NOT NULL");
        return {
          rows: [
            {
              id: "shared-pool-near-region",
              bay_id: "bay-9",
              name: "Shared Pool Near Region",
              region: "us-east1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
              delegated_access_role: null,
            },
          ],
        };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { selectActiveHost } = await import("./control");
    await expect(
      selectActiveHost({
        bay_id: "bay-1",
        account_id: "account-1",
        project_region: "wnam",
      }),
    ).resolves.toBeUndefined();
    expect(placementQuery).toBe(2);

    placementQuery = 0;
    await expect(
      selectActiveHost({
        bay_id: "bay-1",
        account_id: "account-1",
        project_region: "wnam",
        allow_region_fallback: true,
      }),
    ).resolves.toMatchObject({
      id: "shared-pool-near-region",
      bay_id: "bay-9",
      tier: 0,
    });
    expect(placementQuery).toBe(2);
  });

  it("registers a new host placement without doing the long runtime start in createProject", async () => {
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
      phase_timings_ms: { runner_start: 1234 },
    }));
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
      startProject: startProjectMock,
    }));

    let loadProjectCalls = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "OCI test",
              users: { owner: { group: "owner" } },
              users_revision: 7,
              image: "sagemathinc/sagemath-x86_64:10.7",
              host_id: loadProjectCalls === 1 ? null : "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        expect(params).toEqual(["bay-0"]);
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        expect(params).toEqual(["host-1", "proj-1", "bay-0"]);
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: "repo-1", provisioned: true }] };
      }
      if (sql.includes("FROM project_copies")) {
        return { rows: [{ exists: false }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1", { lro_op_id: "op-1" });

    expect(createProjectMock).toHaveBeenCalledWith({
      project_id: "proj-1",
      title: "OCI test",
      users: { owner: { group: "owner" } },
      users_revision: 7,
      image: "sagemathinc/sagemath-x86_64:10.7",
      start: false,
      ensure_volume: false,
      authorized_keys: "ssh-ed25519 AAAATEST user@test",
      run_quota: {},
      run_quota_revision: 0,
      runtime_lifecycle_revision: 0,
    });
    expect(startProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "proj-1",
        authorized_keys: "ssh-ed25519 AAAATEST user@test",
        run_quota: {},
        run_quota_revision: 0,
        runtime_lifecycle_revision: 0,
        image: "sagemathinc/sagemath-x86_64:10.7",
        restore: "none",
        apply_pending_copies: false,
        lro_op_id: "op-1",
      }),
    );
    expect(startProjectMock.mock.calls[0][0].start_metadata).toMatchObject({
      title: "OCI test",
      users: { owner: { group: "owner" } },
      image: "sagemathinc/sagemath-x86_64:10.7",
      run_quota_revision: 0,
    });
    expect(
      assertCanRestoreProvisionedProjectStorageMock,
    ).not.toHaveBeenCalled();
    expect(notifyProjectHostUpdateMock).toHaveBeenCalledWith({
      project_id: "proj-1",
      host_id: "host-1",
    });
  });

  it("does not re-register a project that already has an assigned host", async () => {
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
    }));

    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        expect(params).toEqual(["proj-1"]);
        return {
          rows: [
            {
              title: "Already placed",
              users: { owner: { group: "owner" } },
              image: "cocalc.local/rootfs/course",
              host_id: "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT id, bay_id, name, region, public_url, internal_url, ssh_server, tier, metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        expect(params).toEqual(["host-1"]);
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        expect(params).toEqual(["host-1"]);
        return { rows: [{ metadata: { machine: {} } }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { ensurePlacement } = await import("./control");
    await expect(ensurePlacement("proj-1", "account-1")).resolves.toEqual({
      host_id: "host-1",
    });

    expect(createProjectMock).not.toHaveBeenCalled();
  });

  it("rejects an existing assignment to a host outside the project's bay", async () => {
    poolConnectMock = jest.fn();
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("AS runtime_lifecycle_revision")) {
        return {
          rows: [
            {
              title: "Mismatched ownership",
              users: {},
              image: "",
              host_id: "host-2",
              owning_bay_id: "bay-0",
              region: "wnam",
            },
          ],
        };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { ensurePlacement } = await import("./control");
    await expect(ensurePlacement("proj-1", "account-1")).rejects.toThrow(
      "host placement requires project rehome",
    );
    expect(poolConnectMock).not.toHaveBeenCalled();
  });

  it("requires rehome before placing an existing project on a remote shared-pool host", async () => {
    let loadProjectCalls = 0;
    let placementQuery = 0;
    interBayHostListMock = jest.fn(async () => [
      {
        id: "host-2",
        bay_id: "bay-9",
        name: "Remote Pool Host",
        region: "wnam",
        public_url: null,
        internal_url: null,
        ssh_server: null,
        tier: 0,
        can_place: true,
        metadata: { machine: {} },
      },
    ]);
    queryMock = jest.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "Remote placement",
              users: { owner: { group: "owner" } },
              image: "cocalc.local/rootfs/release",
              host_id: loadProjectCalls === 1 ? null : "host-2",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        placementQuery += 1;
        return { rows: [] };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: null, provisioned: true }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await expect(
      startProjectOnHost("proj-1", {
        account_id: "account-1",
        lro_op_id: "op-1",
      }),
    ).rejects.toThrow("requires project rehome");

    expect(placementQuery).toBe(2);
    expect(interBayHostControlCreateProjectMock).not.toHaveBeenCalled();
    expect(interBayHostControlStartProjectMock).not.toHaveBeenCalled();
  });

  it("forwards managed egress overrides when starting on a host", async () => {
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    const getProjectStatusMock = jest.fn();
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
      startProject: jest.fn(),
      startProjectIdempotent: startProjectMock,
      getProjectStatus: getProjectStatusMock,
    }));

    let loadProjectCalls = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "OCI test",
              users: { owner: { group: "owner" } },
              users_revision: 7,
              image: "sagemathinc/sagemath-x86_64:10.7",
              host_id: loadProjectCalls === 1 ? null : "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        expect(params).toEqual(["bay-0"]);
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        expect(params).toEqual(["host-1", "proj-1", "bay-0"]);
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: null, provisioned: true }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1", {
      managed_egress_override: "admin-host-drain",
    });

    expect(startProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "proj-1",
        managed_egress_override: "admin-host-drain",
      }),
    );
    expect(getProjectStatusMock).not.toHaveBeenCalled();
  });

  // A start that restores a project's backup records it provisioned itself:
  // the host's own report can arrive while the project is still archived,
  // and is then ignored (host-status.ts).
  async function startWithStorage(
    storage: {
      backup_repo_id: string | null;
      provisioned: boolean | null;
    },
    {
      state = "running",
      retry = false,
      live,
    }: {
      // what the host answers: a state name or a {state, time}
      state?: any;
      // the start is retried after growing the host's disk
      retry?: boolean;
      // a host without idempotent start, whose live status is this
      live?: string;
    } = {},
  ): Promise<string[]> {
    const provisionedUpdates: string[] = [];
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    const startProjectMock = jest.fn(async () => {
      if (live != null) {
        throw new Error("startProjectIdempotent: unknown method");
      }
      if (retry) throw new Error("not enough disk space reserved");
      return { project_id: "proj-1", state };
    });
    const retryStartMock = jest.fn(async () => ({
      project_id: "proj-1",
      state,
    }));
    if (retry) {
      maybeAutoGrowHostDiskForReservationFailureMock = jest.fn(async () => ({
        grown: true,
        next_disk_gb: 200,
      }));
    }
    const getProjectStatusMock = jest.fn(async () => ({ state: live }));
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
      startProject: retryStartMock,
      startProjectIdempotent: startProjectMock,
      getProjectStatus: getProjectStatusMock,
    }));

    let loadProjectCalls = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "OCI test",
              users: { owner: { group: "owner" } },
              users_revision: 7,
              image: "sagemathinc/sagemath-x86_64:10.7",
              host_id: loadProjectCalls === 1 ? null : "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        expect(params).toEqual(["bay-0"]);
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        expect(params).toEqual(["host-1", "proj-1", "bay-0"]);
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [storage] };
      }
      if (sql.includes("SET provisioned=TRUE")) {
        provisionedUpdates.push(params[0]);
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1");
    expect(startProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        restore:
          storage.backup_repo_id && storage.provisioned !== true
            ? "recover"
            : "none",
      }),
    );
    return provisionedUpdates;
  }

  it("records a project provisioned when its start restored its backup", async () => {
    // e.g., an archived project, restored by its start
    expect(
      await startWithStorage({ backup_repo_id: "repo-1", provisioned: false }),
    ).toEqual(["proj-1"]);
  });

  it("records it whether the host answers a state name or a {state, time}, on a retry too", async () => {
    const restoring = { backup_repo_id: "repo-1", provisioned: false };
    const running = { state: "running", time: "2026-12-07T00:00:00Z" };
    expect(await startWithStorage(restoring, { state: running })).toEqual([
      "proj-1",
    ]);
    expect(
      await startWithStorage(restoring, { state: running, retry: true }),
    ).toEqual(["proj-1"]);
    expect(await startWithStorage(restoring, { retry: true })).toEqual([
      "proj-1",
    ]);
  });

  it("records it when a host without idempotent start already runs the project", async () => {
    const restoring = { backup_repo_id: "repo-1", provisioned: false };
    expect(await startWithStorage(restoring, { live: "running" })).toEqual([
      "proj-1",
    ]);
    // still starting: not recorded yet
    expect(await startWithStorage(restoring, { live: "starting" })).toEqual([]);
  });

  it("doesn't record it for a start that isn't running", async () => {
    const restoring = { backup_repo_id: "repo-1", provisioned: false };
    expect(await startWithStorage(restoring, { state: "starting" })).toEqual(
      [],
    );
    expect(
      await startWithStorage(restoring, {
        state: { state: "opened", time: "2026-12-07T00:00:00Z" },
        retry: true,
      }),
    ).toEqual([]);
  });

  it("leaves provisioned to the host when its start restored nothing", async () => {
    expect(
      await startWithStorage({ backup_repo_id: "repo-1", provisioned: true }),
    ).toEqual([]);
    expect(
      await startWithStorage({ backup_repo_id: null, provisioned: null }),
    ).toEqual([]);
  });

  it("refuses to start a project while its host is in a maintenance window", async () => {
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    const getProjectStatusMock = jest.fn();
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
      startProject: jest.fn(),
      startProjectIdempotent: startProjectMock,
      getProjectStatus: getProjectStatusMock,
    }));

    let loadProjectCalls = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "OCI test",
              users: { owner: { group: "owner" } },
              users_revision: 7,
              image: "sagemathinc/sagemath-x86_64:10.7",
              host_id: loadProjectCalls === 1 ? null : "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        expect(params).toEqual(["bay-0"]);
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        expect(params).toEqual(["host-1", "proj-1", "bay-0"]);
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: null, provisioned: true }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: "in_progress" }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await expect(
      startProjectOnHost("proj-1", {
        managed_egress_override: "admin-host-drain",
      }),
    ).rejects.toMatchObject({ code: "host_maintenance_in_progress" });
    expect(startProjectMock).not.toHaveBeenCalled();
  });

  it("retries start once after a successful guarded auto-grow", async () => {
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    const startProjectMock = jest
      .fn()
      .mockRejectedValueOnce(
        new Error("host storage reservation denied for OCI image pull"),
      )
      .mockResolvedValueOnce({
        project_id: "proj-1",
        state: "running",
        phase_timings_ms: { runner_start: 4321 },
      });
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
      startProject: startProjectMock,
    }));
    maybeAutoGrowHostDiskForReservationFailureMock = jest.fn(async () => ({
      grown: true,
      next_disk_gb: 250,
    }));

    let loadProjectCalls = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "OCI test",
              users: { owner: { group: "owner" } },
              users_revision: 7,
              image: "sagemathinc/sagemath-x86_64:10.7",
              host_id: loadProjectCalls === 1 ? null : "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        expect(params).toEqual(["bay-0"]);
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        expect(params).toEqual(["host-1", "proj-1", "bay-0"]);
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: null, provisioned: true }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1", { lro_op_id: "op-1" });

    expect(startProjectMock).toHaveBeenCalledTimes(2);
    expect(maybeAutoGrowHostDiskForReservationFailureMock).toHaveBeenCalledWith(
      {
        host_id: "host-1",
        err: expect.any(Error),
      },
    );
  });

  it("rejects placement onto a host from another bay before writing", async () => {
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        expect(params).toEqual(["host-2", "proj-1", "bay-0"]);
        expect(sql).toContain("projects.host_id IS DISTINCT FROM $1");
        expect(sql).toContain("provisioned_checked_at = CASE");
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { savePlacement } = await import("./control");
    await expect(
      savePlacement("proj-1", { host_id: "host-2" }),
    ).rejects.toThrow("requires project rehome");
    expect(poolConnectMock).not.toHaveBeenCalled();
    expect(notifyProjectHostUpdateMock).not.toHaveBeenCalled();
  });

  it("skips restart when the assigned host still reports the project running", async () => {
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    const getProjectStatusMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    const startProjectIdempotentMock = jest.fn(async () => {
      throw new Error(
        "request -- no subscribers matching 'host.start-project-idempotent'",
      );
    });
    createHostControlClientMock = jest.fn(() => ({
      createProject: jest.fn(async () => ({ project_id: "proj-1" })),
      startProject: startProjectMock,
      startProjectIdempotent: startProjectIdempotentMock,
      getProjectStatus: getProjectStatusMock,
    }));

    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        expect(params).toEqual(["proj-1"]);
        return {
          rows: [
            {
              title: "Existing project",
              users: { owner: { group: "owner" } },
              image: "sagemathinc/sagemath-x86_64:10.7",
              host_id: "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (sql === "SELECT host_id FROM projects WHERE project_id=$1") {
        expect(params).toEqual(["proj-1"]);
        return { rows: [{ host_id: "host-1" }] };
      }
      if (
        sql ===
        "SELECT id, bay_id, name, region, public_url, internal_url, ssh_server, tier, metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        expect(params).toEqual(["host-1"]);
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        expect(params).toEqual(["host-1"]);
        return { rows: [{ metadata: { machine: {} } }] };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        expect(params).toEqual(["proj-1"]);
        return { rows: [{ backup_repo_id: null, provisioned: true }] };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        expect(params[0]).toBe("proj-1");
        expect(params[1]).toMatchObject({ state: "running" });
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1");

    expect(getProjectStatusMock).toHaveBeenCalledWith({
      project_id: "proj-1",
    });
    expect(startProjectIdempotentMock).toHaveBeenCalledTimes(1);
    expect(startProjectMock).not.toHaveBeenCalled();
  });

  it("falls back to the current rootfs binding when projects.rootfs_image is blank", async () => {
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
      startProject: startProjectMock,
    }));
    getCurrentProjectRootfsBindingMock = jest.fn(async () => ({
      image: "ghcr.io/example/current-rootfs:2026-04-12",
    }));

    let loadProjectCalls = 0;
    queryMock = jest.fn(async (sql: string, _params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "OCI test",
              users: { owner: { group: "owner" } },
              image: "",
              host_id: loadProjectCalls === 1 ? null : "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: null, provisioned: true }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1");

    expect(getCurrentProjectRootfsBindingMock).toHaveBeenCalledWith({
      project_id: "proj-1",
    });
    expect(startProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        image: "ghcr.io/example/current-rootfs:2026-04-12",
      }),
    );
  });

  it("falls back to the default project image when no rootfs metadata exists", async () => {
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
      startProject: startProjectMock,
    }));
    getCurrentProjectRootfsBindingMock = jest.fn(async () => undefined);

    let loadProjectCalls = 0;
    queryMock = jest.fn(async (sql: string, _params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "OCI test",
              users: { owner: { group: "owner" } },
              image: "",
              host_id: loadProjectCalls === 1 ? null : "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: null, provisioned: true }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1");

    expect(startProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        image: DEFAULT_PROJECT_IMAGE,
      }),
    );
  });

  it("checks restore storage headroom before recovering an unprovisioned project", async () => {
    const createProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    createHostControlClientMock = jest.fn(() => ({
      createProject: createProjectMock,
      startProject: startProjectMock,
    }));

    let loadProjectCalls = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        loadProjectCalls += 1;
        return {
          rows: [
            {
              title: "Archived test",
              users: { owner: { group: "owner" } },
              image: "sagemathinc/sagemath-x86_64:10.7",
              host_id: loadProjectCalls === 1 ? null : "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_hosts") &&
        sql.includes("WHERE status='running'")
      ) {
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects AS projects")) {
        expect(params).toEqual(["host-1", "proj-1", "bay-0"]);
        return {
          rows: [{ owning_bay_id: "bay-0" }],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: "repo-1", provisioned: false }] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      if (sql.includes("SET provisioned=TRUE")) {
        // a start that restored records it provisioned itself
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1");

    expect(assertCanRestoreProvisionedProjectStorageMock).toHaveBeenCalledWith({
      project_id: "proj-1",
    });
    expect(startProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        restore: "recover",
      }),
    );
  });

  it("passes an explicit restore backup id to host start", async () => {
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
      phase_timings_ms: { runner_start: 1234 },
    }));
    createHostControlClientMock = jest.fn(() => ({
      createProject: jest.fn(async () => ({ project_id: "proj-1" })),
      startProject: startProjectMock,
      getProjectStatus: jest.fn(async () => ({ state: "stopped" })),
    }));

    queryMock = jest.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "stopped", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        return {
          rows: [
            {
              title: "Restore test",
              users: { owner: { group: "owner" } },
              image: DEFAULT_PROJECT_IMAGE,
              host_id: "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (
        sql ===
        "SELECT id, bay_id, name, region, public_url, internal_url, ssh_server, tier, metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: "repo-1", provisioned: true }] };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects SET last_started")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      if (sql.includes("SET provisioned=TRUE")) {
        // a start that restored records it provisioned itself
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1", {
      restore_backup_id: "backup-explicit",
    });

    expect(startProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        restore: "auto",
        restore_backup_id: "backup-explicit",
      }),
    );
  });

  it("does not skip restart when an explicit restore backup id is requested", async () => {
    const startProjectMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
      phase_timings_ms: { runner_start: 1234 },
    }));
    const getProjectStatusMock = jest.fn(async () => ({
      project_id: "proj-1",
      state: "running",
    }));
    createHostControlClientMock = jest.fn(() => ({
      createProject: jest.fn(async () => ({ project_id: "proj-1" })),
      startProject: startProjectMock,
      getProjectStatus: getProjectStatusMock,
    }));

    queryMock = jest.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [
            {
              state: {
                state: "running",
                time: new Date().toISOString(),
              },
            },
          ],
        };
      }
      if (sql.includes("FROM long_running_operations")) {
        return { rows: [{ exists: false }] };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        return {
          rows: [
            {
              title: "Restore retry test",
              users: { owner: { group: "owner" } },
              image: DEFAULT_PROJECT_IMAGE,
              host_id: "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (
        sql ===
        "SELECT id, bay_id, name, region, public_url, internal_url, ssh_server, tier, metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: "repo-1", provisioned: true }] };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects SET last_started")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      if (sql.includes("SET provisioned=TRUE")) {
        // a start that restored records it provisioned itself
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    await startProjectOnHost("proj-1", {
      restore_backup_id: "backup-explicit",
    });

    expect(getProjectStatusMock).toHaveBeenCalledWith({
      project_id: "proj-1",
    });
    expect(startProjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        restore: "auto",
        restore_backup_id: "backup-explicit",
      }),
    );
  });

  it("replaces an in-memory start when its lro was canceled", async () => {
    let resolveSecondStart: ((value: any) => void) | undefined;
    const firstStart = new Promise(() => undefined);
    const secondStart = new Promise((resolve) => {
      resolveSecondStart = resolve;
    });
    const startProjectMock = jest
      .fn()
      .mockReturnValueOnce(firstStart)
      .mockReturnValueOnce(secondStart);
    createHostControlClientMock = jest.fn(() => ({
      createProject: jest.fn(async () => ({ project_id: "proj-1" })),
      startProject: startProjectMock,
      getProjectStatus: jest.fn(async () => ({ state: "stopped" })),
    }));
    getLroMock = jest.fn(async () => ({
      op_id: "old-op",
      status: "canceled",
    }));

    queryMock = jest.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: null };
      }
      if (sql === "SELECT state FROM projects WHERE project_id=$1") {
        return {
          rows: [{ state: { state: "opened", time: "2026-03-29T00:00:00Z" } }],
        };
      }
      if (
        sql.includes(
          "COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision",
        )
      ) {
        return {
          rows: [
            {
              title: "Retry test",
              users: { owner: { group: "owner" } },
              image: DEFAULT_PROJECT_IMAGE,
              host_id: "host-1",
              region: "wnam",
              owning_bay_id: "bay-0",
              run_quota: null,
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [{ metadata: { machine: {} } }],
        };
      }
      if (
        sql ===
        "SELECT id, bay_id, name, region, public_url, internal_url, ssh_server, tier, metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL"
      ) {
        return {
          rows: [
            {
              id: "host-1",
              bay_id: "bay-0",
              name: "Host 1",
              region: "us-west1",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: 0,
              metadata: { machine: {} },
            },
          ],
        };
      }
      if (
        sql ===
        "SELECT backup_repo_id, provisioned FROM projects WHERE project_id=$1"
      ) {
        return { rows: [{ backup_repo_id: null, provisioned: true }] };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE projects SET last_started")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    poolConnectMock = jest.fn(async () => ({
      query: queryMock,
      release: releaseMock,
    }));

    const { startProjectOnHost } = await import("./control");
    void startProjectOnHost("proj-1", { lro_op_id: "old-op" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(startProjectMock).toHaveBeenCalledTimes(1);

    const retry = startProjectOnHost("proj-1", { lro_op_id: "new-op" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(getLroMock).toHaveBeenCalledWith("old-op");
    expect(startProjectMock).toHaveBeenCalledTimes(2);

    resolveSecondStart?.({
      project_id: "proj-1",
      state: "running",
      phase_timings_ms: { runner_start: 1234 },
    });
    await retry;
  });

  it("advances the durable runtime fence before sending stop", async () => {
    const stopProject = jest.fn(async () => ({
      project_id: "proj-1",
      state: "opened",
    }));
    createHostControlClientMock = jest.fn(() => ({ stopProject }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [] };
      }
      if (sql.includes("SET runtime_lifecycle_revision")) {
        return { rows: [{ runtime_lifecycle_revision: "7" }] };
      }
      if (sql.includes("LEFT JOIN project_hosts")) {
        return {
          rows: [
            {
              host_id: "host-1",
              project_owning_bay_id: "bay-0",
              host_bay_id: "bay-0",
              ssh_server: null,
              metadata: {},
            },
          ],
        };
      }
      if (sql.includes("SET state=$2::jsonb")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("maintenance->>'state'")) {
        return { rows: [{ state: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { stopProjectOnHost } = await import("./control");
    await stopProjectOnHost("proj-1");

    expect(stopProject).toHaveBeenCalledWith({
      project_id: "proj-1",
      runtime_lifecycle_revision: 7,
      caller_timeout_ms: 30_000,
    });

    // A restart asks the host to resume the agent turns the stop cuts off.
    await stopProjectOnHost("proj-1", {
      runtime_lifecycle_revision: 8,
      resume_agent_turns: true,
    });
    expect(stopProject).toHaveBeenLastCalledWith({
      project_id: "proj-1",
      caller_timeout_ms: 30_000,
      runtime_lifecycle_revision: 8,
      resume_agent_turns: true,
    });
  });
});
