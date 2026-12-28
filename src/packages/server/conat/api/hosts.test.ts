export {};

import { EventEmitter } from "node:events";
import os from "node:os";

let spawnMock: jest.Mock;
let queryMock: jest.Mock;
let recordAgentTurnUsageForAccountMock: jest.Mock = jest.fn(async () => 0);
let isAdminMock: jest.Mock;
let getClusterAccountsByIdsDirectMock: jest.Mock;
let isBannedMock: jest.Mock;
let ensureAccountSecurityStateReadyMock: jest.Mock;
let isAccountBannedCachedMock: jest.Mock;
let moveProjectToHostMock: jest.Mock;
let resolveMembershipForAccountMock: jest.Mock;
let loadProjectHostMetricsHistoryMock: jest.Mock;
let syncProjectUsersOnHostMock: jest.Mock;
let issueProjectHostAuthTokenJwtMock: jest.Mock;
let assertAccountProjectHostTokenProjectAccessMock: jest.Mock;
let assertProjectHostAgentTokenAccessMock: jest.Mock;
let hasAccountProjectHostTokenHostAccessMock: jest.Mock;
let publicDirectorySharesAuthorizeReadMock: jest.Mock;
let resolveProjectBayMock: jest.Mock;
let resolveHostBayMock: jest.Mock;
let hostConnectionGetMock: jest.Mock;
let hostConnectionListMock: jest.Mock;
let hostConnectionGetHostLogMock: jest.Mock;
let hostConnectionGetHostRuntimeLogMock: jest.Mock;
let hostConnectionGetHostMetricsHistoryMock: jest.Mock;
let hostConnectionGetHostRuntimeDeploymentStatusMock: jest.Mock;
let hostConnectionStartHostMock: jest.Mock;
let hostConnectionStopHostMock: jest.Mock;
let hostConnectionRelocateHostMock: jest.Mock;
let hostConnectionRestartHostMock: jest.Mock;
let hostConnectionBackupHostProjectsMock: jest.Mock;
let hostConnectionDrainHostMock: jest.Mock;
let hostConnectionRefreshHostCloudStateMock: jest.Mock;
let hostConnectionUpgradeHostSoftwareMock: jest.Mock;
let hostConnectionReconcileHostSoftwareMock: jest.Mock;
let hostConnectionReconcileHostRuntimeDeploymentsMock: jest.Mock;
let hostConnectionRollbackHostRuntimeDeploymentsMock: jest.Mock;
let hostConnectionRolloutHostManagedComponentsMock: jest.Mock;
let hostConnectionDeleteHostMock: jest.Mock;
let hostConnectionForceDeprovisionHostMock: jest.Mock;
let hostConnectionRemoveSelfHostConnectorMock: jest.Mock;
let hostConnectionListHostRootfsImagesMock: jest.Mock;
let hostConnectionPullHostRootfsImageMock: jest.Mock;
let hostConnectionDeleteHostRootfsImageMock: jest.Mock;
let hostConnectionGcDeletedHostRootfsImagesMock: jest.Mock;
let hostConnectionSetHostExamConfigMock: jest.Mock;
let hostConnectionListHostSshAuthorizedKeysMock: jest.Mock;
let hostConnectionAddHostSshAuthorizedKeyMock: jest.Mock;
let hostConnectionRemoveHostSshAuthorizedKeyMock: jest.Mock;
let hostConnectionListHostRuntimeDeploymentsMock: jest.Mock;
let hostConnectionSetHostRuntimeDeploymentsMock: jest.Mock;
let hostConnectionGetHostManagedComponentStatusMock: jest.Mock;
let hostConnectionGetBackupConfigMock: jest.Mock;
let hostConnectionGetProjectOwnerEffectiveLimitsMock: jest.Mock;
let hostConnectionGetAccountEffectiveLimitsMock: jest.Mock;
let projectHostAuthTokenIssueMock: jest.Mock;
let projectReferenceGetMock: jest.Mock;
let resolveProjectReferenceAllowRemoteMock: jest.Mock;
let routedHostControlClientMock: jest.Mock;
let listProjectHostRuntimeDeploymentsMock: jest.Mock;
let loadEffectiveProjectHostRuntimeDeploymentsMock: jest.Mock;
let setProjectHostRuntimeDeploymentsMock: jest.Mock;
const clearProjectHostRuntimeDeploymentsMock = jest.fn(async () => undefined);
let updateProjectUsersMock: jest.Mock;
let createLroMock: jest.Mock;
let listLroMock: jest.Mock;
let updateLroMock: jest.Mock;
let createProjectHostBootstrapTokenMock: jest.Mock;
let buildCloudInitStartupScriptMock: jest.Mock;
let getHostOwnerBaySshIdentityMock: jest.Mock;
let getProviderContextMock: jest.Mock;
let siteUrlMock: jest.Mock;
let getServerSettingsMock: jest.Mock;
let getProjectUsageAccountIdMock: jest.Mock;
let fetchMock: jest.Mock;
let getBackupConfigLocalInternalMock: jest.Mock;
let recordProjectBackupLocalInternalMock: jest.Mock;
let recordProjectBackupIndexLocalInternalMock: jest.Mock;
let getProjectBackupIndexesLocalInternalMock: jest.Mock;
let syncProjectBackupIndexesLocalInternalMock: jest.Mock;
let deleteProjectBackupIndexLocalInternalMock: jest.Mock;
let refreshCloudCatalogNowMock: jest.Mock;
let bumpReconcileMock: jest.Mock;
let runReconcileOnceMock: jest.Mock;
let listCloudOrphanInstancesMock: jest.Mock;
let logCloudVmEventMock: jest.Mock;
let getBrowserAuthSessionHashMock: jest.Mock;
let requireFreshAuthForSessionHashMock: jest.Mock;
let getCurrentAuthSessionForSessionHashMock: jest.Mock;
let getImpersonationSessionBySessionHashMock: jest.Mock;
let hasActiveSecondFactorMock: jest.Mock;
let hasPaymentMethodMock: jest.Mock;
let getBalanceMock: jest.Mock;
let resolveAccountHomeBayMock: jest.Mock;
let estimateDedicatedHostRateMock: jest.Mock;
let reconcileDedicatedHostPurchaseSessionForAccountMock: jest.Mock;
let closeDedicatedHostPurchaseSessionForAccountMock: jest.Mock;
let getDedicatedHostWindowUsageForHostLocalMock: jest.Mock;
let eraseActiveExamRunBeforeHostStopLocalMock: jest.Mock;
let getNebiusComputeCapacityAdviceMock: jest.Mock;
const originalFetch = global.fetch;

function dedicatedHostRateEstimate(hourly_cost_usd: string) {
  return {
    hourly_cost_usd,
    pricing_snapshot: {
      version: 1,
      billing_state: "running",
      hourly_cost_usd,
      components: [
        {
          key: "vm",
          label: "VM",
          hourly_cost_usd,
          billing_states: ["running"],
        },
      ],
      configuration: {},
    },
  };
}

jest.mock("node:child_process", () => {
  const actual = jest.requireActual("node:child_process");
  return {
    __esModule: true,
    ...actual,
    spawn: (...args: any[]) => spawnMock(...args),
  };
});

jest.mock("@cocalc/server/agents/payment-selections", () => ({
  __esModule: true,
  recordAgentTurnUsageForAccount: (...args: any[]) =>
    recordAgentTurnUsageForAccountMock(...args),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({ query: queryMock })),
  // Per-host machine-change locks: a non-waiting lock per key.
  withSessionAdvisoryLock: async ({ lockKey, fn }: any) => {
    if (heldHostLocks.has(lockKey)) return undefined;
    heldHostLocks.add(lockKey);
    try {
      return await fn();
    } finally {
      heldHostLocks.delete(lockKey);
    }
  },
}));

const heldHostLocks = new Set<string>();

jest.mock("@cocalc/server/conat/project-remote-access", () => ({
  ...jest.requireActual("@cocalc/server/conat/project-remote-access"),
  resolveProjectReferenceAllowRemote: (...args: any[]) =>
    resolveProjectReferenceAllowRemoteMock(...args),
}));

jest.mock("@cocalc/server/lro/lro-db", () => ({
  __esModule: true,
  claimLroOps: jest.fn(async () => []),
  createLro: (...args: any[]) => createLroMock(...args),
  listLro: (...args: any[]) => listLroMock(...args),
  getLro: jest.fn(async () => null),
  touchLro: jest.fn(async () => undefined),
  updateLro: (...args: any[]) => updateLroMock(...args),
}));

jest.mock("@cocalc/server/lro/stream", () => ({
  __esModule: true,
  publishLroEvent: jest.fn(async () => undefined),
  publishLroSummary: jest.fn(async () => undefined),
}));

const loggerWarnMock = jest.fn();
jest.mock("@cocalc/backend/logger", () => {
  const factory = () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: any[]) => loggerWarnMock(...args),
    error: jest.fn(),
  });
  return {
    __esModule: true,
    default: factory,
    getLogger: factory,
  };
});

jest.mock("@cocalc/server/cloud", () => {
  const actual = jest.requireActual("@cocalc/server/cloud");
  return {
    __esModule: true,
    ...actual,
    refreshCloudCatalogNow: (...args: any[]) =>
      refreshCloudCatalogNowMock(...args),
    bumpReconcile: (...args: any[]) => bumpReconcileMock(...args),
    runReconcileOnce: (...args: any[]) => runReconcileOnceMock(...args),
    listCloudOrphanInstances: (...args: any[]) =>
      listCloudOrphanInstancesMock(...args),
    logCloudVmEvent: (...args: any[]) => logCloudVmEventMock(...args),
  };
});

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: (...args: any[]) => isAdminMock(...args),
}));

jest.mock("@cocalc/server/accounts/cluster-directory", () => ({
  getClusterAccountsByIdsDirect: (...args: any[]) =>
    getClusterAccountsByIdsDirectMock(...args),
}));

jest.mock("@cocalc/server/accounts/is-banned", () => ({
  __esModule: true,
  default: (...args: any[]) => isBannedMock(...args),
}));

jest.mock("@cocalc/server/accounts/security-state", () => ({
  __esModule: true,
  ensureAccountSecurityStateReady: (...args: any[]) =>
    ensureAccountSecurityStateReadyMock(...args),
  isAccountBannedCached: (...args: any[]) => isAccountBannedCachedMock(...args),
}));

jest.mock("@cocalc/server/conat/socketio/browser-auth-sessions", () => ({
  __esModule: true,
  getBrowserAuthSessionHash: (...args: any[]) =>
    getBrowserAuthSessionHashMock(...args),
}));

const issueProjectContentUrlLocalMock = jest.fn(async (_opts: any) => ({
  url: "https://content.example/_c/cap/files/a.html",
  expires_at: 1,
}));
jest.mock("./project-content-url", () => ({
  __esModule: true,
  issueProjectContentUrlLocal: (opts: any) =>
    issueProjectContentUrlLocalMock(opts),
}));

jest.mock("@cocalc/server/auth/auth-sessions", () => ({
  __esModule: true,
  getCurrentAuthSessionForSessionHash: (...args: any[]) =>
    getCurrentAuthSessionForSessionHashMock(...args),
  requireFreshAuthForSessionHash: (...args: any[]) =>
    requireFreshAuthForSessionHashMock(...args),
}));

jest.mock("@cocalc/server/auth/impersonation", () => ({
  __esModule: true,
  getImpersonationSessionBySessionHash: (...args: any[]) =>
    getImpersonationSessionBySessionHashMock(...args),
}));

jest.mock("@cocalc/server/auth/two-factor", () => ({
  __esModule: true,
  hasActiveSecondFactor: (...args: any[]) => hasActiveSecondFactorMock(...args),
}));

jest.mock("@cocalc/server/purchases/stripe/get-payment-methods", () => ({
  __esModule: true,
  hasPaymentMethod: (...args: any[]) => hasPaymentMethodMock(...args),
}));

jest.mock("@cocalc/server/purchases/get-balance", () => ({
  __esModule: true,
  default: (...args: any[]) => getBalanceMock(...args),
}));

jest.mock("@cocalc/server/purchases/get-spendable-balance", () => ({
  __esModule: true,
  getAccountFundingHolds: jest.fn(async () => ({
    prepaid_held_usd: "0",
    postpaid_committed_usd: "0",
  })),
}));

jest.mock("@cocalc/server/bay-directory", () => ({
  __esModule: true,
  resolveAccountHomeBay: (...args: any[]) => resolveAccountHomeBayMock(...args),
}));

jest.mock("@cocalc/server/projects/move", () => ({
  __esModule: true,
  moveProjectToHost: (...args: any[]) => moveProjectToHostMock(...args),
}));

jest.mock("@cocalc/server/membership/resolve", () => ({
  __esModule: true,
  resolveMembershipForAccount: (...args: any[]) =>
    resolveMembershipForAccountMock(...args),
}));

jest.mock("@cocalc/server/membership/entitlement-overrides", () => ({
  __esModule: true,
  getActiveAccountEntitlementOverride: jest.fn(async () => undefined),
  applyAccountEntitlementOverride: ({ membership }: any) => membership,
  applyNumericLimitRule: (base: number | undefined) => base,
}));

jest.mock("@cocalc/database/postgres/project-host-metrics", () => ({
  __esModule: true,
  clearProjectHostMetrics: jest.fn(async () => undefined),
  loadProjectHostMetricsHistory: (...args: any[]) =>
    loadProjectHostMetricsHistoryMock(...args),
}));

jest.mock("@cocalc/database/postgres/project-host-runtime-deployments", () => ({
  __esModule: true,
  ensureProjectHostRuntimeDeploymentsSchema: jest.fn(async () => undefined),
  listProjectHostRuntimeDeployments: (...args: any[]) =>
    listProjectHostRuntimeDeploymentsMock(...args),
  loadEffectiveProjectHostRuntimeDeployments: (...args: any[]) =>
    loadEffectiveProjectHostRuntimeDeploymentsMock(...args),
  setProjectHostRuntimeDeployments: (...args: any[]) =>
    setProjectHostRuntimeDeploymentsMock(...args),
  clearProjectHostRuntimeDeployments: () =>
    clearProjectHostRuntimeDeploymentsMock(),
}));

jest.mock("@cocalc/backend/data", () => {
  const actual = jest.requireActual("@cocalc/backend/data");
  return {
    __esModule: true,
    ...actual,
    getProjectHostAuthTokenPrivateKey: jest.fn(() => "test-private-key"),
  };
});

jest.mock("@cocalc/server/project-host/control", () => ({
  __esModule: true,
  syncProjectUsersOnHost: (...args: any[]) =>
    syncProjectUsersOnHostMock(...args),
}));

jest.mock("@cocalc/server/project-host/exam", () => {
  const actual = jest.requireActual("@cocalc/server/project-host/exam");
  return {
    __esModule: true,
    ...actual,
    eraseActiveExamRunBeforeHostStopLocal: (...args: any[]) =>
      eraseActiveExamRunBeforeHostStopLocalMock(...args),
  };
});

jest.mock("@cocalc/server/project-host/bootstrap-token", () => ({
  __esModule: true,
  createProjectHostBootstrapToken: (...args: any[]) =>
    createProjectHostBootstrapTokenMock(...args),
  revokeProjectHostTokensForHost: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/cloud/bootstrap-host", () => ({
  __esModule: true,
  buildCloudInitStartupScript: (...args: any[]) =>
    buildCloudInitStartupScriptMock(...args),
  // the real one is tested in cloud/bootstrap-host.test.ts
  buildBootstrapReconcileSshScript: ({
    launcher,
    scope,
  }: {
    launcher: string;
    scope: string;
  }) => `ssh-reconcile scope=${scope}\n${launcher}`,
}));

jest.mock("@cocalc/server/cloud/ssh-key", () => ({
  __esModule: true,
  getHostOwnerBaySshIdentity: (...args: any[]) =>
    getHostOwnerBaySshIdentityMock(...args),
  getHostSshPublicKeys: jest.fn(async () => [
    "ssh-ed25519 AAAAOWNER cocalc-host-owner-bay:bay-0",
  ]),
}));

jest.mock("@cocalc/server/cloud/provider-context", () => ({
  __esModule: true,
  getProviderContext: (...args: any[]) => getProviderContextMock(...args),
}));

jest.mock("@cocalc/server/compute/provider", () => ({
  __esModule: true,
  getNebiusComputeCapacityAdvice: (...args: any[]) =>
    getNebiusComputeCapacityAdviceMock(...args),
}));

jest.mock("@cocalc/database/settings/site-url", () => ({
  __esModule: true,
  default: (...args: any[]) => siteUrlMock(...args),
}));

jest.mock("@cocalc/database/settings/server-settings", () => ({
  __esModule: true,
  getServerSettings: (...args: any[]) => getServerSettingsMock(...args),
}));

jest.mock("@cocalc/server/project-host/client", () => ({
  __esModule: true,
  getRoutedHostControlClient: (...args: any[]) =>
    routedHostControlClientMock(...args),
}));

jest.mock("@cocalc/conat/auth/project-host-token", () => ({
  __esModule: true,
  issueProjectHostAuthToken: (...args: any[]) =>
    issueProjectHostAuthTokenJwtMock(...args),
}));

jest.mock("./project-host-token-auth", () => ({
  __esModule: true,
  assertAccountProjectHostTokenProjectAccess: (...args: any[]) =>
    assertAccountProjectHostTokenProjectAccessMock(...args),
  assertProjectHostAgentTokenAccess: (...args: any[]) =>
    assertProjectHostAgentTokenAccessMock(...args),
  hasAccountProjectHostTokenHostAccess: (...args: any[]) =>
    hasAccountProjectHostTokenHostAccessMock(...args),
}));

jest.mock("./public-directory-shares", () => ({
  __esModule: true,
  // issuing a token is not a read of the share: no view is recorded
  authorizeRead: async () => {
    throw Error("a token check must not record a share view");
  },
  authorizeReadWithoutView: (...args: any[]) =>
    publicDirectorySharesAuthorizeReadMock(...args),
}));

jest.mock("@cocalc/server/inter-bay/directory", () => ({
  __esModule: true,
  resolveProjectBay: (...args: any[]) => resolveProjectBayMock(...args),
  resolveHostBay: (...args: any[]) => resolveHostBayMock(...args),
}));

jest.mock("@cocalc/server/cluster-config", () => {
  const actual = jest.requireActual("@cocalc/server/cluster-config");
  return {
    __esModule: true,
    ...actual,
    getConfiguredClusterBayIdsForStaticEnumerationOnly: jest.fn(() => [
      "bay-0",
      "bay-1",
      "bay-2",
    ]),
  };
});

jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  __esModule: true,
  getInterBayBridge: jest.fn(() => ({
    hostConnection: jest.fn(() => ({
      get: (...args: any[]) => hostConnectionGetMock(...args),
      list: (...args: any[]) => hostConnectionListMock(...args),
      getHostLog: (...args: any[]) => hostConnectionGetHostLogMock(...args),
      getHostRuntimeLog: (...args: any[]) =>
        hostConnectionGetHostRuntimeLogMock(...args),
      getHostMetricsHistory: (...args: any[]) =>
        hostConnectionGetHostMetricsHistoryMock(...args),
      getHostRuntimeDeploymentStatus: (...args: any[]) =>
        hostConnectionGetHostRuntimeDeploymentStatusMock(...args),
      startHost: (...args: any[]) => hostConnectionStartHostMock(...args),
      stopHost: (...args: any[]) => hostConnectionStopHostMock(...args),
      relocateHost: (...args: any[]) => hostConnectionRelocateHostMock(...args),
      restartHost: (...args: any[]) => hostConnectionRestartHostMock(...args),
      backupHostProjects: (...args: any[]) =>
        hostConnectionBackupHostProjectsMock(...args),
      drainHost: (...args: any[]) => hostConnectionDrainHostMock(...args),
      refreshHostCloudState: (...args: any[]) =>
        hostConnectionRefreshHostCloudStateMock(...args),
      upgradeHostSoftware: (...args: any[]) =>
        hostConnectionUpgradeHostSoftwareMock(...args),
      reconcileHostSoftware: (...args: any[]) =>
        hostConnectionReconcileHostSoftwareMock(...args),
      reconcileHostRuntimeDeployments: (...args: any[]) =>
        hostConnectionReconcileHostRuntimeDeploymentsMock(...args),
      rollbackHostRuntimeDeployments: (...args: any[]) =>
        hostConnectionRollbackHostRuntimeDeploymentsMock(...args),
      rolloutHostManagedComponents: (...args: any[]) =>
        hostConnectionRolloutHostManagedComponentsMock(...args),
      deleteHost: (...args: any[]) => hostConnectionDeleteHostMock(...args),
      forceDeprovisionHost: (...args: any[]) =>
        hostConnectionForceDeprovisionHostMock(...args),
      removeSelfHostConnector: (...args: any[]) =>
        hostConnectionRemoveSelfHostConnectorMock(...args),
      listHostRootfsImages: (...args: any[]) =>
        hostConnectionListHostRootfsImagesMock(...args),
      pullHostRootfsImage: (...args: any[]) =>
        hostConnectionPullHostRootfsImageMock(...args),
      deleteHostRootfsImage: (...args: any[]) =>
        hostConnectionDeleteHostRootfsImageMock(...args),
      gcDeletedHostRootfsImages: (...args: any[]) =>
        hostConnectionGcDeletedHostRootfsImagesMock(...args),
      setHostExamConfig: (...args: any[]) =>
        hostConnectionSetHostExamConfigMock(...args),
      listHostSshAuthorizedKeys: (...args: any[]) =>
        hostConnectionListHostSshAuthorizedKeysMock(...args),
      addHostSshAuthorizedKey: (...args: any[]) =>
        hostConnectionAddHostSshAuthorizedKeyMock(...args),
      removeHostSshAuthorizedKey: (...args: any[]) =>
        hostConnectionRemoveHostSshAuthorizedKeyMock(...args),
      listHostRuntimeDeployments: (...args: any[]) =>
        hostConnectionListHostRuntimeDeploymentsMock(...args),
      setHostRuntimeDeployments: (...args: any[]) =>
        hostConnectionSetHostRuntimeDeploymentsMock(...args),
      getHostManagedComponentStatus: (...args: any[]) =>
        hostConnectionGetHostManagedComponentStatusMock(...args),
      getBackupConfig: (...args: any[]) =>
        hostConnectionGetBackupConfigMock(...args),
      getProjectOwnerEffectiveLimits: (...args: any[]) =>
        hostConnectionGetProjectOwnerEffectiveLimitsMock(...args),
      getAccountEffectiveLimits: (...args: any[]) =>
        hostConnectionGetAccountEffectiveLimitsMock(...args),
    })),
    projectReference: jest.fn(() => ({
      get: (...args: any[]) => projectReferenceGetMock(...args),
    })),
    projectHostAuthToken: jest.fn(() => ({
      issue: (...args: any[]) => projectHostAuthTokenIssueMock(...args),
    })),
  })),
}));

jest.mock("@cocalc/server/project-backup", () => ({
  __esModule: true,
  getBackupConfig: (...args: any[]) =>
    getBackupConfigLocalInternalMock(...args),
  getProjectBackupIndexes: (...args: any[]) =>
    getProjectBackupIndexesLocalInternalMock(...args),
  syncProjectBackupIndexes: (...args: any[]) =>
    syncProjectBackupIndexesLocalInternalMock(...args),
  deleteProjectBackupIndex: (...args: any[]) =>
    deleteProjectBackupIndexLocalInternalMock(...args),
  recordProjectBackupIndex: (...args: any[]) =>
    recordProjectBackupIndexLocalInternalMock(...args),
  recordProjectBackup: (...args: any[]) =>
    recordProjectBackupLocalInternalMock(...args),
}));

jest.mock("@cocalc/server/membership/project-usage", () => ({
  __esModule: true,
  getProjectUsageAccountId: (...args: any[]) =>
    getProjectUsageAccountIdMock(...args),
  getProjectOwnerAccountId: jest.fn(),
  getUsageProjectCountForAccount: jest.fn(),
  listUsageProjectsForAccount: jest.fn(),
  setProjectUsageAccountId: jest.fn(),
}));

jest.mock("@cocalc/server/project-host/spend", () => ({
  __esModule: true,
  estimateDedicatedHostRate: (...args: any[]) =>
    estimateDedicatedHostRateMock(...args),
  getDedicatedHostWindowUsageLocal: jest.fn(async () => ({
    prepaid_5h_usd: "0",
    prepaid_7d_usd: "0",
    credit_5h_usd: "0",
    credit_7d_usd: "0",
  })),
  getDedicatedHostWindowUsageForHostLocal: (...args: any[]) =>
    getDedicatedHostWindowUsageForHostLocalMock(...args),
  getDedicatedHostPostpaidUnbilledExposureLocal: jest.fn(async () => "0"),
  isDedicatedHostLaneCurrentlyAllowed: jest.fn(() => true),
  reconcileDedicatedHostPurchaseSessionForAccount: (...args: any[]) =>
    reconcileDedicatedHostPurchaseSessionForAccountMock(...args),
  closeDedicatedHostPurchaseSessionForAccount: (...args: any[]) =>
    closeDedicatedHostPurchaseSessionForAccountMock(...args),
}));

const HOST_ID = "host-123";
const ACCOUNT_ID = "acct-123";
const CUSTOMER_ACCOUNT_ID = "customer-acct-456";

describe("site-funded Codex account directory routing", () => {
  const request = {
    host_id: HOST_ID,
    project_id: "project-remote",
    account_id: ACCOUNT_ID,
    funded_turn_id: "23c90922-ac10-425e-a2de-bcc17511e719",
    idempotency_key: "remote-account-admission",
  };
  let lookup: jest.SpyInstance;
  let membership: jest.Mock;
  let overview: jest.Mock;

  beforeEach(async () => {
    queryMock = jest.fn(async () => ({ rows: [], rowCount: 1 }));
    resolveProjectReferenceAllowRemoteMock = jest.fn(async () => null);
    jest
      .spyOn(
        await import("@cocalc/server/launch/kill-switches"),
        "isAiLaunchDisabled",
      )
      .mockResolvedValue(false);
    jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-codex-policy"),
        "getSiteFundedCodexConfiguration",
      )
      .mockResolvedValue({ enabled: true } as any);
    lookup = jest.spyOn(
      await import("@cocalc/server/inter-bay/accounts"),
      "getClusterAccountById",
    );
    lookup.mockResolvedValue({
      account_id: ACCOUNT_ID,
      home_bay_id: "remote-account-home",
      email_address_verified: true,
    });
    membership = jest.fn(async () => ({
      source: "free",
      class: "free",
      effective_limits: { acp_max_running_per_account: 3 },
    }));
    overview = jest.fn(async () => ({ meters: [] }));
    jest
      .spyOn(
        await import("@cocalc/server/inter-bay/fabric"),
        "getInterBayFabricClient",
      )
      .mockReturnValue({} as any);
    jest
      .spyOn(
        await import("@cocalc/conat/inter-bay/api"),
        "createInterBayAccountLocalClient",
      )
      .mockReturnValue({
        getMembership: membership,
        getAccountUsageOverview: overview,
      } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it("reserves eligible remote usage under the executing human, not the host owner", async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 });
    resolveProjectReferenceAllowRemoteMock.mockResolvedValue({
      host_id: HOST_ID,
      owning_bay_id: "project-owner-bay",
    });
    overview.mockResolvedValue({
      meters: [
        { id: "ai-5h", limit: 10, remaining: 5 },
        { id: "ai-7d", limit: 20, remaining: 15 },
      ],
      site_funded_codex_credits: {
        windows: [
          {
            window: "5h",
            credits_microusd: { [request.funded_turn_id]: 1_000 },
          },
          {
            window: "7d",
            credits_microusd: { [request.funded_turn_id]: 2_000 },
          },
        ],
      },
    });
    jest
      .spyOn(
        await import("@cocalc/server/cluster-config"),
        "getConfiguredClusterSeedBayId",
      )
      .mockReturnValue(
        (await import("@cocalc/server/bay-config")).getConfiguredBayId(),
      );
    const reserve = jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-codex-reservations"),
        "reserveSiteFundedCodexTurn",
      )
      .mockResolvedValue({ allowed: true } as any);
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).resolves.toEqual({
      allowed: true,
    });
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT_ID,
        homeBayId: "remote-account-home",
        hostId: HOST_ID,
        projectId: request.project_id,
        owningBayId: "project-owner-bay",
        poolId: "site-funded-codex-free",
        policy: expect.objectContaining({
          maxConcurrentTurnsPerAccount: 3,
        }),
        accountCredited5hMicrousdByFundedTurn: {
          [request.funded_turn_id]: 1_000,
        },
        accountCredited7dMicrousdByFundedTurn: {
          [request.funded_turn_id]: 2_000,
        },
      }),
    );
    expect(overview).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      include_site_funded_codex_credits: true,
    });
  });

  it("uses the paid membership ACP concurrency for site-funded turns", async () => {
    membership.mockResolvedValue({
      source: "subscription",
      class: "instructor",
      effective_limits: { acp_max_running_per_account: 20 },
    });
    overview.mockResolvedValue({
      meters: [
        { id: "ai-5h", limit: 10, remaining: 5 },
        { id: "ai-7d", limit: 20, remaining: 15 },
      ],
    });
    jest
      .spyOn(
        await import("@cocalc/server/cluster-config"),
        "getConfiguredClusterSeedBayId",
      )
      .mockReturnValue(
        (await import("@cocalc/server/bay-config")).getConfiguredBayId(),
      );
    const reserve = jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-codex-reservations"),
        "reserveSiteFundedCodexTurn",
      )
      .mockResolvedValue({ allowed: true } as any);

    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).resolves.toEqual({
      allowed: true,
    });
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "site-funded-codex-paid",
        policy: expect.objectContaining({
          maxConcurrentTurnsPerAccount: 20,
        }),
      }),
    );
  });

  it("warns an admitted turn when an included-AI window is at least 80% used", async () => {
    const resets5h = new Date(Date.now() + 2 * 3600_000).toISOString();
    overview.mockResolvedValue({
      meters: [
        {
          id: "ai-5h",
          used: 86,
          limit: 100,
          remaining: 14,
          resets_at: resets5h,
        },
        { id: "ai-7d", used: 50, limit: 400, remaining: 350 },
      ],
    });
    jest
      .spyOn(
        await import("@cocalc/server/cluster-config"),
        "getConfiguredClusterSeedBayId",
      )
      .mockReturnValue(
        (await import("@cocalc/server/bay-config")).getConfiguredBayId(),
      );
    jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-codex-reservations"),
        "reserveSiteFundedCodexTurn",
      )
      .mockResolvedValue({ allowed: true } as any);

    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).resolves.toEqual({
      allowed: true,
      usageWarning: {
        window: "5h",
        percent: 86,
        threshold: 80,
        resetAt: resets5h,
      },
    });
  });

  it("says when the window resets in a refusal for an exhausted allowance", async () => {
    const resets7d = new Date(Date.now() + 3 * 86_400_000).toISOString();
    overview.mockResolvedValue({
      meters: [
        { id: "ai-5h", used: 10, limit: 100, remaining: 90 },
        {
          id: "ai-7d",
          used: 400,
          limit: 400,
          remaining: 0,
          resets_at: resets7d,
        },
      ],
    });
    jest
      .spyOn(
        await import("@cocalc/server/cluster-config"),
        "getConfiguredClusterSeedBayId",
      )
      .mockReturnValue(
        (await import("@cocalc/server/bay-config")).getConfiguredBayId(),
      );
    jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-codex-reservations"),
        "reserveSiteFundedCodexTurn",
      )
      .mockResolvedValue({
        allowed: false,
        code: "account_limit_7d",
        reason:
          "You have used your weekly included AI allowance. Wait for usage to reset, or use your own key.",
      });

    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    const admission = await reserveSiteFundedCodexTurn(request);
    expect(admission).toMatchObject({
      allowed: false,
      code: "account_limit_7d",
      resetAt: resets7d,
    });
    expect(!admission.allowed && admission.reason).toMatch(
      /^You have used your weekly included AI allowance\. It resets in about 3 d, at .+ UTC\. Wait for usage to reset, or use your own key\.$/,
    );
  });

  it.each([
    ["missing", undefined],
    ["negative", -1],
    ["not numeric", "20"],
    ["not finite", Number.NaN],
  ])(
    "uses conservative site-funded concurrency for a %s entitlement",
    async (_description, entitlement) => {
      membership.mockResolvedValue({
        source: "subscription",
        class: "custom",
        effective_limits: { acp_max_running_per_account: entitlement },
      });
      overview.mockResolvedValue({
        meters: [
          { id: "ai-5h", limit: 10, remaining: 5 },
          { id: "ai-7d", limit: 20, remaining: 15 },
        ],
      });
      jest
        .spyOn(
          await import("@cocalc/server/cluster-config"),
          "getConfiguredClusterSeedBayId",
        )
        .mockReturnValue(
          (await import("@cocalc/server/bay-config")).getConfiguredBayId(),
        );
      const reserve = jest
        .spyOn(
          await import("@cocalc/server/ai/site-funded-codex-reservations"),
          "reserveSiteFundedCodexTurn",
        )
        .mockResolvedValue({ allowed: true } as any);

      const { reserveSiteFundedCodexTurn } = await import("./hosts");
      await expect(reserveSiteFundedCodexTurn(request)).resolves.toEqual({
        allowed: true,
      });
      expect(reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          policy: expect.objectContaining({
            maxConcurrentTurnsPerAccount: 2,
          }),
        }),
      );
    },
  );

  it("preserves a zero concurrency entitlement", async () => {
    membership.mockResolvedValue({
      source: "subscription",
      class: "custom",
      effective_limits: { acp_max_running_per_account: 0 },
    });
    overview.mockResolvedValue({
      meters: [
        { id: "ai-5h", limit: 10, remaining: 5 },
        { id: "ai-7d", limit: 20, remaining: 15 },
      ],
    });
    jest
      .spyOn(
        await import("@cocalc/server/cluster-config"),
        "getConfiguredClusterSeedBayId",
      )
      .mockReturnValue(
        (await import("@cocalc/server/bay-config")).getConfiguredBayId(),
      );
    const reserve = jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-codex-reservations"),
        "reserveSiteFundedCodexTurn",
      )
      .mockResolvedValue({
        allowed: false,
        code: "account_concurrency",
      } as any);

    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await reserveSiteFundedCodexTurn(request);
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        policy: expect.objectContaining({
          maxConcurrentTurnsPerAccount: 0,
        }),
      }),
    );
  });

  it("finds a remote account absent locally, then checks its home-bay entitlement", async () => {
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining("membership does not include"),
    });
    expect(lookup).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(getClusterAccountsByIdsDirectMock).not.toHaveBeenCalled();
    expect(membership).toHaveBeenCalledWith({ account_id: ACCOUNT_ID });
  });

  it.each([
    [null, "ineligible"],
    [{ banned: true, email_address_verified: true }, "banned"],
    [{ email_address_verified: false }, "unverified_email"],
  ])(
    "denies an ineligible directory account, and records why: %j",
    async (account, outcome) => {
      lookup.mockResolvedValue(account);
      jest
        .spyOn(
          await import("@cocalc/server/cluster-config"),
          "getConfiguredClusterSeedBayId",
        )
        .mockReturnValue(
          (await import("@cocalc/server/bay-config")).getConfiguredBayId(),
        );
      const record = jest
        .spyOn(
          await import("@cocalc/server/ai/site-funded-admissions"),
          "recordSiteFundedAdmissionLocal",
        )
        .mockResolvedValue();
      const { reserveSiteFundedCodexTurn } = await import("./hosts");
      await expect(reserveSiteFundedCodexTurn(request)).resolves.toMatchObject({
        allowed: false,
        code: "ineligible",
      });
      expect(membership).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          fundedTurnId: request.funded_turn_id,
          accountId: ACCOUNT_ID,
          provider: "openai",
          outcome,
        }),
      );
    },
  );

  it("returns the admission even if finding the seed to record it throws", async () => {
    lookup.mockResolvedValue({ email_address_verified: false });
    jest
      .spyOn(
        await import("@cocalc/server/cluster-config"),
        "getConfiguredClusterSeedBayId",
      )
      .mockImplementation(() => {
        throw new Error("cluster config unavailable");
      });
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).resolves.toMatchObject({
      allowed: false,
      code: "ineligible",
    });
  });

  it("records nothing for a host that is not authorized", async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 });
    const record = jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-admissions"),
        "recordSiteFundedAdmissionLocal",
      )
      .mockResolvedValue();
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).rejects.toThrow(
      "host is not authorized",
    );
    expect(record).not.toHaveBeenCalled();
  });

  it("admits a Claude turn with Claude's configuration and wording", async () => {
    const claude = jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-codex-policy"),
        "getSiteFundedClaudeConfiguration",
      )
      .mockResolvedValue({ enabled: false } as any);
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(
      reserveSiteFundedCodexTurn({ ...request, provider: "anthropic" }),
    ).resolves.toMatchObject({
      allowed: false,
      code: "disabled",
      reason: expect.stringContaining("Site-funded Claude is disabled"),
    });
    expect(claude).toHaveBeenCalled();
    await expect(
      reserveSiteFundedCodexTurn({ ...request, provider: "other" as any }),
    ).rejects.toThrow("provider must be");
  });

  it("gives the host the key of its Claude turn, unless AI is disabled", async () => {
    jest
      .spyOn(
        await import("@cocalc/server/cluster-config"),
        "getConfiguredClusterSeedBayId",
      )
      .mockReturnValue(
        (await import("@cocalc/server/bay-config")).getConfiguredBayId(),
      );
    const lookupKey = jest
      .spyOn(
        await import("@cocalc/server/ai/site-funded-provider-keys"),
        "getSiteFundedProviderKeyForReservation",
      )
      .mockResolvedValue("sk-ant-test");
    const { getSiteFundedClaudeKey } = await import("./hosts");
    await expect(
      getSiteFundedClaudeKey({ host_id: HOST_ID, reservation_id: "r-1" }),
    ).resolves.toEqual({ api_key: "sk-ant-test" });
    expect(lookupKey).toHaveBeenCalledWith({
      reservationId: "r-1",
      hostId: HOST_ID,
    });
    jest
      .spyOn(
        await import("@cocalc/server/launch/kill-switches"),
        "isAiLaunchDisabled",
      )
      .mockResolvedValue(true);
    await expect(
      getSiteFundedClaudeKey({ host_id: HOST_ID, reservation_id: "r-1" }),
    ).rejects.toThrow("temporarily disabled");
  });

  it("does not fall back to local metadata when the directory is unavailable", async () => {
    lookup.mockRejectedValue(new Error("directory unavailable"));
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).rejects.toThrow(
      "directory unavailable",
    );
    expect(getClusterAccountsByIdsDirectMock).not.toHaveBeenCalled();
    expect(membership).not.toHaveBeenCalled();
  });

  it("checks the host and project authorization before reading account metadata", async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 });
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).rejects.toThrow(
      "host is not authorized",
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  it("accepts a host assigned to a project on another bay", async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 });
    resolveProjectReferenceAllowRemoteMock.mockResolvedValue({
      host_id: HOST_ID,
    });
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).resolves.toMatchObject({
      allowed: false,
      code: "ineligible",
    });
    expect(resolveProjectReferenceAllowRemoteMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      project_id: request.project_id,
      warmRoute: false,
    });
    expect(lookup).toHaveBeenCalledWith(ACCOUNT_ID);
  });

  it("rejects another host even when the account can access the remote project", async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 });
    resolveProjectReferenceAllowRemoteMock.mockResolvedValue({
      host_id: "another-host",
    });
    const { reserveSiteFundedCodexTurn } = await import("./hosts");
    await expect(reserveSiteFundedCodexTurn(request)).rejects.toThrow(
      "host is not authorized",
    );
    expect(lookup).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  getClusterAccountsByIdsDirectMock = jest.fn(async () => []);
  createLroMock = jest.fn(async (opts: any) => ({
    op_id: "op-123",
    kind: opts.kind,
    scope_type: opts.scope_type,
    scope_id: opts.scope_id,
    status: opts.status ?? "queued",
    created_by: opts.created_by ?? null,
    owner_type: opts.owner_type ?? "hub",
    owner_id: opts.owner_id ?? null,
    routing: opts.routing ?? "hub",
    input: opts.input ?? null,
  }));
  listLroMock = jest.fn(async () => []);
  heldHostLocks.clear();
  updateLroMock = jest.fn(async ({ op_id, status, error }: any) => ({
    op_id,
    kind: "host-start",
    scope_type: "host",
    scope_id: HOST_ID,
    status: status ?? "queued",
    error: error ?? null,
  }));
  spawnMock = jest.fn(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: { end: (input?: string) => void };
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      end: () => {
        setImmediate(() => child.emit("close", 0));
      },
    };
    return child;
  });
  createProjectHostBootstrapTokenMock = jest.fn(async () => ({
    token: "bootstrap-token",
  }));
  buildCloudInitStartupScriptMock = jest.fn(
    async () => "#!/usr/bin/env bash\necho bootstrap\n",
  );
  getHostOwnerBaySshIdentityMock = jest.fn(async () => ({
    privateKeyPath: "/tmp/cocalc-owner-bay/id_ed25519",
    publicKey: "ssh-ed25519 AAAAOWNER cocalc-host-owner-bay:bay-0",
  }));
  getProviderContextMock = jest.fn(async () => ({
    entry: {
      provider: {
        ensureSshAccess: jest.fn(async () => undefined),
      },
    },
    creds: {},
  }));
  siteUrlMock = jest.fn(async () => "https://hub.example.test");
  getServerSettingsMock = jest.fn(async () => ({}));
  getProjectUsageAccountIdMock = jest.fn(async () => undefined);
  getBrowserAuthSessionHashMock = jest.fn(() => undefined);
  requireFreshAuthForSessionHashMock = jest.fn(async () => ({
    account_id: ACCOUNT_ID,
    session_hash: "session-hash",
    fresh_auth_until: new Date(Date.now() + 60_000),
    password_verified_at: new Date("2026-05-14T12:00:00.000Z"),
    factor_verified_at: new Date("2026-05-14T12:00:01.000Z"),
    factor_level: "totp",
  }));
  getImpersonationSessionBySessionHashMock = jest.fn(async () => undefined);
  resolveMembershipForAccountMock = jest.fn(async () => ({
    class: "member",
    entitlements: {
      features: { create_hosts: true },
      usage_limits: {
        prepaid_host_usage_limit_5h_usd: 300,
        prepaid_host_usage_limit_7d_usd: 1000,
      },
    },
    effective_limits: {
      prepaid_host_usage_limit_5h_usd: 300,
      prepaid_host_usage_limit_7d_usd: 1000,
    },
  }));
  hasActiveSecondFactorMock = jest.fn(async () => true);
  hasPaymentMethodMock = jest.fn(async () => true);
  getBalanceMock = jest.fn(async () => "25");
  resolveAccountHomeBayMock = jest.fn(async () => ({
    home_bay_id: "bay-0",
    epoch: 1,
  }));
  estimateDedicatedHostRateMock = jest.fn(async () =>
    dedicatedHostRateEstimate("1.25"),
  );
  reconcileDedicatedHostPurchaseSessionForAccountMock = jest.fn(
    async () => undefined,
  );
  getDedicatedHostWindowUsageForHostLocalMock = jest.fn(async () => ({
    host_id: HOST_ID,
    owner_account_id: ACCOUNT_ID,
    spend_5h_usd: "0",
    spend_7d_usd: "0",
  }));
  eraseActiveExamRunBeforeHostStopLocalMock = jest.fn(async () => false);
  getNebiusComputeCapacityAdviceMock = jest.fn(async () => []);
  fetchMock = jest.fn();
  global.fetch = fetchMock as any;
  hostConnectionGetMock = jest.fn();
  hostConnectionListMock = jest.fn(async () => []);
  hostConnectionGetHostLogMock = jest.fn(async () => []);
  hostConnectionGetHostRuntimeLogMock = jest.fn(async () => ({
    host_id: HOST_ID,
    source: "project-host",
    lines: 200,
    text: "",
  }));
  hostConnectionGetHostMetricsHistoryMock = jest.fn(async () => ({
    window_minutes: 60,
    point_count: 0,
    points: [],
  }));
  hostConnectionGetHostRuntimeDeploymentStatusMock = jest.fn(async () => ({
    effective: [],
    observed_targets: [],
    observed_components: [],
    observed_artifacts: [],
    rollback_targets: [],
  }));
  hostConnectionStartHostMock = jest.fn(async () => ({
    op_id: "remote-start-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-start-op",
    kind: "host-start",
  }));
  hostConnectionRelocateHostMock = jest.fn(async () => ({
    op_id: "remote-relocate-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-relocate-op",
    kind: "host-relocate",
  }));
  hostConnectionStopHostMock = jest.fn(async () => ({
    op_id: "remote-stop-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-stop-op",
    kind: "host-stop",
  }));
  hostConnectionRestartHostMock = jest.fn(async () => ({
    op_id: "remote-restart-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-restart-op",
    kind: "host-restart",
  }));
  hostConnectionBackupHostProjectsMock = jest.fn(async () => ({
    op_id: "remote-backup-all-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-backup-all-op",
    kind: "host-backup-all",
  }));
  hostConnectionDrainHostMock = jest.fn(async () => ({
    op_id: "remote-drain-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-drain-op",
    kind: "host-drain",
  }));
  hostConnectionRefreshHostCloudStateMock = jest.fn(async () => ({
    host_id: HOST_ID,
    provider: "gcp",
    scope: "provider",
    refreshed_at: "2026-01-01T00:00:00.000Z",
    ran: true,
  }));
  hostConnectionUpgradeHostSoftwareMock = jest.fn(async () => ({
    op_id: "remote-upgrade-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-upgrade-op",
    kind: "host-upgrade-software",
  }));
  hostConnectionReconcileHostSoftwareMock = jest.fn(async () => ({
    op_id: "remote-reconcile-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-reconcile-op",
    kind: "host-reconcile-software",
  }));
  hostConnectionReconcileHostRuntimeDeploymentsMock = jest.fn(async () => ({
    op_id: "remote-runtime-reconcile-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-runtime-reconcile-op",
    kind: "host-reconcile-runtime-deployments",
  }));
  hostConnectionRollbackHostRuntimeDeploymentsMock = jest.fn(async () => ({
    op_id: "remote-runtime-rollback-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-runtime-rollback-op",
    kind: "host-rollback-runtime-deployments",
  }));
  hostConnectionRolloutHostManagedComponentsMock = jest.fn(async () => ({
    op_id: "remote-rollout-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-rollout-op",
    kind: "host-rollout-managed-components",
  }));
  hostConnectionDeleteHostMock = jest.fn(async () => ({
    op_id: "remote-delete-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-delete-op",
    kind: "host-deprovision",
  }));
  hostConnectionForceDeprovisionHostMock = jest.fn(async () => ({
    op_id: "remote-force-deprovision-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-force-deprovision-op",
    kind: "host-force-deprovision",
  }));
  hostConnectionRemoveSelfHostConnectorMock = jest.fn(async () => ({
    op_id: "remote-remove-connector-op",
    scope_type: "host",
    scope_id: HOST_ID,
    service: "persist",
    stream_name: "lro:remote-remove-connector-op",
    kind: "host-remove-connector",
  }));
  hostConnectionListHostRootfsImagesMock = jest.fn(async () => []);
  hostConnectionPullHostRootfsImageMock = jest.fn(async ({ image }: any) => ({
    image,
    display_name: image,
    state: "ready",
    backend: "release",
    local_bytes: 0,
    deleted: false,
    last_used_at: null,
    last_released_at: null,
    remote_cache: null,
  }));
  hostConnectionDeleteHostRootfsImageMock = jest.fn(async () => ({
    removed: true,
  }));
  hostConnectionGcDeletedHostRootfsImagesMock = jest.fn(async () => ({
    items: [],
    removed_count: 0,
    removed_bytes_total: 0,
  }));
  hostConnectionSetHostExamConfigMock = jest.fn(async () => ({
    eligible: true,
  }));
  hostConnectionListHostSshAuthorizedKeysMock = jest.fn(async () => ({
    host_id: HOST_ID,
    user: "user",
    home: "/home/user",
    path: "/home/user/.ssh/authorized_keys",
    keys: [],
  }));
  hostConnectionAddHostSshAuthorizedKeyMock = jest.fn(async () => ({
    host_id: HOST_ID,
    user: "user",
    home: "/home/user",
    path: "/home/user/.ssh/authorized_keys",
    keys: ["ssh-ed25519 AAAATEST test"],
    added: true,
  }));
  hostConnectionRemoveHostSshAuthorizedKeyMock = jest.fn(async () => ({
    host_id: HOST_ID,
    user: "user",
    home: "/home/user",
    path: "/home/user/.ssh/authorized_keys",
    keys: [],
    removed: true,
  }));
  hostConnectionListHostRuntimeDeploymentsMock = jest.fn(async () => []);
  hostConnectionSetHostRuntimeDeploymentsMock = jest.fn(async () => []);
  hostConnectionGetHostManagedComponentStatusMock = jest.fn(async () => []);
  hostConnectionGetBackupConfigMock = jest.fn();
  hostConnectionGetProjectOwnerEffectiveLimitsMock = jest.fn();
  hostConnectionGetAccountEffectiveLimitsMock = jest.fn();
  getBackupConfigLocalInternalMock = jest.fn();
  getProjectBackupIndexesLocalInternalMock = jest.fn(async () => []);
  syncProjectBackupIndexesLocalInternalMock = jest.fn(async () => undefined);
  deleteProjectBackupIndexLocalInternalMock = jest.fn(async () => undefined);
  recordProjectBackupLocalInternalMock = jest.fn(async () => undefined);
  recordProjectBackupIndexLocalInternalMock = jest.fn(async () => undefined);
  refreshCloudCatalogNowMock = jest.fn(async () => undefined);
  bumpReconcileMock = jest.fn(async () => undefined);
  runReconcileOnceMock = jest.fn(async () => ({
    ran: true,
    next_at: new Date("2026-01-01T00:00:00Z"),
  }));
  listCloudOrphanInstancesMock = jest.fn(async () => ({
    orphans: [],
    regions_without_answer: [],
  }));
  logCloudVmEventMock = jest.fn(async () => undefined);
});

afterAll(() => {
  global.fetch = originalFetch;
});

const SUMMARY_ROW = {
  host_id: HOST_ID,
  total: "4",
  provisioned: "3",
  running: "1",
  provisioned_up_to_date: "1",
  provisioned_needs_backup: "1",
};

const PROJECT_ROWS_PAGE_1 = [
  {
    project_id: "proj-3",
    title: "Gamma",
    state: "running",
    provisioned: true,
    last_edited: new Date("2026-01-03T00:00:00Z"),
    last_backup: new Date("2026-01-02T00:00:00Z"),
    needs_backup: true,
    collab_count: "2",
  },
  {
    project_id: "proj-2",
    title: "Beta",
    state: "off",
    provisioned: true,
    last_edited: new Date("2026-01-02T00:00:00Z"),
    last_backup: new Date("2026-01-01T00:00:00Z"),
    needs_backup: true,
    collab_count: "1",
  },
  {
    project_id: "proj-1",
    title: "Alpha",
    state: "off",
    provisioned: false,
    last_edited: new Date("2026-01-01T00:00:00Z"),
    last_backup: null,
    needs_backup: false,
    collab_count: "3",
  },
];

const PROJECT_ROWS_PAGE_2 = [
  {
    project_id: "proj-0",
    title: "Delta",
    state: "off",
    provisioned: true,
    last_edited: new Date("2026-01-01T00:00:00Z"),
    last_backup: new Date("2026-01-01T00:00:00Z"),
    needs_backup: false,
    collab_count: "0",
  },
];

const LOCAL_HOST_PROJECT_ROWS = [
  ...PROJECT_ROWS_PAGE_1,
  ...PROJECT_ROWS_PAGE_2,
];

describe("hosts.listHostProjects", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    process.env.COCALC_BAY_ID = "bay-0";
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1,bay-2";
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    projectHostAuthTokenIssueMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => null);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    setProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              region: "us-west1",
              metadata: {
                owner: ACCOUNT_ID,
                machine: { cloud: "gcp", region: "us-west1" },
              },
              last_seen: new Date("2026-01-05T00:00:00Z"),
            },
          ],
        };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return { rows: [SUMMARY_ROW] };
      }
      if (sql.includes("LEFT(COALESCE(title")) {
        return { rows: LOCAL_HOST_PROJECT_ROWS };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("paginates with cursor", async () => {
    const { listHostProjects } = await import("./hosts");
    const first = await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 2,
    });
    expect(first.rows).toHaveLength(2);
    expect(first.next_cursor).toBeDefined();
    const second = await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 2,
      cursor: first.next_cursor,
    });
    expect(second.rows).toHaveLength(2);
    expect(second.next_cursor).toBeUndefined();
  });

  it("adds the risk filter when requested", async () => {
    const listSqls: string[] = [];
    const listParams: any[][] = [];
    queryMock.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return { rows: [SUMMARY_ROW] };
      }
      if (sql.includes("LEFT(COALESCE(title")) {
        listSqls.push(sql);
        listParams.push(params);
        return { rows: PROJECT_ROWS_PAGE_1.slice(0, 1) };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { listHostProjects } = await import("./hosts");
    await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 1,
      risk_only: false,
    });
    await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 1,
      risk_only: true,
    });
    const [baseSql, riskSql] = listSqls;
    expect(baseSql).toBeDefined();
    expect(riskSql).toBeDefined();
    const baseCount = (baseSql.match(/last_backup IS NULL/g) || []).length;
    const riskCount = (riskSql.match(/last_backup IS NULL/g) || []).length;
    expect(riskCount).toBeGreaterThan(baseCount);
    expect(listParams[0]).toEqual([HOST_ID, 5]);
    expect(listParams[1]).toEqual([HOST_ID, 5]);
    expect(riskSql).toContain("INTERVAL '1 minute'");
  });

  it("adds a fail-closed free-project filter when requested", async () => {
    const listSqls: string[] = [];
    queryMock.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return { rows: [SUMMARY_ROW] };
      }
      if (sql.includes("LEFT(COALESCE(title")) {
        listSqls.push(sql);
        return { rows: PROJECT_ROWS_PAGE_1.slice(0, 1) };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { listHostProjects } = await import("./hosts");
    await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 1,
      free_only: false,
    });
    await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 1,
      free_only: true,
    });

    expect(listSqls).toHaveLength(2);
    expect(listSqls[0]).not.toContain("shared_compute_priority");
    expect(listSqls[1]).toContain(
      "jsonb_typeof(run_quota->'shared_compute_priority') = 'number'",
    );
    expect(listSqls[1]).toContain("ELSE 0");
    expect(listSqls[1]).toContain("END = 0");
  });

  it("adds state filters when requested", async () => {
    const listSqls: string[] = [];
    queryMock.mockImplementation(async (sql: string, _params: any[]) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return { rows: [SUMMARY_ROW] };
      }
      if (sql.includes("LEFT(COALESCE(title")) {
        listSqls.push(sql);
        return { rows: PROJECT_ROWS_PAGE_1.slice(0, 1) };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { listHostProjects } = await import("./hosts");
    await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 1,
      state_filter: "running",
    });
    await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 1,
      state_filter: "stopped",
    });
    await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 1,
      state_filter: "unprovisioned",
    });
    await listHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      limit: 1,
      project_state: "opened",
    });

    const [runningSql, stoppedSql, unprovisionedSql, exactStateSql] = listSqls;
    expect(runningSql).toContain("IN ('running','starting')");
    expect(stoppedSql).toContain("provisioned IS TRUE AND NOT");
    expect(unprovisionedSql).toContain("provisioned IS NOT TRUE");
    expect(exactStateSql).toContain("COALESCE(state->>'state', '') =");
  });

  afterEach(() => {
    delete process.env.LOGS;
    delete process.env.COCALC_BAY_ID;
    delete process.env.COCALC_CLUSTER_BAY_IDS;
  });
});

describe("hosts.createHost", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    process.env.COCALC_BAY_ID = "bay-0";
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1,bay-2";
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      class: "member",
      entitlements: {
        features: { create_hosts: true },
        usage_limits: {
          prepaid_host_usage_limit_5h_usd: 300,
          prepaid_host_usage_limit_7d_usd: 1000,
        },
      },
      effective_limits: {
        prepaid_host_usage_limit_5h_usd: 300,
        prepaid_host_usage_limit_7d_usd: 1000,
      },
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    projectHostAuthTokenIssueMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => null);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    setProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));
  });

  afterEach(() => {
    delete process.env.LOGS;
  });

  it("does not snapshot site bootstrap defaults into new host metadata", async () => {
    let insertedMetadata: any;
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_bootstrap_channel: "latest",
      project_hosts_bootstrap_version: "bootstrap-v1",
    }));
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("INSERT INTO project_hosts")) {
        insertedMetadata = params[4];
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO cloud_vm_work")) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: params[0],
              name: "host-name",
              region: "us-central1",
              status: "starting",
              metadata: insertedMetadata,
              bay_id: "bay-0",
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { createHost } = await import("./hosts");
    await createHost({
      account_id: ACCOUNT_ID,
      name: "host-name",
      region: "us-central1",
      size: "small",
      machine: { cloud: "local", metadata: {} },
    });

    expect(insertedMetadata.bootstrap_channel).toBeUndefined();
    expect(insertedMetadata.bootstrap_version).toBeUndefined();
  });

  it("stores a self-host ssh target in canonical form (057)", async () => {
    let insertedMetadata: any;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("INSERT INTO project_hosts")) {
        insertedMetadata = params[4];
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO cloud_vm_work")) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: params[0],
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: insertedMetadata,
              bay_id: "bay-0",
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { createHost } = await import("./hosts");
    await createHost({
      account_id: ACCOUNT_ID,
      name: "host-name",
      region: "us-central1",
      size: "small",
      machine: {
        cloud: "local",
        metadata: { self_host_ssh_target: "  ubuntu@[2001:db8::1]:022 " },
      },
    });
    expect(insertedMetadata.machine.metadata.self_host_ssh_target).toBe(
      "ubuntu@[2001:db8::1]:22",
    );
  });

  it("preserves explicit per-host bootstrap overrides", async () => {
    let insertedMetadata: any;
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_bootstrap_channel: "latest",
      project_hosts_bootstrap_version: "bootstrap-v1",
    }));
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("INSERT INTO project_hosts")) {
        insertedMetadata = params[4];
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO cloud_vm_work")) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: params[0],
              name: "host-name",
              region: "us-central1",
              status: "starting",
              metadata: insertedMetadata,
              bay_id: "bay-0",
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { createHost } = await import("./hosts");
    await createHost({
      account_id: ACCOUNT_ID,
      name: "host-name",
      region: "us-central1",
      size: "small",
      machine: {
        cloud: "local",
        metadata: {
          bootstrap_channel: "staging",
          bootstrap_version: "bootstrap-v2",
        },
      },
    });

    expect(insertedMetadata.bootstrap_channel).toBe("staging");
    expect(insertedMetadata.bootstrap_version).toBe("bootstrap-v2");
  });

  it("requires fresh auth for browser host creation when browser_id is provided", async () => {
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("INSERT INTO project_hosts")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO cloud_vm_work")) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: params[0],
              name: "host-name",
              region: "us-central1",
              status: "starting",
              metadata: { owner: ACCOUNT_ID, size: "small", machine: {} },
              bay_id: "bay-0",
            },
          ],
        };
      }
      if (sql.includes("FROM cloud_catalog_cache")) {
        return {
          rows: [
            {
              payload: {
                fetched_at: "2026-05-09T00:00:00.000Z",
                service_id: "6F81-5844-456A",
                families: {
                  e2: {
                    cpu: { "us-central1": 0.021 },
                    ram: { "us-central1": 0.0028 },
                    spot_cpu: { "us-central1": 0.0063 },
                    spot_ram: { "us-central1": 0.00084 },
                  },
                },
                gpus: {},
                disks: {},
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");

    const { createHost } = await import("./hosts");
    await createHost({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      name: "host-name",
      region: "us-central1",
      size: "small",
      machine: { cloud: "gcp", machine_type: "e2-standard-4", metadata: {} },
    });

    expect(getBrowserAuthSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
    });
    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
  });

  it("rejects self-hosted host creation for non-admins", async () => {
    isAdminMock = jest.fn(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      throw new Error(`unexpected query: ${sql}`);
    });
    const { createHost } = await import("./hosts");

    await expect(
      createHost({
        account_id: ACCOUNT_ID,
        name: "self-hosted",
        region: "pending",
        size: "custom",
        machine: { cloud: "self-host", metadata: {} },
      }),
    ).rejects.toThrow("self-hosted hosts are limited to admins");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("rejects local host creation for non-admins (057)", async () => {
    isAdminMock = jest.fn(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      throw new Error(`unexpected query: ${sql}`);
    });
    const { createHost } = await import("./hosts");

    await expect(
      createHost({
        account_id: ACCOUNT_ID,
        name: "local",
        region: "pending",
        size: "custom",
        machine: { cloud: "local", metadata: {} },
      }),
    ).rejects.toThrow("local hosts are limited to admins");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("rejects machine ssh fields that are not allowed, for every cloud (057)", async () => {
    isAdminMock = jest.fn(async () => true);
    queryMock = jest.fn(async (sql: string) => {
      throw new Error(`unexpected query: ${sql}`);
    });
    const { createHost } = await import("./hosts");
    const cases: [string, any, string][] = [
      ["gcp", { ssh_user: "-oProxyCommand=touch /tmp/x" }, "ssh_user"],
      ["gcp", { ssh_user: "Ubuntu" }, "ssh_user"],
      ["local", { ssh_user: "x;id" }, "ssh_user"],
      ["gcp", { public_ip: "169.254.169.254" }, "public_ip"],
      ["local", { public_ip: "-oProxyCommand=id" }, "public_ip"],
      ["lambda", { public_ip: "host.example.com" }, "public_ip"],
      [
        "self-host",
        { self_host_ssh_target: "-oProxyCommand=id" },
        "self_host_ssh_target",
      ],
      [
        "self-host",
        { self_host_ssh_target: "u@-oProxyCommand=id" },
        "self_host_ssh_target",
      ],
    ];
    for (const [cloud, metadata, field] of cases) {
      await expect(
        createHost({
          account_id: ACCOUNT_ID,
          name: "h",
          region: "pending",
          size: "custom",
          machine: { cloud, metadata },
        }),
      ).rejects.toThrow(field);
    }
    expect(queryMock).not.toHaveBeenCalled();
  });

  it.each([
    "startHost",
    "startHostInternal",
    "queueHostStop",
    "stopHostInternal",
    "restartHostInternal",
  ])(
    "%s of a Hyperstack project host (turned off in this version): refused before anything is changed",
    async (fn) => {
      getServerSettingsMock = jest.fn(async () => ({
        project_hosts_hyperstack_enabled: true,
      }));
      const writes: string[] = [];
      queryMock = jest.fn(async (sql: string) => {
        if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
          return {
            rows: [
              {
                id: HOST_ID,
                name: "hs",
                region: "CANADA-1",
                status: "running",
                metadata: {
                  owner: ACCOUNT_ID,
                  machine: { cloud: "hyperstack" },
                },
              },
            ],
          };
        }
        if (!/^\s*SELECT/i.test(sql)) writes.push(sql);
        return { rows: [] };
      });
      const api = (await import("./hosts")) as any;
      await expect(
        api[fn]({ account_id: ACCOUNT_ID, id: HOST_ID }),
      ).rejects.toThrow(/Hyperstack project hosts are turned off/);
      expect(createLroMock).not.toHaveBeenCalled();
      expect(eraseActiveExamRunBeforeHostStopLocalMock).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    },
  );

  it("refuses to start a local host for non-admins (057)", async () => {
    isAdminMock = jest.fn(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "local",
              region: "pending",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "local",
                  metadata: { ssh_user: "local", public_ip: "10.0.0.5" },
                },
              },
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { startHost, startHostInternal } = await import("./hosts");
    await expect(
      startHost({ account_id: ACCOUNT_ID, id: HOST_ID }),
    ).rejects.toThrow("local hosts are limited to admins");
    expect(createLroMock).not.toHaveBeenCalled();
    // the start worker checks again, for a start queued some other way
    await expect(
      startHostInternal({ account_id: ACCOUNT_ID, id: HOST_ID }),
    ).rejects.toThrow("local hosts are limited to admins");
  });

  it("rejects self-hosted host creation when disabled in site settings", async () => {
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_self_host_alpha_enabled: false,
    }));
    queryMock = jest.fn(async (sql: string) => {
      throw new Error(`unexpected query: ${sql}`);
    });
    const { createHost } = await import("./hosts");

    await expect(
      createHost({
        account_id: ACCOUNT_ID,
        name: "self-hosted",
        region: "pending",
        size: "custom",
        machine: { cloud: "self-host", metadata: {} },
      }),
    ).rejects.toThrow(
      "self-hosted project hosts are disabled in site settings",
    );
    expect(queryMock).not.toHaveBeenCalled();
  });
});

describe("hosts.getCatalog", () => {
  beforeEach(() => {
    isAdminMock = jest.fn(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("rejects self-hosted catalog access for non-admins", async () => {
    const { getCatalog } = await import("./hosts");

    await expect(
      getCatalog({
        account_id: ACCOUNT_ID,
        provider: "self-host",
      }),
    ).rejects.toThrow("self-hosted hosts are limited to admins");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("replaces cached Nebius capacity with fresh provider advice", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM cloud_catalog_cache")) {
        return {
          rows: [
            {
              kind: "instance_types",
              scope: "global",
              payload: [{ name: "1gpu-24vcpu-218gb" }],
            },
            {
              kind: "capacity_advice",
              scope: "global",
              payload: [{ region: "stale" }],
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const freshCapacity = [
      {
        region: "us-central1",
        platform: "gpu-rtx6000",
        machine_type: "1gpu-24vcpu-218gb",
      },
    ];
    getNebiusComputeCapacityAdviceMock.mockResolvedValue(freshCapacity);
    const { getCatalog } = await import("./hosts");

    const catalog = await getCatalog({
      account_id: ACCOUNT_ID,
      provider: "nebius",
    });

    expect(
      catalog.entries.filter(({ kind }) => kind === "capacity_advice"),
    ).toEqual([
      {
        kind: "capacity_advice",
        scope: "global",
        payload: freshCapacity,
      },
    ]);
    expect(catalog.entries.some(({ kind }) => kind === "instance_types")).toBe(
      true,
    );
  });

  it("keeps the base Nebius catalog when capacity advice fails", async () => {
    const rows = [
      {
        kind: "instance_types",
        scope: "global",
        payload: [{ name: "16vcpu-64gb" }],
      },
    ];
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM cloud_catalog_cache")) return { rows };
      throw new Error(`unexpected query: ${sql}`);
    });
    getNebiusComputeCapacityAdviceMock.mockRejectedValue(
      new Error("capacity unavailable"),
    );
    const { getCatalog } = await import("./hosts");

    await expect(
      getCatalog({ account_id: ACCOUNT_ID, provider: "nebius" }),
    ).resolves.toMatchObject({ entries: rows });
  });
});

describe("hosts browser fresh auth gating", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    process.env.COCALC_BAY_ID = "bay-0";
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1,bay-2";
    isAdminMock = jest.fn(async () => false);
    isBannedMock = jest.fn(async () => false);
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_funding_mode: "account-prepaid",
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    getBrowserAuthSessionHashMock = jest.fn(() => undefined);
  });

  it("rejects browser host start without a fresh-auth browser session", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { startHost } = await import("./hosts");
    await expect(
      startHost({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({
      code: "fresh_auth_required",
    });
  });

  it("checks fresh auth before host machine updates when browser_id is provided", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                  metadata: { cpu: 4, ram_gb: 16 },
                },
                pricing_model: "on_demand",
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");

    const { updateHostMachine } = await import("./hosts");
    await updateHostMachine({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      id: HOST_ID,
    });

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
  });

  it("refuses Nebius Spot for a project host machine update (#684)", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "eu-north1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "nebius",
                  machine_type: "gpu-h100-sxm-1gpu",
                  metadata: { cpu: 16, ram_gb: 200 },
                },
                pricing_model: "on_demand",
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");

    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        id: HOST_ID,
        pricing_model: "spot",
      }),
    ).rejects.toThrow(/Nebius Spot/);
  });

  it("rejects self-hosted host machine updates for non-admins", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "pending",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "self-host",
                  metadata: {},
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        disk_gb: 100,
      }),
    ).rejects.toThrow("self-hosted hosts are limited to admins");
  });

  it("rejects local host machine updates for non-admins (057)", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "pending",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: { cloud: "local", metadata: {} },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({ account_id: ACCOUNT_ID, id: HOST_ID, disk_gb: 100 }),
    ).rejects.toThrow("local hosts are limited to admins");
  });

  it("rejects switching a host to local for non-admins (057)", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-west1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: { cloud: "gcp", metadata: {} },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        cloud: "local",
      }),
    ).rejects.toThrow("local hosts are limited to admins");
  });

  it("stores an updated self-host ssh target in canonical form (057)", async () => {
    isAdminMock = jest.fn(async () => true);
    const seen: string[] = [];
    let stored: any;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      seen.push(sql.replace(/\s+/g, " ").slice(0, 80));
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "pending",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "self-host",
                  metadata: { self_host_ssh_target: "old@10.0.0.1" },
                },
              },
            },
          ],
        };
      }
      if (/UPDATE project_hosts/.test(sql)) {
        for (const p of params ?? []) {
          const m = typeof p === "string" ? safeJson(p) : p;
          const t = m?.machine?.metadata?.self_host_ssh_target;
          if (t != null) stored = t;
        }
      }
      return { rows: [] };
    });
    const { updateHostMachine } = await import("./hosts");
    await updateHostMachine({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      self_host_ssh_target: "  ubuntu@[2001:db8::1]:022 ",
    }).catch((err) => {
      throw new Error(`${err}\n${seen.join("\n")}`);
    });
    expect(stored).toBe("ubuntu@[2001:db8::1]:22");
  });

  it("rejects a self-host ssh target that is not allowed (057)", async () => {
    isAdminMock = jest.fn(async () => true);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "pending",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: { cloud: "self-host", metadata: {} },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { updateHostMachine } = await import("./hosts");
    for (const target of [
      "-oProxyCommand=touch /tmp/x",
      "user@-oProxyCommand=id",
      "User@host",
      "user@host:0",
      "user@169.254.169.254",
    ]) {
      await expect(
        updateHostMachine({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          self_host_ssh_target: target,
        }),
      ).rejects.toThrow("self_host_ssh_target");
    }
  });

  it("rejects converting a host to self-hosted when disabled", async () => {
    isAdminMock = jest.fn(async () => true);
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_self_host_alpha_enabled: false,
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-west1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: { cloud: "gcp", metadata: {} },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        session_hash: "session-hash",
        cloud: "self-host",
      }),
    ).rejects.toThrow(
      "self-hosted project hosts are disabled in site settings",
    );
  });

  it("rejects explicit GCP standard persistent disk updates", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-west1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  disk_type: "balanced",
                  metadata: {},
                },
                pricing_model: "on_demand",
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        disk_type: "standard",
      }),
    ).rejects.toThrow("GCP standard persistent disks are not supported");
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("UPDATE project_hosts"),
      expect.anything(),
    );
  });

  it("adds shared scratch to an already provisioned host", async () => {
    const ensureSharedScratchDisk = jest.fn(async (runtime: any) => ({
      ...runtime,
      metadata: {
        ...(runtime.metadata ?? {}),
        diskIds: { scratch: "scratch-disk" },
        shared_disk_id: "scratch-disk",
        shared_disk_name: "host-name-scratch",
      },
    }));
    getProviderContextMock = jest.fn(async () => ({
      entry: {
        provider: {
          ensureSharedScratchDisk,
        },
      },
      creds: { token: "provider-creds" },
    }));
    const initialMetadata = {
      owner: ACCOUNT_ID,
      runtime: { instance_id: "nebius-instance", metadata: {} },
      machine: {
        cloud: "nebius",
        disk_gb: 200,
        machine_type: "cpu-d3",
        metadata: { cpu: 4, ram_gb: 16 },
      },
      pricing_model: "on_demand",
    };
    let savedMetadata: any;
    queryMock = jest.fn(async (sql: string, params?: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: savedMetadata ?? initialMetadata,
            },
          ],
        };
      }
      if (sql.includes("UPDATE project_hosts SET region=$2")) {
        savedMetadata = params?.[2];
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await updateHostMachine({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      shared_disk_gb: 100,
    });

    expect(ensureSharedScratchDisk).toHaveBeenCalledWith(
      expect.objectContaining({
        instance_id: "nebius-instance",
      }),
      expect.objectContaining({
        shared_disk_gb: 186,
        shared_disk_type: "ssd",
      }),
      { token: "provider-creds" },
    );
    expect(savedMetadata.machine.shared_disk_gb).toBe(186);
    expect(savedMetadata.runtime.metadata.shared_disk_id).toBe("scratch-disk");
  });

  it("records shared scratch config for an off host without provider calls", async () => {
    getProviderContextMock = jest.fn(async () => {
      throw new Error("provider context should not be needed");
    });
    const initialMetadata = {
      owner: ACCOUNT_ID,
      machine: {
        cloud: "nebius",
        disk_gb: 200,
        machine_type: "cpu-d3",
        metadata: { cpu: 4, ram_gb: 16 },
      },
      pricing_model: "on_demand",
    };
    let savedMetadata: any;
    queryMock = jest.fn(async (sql: string, params?: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: savedMetadata ?? initialMetadata,
            },
          ],
        };
      }
      if (sql.includes("UPDATE project_hosts SET region=$2")) {
        savedMetadata = params?.[2];
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await updateHostMachine({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      shared_disk_gb: 100,
    });

    expect(getProviderContextMock).not.toHaveBeenCalled();
    expect(savedMetadata.machine.shared_disk_gb).toBe(186);
    expect(savedMetadata.machine.shared_disk_type).toBe("ssd");
    expect(savedMetadata.machine.metadata.shared_disk_mount).toBe(
      "/mnt/cocalc-scratch",
    );
  });

  it("rejects shared scratch disks above the backend cap on update", async () => {
    getProviderContextMock = jest.fn(async () => {
      throw new Error("provider context should not be needed");
    });
    const initialMetadata = {
      owner: ACCOUNT_ID,
      machine: {
        cloud: "nebius",
        disk_gb: 200,
        machine_type: "cpu-d3",
        metadata: { cpu: 4, ram_gb: 16 },
      },
      pricing_model: "on_demand",
    };
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: initialMetadata,
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        shared_disk_gb: 20000,
      }),
    ).rejects.toThrow("shared_disk_gb must be at most 10,044 GB");
    expect(getProviderContextMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("UPDATE project_hosts"),
      expect.anything(),
    );
  });

  it("rejects shared scratch auto-grow above the backend caps", async () => {
    getProviderContextMock = jest.fn(async () => {
      throw new Error("provider context should not be needed");
    });
    const initialMetadata = {
      owner: ACCOUNT_ID,
      machine: {
        cloud: "gcp",
        disk_gb: 200,
        shared_disk_gb: 100,
        shared_disk_type: "balanced",
        machine_type: "e2-standard-4",
        metadata: { cpu: 4, ram_gb: 16 },
      },
      pricing_model: "on_demand",
    };
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: initialMetadata,
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        shared_scratch_auto_grow_enabled: true,
        shared_scratch_auto_grow_max_disk_gb: 20000,
      }),
    ).rejects.toThrow(
      "shared scratch auto-grow max disk must be at most 10,044 GB",
    );
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        shared_scratch_auto_grow_enabled: true,
        shared_scratch_auto_grow_growth_step_gb: 3000,
      }),
    ).rejects.toThrow(
      "shared scratch auto-grow growth step must be at most 2,000 GB",
    );
    expect(getProviderContextMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("UPDATE project_hosts"),
      expect.anything(),
    );
  });

  it("grows an existing shared scratch disk in the provider and host filesystem", async () => {
    const resizeSharedScratchDisk = jest.fn(async () => undefined);
    const growSharedScratch = jest.fn(async () => ({ ok: true }));
    routedHostControlClientMock = jest.fn(async () => ({
      growSharedScratch,
    }));
    getProviderContextMock = jest.fn(async () => ({
      entry: {
        provider: {
          resizeSharedScratchDisk,
        },
      },
      creds: { token: "provider-creds" },
    }));
    const initialMetadata = {
      owner: ACCOUNT_ID,
      runtime: { instance_id: "nebius-instance" },
      machine: {
        cloud: "nebius",
        disk_gb: 200,
        shared_disk_gb: 100,
        shared_disk_type: "ssd",
        machine_type: "cpu-d3",
        metadata: { cpu: 4, ram_gb: 16 },
      },
      pricing_model: "on_demand",
    };
    let savedMetadata: any;
    queryMock = jest.fn(async (sql: string, params?: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              metadata: savedMetadata ?? initialMetadata,
            },
          ],
        };
      }
      if (sql.includes("UPDATE project_hosts SET region=$2")) {
        savedMetadata = params?.[2];
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await updateHostMachine({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      shared_disk_gb: 150,
    });

    expect(resizeSharedScratchDisk).toHaveBeenCalledWith(
      initialMetadata.runtime,
      186,
      { token: "provider-creds" },
    );
    expect(growSharedScratch).toHaveBeenCalledWith({ disk_gb: 186 });
    expect(savedMetadata.machine.shared_disk_gb).toBe(186);
    expect(logCloudVmEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        vm_id: HOST_ID,
        action: "update_config",
        status: "success",
      }),
    );
  });

  describe("machine changes on a stopped GCP host", () => {
    const initialMetadata = () => ({
      owner: ACCOUNT_ID,
      runtime: {
        provider: "gcp",
        instance_id: "cocalc-host-1",
        zone: "us-west1-a",
        metadata: { machine_type: "t2d-standard-8", gpu_count: 0 },
      },
      machine: {
        cloud: "gcp",
        zone: "us-west1-a",
        disk_gb: 200,
        disk_type: "balanced",
        machine_type: "t2d-standard-8",
        metadata: { cpu: 8, ram_gb: 32 },
      },
      pricing_model: "on_demand",
    });
    const setup = (updateMachine: jest.Mock) => {
      getProviderContextMock = jest.fn(async () => ({
        entry: { provider: { updateMachine } },
        creds: { token: "provider-creds" },
      }));
      const saved: {
        metadata?: any;
        pending: (string | null)[];
        failFinalWrite?: boolean;
        // what a re-read of the row finds after the final write failed
        durable?: "committed" | "not-committed" | "unreadable";
        settledRuntime?: any;
      } = { pending: [] };
      queryMock = jest.fn(async (sql: string, params?: any[]) => {
        if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
          return {
            rows: [
              {
                id: HOST_ID,
                name: "host-name",
                region: "us-west1",
                status: "off",
                metadata: saved.metadata ?? initialMetadata(),
              },
            ],
          };
        }
        if (sql.includes("'{machine_change_pending}'")) {
          saved.pending.push(params?.[1]);
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("SELECT metadata FROM project_hosts")) {
          if (saved.durable === "unreadable") {
            throw new Error("connection refused");
          }
          return {
            rows: [
              {
                metadata:
                  saved.durable === "committed"
                    ? { machine: { machine_type: "t2d-standard-16" } }
                    : { machine_change_pending: { at: "now" } },
              },
            ],
          };
        }
        if (sql.includes("jsonb_set(metadata - 'machine_change_pending'")) {
          saved.pending.push(null);
          saved.settledRuntime = JSON.parse(params?.[1]);
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("metadata - 'machine_change_pending'")) {
          saved.pending.push(null);
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("UPDATE project_hosts SET region=$2")) {
          if (saved.failFinalWrite) {
            throw new Error("connection terminated unexpectedly");
          }
          saved.metadata = params?.[2];
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("FROM account_impersonation_sessions")) {
          return { rows: [] };
        }
        throw new Error(`unexpected query: ${sql}`);
      });
      return saved;
    };

    it("changes the instance in place and keeps the boot disk", async () => {
      const updateMachine = jest.fn(async (runtime: any) => ({
        ...runtime,
        metadata: { ...runtime.metadata, machine_type: "t2d-standard-16" },
      }));
      const saved = setup(updateMachine);
      const { updateHostMachine } = await import("./hosts");
      await updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        machine_type: "t2d-standard-16",
      });

      expect(updateMachine).toHaveBeenCalledWith(
        expect.objectContaining({ instance_id: "cocalc-host-1" }),
        expect.objectContaining({
          metadata: { machine_type: "t2d-standard-16" },
        }),
        { token: "provider-creds" },
      );
      expect(saved.metadata.reprovision_required).toBeUndefined();
      expect(saved.metadata.machine.machine_type).toBe("t2d-standard-16");
      expect(saved.metadata.runtime.metadata.machine_type).toBe(
        "t2d-standard-16",
      );
      expect(logCloudVmEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "update_config",
          spec: expect.objectContaining({ machine_change: "in_place" }),
        }),
      );
    });

    it("recreates at the next start only when GCP can't change it in place", async () => {
      const updateMachine = jest.fn(async () => {
        throw Object.assign(
          new Error(
            "this machine change needs a new instance: the target machine type c3-standard-8 is not a first or second generation x86 series",
          ),
          { code: "machine_change_requires_new_instance" },
        );
      });
      const saved = setup(updateMachine);
      const { updateHostMachine } = await import("./hosts");
      await updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        machine_type: "c3-standard-8",
      });

      expect(saved.metadata.reprovision_required).toBe(true);
      expect(saved.metadata.machine.machine_type).toBe("c3-standard-8");
      expect(logCloudVmEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          spec: expect.objectContaining({
            machine_change: "recreate_at_next_start",
            reason: expect.stringContaining("c3-standard-8"),
          }),
        }),
      );
    });

    it("removes a GPU instead of falling back to the legacy default GPU", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      const base = initialMetadata();
      saved.metadata = {
        ...base,
        gpu: true,
        machine: {
          ...base.machine,
          machine_type: "n1-standard-8",
          gpu_type: "nvidia-tesla-t4",
          gpu_count: 1,
        },
      };
      const { updateHostMachine } = await import("./hosts");
      await updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        gpu_type: "none",
      });

      expect(updateMachine).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          gpu: undefined,
          metadata: { machine_type: "n1-standard-8" },
        }),
        { token: "provider-creds" },
      );
      expect(saved.metadata.gpu).toBe(false);
      expect(saved.metadata.reprovision_required).toBeUndefined();
    });

    it("refuses a second change while one is being applied", async () => {
      let finish!: () => void;
      const updateMachine = jest.fn(
        (runtime: any) =>
          new Promise((resolve) => {
            finish = () => resolve(runtime);
          }),
      );
      setup(updateMachine);
      const { updateHostMachine } = await import("./hosts");
      const first = updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        machine_type: "t2d-standard-16",
      });
      for (let i = 0; i < 50 && updateMachine.mock.calls.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(updateMachine).toHaveBeenCalledTimes(1);
      await expect(
        updateHostMachine({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
          machine_type: "t2d-standard-4",
        }),
      ).rejects.toMatchObject({ code: "host_machine_change_in_progress" });
      finish();
      await first;
      expect(updateMachine).toHaveBeenCalledTimes(1);
      expect(heldHostLocks.size).toBe(0);
    });

    it("refuses while a start or delete is pending for the host", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      listLroMock = jest.fn(async () => [
        { op_id: "op-1", kind: "host-delete", status: "queued" },
      ]);
      const { updateHostMachine } = await import("./hosts");
      await expect(
        updateHostMachine({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
          machine_type: "t2d-standard-16",
        }),
      ).rejects.toMatchObject({ code: "host_operation_pending" });
      expect(updateMachine).not.toHaveBeenCalled();
      expect(saved.metadata).toBeUndefined();
      expect(heldHostLocks.size).toBe(0);
    });

    it("records the change as pending before touching the VM, and clears it", async () => {
      const order: string[] = [];
      const updateMachine = jest.fn(async (runtime: any) => {
        order.push("updateMachine");
        return runtime;
      });
      const saved = setup(updateMachine);
      const query = queryMock;
      queryMock = jest.fn(async (sql: string, params?: any[]) => {
        if (sql.includes("'{machine_change_pending}'")) order.push("pending");
        if (sql.includes("UPDATE project_hosts SET region=$2"))
          order.push("final");
        return await query(sql, params);
      });
      const { updateHostMachine } = await import("./hosts");
      await updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        machine_type: "t2d-standard-16",
      });
      expect(order).toEqual(["pending", "updateMachine", "final"]);
      expect(JSON.parse(saved.pending[0]!)).toMatchObject({
        from: { machine_type: "t2d-standard-8" },
        to: { machine_type: "t2d-standard-16" },
      });
      expect(saved.metadata.machine_change_pending).toBeUndefined();
    });

    it("changes the VM back when the change can't be recorded", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      saved.failFinalWrite = true;
      saved.durable = "not-committed";
      const { updateHostMachine } = await import("./hosts");
      await expect(
        updateHostMachine({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
          machine_type: "t2d-standard-16",
        }),
      ).rejects.toMatchObject({
        code: "host_machine_change_unfinished",
        message: expect.stringContaining("the VM was changed back"),
      });
      expect(updateMachine).toHaveBeenCalledTimes(2);
      expect(updateMachine.mock.calls[1][1]).toMatchObject({
        metadata: { machine_type: "t2d-standard-8" },
      });
      // changed back, so the pending mark is cleared too
      expect(saved.pending).toHaveLength(2);
      expect(saved.pending[1]).toBeNull();
    });

    it("doesn't change the VM back when the final write did commit", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      saved.failFinalWrite = true;
      saved.durable = "committed";
      const { updateHostMachine } = await import("./hosts");
      await updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        machine_type: "t2d-standard-16",
      });
      expect(updateMachine).toHaveBeenCalledTimes(1);
    });

    it("leaves the VM and the pending mark when it can't tell whether the write committed", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      saved.failFinalWrite = true;
      saved.durable = "unreadable";
      const { updateHostMachine } = await import("./hosts");
      await expect(
        updateHostMachine({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
          machine_type: "t2d-standard-16",
        }),
      ).rejects.toMatchObject({
        code: "host_machine_change_unfinished",
        message: expect.stringContaining("not known"),
      });
      expect(updateMachine).toHaveBeenCalledTimes(1);
      expect(saved.pending).toHaveLength(1);
    });

    it("settles an unfinished change from a request that changes nothing", async () => {
      const updateMachine = jest.fn(async (runtime: any) => ({
        ...runtime,
        metadata: { ...runtime.metadata, settled: true },
      }));
      const saved = setup(updateMachine);
      saved.metadata = {
        ...initialMetadata(),
        machine_change_pending: {
          from: { machine_type: "t2d-standard-8" },
          to: { machine_type: "t2d-standard-16" },
          at: "2026-10-27T00:00:00.000Z",
        },
      };
      const { updateHostMachine } = await import("./hosts");
      await updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
      });
      expect(updateMachine).toHaveBeenCalledWith(
        expect.objectContaining({ instance_id: "cocalc-host-1" }),
        expect.objectContaining({
          metadata: { machine_type: "t2d-standard-8" },
        }),
        { token: "provider-creds" },
      );
      expect(saved.pending).toEqual([null]);
      expect(saved.settledRuntime.metadata.settled).toBe(true);
    });

    it("keeps the pending mark through an update that doesn't touch the machine", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      saved.metadata = {
        ...initialMetadata(),
        machine_change_pending: { at: "2026-10-27T00:00:00.000Z" },
      };
      const { updateHostMachine } = await import("./hosts");
      await updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        auto_grow_enabled: true,
      });
      expect(updateMachine).not.toHaveBeenCalled();
      expect(saved.metadata.machine_change_pending).toEqual({
        at: "2026-10-27T00:00:00.000Z",
      });
    });

    it("settles the pending mark of a deprovisioned host without a VM", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      const base = initialMetadata();
      saved.metadata = {
        ...base,
        runtime: undefined,
        machine_change_pending: { at: "2026-10-27T00:00:00.000Z" },
      };
      const query = queryMock;
      queryMock = jest.fn(async (sql: string, params?: any[]) => {
        if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
          const result = await query(sql, params);
          return {
            rows: result.rows.map((r: any) => ({
              ...r,
              status: "deprovisioned",
            })),
          };
        }
        return await query(sql, params);
      });
      const { updateHostMachine, startHost } = await import("./hosts");
      await updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
      });
      expect(updateMachine).not.toHaveBeenCalled();
      expect(saved.pending).toEqual([null]);
      // and a deprovisioned host isn't blocked from starting by a mark
      await expect(
        startHost({ account_id: ACCOUNT_ID, id: HOST_ID }),
      ).rejects.not.toMatchObject({ code: "host_machine_change_unfinished" });
    });

    it("won't start a host internally whose machine change didn't finish", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      saved.metadata = {
        ...initialMetadata(),
        machine_change_pending: { at: "2026-10-27T00:00:00.000Z" },
      };
      const { startHostInternal } = await import("./hosts");
      await expect(
        startHostInternal({ account_id: ACCOUNT_ID, id: HOST_ID }),
      ).rejects.toMatchObject({ code: "host_machine_change_unfinished" });
    });

    it("clears the pending mark when the provider left the VM unchanged", async () => {
      const updateMachine = jest.fn(async () => {
        throw Object.assign(new Error("gcp.updateMachine failed: quota"), {
          unchanged: true,
        });
      });
      const saved = setup(updateMachine);
      const { updateHostMachine } = await import("./hosts");
      await expect(
        updateHostMachine({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
          machine_type: "t2d-standard-16",
        }),
      ).rejects.toThrow(/quota/);
      expect(saved.pending).toHaveLength(2);
      expect(saved.pending[1]).toBeNull();
    });

    it("won't start a host whose machine change didn't finish", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      saved.metadata = {
        ...initialMetadata(),
        machine_change_pending: {
          from: { machine_type: "t2d-standard-8" },
          to: { machine_type: "t2d-standard-16" },
          at: "2026-10-27T00:00:00.000Z",
        },
      };
      const { startHost } = await import("./hosts");
      await expect(
        startHost({ account_id: ACCOUNT_ID, id: HOST_ID }),
      ).rejects.toMatchObject({ code: "host_machine_change_unfinished" });
      expect(createLroMock).not.toHaveBeenCalled();
    });

    it("refuses a disk change in the same request as a machine change", async () => {
      const updateMachine = jest.fn(async (runtime: any) => runtime);
      const saved = setup(updateMachine);
      const { updateHostMachine } = await import("./hosts");
      await expect(
        updateHostMachine({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
          machine_type: "t2d-standard-16",
          disk_gb: 300,
        }),
      ).rejects.toMatchObject({ code: "host_machine_and_disk_change" });
      expect(updateMachine).not.toHaveBeenCalled();
      expect(saved.pending).toHaveLength(0);
      expect(saved.metadata).toBeUndefined();
    });

    it("leaves the host unchanged when the in-place change fails", async () => {
      const updateMachine = jest.fn(async () => {
        throw new Error(
          "gcp.updateMachine failed: ZONE_RESOURCE_POOL_EXHAUSTED; the instance was left stopped and unchanged",
        );
      });
      const saved = setup(updateMachine);
      const { updateHostMachine } = await import("./hosts");
      await expect(
        updateHostMachine({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
          machine_type: "t2d-standard-16",
        }),
      ).rejects.toThrow(/left stopped and unchanged/);
      expect(saved.metadata).toBeUndefined();
    });
  });

  it("blocks live shared scratch growth when the new rate has no billing runway", async () => {
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_funding_mode: "account-prepaid",
    }));
    estimateDedicatedHostRateMock = jest.fn(async () =>
      dedicatedHostRateEstimate("100"),
    );
    const resizeSharedScratchDisk = jest.fn(async () => undefined);
    const growSharedScratch = jest.fn(async () => ({ ok: true }));
    routedHostControlClientMock = jest.fn(async () => ({
      growSharedScratch,
    }));
    getProviderContextMock = jest.fn(async () => ({
      entry: {
        provider: {
          resizeSharedScratchDisk,
        },
      },
      creds: { token: "provider-creds" },
    }));
    const initialMetadata = {
      owner: ACCOUNT_ID,
      runtime: { instance_id: "nebius-instance" },
      machine: {
        cloud: "nebius",
        disk_gb: 200,
        shared_disk_gb: 100,
        shared_disk_type: "ssd",
        machine_type: "cpu-d3",
        metadata: { cpu: 4, ram_gb: 16 },
      },
      pricing_model: "on_demand",
      billing: {
        funding_mode: "account-prepaid",
        funding_lane: "prepaid",
        hourly_cost_usd: "1.25",
        started_at: "2026-05-29T00:00:00.000Z",
      },
    };
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              metadata: initialMetadata,
            },
          ],
        };
      }
      if (sql.includes("SELECT stripe_usage_subscription")) {
        return { rows: [{ stripe_usage_subscription: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await expect(
      updateHostMachine({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        shared_disk_gb: 150,
      }),
    ).rejects.toMatchObject({
      code: "dedicated_host_billing_runway_too_low",
    });
    expect(resizeSharedScratchDisk).not.toHaveBeenCalled();
    expect(growSharedScratch).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("UPDATE project_hosts"),
      expect.anything(),
    );
  });

  it("deletes shared scratch after unmounting it on a running host", async () => {
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_funding_mode: "account-prepaid",
    }));
    const deleteSharedScratchDisk = jest.fn(async () => undefined);
    const unmountSharedScratch = jest.fn(async () => ({ ok: true }));
    routedHostControlClientMock = jest.fn(async () => ({
      unmountSharedScratch,
    }));
    getProviderContextMock = jest.fn(async () => ({
      entry: {
        provider: {
          deleteSharedScratchDisk,
        },
      },
      creds: { token: "provider-creds" },
    }));
    const initialMetadata = {
      owner: ACCOUNT_ID,
      runtime: {
        instance_id: "nebius-instance",
        metadata: {
          diskIds: { data: "data-disk", scratch: "scratch-disk" },
          shared_disk_id: "scratch-disk",
          shared_disk_name: "host-name-scratch",
          scratchDiskTypeCode: 3,
        },
      },
      machine: {
        cloud: "nebius",
        disk_gb: 200,
        shared_disk_gb: 100,
        shared_disk_type: "ssd",
        machine_type: "cpu-d3",
        metadata: {
          cpu: 4,
          ram_gb: 16,
          shared_disk_mount: "/mnt/cocalc-scratch",
          shared_disk_filesystem: "ext4",
        },
      },
      pricing_model: "on_demand",
      billing: {
        funding_mode: "account-prepaid",
        funding_lane: "prepaid",
        hourly_cost_usd: "2.50",
        started_at: "2026-05-29T00:00:00.000Z",
      },
    };
    let savedMetadata: any;
    queryMock = jest.fn(async (sql: string, params?: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              metadata: savedMetadata ?? initialMetadata,
            },
          ],
        };
      }
      if (sql.includes("UPDATE project_hosts SET region=$2")) {
        savedMetadata = params?.[2];
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("SELECT stripe_usage_subscription")) {
        return { rows: [{ stripe_usage_subscription: null }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await updateHostMachine({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      delete_shared_scratch: true,
    });

    expect(unmountSharedScratch).toHaveBeenCalledWith({});
    expect(deleteSharedScratchDisk).toHaveBeenCalledWith(
      expect.objectContaining({
        instance_id: "nebius-instance",
        metadata: expect.objectContaining({
          shared_disk_id: "scratch-disk",
        }),
      }),
      { token: "provider-creds" },
    );
    expect(savedMetadata.machine.shared_disk_gb).toBeUndefined();
    expect(savedMetadata.machine.shared_disk_type).toBeUndefined();
    expect(savedMetadata.billing.hourly_cost_usd).toBe("1.25");
    expect(savedMetadata.runtime.metadata.diskIds).toEqual({
      data: "data-disk",
    });
    expect(savedMetadata.runtime.metadata.shared_disk_id).toBeUndefined();
    expect(estimateDedicatedHostRateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "nebius",
        shared_disk_gb: undefined,
        shared_disk_type: undefined,
      }),
    );
    expect(
      reconcileDedicatedHostPurchaseSessionForAccountMock,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ACCOUNT_ID,
        host_id: HOST_ID,
        billing_state: "running",
        hourly_cost_usd: "1.25",
        pricing_snapshot: expect.objectContaining({
          billing_state: "running",
        }),
      }),
    );
  });

  it("checks fresh auth before host starts when a CLI session hash is provided", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              bay_id: "bay-0",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { startHost } = await import("./hosts");
    await startHost({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
    });

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
  });

  it("uses the customer owner for admission when an admin starts a host", async () => {
    isAdminMock = jest.fn(async (account_id: string) => {
      return account_id === ACCOUNT_ID;
    });
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "customer-host",
              region: "us-central1",
              status: "off",
              bay_id: "bay-0",
              metadata: {
                owner: CUSTOMER_ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
                billing: { funding_mode: "account-prepaid" },
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { startHost } = await import("./hosts");
    await startHost({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
    });

    expect(resolveAccountHomeBayMock).toHaveBeenCalledWith({
      account_id: CUSTOMER_ACCOUNT_ID,
      user_account_id: CUSTOMER_ACCOUNT_ID,
    });
    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
  });

  it("changes a running customer host from site-funded without a restart", async () => {
    isAdminMock = jest.fn(async (account_id: string) => {
      return account_id === ACCOUNT_ID;
    });
    resolveMembershipForAccountMock = jest.fn(async (account_id: string) => ({
      class: "member",
      entitlements: { features: { create_hosts: true } },
      effective_limits:
        account_id === CUSTOMER_ACCOUNT_ID
          ? {
              credit_spend_limit_5h_usd: 300,
              credit_spend_limit_7d_usd: 1000,
            }
          : {},
    }));
    let savedMetadata: any;
    queryMock = jest.fn(async (sql: string, params?: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "customer-host",
              region: "us-central1",
              status: "running",
              metadata:
                savedMetadata ??
                ({
                  owner: CUSTOMER_ACCOUNT_ID,
                  machine: {
                    cloud: "gcp",
                    machine_type: "e2-standard-4",
                  },
                  pricing_model: "on_demand",
                  billing: { funding_mode: "site-funded" },
                } as any),
            },
          ],
        };
      }
      if (sql.includes("SELECT stripe_usage_subscription")) {
        return {
          rows: [
            {
              stripe_usage_subscription: {
                status: "active",
                current_period_end: Date.now() / 1000 + 3600,
              },
            },
          ],
        };
      }
      if (sql.includes("UPDATE project_hosts SET region=$2")) {
        savedMetadata = params?.[2];
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { updateHostMachine } = await import("./hosts");
    await updateHostMachine({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      funding_mode: "account-postpaid",
    });

    expect(savedMetadata.billing).toEqual(
      expect.objectContaining({
        funding_mode: "account-postpaid",
        funding_lane: "credit",
        started_at: expect.any(String),
      }),
    );
    expect(resolveMembershipForAccountMock).toHaveBeenCalledWith(
      CUSTOMER_ACCOUNT_ID,
    );
    expect(resolveMembershipForAccountMock).not.toHaveBeenCalledWith(
      ACCOUNT_ID,
    );
    expect(
      reconcileDedicatedHostPurchaseSessionForAccountMock,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: CUSTOMER_ACCOUNT_ID,
        host_id: HOST_ID,
        funding_lane: "credit",
        billing_state: "running",
      }),
    );
  });

  it("requires fresh auth before granting host manager access", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              metadata: {
                owner: ACCOUNT_ID,
                machine: { cloud: "gcp" },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { setHostAccess } = await import("./hosts");
    await expect(
      setHostAccess({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        id: HOST_ID,
        target_account_id: "target-account",
        role: "manager",
      }),
    ).rejects.toMatchObject({
      code: "fresh_auth_required",
    });
  });

  it("requires fresh auth before revoking host access", async () => {
    requireFreshAuthForSessionHashMock = jest.fn(async () => {
      throw Object.assign(new Error("fresh auth is required"), {
        code: "fresh_auth_required",
      });
    });

    const { removeHostAccess } = await import("./hosts");
    queryMock.mockClear();
    await expect(
      removeHostAccess({
        account_id: ACCOUNT_ID,
        session_hash: "stale-session-hash",
        id: HOST_ID,
        target_account_id: "target-account",
      }),
    ).rejects.toThrow("fresh auth is required");

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "stale-session-hash",
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("checks fresh auth before changing host project RAM caps", async () => {
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              metadata: {
                owner: ACCOUNT_ID,
                host_ram_mb: 16384,
                machine: { cloud: "gcp" },
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      if (sql.includes("UPDATE project_hosts")) {
        expect(params[1].resources.project_ram_limit_mb).toBe(4096);
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              metadata: params[1],
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { setHostProjectRamLimit } = await import("./hosts");
    await setHostProjectRamLimit({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      project_ram_limit_mb: 4096,
    });

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
  });

  it("checks fresh auth before changing owner spend caps", async () => {
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              metadata: {
                owner: ACCOUNT_ID,
                billing: {
                  owner_spend_limit_status: {
                    state: "stopped_limit_exceeded",
                  },
                },
                machine: { cloud: "gcp" },
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      if (sql.includes("UPDATE project_hosts")) {
        expect(params[1].billing.owner_spend_limit_5h_usd).toBe(100);
        expect(params[1].billing.owner_spend_limit_status).toBeUndefined();
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              metadata: params[1],
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { setHostOwnerSpendLimits } = await import("./hosts");
    await setHostOwnerSpendLimits({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      owner_spend_limit_5h_usd: 100,
    });

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
  });

  it("lets admins configure public shared pool access", async () => {
    isAdminMock = jest.fn(async () => true);
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      if (sql.includes("UPDATE project_hosts") && sql.includes("SET tier=$2")) {
        expect(params).toEqual([HOST_ID, 2]);
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "running",
              tier: 2,
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { setHostPoolAccess } = await import("./hosts");
    const host = await setHostPoolAccess({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      tier: 2,
    });

    expect(host.tier).toBe(2);
    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
  });

  it("rejects public shared pool access changes from non-admins", async () => {
    isAdminMock = jest.fn(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      throw new Error(`unexpected query: ${sql}`);
    });

    const { setHostPoolAccess } = await import("./hosts");
    await expect(
      setHostPoolAccess({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        tier: 1,
      }),
    ).rejects.toThrow("only admins can configure public host pool access");

    expect(queryMock).not.toHaveBeenCalled();
  });

  it("does not force a false second-factor override for non-browser host starts", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
                pricing_model: "on_demand",
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      if (sql.includes("SELECT stripe_usage_subscription")) {
        return {
          rows: [{ stripe_usage_subscription: null }],
        };
      }
      if (sql.includes("FROM purchases")) {
        return {
          rows: [
            {
              prepaid_5h_usd: "0",
              prepaid_7d_usd: "0",
              credit_5h_usd: "0",
              credit_7d_usd: "0",
              exposure: "0",
            },
          ],
        };
      }
      if (sql.includes("SELECT stripe_usage_subscription")) {
        return {
          rows: [{ stripe_usage_subscription: null }],
        };
      }
      if (sql.includes("FROM purchases")) {
        return {
          rows: [
            {
              prepaid_5h_usd: "0",
              prepaid_7d_usd: "0",
              credit_5h_usd: "0",
              credit_7d_usd: "0",
              exposure: "0",
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { startHost } = await import("./hosts");
    const result = await startHost({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
    });

    expect(result.kind).toBe("host-start");
    expect(getBrowserAuthSessionHashMock).not.toHaveBeenCalled();
  });

  it("allows an admin-owned host start when the host is marked site-funded", async () => {
    isAdminMock = jest.fn(async () => true);
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_funding_mode: "account-prepaid",
    }));
    hasPaymentMethodMock = jest.fn(async () => false);
    getBalanceMock = jest.fn(async () => "0");
    resolveMembershipForAccountMock = jest.fn(async () => ({
      class: "member",
      entitlements: {
        features: { create_hosts: true },
      },
      effective_limits: {},
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
                pricing_model: "on_demand",
                billing: {
                  funding_mode: "site-funded",
                  started_at: "2026-05-07T00:00:00.000Z",
                },
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      if (sql.includes("SELECT stripe_usage_subscription")) {
        return {
          rows: [{ stripe_usage_subscription: null }],
        };
      }
      if (sql.includes("FROM purchases")) {
        return {
          rows: [
            {
              prepaid_5h_usd: "0",
              prepaid_7d_usd: "0",
              credit_5h_usd: "0",
              credit_7d_usd: "0",
              exposure: "0",
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { startHost } = await import("./hosts");
    const result = await startHost({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
    });

    expect(result.kind).toBe("host-start");
  });

  it("blocks host start while billing enforcement is unresolved", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
                billing: {
                  funding_mode: "account-prepaid",
                  enforcement: {
                    state: "stopped_billing_blocked",
                    reason: "prepaid balance is exhausted",
                  },
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { startHost } = await import("./hosts");
    await expect(
      startHost({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({
      code: "host_billing_enforcement_blocked",
    });
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("blocks host start when a destructive host op is already pending", async () => {
    isAdminMock = jest.fn(async () => true);
    getServerSettingsMock = jest.fn(async () => ({
      project_hosts_funding_mode: "site-funded",
    }));
    listLroMock = jest.fn(async () => [
      {
        op_id: "delete-op-1",
        kind: "host-deprovision",
        scope_type: "host",
        scope_id: HOST_ID,
        status: "queued",
      },
    ]);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              region: "us-central1",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
                pricing_model: "on_demand",
                billing: {
                  funding_mode: "site-funded",
                },
              },
            },
          ],
        };
      }
      if (sql.includes("FROM account_impersonation_sessions")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { startHost } = await import("./hosts");
    await expect(
      startHost({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({
      code: "host_deprovision_pending",
    });
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("requires fresh 2FA before queueing host delete", async () => {
    const { deleteHost } = await import("./hosts");
    await expect(
      deleteHost({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({
      code: "fresh_auth_required",
    });
    expect(resolveHostBayMock).not.toHaveBeenCalled();
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("uses browser fresh auth before queueing host delete", async () => {
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { deleteHost } = await import("./hosts");
    await deleteHost({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      id: HOST_ID,
    });

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
    expect(eraseActiveExamRunBeforeHostStopLocalMock).toHaveBeenCalledWith({
      host: expect.objectContaining({ id: HOST_ID }),
    });
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "host-delete" }),
    );
  });

  it("does not deprovision a host when active exam cleanup fails", async () => {
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
    eraseActiveExamRunBeforeHostStopLocalMock = jest.fn(async () => {
      throw Object.assign(new Error("exam cleanup failed"), {
        code: "exam_cleanup_failed",
      });
    });
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "exam-host",
              status: "running",
              metadata: {
                owner: ACCOUNT_ID,
                runtime: { instance_id: "exam-instance" },
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { deleteHost } = await import("./hosts");
    await expect(
      deleteHost({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({ code: "exam_cleanup_failed" });

    expect(eraseActiveExamRunBeforeHostStopLocalMock).toHaveBeenCalledWith({
      host: expect.objectContaining({ id: HOST_ID, status: "running" }),
    });
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("allows admins to delete validation hosts owned by another account", async () => {
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
    isAdminMock = jest.fn(async () => true);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: "local-validation",
              name: "local-validation",
              status: "deprovisioned",
              metadata: {
                owner: "validation-owner",
                machine: {
                  cloud: "local",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { deleteHost } = await import("./hosts");
    const result = await deleteHost({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      id: "local-validation",
    });

    expect(result.kind).toBe("host-delete");
    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-delete",
        scope_id: "local-validation",
        input: expect.objectContaining({ id: "local-validation" }),
      }),
    );
  });

  it("does not allow host managers to delete hosts", async () => {
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
    isAdminMock = jest.fn(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              status: "deprovisioned",
              metadata: {
                owner: "other-owner",
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
              },
            },
          ],
        };
      }
      if (sql.includes("FROM project_host_access")) {
        return { rows: [{ role: "manager" }] };
      }
      if (sql.includes("SELECT id, metadata")) {
        return {
          rows: [
            {
              id: HOST_ID,
              metadata: {
                owner: "other-owner",
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { deleteHost } = await import("./hosts");
    await expect(
      deleteHost({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        id: HOST_ID,
      }),
    ).rejects.toThrow("not authorized");
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("rejects protected hosts before queueing host delete", async () => {
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              status: "off",
              deletion_protection: true,
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { deleteHost } = await import("./hosts");
    await expect(
      deleteHost({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({
      code: "host_deletion_protection_enabled",
    });
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("requires fresh auth before disabling host deletion protection", async () => {
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              status: "off",
              deletion_protection: true,
              metadata: {
                owner: ACCOUNT_ID,
              },
            },
          ],
        };
      }
      if (sql.includes("UPDATE project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              status: "off",
              deletion_protection: false,
              metadata: {
                owner: ACCOUNT_ID,
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { setHostDeletionProtection } = await import("./hosts");
    const updated = await setHostDeletionProtection({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      id: HOST_ID,
      enabled: false,
    });
    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
    expect(updated.deletion_protection).toBe(false);
  });

  it("requires fresh second-factor auth before relocating a host", async () => {
    // Later tests in this file rely on the shared query/admin mocks.
    const previousQueryMock = queryMock;
    const previousIsAdminMock = isAdminMock;
    try {
      requireFreshAuthForSessionHashMock = jest.fn(async () => {
        throw Object.assign(new Error("fresh auth is required"), {
          code: "fresh_auth_required",
        });
      });
      getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
      isAdminMock = jest.fn(async () => true);
      const { relocateHost } = await import("./hosts");
      await expect(
        relocateHost({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          zone: "us-west2-a",
        }),
      ).rejects.toMatchObject({ code: "fresh_auth_required" });
      expect(createLroMock).not.toHaveBeenCalled();
    } finally {
      queryMock = previousQueryMock;
      isAdminMock = previousIsAdminMock;
    }
  });

  it("refuses relocation and notices for a host owned by another bay", async () => {
    // Later tests in this file rely on the shared query/admin mocks.
    const previousQueryMock = queryMock;
    const previousIsAdminMock = isAdminMock;
    const previousResolveHostBayMock = resolveHostBayMock;
    try {
      getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
      isAdminMock = jest.fn(async () => true);
      resolveHostBayMock = jest.fn(async () => ({ bay_id: "bay-1", epoch: 2 }));
      queryMock = jest.fn(async (sql: string) => {
        throw new Error(`unexpected local query: ${sql}`);
      });
      const { relocateHost, setHostMaintenanceNotice } =
        await import("./hosts");
      // Relocation and notices are routed to the host's bay: refused on any
      // other, after the checks that run first (second factor, admin).
      await expect(
        relocateHost({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          zone: "us-west2-a",
          expected_minutes: 12,
          skip_backups: true,
        }),
      ).rejects.toMatchObject({ code: 409 });
      expect(requireFreshAuthForSessionHashMock).toHaveBeenCalled();
      expect(hostConnectionRelocateHostMock).not.toHaveBeenCalled();
      await expect(
        setHostMaintenanceNotice({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          clear: true,
        }),
      ).rejects.toMatchObject({ code: 409 });
      expect(createLroMock).not.toHaveBeenCalled();

      // Not an admin: refused before anything is forwarded.
      hostConnectionRelocateHostMock.mockClear();
      isAdminMock = jest.fn(async () => false);
      await expect(
        relocateHost({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          zone: "us-west2-a",
        }),
      ).rejects.toThrow("not authorized");
      expect(hostConnectionRelocateHostMock).not.toHaveBeenCalled();
    } finally {
      queryMock = previousQueryMock;
      isAdminMock = previousIsAdminMock;
      resolveHostBayMock = previousResolveHostBayMock;
    }
  });

  it("refuses a second relocation when another one holds the lease", async () => {
    // Later tests in this file rely on the shared query/admin mocks.
    const previousQueryMock = queryMock;
    const previousIsAdminMock = isAdminMock;
    try {
      getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
      isAdminMock = jest.fn(async () => true);
      const leaseAttempts: any[] = [];
      queryMock = jest.fn(async (sql: string, params: any[]) => {
        if (sql.includes("SELECT * FROM project_hosts")) {
          return {
            rows: [
              {
                id: HOST_ID,
                name: "host-name",
                status: "running",
                region: "us-south1",
                metadata: {
                  owner: ACCOUNT_ID,
                  size: "t2d-standard-16",
                  machine: {
                    cloud: "gcp",
                    zone: "us-south1-c",
                    machine_type: "t2d-standard-16",
                    storage_mode: "persistent",
                  },
                  runtime: {
                    zone: "us-south1-c",
                    instance_id: `cocalc-test-${HOST_ID}`,
                  },
                },
              },
            ],
          };
        }
        if (
          sql.includes("UPDATE project_hosts") &&
          sql.includes("SET maintenance")
        ) {
          // A concurrent relocation took the host between our read and
          // this conditional update.
          leaseAttempts.push(params);
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      });
      const { relocateHost } = await import("./hosts");
      await expect(
        relocateHost({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          zone: "us-west2-a",
        }),
      ).rejects.toMatchObject({ code: "host_maintenance_in_progress" });
      expect(leaseAttempts).toHaveLength(1);
      expect(createLroMock).not.toHaveBeenCalled();
    } finally {
      queryMock = previousQueryMock;
      isAdminMock = previousIsAdminMock;
    }
  });

  it("refuses host lifecycle changes during a maintenance window", async () => {
    // Later tests in this file rely on the shared query/admin mocks.
    const previousQueryMock = queryMock;
    const previousIsAdminMock = isAdminMock;
    try {
      getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
      queryMock = jest.fn(async (sql: string) => {
        if (sql.includes("FROM project_hosts")) {
          return {
            rows: [
              {
                id: HOST_ID,
                name: "host-name",
                status: "off",
                metadata: {
                  owner: ACCOUNT_ID,
                  machine: { cloud: "gcp", machine_type: "t2d-standard-16" },
                },
                maintenance: { kind: "relocation", state },
              },
            ],
          };
        }
        return { rows: [] };
      });
      let state = "in_progress";
      const { startHost, stopHost, restartHost } = await import("./hosts");
      // A failed relocation stays fenced until staff restore the host.
      for (state of ["preparing", "in_progress", "failed"]) {
        for (const action of [startHost, stopHost, restartHost]) {
          await expect(
            (action as any)({
              account_id: ACCOUNT_ID,
              browser_id: "browser-1",
              id: HOST_ID,
            }),
          ).rejects.toMatchObject({ code: "host_maintenance_in_progress" });
        }
      }
      expect(createLroMock).not.toHaveBeenCalled();
    } finally {
      queryMock = previousQueryMock;
      isAdminMock = previousIsAdminMock;
    }
  });

  it("lets an admin clear a maintenance window only when its operation is gone", async () => {
    // Later tests in this file rely on the shared query/admin mocks.
    const previousQueryMock = queryMock;
    const previousIsAdminMock = isAdminMock;
    try {
      isAdminMock = jest.fn(async () => true);
      getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
      const updates: string[] = [];
      queryMock = jest.fn(async (sql: string, params: any[]) => {
        if (sql.includes("SELECT * FROM project_hosts")) {
          return {
            rows: [
              {
                id: HOST_ID,
                name: "host-name",
                status: "deprovisioned",
                metadata: { owner: ACCOUNT_ID },
                maintenance: {
                  kind: "relocation",
                  state: "in_progress",
                  op_id: "op-dead",
                },
              },
            ],
          };
        }
        if (sql.includes("UPDATE project_hosts")) {
          updates.push(sql);
          // The notice is replaced only if it is still the one read.
          expect(JSON.parse(params[2])).toMatchObject({
            state: "in_progress",
            op_id: "op-dead",
          });
          return { rows: [], rowCount: updates.length === 1 ? 0 : 1 };
        }
        return { rows: [] };
      });
      const { setHostMaintenanceNotice } = await import("./hosts");
      const lroDb = await import("@cocalc/server/lro/lro-db");
      (lroDb.getLro as jest.Mock).mockResolvedValueOnce({
        op_id: "op-dead",
        status: "running",
      });
      await expect(
        setHostMaintenanceNotice({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          clear: true,
        }),
      ).rejects.toThrow(/still running|in progress/);
      expect(updates).toEqual([]);
      // getLro now returns nothing: the owning operation is gone. The first
      // clear loses a race (a relocation changed the notice meanwhile).
      await expect(
        setHostMaintenanceNotice({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          clear: true,
        }),
      ).rejects.toThrow(/changed meanwhile/);
      await expect(
        setHostMaintenanceNotice({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          scheduled_for: new Date(Date.now() + 3600_000).toISOString(),
          expected_minutes: 10,
        }),
      ).rejects.toThrow(/only --clear can lift it/);
      await expect(
        setHostMaintenanceNotice({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          clear: true,
        }),
      ).resolves.toBeNull();
      expect(updates.join("\n")).toContain("SET maintenance=");
    } finally {
      queryMock = previousQueryMock;
      isAdminMock = previousIsAdminMock;
    }
  });

  it("requires fresh auth to lift a relocation fence, but not for notices", async () => {
    // Later tests in this file rely on the shared query/admin mocks.
    const previousQueryMock = queryMock;
    const previousIsAdminMock = isAdminMock;
    try {
      isAdminMock = jest.fn(async () => true);
      getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");
      requireFreshAuthForSessionHashMock = jest.fn(async () => {
        throw Object.assign(new Error("fresh auth is required"), {
          code: "fresh_auth_required",
        });
      });
      let maintenance: any = {
        kind: "relocation",
        state: "failed",
        op_id: "op-dead",
      };
      const updates: any[] = [];
      queryMock = jest.fn(async (sql: string, params: any[]) => {
        if (sql.includes("SELECT * FROM project_hosts")) {
          return {
            rows: [
              {
                id: HOST_ID,
                name: "host-name",
                status: "off",
                metadata: { owner: ACCOUNT_ID },
                maintenance,
              },
            ],
          };
        }
        if (sql.includes("UPDATE project_hosts")) {
          updates.push(params);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [] };
      });
      const { setHostMaintenanceNotice } = await import("./hosts");
      const clear = () =>
        setHostMaintenanceNotice({
          account_id: ACCOUNT_ID,
          browser_id: "browser-1",
          id: HOST_ID,
          clear: true,
        });
      // A failed relocation whose operation has ended: lifting its fence
      // needs a fresh second factor.
      await expect(clear()).rejects.toMatchObject({
        code: "fresh_auth_required",
      });
      expect(updates).toEqual([]);
      // A lease taken moments ago with no operation yet is still being
      // admitted and cannot be cleared at all.
      maintenance = {
        kind: "relocation",
        state: "preparing",
        lease_id: "lease-1",
        updated_at: new Date().toISOString(),
      };
      await expect(clear()).rejects.toThrow(/being admitted/);
      expect(updates).toEqual([]);
      const freshAuthCalls =
        requireFreshAuthForSessionHashMock.mock.calls.length;
      // Announcing or clearing an ordinary notice needs no fresh auth.
      maintenance = null;
      await expect(
        setHostMaintenanceNotice({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          scheduled_for: new Date(Date.now() + 3600_000).toISOString(),
          expected_minutes: 10,
        }),
      ).resolves.not.toBeNull();
      maintenance = { state: "scheduled" };
      await expect(clear()).resolves.toBeNull();
      expect(requireFreshAuthForSessionHashMock.mock.calls.length).toBe(
        freshAuthCalls,
      );
      // A lease left by an interrupted admission long ago can be lifted
      // with a fresh second factor.
      requireFreshAuthForSessionHashMock = jest.fn(async () => ({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        fresh_auth_until: new Date(Date.now() + 60_000),
        password_verified_at: new Date("2026-05-14T12:00:00.000Z"),
        factor_verified_at: new Date("2026-05-14T12:00:01.000Z"),
        factor_level: "totp",
      }));
      updates.length = 0;
      maintenance = {
        kind: "relocation",
        state: "preparing",
        lease_id: "lease-1",
        updated_at: new Date(Date.now() - 11 * 60_000).toISOString(),
      };
      await expect(clear()).resolves.toBeNull();
      expect(requireFreshAuthForSessionHashMock).toHaveBeenCalled();
      expect(updates).toHaveLength(1);
    } finally {
      queryMock = previousQueryMock;
      isAdminMock = previousIsAdminMock;
    }
  });

  it("requires fresh auth before queueing host stop or restart", async () => {
    requireFreshAuthForSessionHashMock = jest.fn(async () => {
      throw Object.assign(new Error("fresh auth is required"), {
        code: "fresh_auth_required",
      });
    });

    const { stopHost, restartHost } = await import("./hosts");
    queryMock.mockClear();
    createLroMock.mockClear();
    await expect(
      stopHost({
        account_id: ACCOUNT_ID,
        session_hash: "stale-session-hash",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({ code: "fresh_auth_required" });
    await expect(
      restartHost({
        account_id: ACCOUNT_ID,
        session_hash: "stale-session-hash",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({ code: "fresh_auth_required" });

    expect(queryMock).not.toHaveBeenCalled();
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("requires fresh auth before queueing a public route mode change", async () => {
    const { setHostPublicRouteMode } = await import("./hosts");
    // Later tests rely on the shared query mock.
    const previousQueryMock = queryMock;
    try {
      queryMock = jest.fn();
      createLroMock.mockClear();
      // No session at all.
      await expect(
        setHostPublicRouteMode({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          mode: "cloudflare-proxy",
        }),
      ).rejects.toMatchObject({ code: "fresh_auth_required" });
      // A session that is not freshly authenticated.
      requireFreshAuthForSessionHashMock = jest.fn(async () => {
        throw Object.assign(new Error("fresh auth is required"), {
          code: "fresh_auth_required",
        });
      });
      await expect(
        setHostPublicRouteMode({
          account_id: ACCOUNT_ID,
          session_hash: "stale-session-hash",
          id: HOST_ID,
          mode: "cloudflare-proxy",
        }),
      ).rejects.toMatchObject({ code: "fresh_auth_required" });

      expect(queryMock).not.toHaveBeenCalled();
      expect(createLroMock).not.toHaveBeenCalled();
    } finally {
      queryMock = previousQueryMock;
    }
  });

  it("uses browser fresh auth before queueing host stop", async () => {
    getBrowserAuthSessionHashMock = jest.fn(() => "session-hash");

    const { stopHost } = await import("./hosts");
    await stopHost({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
      id: HOST_ID,
    });

    expect(getBrowserAuthSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      browser_id: "browser-1",
    });
    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "session-hash",
    });
    expect(eraseActiveExamRunBeforeHostStopLocalMock).toHaveBeenCalledWith({
      host: expect.objectContaining({ id: HOST_ID }),
    });
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "host-stop" }),
    );
  });

  describe.each<[string, () => Promise<void>]>([
    ["is lost", () => Promise.reject(new Error("timeout"))],
    ["is never answered", () => new Promise(() => {})],
  ])("when every status message %s", (_, send) => {
    let publish: jest.Mock;
    let previousQueryMock: jest.Mock;

    beforeEach(async () => {
      // Later tests rely on the shared query mock.
      previousQueryMock = queryMock;
      queryMock = jest.fn(async (sql: string) => {
        if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
          return {
            rows: [
              {
                id: HOST_ID,
                status: "running",
                deletion_protection: false,
                metadata: {
                  owner: ACCOUNT_ID,
                  machine: { cloud: "gcp" },
                  runtime: { instance_id: "instance" },
                },
              },
            ],
          };
        }
        return { rows: [] };
      });
      const stream = await import("@cocalc/server/lro/stream");
      publish = stream.publishLroSummary as jest.Mock;
      publish.mockClear();
      publish.mockImplementation(send);
    });

    afterEach(() => {
      queryMock = previousQueryMock;
      publish.mockImplementation(async () => undefined);
    });

    it("queues a host stop", async () => {
      const { stopHost } = await import("./hosts");
      await expect(
        stopHost({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
        }),
      ).resolves.toMatchObject({ kind: "host-stop" });
      expect(createLroMock).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it("cancels what a host deletion replaces, and queues it", async () => {
      listLroMock = jest.fn(async () => [
        {
          op_id: "op-start",
          kind: "host-start",
          scope_type: "host",
          scope_id: HOST_ID,
          status: "running",
        },
      ]);
      const { deleteHost } = await import("./hosts");
      await expect(
        deleteHost({
          account_id: ACCOUNT_ID,
          session_hash: "session-hash",
          id: HOST_ID,
          skip_backups: true,
        }),
      ).resolves.toMatchObject({ op_id: "op-123" });
      expect(updateLroMock).toHaveBeenCalledWith(
        expect.objectContaining({
          op_id: "op-start",
          status: "canceled",
          if_status: ["queued", "running"],
        }),
      );
      expect(publish).toHaveBeenCalledTimes(2);
    });
  });

  it("requires fresh auth before queueing host drain", async () => {
    requireFreshAuthForSessionHashMock = jest.fn(async () => {
      throw Object.assign(new Error("fresh auth is required"), {
        code: "fresh_auth_required",
      });
    });

    const { drainHost } = await import("./hosts");
    queryMock.mockClear();
    createLroMock.mockClear();
    await expect(
      drainHost({
        account_id: ACCOUNT_ID,
        session_hash: "stale-session-hash",
        id: HOST_ID,
      }),
    ).rejects.toThrow("fresh auth is required");

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "stale-session-hash",
    });
    expect(queryMock).not.toHaveBeenCalled();
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("requires fresh auth before host rehome", async () => {
    requireFreshAuthForSessionHashMock = jest.fn(async () => {
      throw Object.assign(new Error("fresh auth is required"), {
        code: "fresh_auth_required",
      });
    });

    const { rehomeHost } = await import("./hosts");
    queryMock.mockClear();
    await expect(
      rehomeHost({
        account_id: ACCOUNT_ID,
        session_hash: "stale-session-hash",
        id: HOST_ID,
        dest_bay_id: "bay-1",
      }),
    ).rejects.toThrow("fresh auth is required");

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      allow_actor_impersonation: true,
      session_hash: "stale-session-hash",
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("cancels queued start and restart ops before queueing delete", async () => {
    listLroMock = jest.fn(async () => [
      {
        op_id: "start-op-1",
        kind: "host-start",
        scope_type: "host",
        scope_id: HOST_ID,
        status: "queued",
      },
      {
        op_id: "restart-op-1",
        kind: "host-restart",
        scope_type: "host",
        scope_id: HOST_ID,
        status: "running",
      },
    ]);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "host-name",
              status: "off",
              metadata: {
                owner: ACCOUNT_ID,
                machine: {
                  cloud: "gcp",
                  machine_type: "e2-standard-4",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { deleteHost } = await import("./hosts");
    const result = await deleteHost({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
    });

    expect(result.kind).toBe("host-delete");
    expect(updateLroMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        op_id: "start-op-1",
        status: "canceled",
      }),
    );
    expect(updateLroMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        op_id: "restart-op-1",
        status: "canceled",
      }),
    );
  });
});

describe("hosts.getHostRuntimeDeploymentStatus", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    process.env.COCALC_BAY_ID = "bay-0";
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1,bay-2";
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    hostConnectionGetMock = jest.fn();
    projectHostAuthTokenIssueMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => null);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => [
      {
        scope_type: "host",
        scope_id: HOST_ID,
        host_id: HOST_ID,
        target_type: "artifact",
        target: "project-host",
        desired_version: "ph-v3",
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
      },
      {
        scope_type: "host",
        scope_id: HOST_ID,
        host_id: HOST_ID,
        target_type: "component",
        target: "acp-worker",
        desired_version: "ph-v2",
        rollout_policy: "drain_then_replace",
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
      },
    ]);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () =>
      listProjectHostRuntimeDeploymentsMock(),
    );
    setProjectHostRuntimeDeploymentsMock = jest.fn(async ({ deployments }) =>
      deployments.map((deployment: any) => ({
        scope_type: "host",
        scope_id: HOST_ID,
        host_id: HOST_ID,
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
        ...deployment,
      })),
    );
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      upgradeSoftware: async () => ({ results: [] }),
      rolloutManagedComponents: async ({ components }: any) => ({
        results: components.map((component: string) => ({
          component,
          action: "spawned",
        })),
      }),
      getManagedComponentStatus: async () => [
        {
          component: "acp-worker",
          artifact: "project-host",
          upgrade_policy: "drain_then_replace",
          enabled: true,
          managed: true,
          desired_version: "build-ph-v2",
          runtime_state: "running",
          version_state: "aligned",
          running_versions: ["build-ph-v2"],
          running_pids: [4321],
        },
      ],
      getInstalledRuntimeArtifacts: async () => [
        {
          artifact: "project-host",
          current_version: "ph-v2",
          current_build_id: "build-ph-v2",
          installed_versions: ["ph-v2", "ph-v1"],
          version_bytes: [
            { version: "ph-v2", bytes: 2000 },
            { version: "ph-v1", bytes: 1000 },
          ],
          installed_bytes_total: 3000,
        },
        {
          artifact: "container-runtime",
          current_version: "runtime-v2",
          installed_versions: ["runtime-v2", "runtime-v1"],
          version_bytes: [
            { version: "runtime-v2", bytes: 6000 },
            { version: "runtime-v1", bytes: 5000 },
          ],
          installed_bytes_total: 11000,
        },
        {
          artifact: "project-bundle",
          current_version: "bundle-v4",
          current_build_id: "build-bundle-v4",
          installed_versions: ["bundle-v4"],
          version_bytes: [{ version: "bundle-v4", bytes: 4000 }],
          installed_bytes_total: 4000,
          referenced_versions: [{ version: "bundle-v4", project_count: 2 }],
        },
        {
          artifact: "tools",
          current_version: "tools-v7",
          installed_versions: ["tools-v7"],
          version_bytes: [{ version: "tools-v7", bytes: 7000 }],
          installed_bytes_total: 7000,
          referenced_versions: [
            { version: "tools-v7", project_count: 1 },
            { version: "tools-v6", project_count: 1 },
          ],
        },
      ],
      getHostAgentStatus: async () => ({
        project_host: {
          last_known_good_version: "ph-v1",
          rollout: {
            phase: "candidate_pending",
            target_version: "ph-v3",
            previous_version: "ph-v1",
            started_at: "2026-04-16T06:14:11.396Z",
            deadline_at: "2026-04-16T06:14:31.396Z",
          },
          pending_rollout: {
            target_version: "ph-v3",
            previous_version: "ph-v1",
            started_at: "2026-04-16T06:14:11.396Z",
            deadline_at: "2026-04-16T06:14:31.396Z",
          },
          last_automatic_rollback: {
            target_version: "ph-v2",
            rollback_version: "ph-v1",
            started_at: "2026-04-16T06:14:11.396Z",
            finished_at: "2026-04-16T06:14:33.539Z",
            reason: "health_deadline_exceeded",
          },
        },
      }),
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              metadata: {
                owner: ACCOUNT_ID,
                software: {
                  project_host: "ph-v2",
                  project_host_build_id: "build-ph-v2",
                  project_bundle: "bundle-v4",
                  project_bundle_build_id: "build-bundle-v4",
                  tools: "tools-v7",
                },
                runtime_deployments: {
                  last_known_good_versions: {
                    "project-host": "ph-v0",
                  },
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("tracks observed artifact inventory and compares artifact targets", async () => {
    const { getHostRuntimeDeploymentStatus } = await import("./hosts");
    const status = await getHostRuntimeDeploymentStatus({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
    });
    expect(status.observed_artifacts).toEqual([
      {
        artifact: "container-runtime",
        current_version: "runtime-v2",
        installed_versions: ["runtime-v2", "runtime-v1"],
        version_bytes: [
          { version: "runtime-v2", bytes: 6000 },
          { version: "runtime-v1", bytes: 5000 },
        ],
        installed_bytes_total: 11000,
        retention_policy: { keep_count: 3 },
      },
      {
        artifact: "project-bundle",
        current_version: "bundle-v4",
        current_build_id: "build-bundle-v4",
        installed_versions: ["bundle-v4"],
        version_bytes: [{ version: "bundle-v4", bytes: 4000 }],
        installed_bytes_total: 4000,
        referenced_versions: [{ version: "bundle-v4", project_count: 2 }],
        retention_policy: { keep_count: 3 },
      },
      {
        artifact: "project-host",
        current_version: "ph-v2",
        current_build_id: "build-ph-v2",
        installed_versions: ["ph-v2", "ph-v1"],
        version_bytes: [
          { version: "ph-v2", bytes: 2000 },
          { version: "ph-v1", bytes: 1000 },
        ],
        installed_bytes_total: 3000,
        retention_policy: { keep_count: 10 },
      },
      {
        artifact: "tools",
        current_version: "tools-v7",
        installed_versions: ["tools-v7"],
        version_bytes: [{ version: "tools-v7", bytes: 7000 }],
        installed_bytes_total: 7000,
        referenced_versions: [
          { version: "tools-v7", project_count: 1 },
          { version: "tools-v6", project_count: 1 },
        ],
        retention_policy: { keep_count: 3 },
      },
    ]);
    expect(status.observed_targets).toEqual([
      expect.objectContaining({
        target_type: "artifact",
        target: "project-host",
        desired_version: "ph-v3",
        observed_version_state: "missing",
        current_version: "ph-v2",
        installed_versions: ["ph-v2", "ph-v1"],
      }),
      expect.objectContaining({
        target_type: "component",
        target: "acp-worker",
        desired_version: "ph-v2",
        observed_version_state: "aligned",
      }),
    ]);
    expect(status.observed_host_agent).toEqual({
      project_host: {
        last_known_good_version: "ph-v1",
        rollout: {
          phase: "candidate_pending",
          target_version: "ph-v3",
          previous_version: "ph-v1",
          started_at: "2026-04-16T06:14:11.396Z",
          deadline_at: "2026-04-16T06:14:31.396Z",
        },
        pending_rollout: {
          target_version: "ph-v3",
          previous_version: "ph-v1",
          started_at: "2026-04-16T06:14:11.396Z",
          deadline_at: "2026-04-16T06:14:31.396Z",
        },
        last_automatic_rollback: {
          target_version: "ph-v2",
          rollback_version: "ph-v1",
          started_at: "2026-04-16T06:14:11.396Z",
          finished_at: "2026-04-16T06:14:33.539Z",
          reason: "health_deadline_exceeded",
        },
      },
    });
    expect(status.rollback_targets).toEqual([
      {
        target_type: "artifact",
        target: "project-host",
        artifact: "project-host",
        desired_version: "ph-v3",
        current_version: "ph-v2",
        previous_version: "ph-v1",
        last_known_good_version: "ph-v0",
        retained_versions: ["ph-v2", "ph-v1"],
        referenced_versions: [],
        protected_versions: ["ph-v2", "ph-v1"],
        prune_candidate_versions: [],
        retained_bytes_total: 3000,
        protected_bytes_total: 3000,
        prune_candidate_bytes_total: undefined,
        retention_policy: { keep_count: 10 },
      },
      {
        target_type: "component",
        target: "acp-worker",
        artifact: "project-host",
        desired_version: "ph-v2",
        current_version: "ph-v2",
        previous_version: "ph-v1",
        last_known_good_version: "ph-v0",
        retained_versions: ["ph-v2", "ph-v1"],
        referenced_versions: [],
        protected_versions: ["ph-v2", "ph-v1"],
        prune_candidate_versions: [],
        retained_bytes_total: 3000,
        protected_bytes_total: 3000,
        prune_candidate_bytes_total: undefined,
        retention_policy: { keep_count: 10 },
      },
    ]);
    expect(status.observation_error).toBeUndefined();
  });

  it("refuses runtime deployment status for a host owned by another bay", async () => {
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-1",
      epoch: 2,
    }));
    const { getHostRuntimeDeploymentStatus } = await import("./hosts");
    // Routed to the host's bay (the fleet worker calls it through
    // hosts-routed): refused on any other.
    await expect(
      getHostRuntimeDeploymentStatus({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(resolveHostBayMock).toHaveBeenCalledWith(HOST_ID);
    expect(
      hostConnectionGetHostRuntimeDeploymentStatusMock,
    ).not.toHaveBeenCalled();
  });

  it("refuses host-scoped runtime deployment listing on a bay that does not own the host (it is routed)", async () => {
    const { getHubApiRoute } = await import("@cocalc/conat/hub/api/routes");
    expect(getHubApiRoute("hosts.listHostRuntimeDeployments")?.owner).toBe(
      "host",
    );
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-1",
      epoch: 2,
    }));
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => {
      throw new Error(
        "should not list local runtime deployments for remote-owned host",
      );
    });

    const { listHostRuntimeDeployments } = await import("./hosts");
    await expect(
      listHostRuntimeDeployments({
        account_id: ACCOUNT_ID,
        scope_type: "host",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(resolveHostBayMock).toHaveBeenCalledWith(HOST_ID);
    expect(hostConnectionListHostRuntimeDeploymentsMock).not.toHaveBeenCalled();
  });

  it("refuses host-scoped runtime deployment updates for a host owned by another bay", async () => {
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-1",
      epoch: 2,
    }));
    queryMock = jest.fn(async () => {
      throw new Error("should not query local host rows for remote-owned host");
    });
    setProjectHostRuntimeDeploymentsMock = jest.fn(async () => {
      throw new Error(
        "should not update local runtime deployments for remote-owned host",
      );
    });

    const { setHostRuntimeDeployments } = await import("./hosts");
    // Routed to the host's bay: refused on any other.
    await expect(
      setHostRuntimeDeployments({
        account_id: ACCOUNT_ID,
        scope_type: "host",
        id: HOST_ID,
        deployments: [
          {
            target_type: "artifact",
            target: "project-host",
            desired_version: "ph-remote",
          },
        ],
        replace: true,
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(resolveHostBayMock).toHaveBeenCalledWith(HOST_ID);
    expect(hostConnectionSetHostRuntimeDeploymentsMock).not.toHaveBeenCalled();
    const { getHubApiRoute } = await import("@cocalc/conat/hub/api/routes");
    expect(getHubApiRoute("hosts.setHostRuntimeDeployments")?.owner).toBe(
      "host",
    );
  });

  it("refuses rootfs listing on a bay that does not own the host (it is routed)", async () => {
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-1",
      epoch: 2,
    }));
    queryMock = jest.fn(async () => {
      throw new Error("should not query local host rows for remote-owned host");
    });

    const { listHostRootfsImages } = await import("./hosts");
    await expect(
      listHostRootfsImages({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
      }),
    ).rejects.toThrow("stale route");
    expect(hostConnectionListHostRootfsImagesMock).not.toHaveBeenCalled();
  });

  it("refuses rootfs pull and managed component status for a host owned by another bay", async () => {
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-1",
      epoch: 2,
    }));
    queryMock = jest.fn(async () => {
      throw new Error("should not query local host rows for remote-owned host");
    });

    const { pullHostRootfsImage, getHostManagedComponentStatus } =
      await import("./hosts");
    // Both are routed to the host's bay: refused on any other.
    await expect(
      pullHostRootfsImage({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        image: "ghcr.io/cocalc/project:remote",
      }),
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      getHostManagedComponentStatus({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(hostConnectionPullHostRootfsImageMock).not.toHaveBeenCalled();
    expect(
      hostConnectionGetHostManagedComponentStatusMock,
    ).not.toHaveBeenCalled();
  });

  it("refuses SSH authorized key operations for a host owned by another bay", async () => {
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-1",
      epoch: 2,
    }));
    queryMock = jest.fn(async () => {
      throw new Error("should not query local host rows for remote-owned host");
    });

    const {
      listHostSshAuthorizedKeys,
      addHostSshAuthorizedKey,
      removeHostSshAuthorizedKey,
    } = await import("./hosts");
    // All three are routed to the host's bay: refused on any other.
    await expect(
      listHostSshAuthorizedKeys({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      addHostSshAuthorizedKey({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        public_key: "ssh-ed25519 AAAATEST test",
      }),
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      removeHostSshAuthorizedKey({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        public_key: "ssh-ed25519 AAAATEST test",
      }),
    ).rejects.toMatchObject({ code: 409 });

    expect(hostConnectionListHostSshAuthorizedKeysMock).not.toHaveBeenCalled();
    expect(hostConnectionAddHostSshAuthorizedKeyMock).not.toHaveBeenCalled();
    expect(hostConnectionRemoveHostSshAuthorizedKeyMock).not.toHaveBeenCalled();
  });

  it("ignores missing host-agent status support on older hosts", async () => {
    routedHostControlClientMock.mockImplementationOnce(async () => ({
      upgradeSoftware: async () => ({ results: [] }),
      rolloutManagedComponents: async ({ components }: any) => ({
        results: components.map((component: string) => ({
          component,
          action: "spawned",
        })),
      }),
      getManagedComponentStatus: async () => [],
      getInstalledRuntimeArtifacts: async () => [
        {
          artifact: "project-host",
          current_version: "ph-v2",
          current_build_id: "build-ph-v2",
          installed_versions: ["ph-v2", "ph-v1"],
        },
      ],
      getHostAgentStatus: async () => {
        throw new Error(
          "calling remote function 'getHostAgentStatus': TypeError: impl[mesg.name] is not a function",
        );
      },
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              metadata: {
                owner: ACCOUNT_ID,
                software: {
                  project_host: "ph-v2",
                  project_host_build_id: "build-ph-v2",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { getHostRuntimeDeploymentStatus } = await import("./hosts");
    const status = await getHostRuntimeDeploymentStatus({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
    });
    expect(status.observed_host_agent).toBeUndefined();
    expect(status.observation_error).toBeUndefined();
  });

  it("rolls back a component target to an explicit version and reconciles it", async () => {
    const { rollbackHostRuntimeDeploymentsInternal } = await import("./hosts");
    const result = await rollbackHostRuntimeDeploymentsInternal({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      target_type: "component",
      target: "acp-worker",
      version: "ph-v2",
      reason: "test rollback",
    });
    expect(result).toMatchObject({
      host_id: HOST_ID,
      target_type: "component",
      target: "acp-worker",
      artifact: "project-host",
      rollback_version: "ph-v2",
      rollback_source: "explicit_version",
      deployment: {
        target_type: "component",
        target: "acp-worker",
        desired_version: "ph-v2",
      },
    });
    expect(setProjectHostRuntimeDeploymentsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scope_type: "host",
        host_id: HOST_ID,
        deployments: [
          expect.objectContaining({
            target_type: "component",
            target: "acp-worker",
            desired_version: "ph-v2",
            rollout_reason: "test rollback",
          }),
        ],
      }),
    );
    expect(result.reconcile_result).toMatchObject({
      host_id: HOST_ID,
    });
  });
});

describe("hosts.authoritative remote host actions", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    process.env.COCALC_BAY_ID = "bay-0";
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1,bay-2";
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-1",
      epoch: 2,
    }));
    queryMock = jest.fn(async () => {
      throw new Error(
        "should not query local host rows for authoritative remote host actions",
      );
    });
  });

  it("refuses fleet-rollout host actions for a host owned by another bay", async () => {
    // Routed to the host's bay; the fleet worker calls them through
    // hosts-routed.
    const { upgradeHostSoftware, rolloutHostManagedComponents } =
      await import("./hosts");
    await expect(
      upgradeHostSoftware({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        targets: [{ artifact: "project-host", version: "ph-remote" }],
        base_url: "https://artifacts.example.test",
        align_runtime_stack: true,
      }),
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      rolloutHostManagedComponents({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        components: ["project-host"],
        reason: "test rollout",
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(hostConnectionUpgradeHostSoftwareMock).not.toHaveBeenCalled();
    expect(
      hostConnectionRolloutHostManagedComponentsMock,
    ).not.toHaveBeenCalled();
  });

  it("refuses host lifecycle actions for a host owned by another bay", async () => {
    const hosts = await import("./hosts");
    const session = { account_id: ACCOUNT_ID, session_hash: "session-hash" };
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["startHost", () => hosts.startHost({ ...session, id: HOST_ID })],
      [
        "stopHost",
        () => hosts.stopHost({ ...session, id: HOST_ID, skip_backups: true }),
      ],
      [
        "restartHost",
        () => hosts.restartHost({ ...session, id: HOST_ID, mode: "hard" }),
      ],
      [
        "drainHost",
        () =>
          hosts.drainHost({
            ...session,
            id: HOST_ID,
            dest_host_id: "dest-host",
            force: true,
          }),
      ],
      [
        "deleteHost",
        () => hosts.deleteHost({ ...session, id: HOST_ID, skip_backups: true }),
      ],
      [
        "forceDeprovisionHost",
        () => hosts.forceDeprovisionHost({ ...session, id: HOST_ID }),
      ],
      [
        "removeSelfHostConnector",
        () => hosts.removeSelfHostConnector({ ...session, id: HOST_ID }),
      ],
      [
        "backupHostProjects",
        () => hosts.backupHostProjects({ account_id: ACCOUNT_ID, id: HOST_ID }),
      ],
      [
        "setHostDeletionProtection",
        () =>
          hosts.setHostDeletionProtection({
            ...session,
            id: HOST_ID,
            enabled: false,
          }),
      ],
    ];
    for (const [, call] of calls) {
      await expect(call()).rejects.toMatchObject({ code: 409 });
    }
    for (const mock of [
      hostConnectionStartHostMock,
      hostConnectionStopHostMock,
      hostConnectionRestartHostMock,
      hostConnectionDrainHostMock,
      hostConnectionDeleteHostMock,
      hostConnectionForceDeprovisionHostMock,
      hostConnectionRemoveSelfHostConnectorMock,
      hostConnectionBackupHostProjectsMock,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("refuses host project listing and actions for a host owned by another bay", async () => {
    // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes):
    // never answered from a stale local copy.
    const { listHostProjects, stopHostProjects, restartHostProjects } =
      await import("./hosts");
    const session = { account_id: ACCOUNT_ID, session_hash: "session-hash" };
    await expect(
      listHostProjects({ account_id: ACCOUNT_ID, id: HOST_ID, limit: 10 }),
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      stopHostProjects({ ...session, id: HOST_ID, state_filter: "running" }),
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      restartHostProjects({ ...session, id: HOST_ID, state_filter: "running" }),
    ).rejects.toMatchObject({ code: 409 });
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("refuses routed lro-backed host changes for a host owned by another bay", async () => {
    const {
      reconcileHostSoftware,
      reconcileHostRuntimeDeployments,
      rollbackHostRuntimeDeployments,
    } = await import("./hosts");
    await expect(
      reconcileHostSoftware({ account_id: ACCOUNT_ID, id: HOST_ID }),
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      reconcileHostRuntimeDeployments({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        components: ["project-host"],
        reason: "test",
      }),
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      rollbackHostRuntimeDeployments({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        target_type: "artifact",
        target: "project-host",
        version: "ph-prev",
        reason: "rollback",
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(hostConnectionReconcileHostSoftwareMock).not.toHaveBeenCalled();
    expect(
      hostConnectionReconcileHostRuntimeDeploymentsMock,
    ).not.toHaveBeenCalled();
    expect(
      hostConnectionRollbackHostRuntimeDeploymentsMock,
    ).not.toHaveBeenCalled();
  });

  it("refuses cloud refresh for a host owned by another bay", async () => {
    const { refreshHostCloudState } = await import("./hosts");
    await expect(
      refreshHostCloudState({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(hostConnectionRefreshHostCloudStateMock).not.toHaveBeenCalled();
  });

  it("checks exam fresh auth, then refuses a host owned by another bay", async () => {
    const { HOST_DANGEROUS_INTERNAL_AUTH, setHostExamConfig } =
      await import("./hosts");
    const config = {
      enabled: true,
      max_projects: 20,
      project_cpu: 1,
      project_memory_mb: 2_000,
      project_disk_mb: 5_000,
      project_ttl_minutes: 360,
      cleanup_grace_minutes: 10,
      terminal_enabled: false,
      network_mode: "disabled" as const,
    };

    // Routed to the host's bay: on any other, refused after the check.
    await expect(
      setHostExamConfig({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        session_hash: "session-hash",
        id: HOST_ID,
        config,
      }),
    ).rejects.toMatchObject({ code: 409 });

    expect(requireFreshAuthForSessionHashMock).toHaveBeenCalledTimes(1);
    expect(hostConnectionSetHostExamConfigMock).not.toHaveBeenCalled();

    requireFreshAuthForSessionHashMock.mockClear();
    await expect(
      setHostExamConfig({
        account_id: ACCOUNT_ID,
        browser_id: "browser-1",
        session_hash: "session-hash",
        internalAuth: HOST_DANGEROUS_INTERNAL_AUTH,
        id: HOST_ID,
        config,
      }),
    ).rejects.toMatchObject({ code: 409 });
    expect(requireFreshAuthForSessionHashMock).not.toHaveBeenCalled();
  });

  afterEach(() => {
    delete process.env.LOGS;
    delete process.env.COCALC_BAY_ID;
    delete process.env.COCALC_CLUSTER_BAY_IDS;
  });
});

describe("hosts.setHostRuntimeDeployments automatic reconcile", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    hostConnectionGetMock = jest.fn();
    projectHostAuthTokenIssueMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => null);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => [
      {
        scope_type: "host",
        scope_id: HOST_ID,
        host_id: HOST_ID,
        target_type: "component",
        target: "acp-worker",
        desired_version: "ph-v2",
        rollout_policy: "drain_then_replace",
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
      },
    ]);
    setProjectHostRuntimeDeploymentsMock = jest.fn(async ({ deployments }) =>
      deployments.map((deployment: any) => ({
        scope_type: "host",
        scope_id: HOST_ID,
        host_id: HOST_ID,
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
        ...deployment,
      })),
    );
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      getManagedComponentStatus: async () => [
        {
          component: "acp-worker",
          artifact: "project-host",
          upgrade_policy: "drain_then_replace",
          enabled: true,
          managed: true,
          desired_version: "ph-v2",
          runtime_state: "running",
          version_state: "drifted",
          running_versions: ["ph-v1"],
          running_pids: [4321],
        },
      ],
      getInstalledRuntimeArtifacts: async () => [
        {
          artifact: "project-host",
          current_version: "ph-v2",
          current_build_id: "build-ph-v2",
          installed_versions: ["ph-v2", "ph-v1"],
        },
      ],
      getHostAgentStatus: async () => ({
        project_host: {
          last_known_good_version: "ph-v1",
        },
      }),
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));
    queryMock = jest.fn(async (sql: string, _params: any[]) => {
      if (
        sql.includes(
          "SELECT id FROM project_hosts WHERE deleted IS NULL AND LOWER(COALESCE(status, '')) = ANY",
        )
      ) {
        return { rows: [{ id: HOST_ID }] };
      }
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              metadata: {
                owner: ACCOUNT_ID,
                software: {
                  project_host: "ph-v2",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("queues automatic reconcile for a running host after a host-scoped deployment change", async () => {
    const { setHostRuntimeDeployments } = await import("./hosts");
    await setHostRuntimeDeployments({
      account_id: ACCOUNT_ID,
      scope_type: "host",
      id: HOST_ID,
      deployments: [
        {
          target_type: "component",
          target: "acp-worker",
          desired_version: "ph-v2",
        },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-reconcile-runtime-deployments",
        scope_type: "host",
        scope_id: HOST_ID,
        created_by: ACCOUNT_ID,
        input: expect.objectContaining({
          id: HOST_ID,
          account_id: ACCOUNT_ID,
          components: ["acp-worker"],
          reason: "automatic_runtime_deployment_reconcile",
        }),
      }),
    );
  });

  it("fans out automatic reconcile to running hosts after a global deployment change", async () => {
    const { setHostRuntimeDeployments } = await import("./hosts");
    await setHostRuntimeDeployments({
      account_id: ACCOUNT_ID,
      scope_type: "global",
      deployments: [
        {
          target_type: "component",
          target: "acp-worker",
          desired_version: "ph-v2",
        },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-reconcile-runtime-deployments",
        scope_type: "host",
        scope_id: HOST_ID,
        created_by: ACCOUNT_ID,
        input: expect.objectContaining({
          account_id: ACCOUNT_ID,
          components: ["acp-worker"],
        }),
      }),
    );
  });

  it("does not reconcile ACP workers after an unrelated global tools change", async () => {
    const { setHostRuntimeDeployments } = await import("./hosts");
    await setHostRuntimeDeployments({
      account_id: ACCOUNT_ID,
      scope_type: "global",
      deployments: [
        {
          target_type: "artifact",
          target: "tools",
          desired_version: "tools-v2",
        },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(createLroMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-reconcile-runtime-deployments",
      }),
    );
  });

  it("explicitly expands project-host artifact defaults and queues runtime reconcile for already-installed drifted stacks", async () => {
    const projectHostDefault = [
      {
        scope_type: "global",
        scope_id: "global",
        target_type: "artifact",
        target: "project-host",
        desired_version: "ph-v2",
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
      },
      ...["project-host", "conat-router", "conat-persist", "acp-worker"].map(
        (target) => ({
          scope_type: "global",
          scope_id: "global",
          target_type: "component",
          target,
          desired_version: "ph-v2",
          rollout_policy:
            target === "acp-worker" ? "drain_then_replace" : "restart_now",
          requested_by: ACCOUNT_ID,
          requested_at: "2026-04-15T00:00:00.000Z",
          updated_at: "2026-04-15T00:00:00.000Z",
        }),
      ),
    ];
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(
      async () => projectHostDefault,
    );
    routedHostControlClientMock = jest.fn(async () => ({
      getManagedComponentStatus: async () =>
        ["project-host", "conat-router", "conat-persist", "acp-worker"].map(
          (component) => ({
            component,
            artifact: "project-host",
            upgrade_policy:
              component === "acp-worker" ? "drain_then_replace" : "restart_now",
            enabled: true,
            managed: true,
            desired_version: "build-ph-v2",
            runtime_state: "running",
            version_state: "drifted",
            running_versions: ["build-ph-v1"],
            running_pids: [4321],
          }),
        ),
      getInstalledRuntimeArtifacts: async () => [
        {
          artifact: "project-host",
          current_version: "ph-v2",
          current_build_id: "build-ph-v2",
          installed_versions: ["ph-v2", "ph-v1"],
        },
      ],
      getHostAgentStatus: async () => ({
        project_host: {
          last_known_good_version: "ph-v1",
        },
      }),
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));

    const { setHostRuntimeDeployments } = await import("./hosts");
    await setHostRuntimeDeployments({
      account_id: ACCOUNT_ID,
      scope_type: "global",
      align_runtime_stack: true,
      deployments: [
        {
          target_type: "artifact",
          target: "project-host",
          desired_version: "ph-v2",
          rollout_reason: "software-deploy-project-host",
        },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(setProjectHostRuntimeDeploymentsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scope_type: "global",
        deployments: expect.arrayContaining([
          expect.objectContaining({
            target_type: "artifact",
            target: "project-host",
            desired_version: "ph-v2",
          }),
          expect.objectContaining({
            target_type: "component",
            target: "project-host",
            desired_version: "ph-v2",
            rollout_reason: "software-deploy-project-host",
          }),
          expect.objectContaining({
            target_type: "component",
            target: "conat-router",
            desired_version: "ph-v2",
            rollout_reason: "software-deploy-project-host",
          }),
          expect.objectContaining({
            target_type: "component",
            target: "conat-persist",
            desired_version: "ph-v2",
            rollout_reason: "software-deploy-project-host",
          }),
          expect.objectContaining({
            target_type: "component",
            target: "acp-worker",
            desired_version: "ph-v2",
            rollout_reason: "software-deploy-project-host",
          }),
        ]),
      }),
    );
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-reconcile-runtime-deployments",
        scope_type: "host",
        scope_id: HOST_ID,
        created_by: ACCOUNT_ID,
        input: expect.objectContaining({
          account_id: ACCOUNT_ID,
          components: [
            "acp-worker",
            "conat-persist",
            "conat-router",
            "project-host",
          ],
        }),
      }),
    );
  });
});

describe("hosts.setHostRuntimeDeployments automatic artifact reconcile", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    hostConnectionGetMock = jest.fn();
    projectHostAuthTokenIssueMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => null);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => [
      {
        scope_type: "host",
        scope_id: HOST_ID,
        host_id: HOST_ID,
        target_type: "artifact",
        target: "project-bundle",
        desired_version: "bundle-v5",
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
      },
    ]);
    setProjectHostRuntimeDeploymentsMock = jest.fn(async ({ deployments }) =>
      deployments.map((deployment: any) => ({
        scope_type: "host",
        scope_id: HOST_ID,
        host_id: HOST_ID,
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
        ...deployment,
      })),
    );
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      getManagedComponentStatus: async () => [],
      getInstalledRuntimeArtifacts: async () => [
        {
          artifact: "project-host",
          current_version: "ph-v2",
          current_build_id: "build-ph-v2",
          installed_versions: ["ph-v2"],
        },
        {
          artifact: "project-bundle",
          current_version: "bundle-v4",
          current_build_id: "build-bundle-v4",
          installed_versions: ["bundle-v4"],
        },
      ],
      getHostAgentStatus: async () => ({
        project_host: {
          last_known_good_version: "ph-v0",
        },
      }),
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));
    queryMock = jest.fn(async (sql: string, _params: any[]) => {
      if (
        sql.includes(
          "SELECT id FROM project_hosts WHERE deleted IS NULL AND LOWER(COALESCE(status, '')) = ANY",
        )
      ) {
        return { rows: [{ id: HOST_ID }] };
      }
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              metadata: {
                owner: ACCOUNT_ID,
                software: {
                  project_host: "ph-v2",
                  project_bundle: "bundle-v4",
                  project_bundle_build_id: "build-bundle-v4",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("queues automatic artifact upgrade for a running host after a host-scoped artifact deployment change", async () => {
    const { setHostRuntimeDeployments } = await import("./hosts");
    await setHostRuntimeDeployments({
      account_id: ACCOUNT_ID,
      scope_type: "host",
      id: HOST_ID,
      deployments: [
        {
          target_type: "artifact",
          target: "project-bundle",
          desired_version: "bundle-v5",
        },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-upgrade-software",
        scope_type: "host",
        scope_id: HOST_ID,
        created_by: ACCOUNT_ID,
        input: expect.objectContaining({
          id: HOST_ID,
          account_id: ACCOUNT_ID,
          targets: [{ artifact: "project-bundle", version: "bundle-v5" }],
          record_runtime_deployments: false,
        }),
      }),
    );
  });

  it("queues automatic project-host upgrade for a running host after a global default changes", async () => {
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => [
      {
        scope_type: "global",
        scope_id: "global",
        target_type: "artifact",
        target: "project-host",
        desired_version: "ph-v3",
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
      },
    ]);
    const { setHostRuntimeDeployments } = await import("./hosts");
    await setHostRuntimeDeployments({
      account_id: ACCOUNT_ID,
      scope_type: "global",
      deployments: [
        {
          target_type: "artifact",
          target: "project-host",
          desired_version: "ph-v3",
        },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-upgrade-software",
        scope_type: "host",
        scope_id: HOST_ID,
        created_by: ACCOUNT_ID,
        input: expect.objectContaining({
          id: HOST_ID,
          account_id: ACCOUNT_ID,
          targets: [{ artifact: "project-host", version: "ph-v3" }],
          align_runtime_stack: false,
          record_runtime_deployments: false,
        }),
      }),
    );
  });
});

describe("hosts.upgradeHostSoftware", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    hostConnectionGetMock = jest.fn();
    projectHostAuthTokenIssueMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => null);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    setProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("allows mixed project-host upgrades so one request can upgrade all host software", async () => {
    const { upgradeHostSoftware } = await import("./hosts");
    await expect(
      upgradeHostSoftware({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        targets: [
          { artifact: "project-host", version: "ph-v2" },
          { artifact: "tools", version: "tools-v5" },
        ],
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        op_id: "op-123",
        kind: "host-upgrade-software",
      }),
    );
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-upgrade-software",
        scope_type: "host",
        scope_id: HOST_ID,
        input: expect.objectContaining({
          id: HOST_ID,
          targets: [
            { artifact: "project-host", version: "ph-v2" },
            { artifact: "tools", version: "tools-v5" },
          ],
        }),
      }),
    );
  });

  it("records forced bootstrap reconciliation in the host operation", async () => {
    const { reconcileHostSoftware } = await import("./hosts");
    await reconcileHostSoftware({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      force_bootstrap: true,
    });

    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-reconcile-software",
        scope_type: "host",
        scope_id: HOST_ID,
        input: expect.objectContaining({
          id: HOST_ID,
          force_bootstrap: true,
        }),
        dedupe_key: `host-reconcile-software:${HOST_ID}:force-bootstrap:full`,
      }),
    );
  });

  // The host's owner (or anyone else) who is not a site admin.
  const lifecycleCalls: Array<[string, (hosts: any) => Promise<unknown>]> = [
    [
      "pullHostRootfsImage",
      (h) =>
        h.pullHostRootfsImage({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          image: "x",
        }),
    ],
    [
      "deleteHostRootfsImage",
      (h) =>
        h.deleteHostRootfsImage({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          image: "x",
        }),
    ],
    [
      "gcDeletedHostRootfsImages",
      (h) =>
        h.gcDeletedHostRootfsImages({ account_id: ACCOUNT_ID, id: HOST_ID }),
    ],
    [
      "upgradeHostSoftware",
      (h) =>
        h.upgradeHostSoftware({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          targets: [{ artifact: "project-host", version: "ph-v2" }],
        }),
    ],
    [
      "reconcileHostSoftware",
      (h) => h.reconcileHostSoftware({ account_id: ACCOUNT_ID, id: HOST_ID }),
    ],
    [
      "setHostRuntimeDeployments",
      (h) =>
        h.setHostRuntimeDeployments({
          account_id: ACCOUNT_ID,
          scope_type: "host",
          id: HOST_ID,
          deployments: [],
        }),
    ],
    [
      "reconcileHostRuntimeDeployments",
      (h) =>
        h.reconcileHostRuntimeDeployments({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
        }),
    ],
    [
      "rollbackHostRuntimeDeployments",
      (h) =>
        h.rollbackHostRuntimeDeployments({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          target_type: "artifact",
          target: "project-host",
          version: "ph-v1",
        }),
    ],
    [
      "rolloutHostManagedComponents",
      (h) =>
        h.rolloutHostManagedComponents({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          components: ["project-host"],
        }),
    ],
    [
      "upgradeHostConnector",
      (h) => h.upgradeHostConnector({ account_id: ACCOUNT_ID, id: HOST_ID }),
    ],
  ];

  it.each(lifecycleCalls)(
    "%s refuses the host's owner who is not an admin, before looking at the host",
    async (_name, call) => {
      isAdminMock = jest.fn(async () => false);
      const hosts = await import("./hosts");
      await expect(call(hosts)).rejects.toThrow(
        "host software maintenance is limited to site admins",
      );
      expect(isAdminMock).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(queryMock).not.toHaveBeenCalled();
      expect(resolveHostBayMock).not.toHaveBeenCalled();
      expect(createLroMock).not.toHaveBeenCalled();
    },
  );

  it.each(lifecycleCalls)(
    "%s refuses an unknown host id with the admin-only error for a non-admin",
    async (_name, call) => {
      isAdminMock = jest.fn(async () => false);
      queryMock = jest.fn(async () => ({ rows: [] }));
      const hosts = await import("./hosts");
      await expect(call(hosts)).rejects.toThrow(
        "host software maintenance is limited to site admins",
      );
    },
  );

  it("still lets a site admin upgrade a host's software, and logs the admin's software source", async () => {
    loggerWarnMock.mockReset();
    const { upgradeHostSoftware } = await import("./hosts");
    await upgradeHostSoftware({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      targets: [{ artifact: "project-host", version: "ph-v2" }],
      base_url: "http://10.1.2.3:8080/software",
    });
    expect(createLroMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "host-upgrade-software",
        input: expect.objectContaining({
          base_url: "http://10.1.2.3:8080/software",
        }),
      }),
    );
    expect(
      loggerWarnMock.mock.calls.filter(
        ([message]) => message === "host software base url from admin",
      ),
    ).toEqual([
      [
        "host software base url from admin",
        {
          account_id: ACCOUNT_ID,
          host_id: HOST_ID,
          entry: "upgradeHostSoftware",
          source_host: "non-https",
        },
      ],
    ]);
  });

  it.each([
    ["no owner", {}],
    ["a blank owner", { owner: "  " }],
    ["another owner", { owner: "acct-other" }],
  ])("refuses a non-admin read of a host with %s", async (_label, metadata) => {
    isAdminMock = jest.fn(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return { rows: [{ id: HOST_ID, status: "running", metadata }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { listHostRuntimeDeployments } = await import("./hosts");
    await expect(
      listHostRuntimeDeployments({
        account_id: ACCOUNT_ID,
        scope_type: "host",
        id: HOST_ID,
      }),
    ).rejects.toThrow("not authorized");
    expect(listProjectHostRuntimeDeploymentsMock).not.toHaveBeenCalled();
  });

  it("lets the host's owner read its runtime deployments", async () => {
    isAdminMock = jest.fn(async () => false);
    const { listHostRuntimeDeployments } = await import("./hosts");
    await expect(
      listHostRuntimeDeployments({
        account_id: ACCOUNT_ID,
        scope_type: "host",
        id: HOST_ID,
      }),
    ).resolves.toEqual([]);
    expect(listProjectHostRuntimeDeploymentsMock).toHaveBeenCalled();
  });

  it("refuses a non-admin's software source for the version list, fetching nothing", async () => {
    isAdminMock = jest.fn(async () => false);
    const { listHostSoftwareVersions } = await import("./hosts");
    await expect(
      listHostSoftwareVersions({
        account_id: ACCOUNT_ID,
        base_url: "https://evil.example.test/software",
        artifacts: ["tools"],
        channels: ["latest"],
      }),
    ).rejects.toThrow("host software maintenance is limited to site admins");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists the site's own versions for a non-admin who names no source", async () => {
    isAdminMock = jest.fn(async () => false);
    getServerSettingsMock.mockResolvedValue({
      project_hosts_software_base_url: "https://software.example.test/software",
    });
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            url: "https://software.example.test/software/tools/v7/tools-linux-amd64.tar.xz",
          }),
        ),
    );
    const { listHostSoftwareVersions } = await import("./hosts");
    await expect(
      listHostSoftwareVersions({
        account_id: ACCOUNT_ID,
        artifacts: ["tools"],
        channels: ["latest"],
      }),
    ).resolves.toEqual([
      expect.objectContaining({ artifact: "tools", available: true }),
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://software.example.test/software/tools/latest-linux-amd64.json",
    ]);
  });

  it("lets a site admin name any software source for the version list", async () => {
    loggerWarnMock.mockReset();
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            url: "http://10.1.2.3/software/tools/v7/tools-linux-amd64.tar.xz",
          }),
        ),
    );
    const { listHostSoftwareVersions } = await import("./hosts");
    await listHostSoftwareVersions({
      account_id: ACCOUNT_ID,
      base_url: "http://10.1.2.3/software",
      artifacts: ["tools"],
      channels: ["latest"],
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://10.1.2.3/software/tools/latest-linux-amd64.json",
    ]);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "host software base url from admin",
      expect.objectContaining({
        account_id: ACCOUNT_ID,
        entry: "listHostSoftwareVersions",
        source_host: "non-https",
      }),
    );
  });
});

describe("hosts software versions and channels at the entry points", () => {
  const UNSAFE = "invalid host software version or channel";
  beforeEach(() => {
    isAdminMock = jest.fn(async () => true);
    queryMock = jest.fn(async () => {
      throw new Error("no host lookup expected");
    });
  });

  it.each([
    [
      "upgradeHostSoftware with an unsafe version",
      (h: any) =>
        h.upgradeHostSoftware({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          targets: [{ artifact: "project-host", version: "../x" }],
        }),
    ],
    [
      "upgradeHostSoftware with an unknown channel",
      (h: any) =>
        h.upgradeHostSoftware({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          targets: [{ artifact: "project-host", channel: "x?y" }],
        }),
    ],
    [
      "setHostRuntimeDeployments",
      (h: any) =>
        h.setHostRuntimeDeployments({
          account_id: ACCOUNT_ID,
          scope_type: "host",
          id: HOST_ID,
          deployments: [
            {
              target_type: "artifact",
              target: "project-host",
              desired_version: "a/b",
            },
          ],
        }),
    ],
    [
      "rolloutHostManagedComponents",
      (h: any) =>
        h.rolloutHostManagedComponents({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          components: ["project-host"],
          desired_version: "current",
        }),
    ],
    [
      "rollbackHostRuntimeDeployments",
      (h: any) =>
        h.rollbackHostRuntimeDeployments({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          target_type: "artifact",
          target: "project-host",
          version: "a#b",
        }),
    ],
    [
      "upgradeHostConnector",
      (h: any) =>
        h.upgradeHostConnector({
          account_id: ACCOUNT_ID,
          id: HOST_ID,
          version: "a:b",
        }),
    ],
    [
      "rolloutHostRuntimeFleet",
      (h: any) =>
        h.rolloutHostRuntimeFleet({
          account_id: ACCOUNT_ID,
          host_ids: [HOST_ID],
          artifact: "project-host",
          version: "%2e%2e",
        }),
    ],
  ])("refuses %s, even for an admin", async (_label, call) => {
    const hosts = await import("./hosts");
    await expect(call(hosts)).rejects.toThrow(UNSAFE);
    expect(queryMock).not.toHaveBeenCalled();
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it.each([
    ["an upgrade target version", { targets: [{ version: "../x" }] }],
    ["an upgrade target channel", { targets: [{ channel: "x/y" }] }],
    ["a desired version", { desired_version: "a b" }],
    ["a rollback version", { version: ".hidden" }],
  ])(
    "refuses a queued automatic operation that names %s",
    async (_label, extra) => {
      isAdminMock = jest.fn(async () => true);
      const { hostSoftwareLifecycleOpRefusal } = await import("./hosts");
      await expect(
        hostSoftwareLifecycleOpRefusal({
          kind: "host-upgrade-software",
          account_id: ACCOUNT_ID,
          input: { id: HOST_ID, automatic: true, ...extra },
        }),
      ).resolves.toBe(UNSAFE);
    },
  );
});

describe("hosts.desiredSoftwareTargetsForReconcile", () => {
  // What the host reports it runs now, so every desired version below differs.
  const software_inventory = [
    { artifact: "project-host", current_version: "ph-v0" },
    { artifact: "tools", current_version: "tools-0" },
  ];

  it("never targets an unsafe host-reported fallback version", async () => {
    const { desiredSoftwareTargetsForReconcile } = await import("./hosts");
    expect(
      desiredSoftwareTargetsForReconcile({
        id: HOST_ID,
        version: "../x",
        metadata: { software_inventory, software: { tools: "t:1" } },
      }),
    ).toEqual([]);
    expect(
      desiredSoftwareTargetsForReconcile({
        id: HOST_ID,
        version: "ph-v1",
        metadata: { software_inventory, software: { project_host: "a/b" } },
      }),
    ).toEqual([]);
  });

  it("still targets a safe version", async () => {
    const { desiredSoftwareTargetsForReconcile } = await import("./hosts");
    expect(
      desiredSoftwareTargetsForReconcile({
        id: HOST_ID,
        version: "ph-v1",
        metadata: { software_inventory, software: { tools: "tools-7" } },
      }),
    ).toEqual([
      { artifact: "project-host", version: "ph-v1" },
      { artifact: "tools", version: "tools-7" },
    ]);
  });
});

describe("hosts.hostSoftwareLifecycleOpRefusal", () => {
  const LIFECYCLE_KINDS = [
    "host-upgrade-software",
    "host-reconcile-software",
    "host-rollout-managed-components",
    "host-reconcile-runtime-deployments",
    "host-rollback-runtime-deployments",
  ];

  it.each(LIFECYCLE_KINDS)(
    "refuses a queued %s requested by a non-admin",
    async (kind) => {
      isAdminMock = jest.fn(async () => false);
      const { hostSoftwareLifecycleOpRefusal } = await import("./hosts");
      await expect(
        hostSoftwareLifecycleOpRefusal({
          kind,
          account_id: ACCOUNT_ID,
          input: { id: HOST_ID, account_id: ACCOUNT_ID },
        }),
      ).resolves.toBe("host software maintenance is limited to site admins");
      expect(isAdminMock).toHaveBeenCalledWith(ACCOUNT_ID);
    },
  );

  it.each(LIFECYCLE_KINDS)("runs a %s requested by an admin", async (kind) => {
    isAdminMock = jest.fn(async () => true);
    const { hostSoftwareLifecycleOpRefusal } = await import("./hosts");
    await expect(
      hostSoftwareLifecycleOpRefusal({
        kind,
        account_id: ACCOUNT_ID,
        input: { id: HOST_ID, base_url: "http://10.1.2.3/software" },
      }),
    ).resolves.toBeUndefined();
  });

  it("runs the site's own automatic convergence, whoever it is attributed to", async () => {
    isAdminMock = jest.fn(async () => false);
    const { hostSoftwareLifecycleOpRefusal } = await import("./hosts");
    await expect(
      hostSoftwareLifecycleOpRefusal({
        kind: "host-upgrade-software",
        account_id: ACCOUNT_ID,
        input: { id: HOST_ID, automatic: true },
      }),
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      "names a software source",
      { automatic: true, base_url: "https://x.test" },
    ],
    ["is only truthy", { automatic: "true" }],
  ])(
    "refuses an automatic-looking operation by a non-admin that %s",
    async (_label, extra) => {
      isAdminMock = jest.fn(async () => false);
      const { hostSoftwareLifecycleOpRefusal } = await import("./hosts");
      await expect(
        hostSoftwareLifecycleOpRefusal({
          kind: "host-upgrade-software",
          account_id: ACCOUNT_ID,
          input: { id: HOST_ID, ...extra },
        }),
      ).resolves.toBe("host software maintenance is limited to site admins");
    },
  );

  it("refuses a lifecycle operation with no requester", async () => {
    isAdminMock = jest.fn(async () => true);
    const { hostSoftwareLifecycleOpRefusal } = await import("./hosts");
    await expect(
      hostSoftwareLifecycleOpRefusal({
        kind: "host-upgrade-software",
        input: { id: HOST_ID },
      }),
    ).resolves.toBe("host software maintenance is limited to site admins");
    expect(isAdminMock).not.toHaveBeenCalled();
  });

  it.each(["host-start", "host-stop", "host-public-route", "host-drain"])(
    "leaves %s to its own checks",
    async (kind) => {
      isAdminMock = jest.fn(async () => false);
      const { hostSoftwareLifecycleOpRefusal } = await import("./hosts");
      await expect(
        hostSoftwareLifecycleOpRefusal({
          kind,
          account_id: ACCOUNT_ID,
          input: { id: HOST_ID },
        }),
      ).resolves.toBeUndefined();
    },
  );
});

describe("hosts.stopHostProjects / restartHostProjects", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    process.env.COCALC_BAY_ID = "bay-0";
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1,bay-2";
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    hostConnectionGetMock = jest.fn();
    projectHostAuthTokenIssueMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => null);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    setProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return {
          rows: [
            {
              host_id: HOST_ID,
              total: "2",
              provisioned: "2",
              running: "2",
              provisioned_up_to_date: "0",
              provisioned_needs_backup: "2",
            },
          ],
        };
      }
      if (sql.includes("LEFT(COALESCE(title")) {
        return {
          rows: [
            {
              project_id: "proj-1",
              title: "Project 1",
              state: "running",
              provisioned: true,
              last_edited: new Date("2026-01-02T00:00:00Z"),
              last_backup: new Date("2026-01-01T00:00:00Z"),
              needs_backup: true,
              collab_count: "1",
            },
            {
              project_id: "proj-2",
              title: "Project 2",
              state: "running",
              provisioned: true,
              last_edited: new Date("2026-01-01T00:00:00Z"),
              last_backup: new Date("2025-12-31T00:00:00Z"),
              needs_backup: true,
              collab_count: "2",
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  afterEach(() => {
    delete process.env.LOGS;
    delete process.env.COCALC_BAY_ID;
    delete process.env.COCALC_CLUSTER_BAY_IDS;
  });

  it("requires fresh auth before queueing bulk host project stop or restart actions", async () => {
    requireFreshAuthForSessionHashMock = jest.fn(async () => {
      throw Object.assign(new Error("fresh auth is required"), {
        code: "fresh_auth_required",
      });
    });

    const { stopHostProjects, restartHostProjects } = await import("./hosts");
    await expect(
      stopHostProjects({
        account_id: ACCOUNT_ID,
        session_hash: "stale-session-hash",
        id: HOST_ID,
        state_filter: "running",
      }),
    ).rejects.toMatchObject({
      code: "fresh_auth_required",
    });
    await expect(
      restartHostProjects({
        account_id: ACCOUNT_ID,
        session_hash: "stale-session-hash",
        id: HOST_ID,
      }),
    ).rejects.toMatchObject({
      code: "fresh_auth_required",
    });
    expect(createLroMock).not.toHaveBeenCalled();
  });

  it("queues host-scoped project stop/restart/backup actions with a snapshot target set", async () => {
    const { stopHostProjects, restartHostProjects, backupHostProjects } =
      await import("./hosts");

    await stopHostProjects({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
      state_filter: "running",
      parallel: 2,
    });
    await restartHostProjects({
      account_id: ACCOUNT_ID,
      session_hash: "session-hash",
      id: HOST_ID,
    });
    await backupHostProjects({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      parallel: 3,
    });

    expect(createLroMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        kind: "host-stop-projects",
        scope_type: "host",
        scope_id: HOST_ID,
        input: expect.objectContaining({
          id: HOST_ID,
          state_filter: "running",
          parallel: 2,
          projects: [
            { project_id: "proj-1", state: "running" },
            { project_id: "proj-2", state: "running" },
          ],
        }),
      }),
    );
    expect(createLroMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        kind: "host-restart-projects",
        scope_type: "host",
        scope_id: HOST_ID,
        input: expect.objectContaining({
          id: HOST_ID,
          state_filter: "running",
          projects: [
            { project_id: "proj-1", state: "running" },
            { project_id: "proj-2", state: "running" },
          ],
        }),
      }),
    );
    expect(createLroMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        kind: "host-backup-all",
        scope_type: "host",
        scope_id: HOST_ID,
        input: expect.objectContaining({
          id: HOST_ID,
          parallel: 3,
          projects: [
            expect.objectContaining({
              project_id: "proj-1",
              state: "running",
              provisioned: true,
              needs_backup: true,
            }),
            expect.objectContaining({
              project_id: "proj-2",
              state: "running",
              provisioned: true,
              needs_backup: true,
            }),
          ],
        }),
      }),
    );
  });

  it("rejects host-scoped project restart requests for non-running projects", async () => {
    const { restartHostProjects } = await import("./hosts");
    await expect(
      restartHostProjects({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        state_filter: "stopped",
      }),
    ).rejects.toThrow("host project restart is limited to running projects");
    await expect(
      restartHostProjects({
        account_id: ACCOUNT_ID,
        session_hash: "session-hash",
        id: HOST_ID,
        project_state: "stopped",
      }),
    ).rejects.toThrow("host project restart is limited to running projects");
    expect(createLroMock).not.toHaveBeenCalled();
  });
});

describe("hosts.rollbackProjectHostOverSshInternal", () => {
  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    hostConnectionGetMock = jest.fn();
    projectHostAuthTokenIssueMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => null);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    setProjectHostRuntimeDeploymentsMock = jest.fn(async ({ deployments }) =>
      deployments.map((deployment: any) => ({
        scope_type: "host",
        scope_id: HOST_ID,
        host_id: HOST_ID,
        requested_by: ACCOUNT_ID,
        requested_at: "2026-04-15T00:00:00.000Z",
        updated_at: "2026-04-15T00:00:00.000Z",
        ...deployment,
      })),
    );
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));
  });

  it("rewrites desired state and triggers bootstrap reconcile for project-host rollback", async () => {
    const initialRow = {
      id: HOST_ID,
      status: "running",
      version: "ph-v2",
      metadata: {
        owner: ACCOUNT_ID,
        machine: {
          cloud: "gcp",
          metadata: {
            public_ip: "34.1.2.3",
            ssh_user: "ubuntu",
          },
        },
        runtime: {
          public_ip: "34.1.2.3",
          ssh_user: "ubuntu",
        },
        software: {
          project_host: "ph-v2",
          project_host_build_id: "build-ph-v2",
        },
        bootstrap: {
          status: "done",
          updated_at: "2026-04-15T00:00:00.000Z",
        },
        bootstrap_lifecycle: {
          summary_status: "in_sync",
          summary_message: "ok",
        },
      },
    };
    let bootstrapPolls = 0;
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts")) {
        return { rows: [initialRow] };
      }
      if (
        sql.includes(
          "UPDATE project_hosts SET metadata=$2, version=$3, updated=NOW()",
        )
      ) {
        expect(params[0]).toBe(HOST_ID);
        expect(params[2]).toBe("ph-v1");
        expect(params[1]).toMatchObject({
          software: {
            project_host: "ph-v1",
          },
        });
        expect(params[1]?.software?.project_host_build_id).toBeUndefined();
        return { rows: [] };
      }
      if (sql.includes("UPDATE project_hosts SET metadata=$2, updated=NOW()")) {
        expect(params[0]).toBe(HOST_ID);
        expect(params[1]).toMatchObject({
          runtime_deployments: {
            last_known_good_versions: {
              "project-host": "ph-v1",
            },
          },
        });
        return { rows: [] };
      }
      if (
        sql.includes(
          "SELECT status, deleted, metadata FROM project_hosts WHERE id=$1 LIMIT 1",
        )
      ) {
        bootstrapPolls += 1;
        if (bootstrapPolls === 1) {
          return {
            rows: [
              {
                status: "running",
                deleted: false,
                metadata: {
                  bootstrap: {
                    status: "pending",
                    updated_at: "2026-04-15T00:00:00.000Z",
                  },
                  bootstrap_lifecycle: {
                    summary_status: "drifted",
                    current_operation: "idle",
                  },
                },
              },
            ],
          };
        }
        return {
          rows: [
            {
              status: "running",
              deleted: false,
              metadata: {
                bootstrap: {
                  status: "done",
                  updated_at: "2026-04-15T00:01:00.000Z",
                },
                bootstrap_lifecycle: {
                  summary_status: "in_sync",
                  current_operation: "idle",
                  last_reconcile_started_at: "2026-04-15T00:00:30.000Z",
                  last_reconcile_finished_at: "2026-04-15T00:01:00.000Z",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { rollbackProjectHostOverSshInternal } = await import("./hosts");
    const result = await rollbackProjectHostOverSshInternal({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      version: "ph-v1",
      reason: "automatic_project_host_upgrade_rollback",
    });

    expect(result).toEqual({
      host_id: HOST_ID,
      rollback_version: "ph-v1",
    });
    expect(setProjectHostRuntimeDeploymentsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scope_type: "host",
        host_id: HOST_ID,
        deployments: expect.arrayContaining([
          expect.objectContaining({
            target_type: "artifact",
            target: "project-host",
            desired_version: "ph-v1",
          }),
          expect.objectContaining({
            target_type: "component",
            target: "project-host",
            desired_version: "ph-v1",
            rollout_reason: "automatic_project_host_upgrade_rollback",
          }),
          expect.objectContaining({
            target_type: "component",
            target: "conat-router",
            desired_version: "ph-v1",
            rollout_reason: "automatic_project_host_upgrade_rollback",
          }),
          expect.objectContaining({
            target_type: "component",
            target: "conat-persist",
            desired_version: "ph-v1",
            rollout_reason: "automatic_project_host_upgrade_rollback",
          }),
          expect.objectContaining({
            target_type: "component",
            target: "acp-worker",
            desired_version: "ph-v1",
            rollout_reason: "automatic_project_host_upgrade_rollback",
          }),
        ]),
      }),
    );
    expect(createProjectHostBootstrapTokenMock).toHaveBeenCalledWith(HOST_ID);
    expect(buildCloudInitStartupScriptMock).toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledWith(
      "ssh",
      expect.arrayContaining([
        "HostKeyAlias=cocalc-host-host-123",
        "CheckHostIP=no",
        "ubuntu@34.1.2.3",
        "bash",
        "-se",
      ]),
      expect.any(Object),
    );
  });

  it("restores desired state when project-host rollback bootstrap reconcile fails", async () => {
    const initialRow = {
      id: HOST_ID,
      status: "running",
      version: "ph-v2",
      metadata: {
        owner: ACCOUNT_ID,
        machine: {
          cloud: "gcp",
          metadata: {
            public_ip: "34.1.2.3",
            ssh_user: "ubuntu",
          },
        },
        software: {
          project_host: "ph-v2",
          project_host_build_id: "build-ph-v2",
        },
      },
    };
    const updatedVersions: string[] = [];
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts")) {
        return { rows: [initialRow] };
      }
      if (sql.includes("UPDATE project_hosts") && sql.includes("version=$3")) {
        updatedVersions.push(params[2]);
        return { rows: [] };
      }
      if (sql.includes("UPDATE project_hosts")) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "SELECT status, deleted, metadata FROM project_hosts WHERE id=$1 LIMIT 1",
        )
      ) {
        return {
          rows: [
            {
              status: "running",
              deleted: false,
              metadata: {
                bootstrap: {
                  status: "done",
                  updated_at: "2026-04-15T00:00:00.000Z",
                },
                bootstrap_lifecycle: {
                  summary_status: "in_sync",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    spawnMock = jest.fn(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdin: { end: () => void };
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = {
        end: () => {
          setImmediate(() => child.emit("close", 1));
        },
      };
      return child;
    });

    const { rollbackProjectHostOverSshInternal } = await import("./hosts");
    await expect(
      rollbackProjectHostOverSshInternal({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        version: "ph-v1",
        reason: "test failed rollback",
      }),
    ).rejects.toThrow("failed with code 1");

    expect(updatedVersions).toEqual(["ph-v1", "ph-v2"]);
    expect(setProjectHostRuntimeDeploymentsMock).toHaveBeenCalledTimes(2);
    expect(setProjectHostRuntimeDeploymentsMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        deployments: expect.arrayContaining([
          expect.objectContaining({
            target_type: "artifact",
            target: "project-host",
            desired_version: "ph-v1",
          }),
        ]),
      }),
    );
    expect(setProjectHostRuntimeDeploymentsMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        deployments: expect.arrayContaining([
          expect.objectContaining({
            target_type: "artifact",
            target: "project-host",
            desired_version: "ph-v2",
          }),
        ]),
      }),
    );
  });
});

describe("hosts.resolveHostConnection", () => {
  const REMOTE_HOST_ID = "host-remote";
  const REMOTE_PROJECT_ID = "project-remote";

  beforeEach(() => {
    process.env.LOGS = os.tmpdir();
    isAdminMock = jest.fn(async () => true);
    isBannedMock = jest.fn(async () => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "test-token",
      expires_at: 1234567890,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-7",
      epoch: 2,
    }));
    hostConnectionGetMock = jest.fn(async () => ({
      host_id: REMOTE_HOST_ID,
      bay_id: "bay-7",
      name: "Remote Host",
      region: "us-central1",
      size: "n2-standard-4",
      ssh_server: null,
      connect_url: "https://remote-host.example.test",
      local_proxy: false,
      ready: true,
      status: "running",
      tier: null,
      pricing_model: "on_demand",
      interruption_restore_policy: "never",
      desired_state: "running",
      last_seen: "2026-04-10T00:00:00.000Z",
      online: true,
    }));
    queryMock = jest.fn(async () => ({ rows: [] }));
  });

  afterEach(() => {
    delete process.env.LOGS;
  });

  it.each([true, false])(
    "checks the authoritative project ACL for private host metadata (allowed=%s)",
    async (allowed) => {
      isAdminMock = jest.fn(async () => false);
      queryMock = jest.fn(async (sql: string) => {
        if (sql.includes("FROM project_hosts") && sql.includes("public_url")) {
          return {
            rows: [
              {
                id: "private-host",
                bay_id: "bay-0",
                name: "Private host",
                public_url: "https://host.test",
                metadata: { owner: "other-user" },
                tier: null,
                status: "running",
                last_seen: new Date(),
              },
            ],
          };
        }
        return { rows: [] };
      });
      assertAccountProjectHostTokenProjectAccessMock = jest.fn(async () => {
        if (!allowed) throw Error("project access denied");
      });
      const { resolveHostConnectionLocal } = await import("./hosts");
      const request = resolveHostConnectionLocal({
        account_id: ACCOUNT_ID,
        host_id: "private-host",
        project_id: "remote-project",
      });
      if (allowed)
        await expect(request).resolves.toMatchObject({
          host_id: "private-host",
        });
      else await expect(request).rejects.toThrow("not authorized");
      expect(
        assertAccountProjectHostTokenProjectAccessMock,
      ).toHaveBeenCalledWith({
        account_id: ACCOUNT_ID,
        host_id: "private-host",
        project_id: "remote-project",
      });
    },
  );

  it("routes host connection lookup to the owning bay when the host is remote", async () => {
    const { resolveHostConnection } = await import("./hosts");
    await expect(
      resolveHostConnection({
        account_id: ACCOUNT_ID,
        host_id: REMOTE_HOST_ID,
      }),
    ).resolves.toMatchObject({
      host_id: REMOTE_HOST_ID,
      bay_id: "bay-7",
      connect_url: "https://remote-host.example.test",
    });
    expect(resolveHostBayMock).toHaveBeenCalledWith(REMOTE_HOST_ID);
    expect(hostConnectionGetMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      host_id: REMOTE_HOST_ID,
    });
  });

  it("keeps local proxy routing for local self-hosts", async () => {
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 2,
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: "local-star-host",
              bay_id: "bay-0",
              name: "Local Star",
              public_url: null,
              internal_url: null,
              ssh_server: null,
              tier: null,
              status: "active",
              last_seen: new Date("2026-06-07T00:00:00.000Z"),
              region: "local",
              metadata: {
                owner: ACCOUNT_ID,
                provider: "star",
                self_host: {
                  http_tunnel_port: 9002,
                  ssh_tunnel_port: 2222,
                },
                machine: {
                  cloud: "self-host",
                  metadata: { self_host_mode: "local" },
                },
              },
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { resolveHostConnection } = await import("./hosts");
    await expect(
      resolveHostConnection({
        account_id: ACCOUNT_ID,
        host_id: "local-star-host",
      }),
    ).resolves.toMatchObject({
      host_id: "local-star-host",
      connect_url: null,
      local_proxy: true,
      ready: true,
      ssh_server: expect.stringContaining(":2222"),
    });
  });

  it("coalesces and briefly caches identical host connection lookups", async () => {
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 2,
    }));
    let projectHostQueries = 0;
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        projectHostQueries += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          rows: [
            {
              id: "cached-local-host",
              bay_id: "bay-0",
              name: "Cached Local",
              public_url: "https://cached-local.example.test",
              internal_url: null,
              ssh_server: null,
              tier: null,
              status: "running",
              last_seen: new Date("2026-06-07T00:00:00.000Z"),
              region: "local",
              metadata: {
                owner: ACCOUNT_ID,
                size: "n2-standard-4",
                machine: {
                  cloud: "gcp",
                },
              },
            },
          ],
        };
      }
      return { rows: [] };
    });

    const { resolveHostConnection } = await import("./hosts");
    const [first, second] = await Promise.all([
      resolveHostConnection({
        account_id: ACCOUNT_ID,
        host_id: "cached-local-host",
      }),
      resolveHostConnection({
        account_id: ACCOUNT_ID,
        host_id: "cached-local-host",
      }),
    ]);
    expect(first).toMatchObject({
      host_id: "cached-local-host",
      connect_url: "https://cached-local.example.test",
    });
    expect(second).toEqual(first);
    expect(projectHostQueries).toBe(1);
    expect(resolveHostBayMock).toHaveBeenCalledTimes(1);

    await expect(
      resolveHostConnection({
        account_id: ACCOUNT_ID,
        host_id: "cached-local-host",
      }),
    ).resolves.toEqual(first);
    expect(projectHostQueries).toBe(1);
    expect(resolveHostBayMock).toHaveBeenCalledTimes(1);
  });

  it("answers project start metadata only from here: routed to the project's bay", async () => {
    // The edge routes this call to the project's owning bay (see
    // @cocalc/conat/hub/api/routes); a bay without the project assigned to
    // the host says so rather than forwarding again.
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-7",
      epoch: 2,
    }));
    const { getProjectStartMetadata } = await import("./hosts");
    await expect(
      getProjectStartMetadata({
        host_id: REMOTE_HOST_ID,
        project_id: REMOTE_PROJECT_ID,
      }),
    ).rejects.toThrow("is not assigned to host");
    expect(resolveProjectBayMock).not.toHaveBeenCalled();
  });

  it("routes backup config lookup to the owning bay when the project is remote", async () => {
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-7",
      epoch: 2,
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [
            {
              id: REMOTE_HOST_ID,
              region: "us-west1",
              metadata: {
                machine: { cloud: "gcp", region: "us-west1" },
              },
            },
          ],
        };
      }
      return { rows: [] };
    });
    hostConnectionGetBackupConfigMock = jest.fn(async () => ({
      toml: "[repository]",
      ttl_seconds: 123,
    }));
    const { getBackupConfig } = await import("./hosts");
    await expect(
      getBackupConfig({
        host_id: REMOTE_HOST_ID,
        project_id: REMOTE_PROJECT_ID,
      }),
    ).resolves.toEqual({
      toml: "[repository]",
      ttl_seconds: 123,
    });
    expect(resolveProjectBayMock).toHaveBeenCalledWith(REMOTE_PROJECT_ID);
    expect(hostConnectionGetBackupConfigMock).toHaveBeenCalledWith({
      host_id: REMOTE_HOST_ID,
      project_id: REMOTE_PROJECT_ID,
      host_region: "us-west1",
      host_machine: { cloud: "gcp", region: "us-west1" },
    });
    expect(getBackupConfigLocalInternalMock).not.toHaveBeenCalled();
  });

  it("returns project owner effective limits locally for host callers", async () => {
    getProjectUsageAccountIdMock = jest.fn(async (project_id: string) => {
      expect(project_id).toBe(REMOTE_PROJECT_ID);
      return "owner-1";
    });
    resolveMembershipForAccountMock = jest.fn(async () => ({
      effective_limits: {
        max_backups_per_project: 5,
        max_snapshots_per_project: 8,
      },
    }));
    const {
      getProjectOwnerEffectiveLimits,
      RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS,
    } = await import("./hosts");
    await expect(
      getProjectOwnerEffectiveLimits({
        host_id: REMOTE_HOST_ID,
        project_id: REMOTE_PROJECT_ID,
      }),
    ).resolves.toEqual({
      max_backups_per_project: 5,
      max_snapshots_per_project: 8,
      ...RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS,
    });
  });

  it("routes project owner effective limits lookup to the owning bay when the project is remote", async () => {
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-7",
      epoch: 2,
    }));
    // An owning bay not yet upgraded still sends the stored created-turn caps.
    hostConnectionGetProjectOwnerEffectiveLimitsMock = jest.fn(async () => ({
      max_backups_per_project: 5,
      max_snapshots_per_project: 8,
      acp_max_created_5h_per_account: 500,
      acp_max_created_7d_per_account: 2000,
    }));
    const { getProjectOwnerEffectiveLimits } = await import("./hosts");
    await expect(
      getProjectOwnerEffectiveLimits({
        host_id: REMOTE_HOST_ID,
        project_id: REMOTE_PROJECT_ID,
      }),
    ).resolves.toEqual({
      max_backups_per_project: 5,
      max_snapshots_per_project: 8,
      // Overwritten for hosts not yet upgraded.
      acp_max_created_5h_per_account: 1_000_000_000,
      acp_max_created_7d_per_account: 1_000_000_000,
    });
    expect(resolveProjectBayMock).toHaveBeenCalledWith(REMOTE_PROJECT_ID);
    expect(
      hostConnectionGetProjectOwnerEffectiveLimitsMock,
    ).toHaveBeenCalledWith({
      host_id: REMOTE_HOST_ID,
      project_id: REMOTE_PROJECT_ID,
    });
  });

  it("returns account effective limits locally for host callers", async () => {
    resolveMembershipForAccountMock = jest.fn(async (account_id: string) => {
      expect(account_id).toBe("actor-1");
      return {
        effective_limits: {
          acp_max_queued_per_account: 12,
          acp_max_running_per_account: 3,
        },
      };
    });
    const { getAccountEffectiveLimits } = await import("./hosts");
    await expect(
      getAccountEffectiveLimits({
        host_id: REMOTE_HOST_ID,
        account_id: "actor-1",
      }),
    ).resolves.toEqual({
      acp_max_queued_per_account: 12,
      acp_max_running_per_account: 3,
      // Hosts not yet upgraded must not fall back to their old 500/2000
      // created-turn defaults.
      acp_max_created_5h_per_account: 1_000_000_000,
      acp_max_created_7d_per_account: 1_000_000_000,
    });
    expect(resolveAccountHomeBayMock).toHaveBeenCalledWith({
      account_id: "actor-1",
      user_account_id: "actor-1",
    });
  });

  it("routes account effective limits lookup to the account home bay when remote", async () => {
    resolveAccountHomeBayMock = jest.fn(async () => ({
      home_bay_id: "bay-7",
      epoch: 2,
    }));
    // A home bay not yet upgraded still sends the stored created-turn caps.
    hostConnectionGetAccountEffectiveLimitsMock = jest.fn(async () => ({
      acp_max_queued_per_account: 12,
      acp_max_running_per_account: 3,
      acp_max_created_5h_per_account: 500,
      acp_max_created_7d_per_account: 2000,
    }));
    const { getAccountEffectiveLimits } = await import("./hosts");
    await expect(
      getAccountEffectiveLimits({
        host_id: REMOTE_HOST_ID,
        account_id: "actor-1",
      }),
    ).resolves.toEqual({
      acp_max_queued_per_account: 12,
      acp_max_running_per_account: 3,
      acp_max_created_5h_per_account: 1_000_000_000,
      acp_max_created_7d_per_account: 1_000_000_000,
    });
    expect(hostConnectionGetAccountEffectiveLimitsMock).toHaveBeenCalledWith({
      host_id: REMOTE_HOST_ID,
      account_id: "actor-1",
    });
    expect(resolveMembershipForAccountMock).not.toHaveBeenCalled();
  });

  it("records a project backup here: routed to the project's bay", async () => {
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-7",
      epoch: 2,
    }));
    const { recordProjectBackup } = await import("./hosts");
    const time = new Date("2026-04-19T20:00:00Z");
    await expect(
      recordProjectBackup({
        host_id: REMOTE_HOST_ID,
        project_id: REMOTE_PROJECT_ID,
        time,
      }),
    ).resolves.toBeUndefined();
    expect(resolveProjectBayMock).not.toHaveBeenCalled();
    expect(recordProjectBackupLocalInternalMock).toHaveBeenCalledWith({
      host_id: REMOTE_HOST_ID,
      project_id: REMOTE_PROJECT_ID,
      time,
      generation: undefined,
    });
  });
});

describe("hosts.issueProjectHostAuthToken", () => {
  const HOST_UUID = "00000000-0000-4000-8000-000000000201";
  const ACCOUNT_UUID = "00000000-0000-4000-8000-000000000202";
  const PROJECT_UUID = "00000000-0000-4000-8000-000000000203";
  const SHARE_UUID = "00000000-0000-4000-8000-000000000204";

  beforeEach(() => {
    queryMock = jest.fn();
    isAdminMock = jest.fn(async () => false);
    isBannedMock = jest.fn(async () => false);
    ensureAccountSecurityStateReadyMock = jest.fn(async () => undefined);
    isAccountBannedCachedMock = jest.fn(() => false);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    syncProjectUsersOnHostMock = jest.fn(async () => undefined);
    issueProjectHostAuthTokenJwtMock = jest.fn(() => ({
      token: "issued-token",
      expires_at: 424242,
    }));
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(
      async () => undefined,
    );
    assertProjectHostAgentTokenAccessMock = jest.fn(async () => undefined);
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => false);
    publicDirectorySharesAuthorizeReadMock = jest.fn(async () => ({
      project_id: PROJECT_UUID,
      share_id: SHARE_UUID,
      read_policy: { path: "share" },
    }));
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    projectHostAuthTokenIssueMock = jest.fn(async () => ({
      host_id: HOST_UUID,
      token: "remote-issued-token",
      expires_at: 777777,
    }));
    getCurrentAuthSessionForSessionHashMock = jest.fn();
    projectReferenceGetMock = jest.fn(async () => ({
      project_id: PROJECT_UUID,
      title: "Remote project",
      host_id: HOST_UUID,
      owning_bay_id: "bay-7",
      users: { [ACCOUNT_UUID]: { group: "owner" } },
      runtime_lifecycle_revision: 12,
    }));
    updateProjectUsersMock = jest.fn(async () => undefined);
    routedHostControlClientMock = jest.fn(async () => ({
      updateProjectUsers: (...args: any[]) => updateProjectUsersMock(...args),
    }));
  });

  it("syncs host ACLs before issuing a browser token for a locally owned project", async () => {
    const { issueProjectHostAuthToken } = await import("./hosts");
    await expect(
      issueProjectHostAuthToken({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
        project_id: PROJECT_UUID,
      }),
    ).resolves.toEqual({
      host_id: HOST_UUID,
      token: "issued-token",
      expires_at: 424242,
    });
    expect(resolveProjectBayMock).toHaveBeenCalledWith(PROJECT_UUID);
    expect(syncProjectUsersOnHostMock).toHaveBeenCalledWith({
      project_id: PROJECT_UUID,
      expected_host_id: HOST_UUID,
    });
    expect(issueProjectHostAuthTokenJwtMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
        auth_actor: "account",
      }),
    );
  });

  it("marks host-issued project agent credentials as agent, never human scheduling authority", async () => {
    const { issueProjectHostAgentAuthToken } = await import("./hosts");
    await issueProjectHostAgentAuthToken({
      account_id: ACCOUNT_UUID,
      host_id: HOST_UUID,
      project_id: PROJECT_UUID,
    });
    expect(assertProjectHostAgentTokenAccessMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      host_id: HOST_UUID,
      project_id: PROJECT_UUID,
    });
    expect(issueProjectHostAuthTokenJwtMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
        auth_actor: "agent",
        project_id: PROJECT_UUID,
      }),
    );
  });

  it("signs testing browser tokens with the authenticated session expiration", async () => {
    const expiresAtMs = Date.now() + 3_600_000;
    getCurrentAuthSessionForSessionHashMock = jest.fn(async () => ({
      account_id: ACCOUNT_UUID,
      expire: new Date(expiresAtMs),
      metadata: { testing_account: true },
    }));
    const { issueProjectHostAuthToken } = await import("./hosts");

    await issueProjectHostAuthToken({
      account_id: ACCOUNT_UUID,
      session_hash: "authenticated-testing-session",
      host_id: HOST_UUID,
      project_id: PROJECT_UUID,
    });

    expect(getCurrentAuthSessionForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      session_hash: "authenticated-testing-session",
    });
    expect(issueProjectHostAuthTokenJwtMock).toHaveBeenCalledWith(
      expect.objectContaining({
        browser_session_exp_s: Math.floor(expiresAtMs / 1000),
      }),
    );
  });

  it("caps a content link by a testing session's expiration", async () => {
    const expiresAtMs = Date.now() + 3_600_000;
    getCurrentAuthSessionForSessionHashMock = jest.fn(async () => ({
      account_id: ACCOUNT_UUID,
      expire: new Date(expiresAtMs),
      metadata: { testing_account: true },
    }));
    issueProjectContentUrlLocalMock.mockClear();
    const { issueProjectContentUrl } = await import("./hosts");

    await issueProjectContentUrl({
      account_id: ACCOUNT_UUID,
      session_hash: "authenticated-testing-session",
      project_id: PROJECT_UUID,
      path: "/home/user/a.html",
    });

    expect(getCurrentAuthSessionForSessionHashMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      session_hash: "authenticated-testing-session",
    });
    expect(issueProjectContentUrlLocalMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      project_id: PROJECT_UUID,
      path: "/home/user/a.html",
      browser_session_exp_s: Math.floor(expiresAtMs / 1000),
    });
  });

  it("issues a browser token for a project with an available public share without syncing collaborator ACLs", async () => {
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(async () => {
      throw new Error("not authorized for project-host access token");
    });
    queryMock = jest.fn(async () => ({
      rowCount: 1,
      rows: [{ id: SHARE_UUID }],
    }));
    const { issueProjectHostAuthToken } = await import("./hosts");
    await expect(
      issueProjectHostAuthToken({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
        project_id: PROJECT_UUID,
      }),
    ).resolves.toEqual({
      host_id: HOST_UUID,
      token: "issued-token",
      expires_at: 424242,
    });
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("FROM public_project_paths"),
      [PROJECT_UUID, HOST_UUID],
    );
    expect(publicDirectorySharesAuthorizeReadMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      project_id: PROJECT_UUID,
      share_id: SHARE_UUID,
    });
    expect(syncProjectUsersOnHostMock).not.toHaveBeenCalled();
    expect(issueProjectHostAuthTokenJwtMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
      }),
    );
  });

  it("authorizes exact public directory shares before issuing browser tokens", async () => {
    assertAccountProjectHostTokenProjectAccessMock = jest.fn(async () => {
      throw new Error("not authorized for project-host access token");
    });
    queryMock = jest.fn(async () => ({
      rowCount: 1,
      rows: [{ "?column?": 1 }],
    }));
    const { issueProjectHostAuthToken } = await import("./hosts");
    await expect(
      issueProjectHostAuthToken({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
        project_id: PROJECT_UUID,
        public_directory_share_id: SHARE_UUID,
      }),
    ).resolves.toEqual({
      host_id: HOST_UUID,
      token: "issued-token",
      expires_at: 424242,
    });
    expect(publicDirectorySharesAuthorizeReadMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      project_id: PROJECT_UUID,
      share_id: SHARE_UUID,
    });
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("FROM projects"),
      [PROJECT_UUID, HOST_UUID],
    );
    expect(syncProjectUsersOnHostMock).not.toHaveBeenCalled();
    expect(issueProjectHostAuthTokenJwtMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
      }),
    );
  });

  it("routes project-host token issuance to the host bay for remote hosts", async () => {
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-7",
      epoch: 2,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-3",
      epoch: 5,
    }));

    const { issueProjectHostAuthToken } = await import("./hosts");
    await expect(
      issueProjectHostAuthToken({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
        project_id: PROJECT_UUID,
      }),
    ).resolves.toEqual({
      host_id: HOST_UUID,
      token: "remote-issued-token",
      expires_at: 777777,
    });
    expect(resolveHostBayMock).toHaveBeenCalledWith(HOST_UUID);
    expect(syncProjectUsersOnHostMock).not.toHaveBeenCalled();
    expect(issueProjectHostAuthTokenJwtMock).not.toHaveBeenCalled();
    expect(projectHostAuthTokenIssueMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      host_id: HOST_UUID,
      project_id: PROJECT_UUID,
      ttl_seconds: undefined,
    });
  });

  it("preserves public directory share authorization when routing token issuance to the host bay", async () => {
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-7",
      epoch: 2,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-3",
      epoch: 5,
    }));

    const { issueProjectHostAuthToken } = await import("./hosts");
    await expect(
      issueProjectHostAuthToken({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
        project_id: PROJECT_UUID,
        public_directory_share_id: SHARE_UUID,
      }),
    ).resolves.toEqual({
      host_id: HOST_UUID,
      token: "remote-issued-token",
      expires_at: 777777,
    });
    expect(projectHostAuthTokenIssueMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      host_id: HOST_UUID,
      project_id: PROJECT_UUID,
      public_directory_share_id: SHARE_UUID,
      ttl_seconds: undefined,
    });
  });

  it("issues locally when no project is supplied", async () => {
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => true);
    const { issueProjectHostAuthToken } = await import("./hosts");
    await expect(
      issueProjectHostAuthToken({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
      }),
    ).resolves.toEqual({
      host_id: HOST_UUID,
      token: "issued-token",
      expires_at: 424242,
    });
    expect(resolveProjectBayMock).not.toHaveBeenCalled();
    expect(issueProjectHostAuthTokenJwtMock).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
      }),
    );
  });

  it("syncs remote project users onto a locally owned host before issuing a browser token", async () => {
    resolveProjectBayMock = jest.fn(async () => ({
      bay_id: "bay-7",
      epoch: 2,
    }));
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));

    const { issueProjectHostAuthToken } = await import("./hosts");
    await expect(
      issueProjectHostAuthToken({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
        project_id: PROJECT_UUID,
      }),
    ).resolves.toEqual({
      host_id: HOST_UUID,
      token: "issued-token",
      expires_at: 424242,
    });
    expect(projectReferenceGetMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      project_id: PROJECT_UUID,
    });
    expect(syncProjectUsersOnHostMock).not.toHaveBeenCalled();
    expect(updateProjectUsersMock).toHaveBeenCalledWith({
      project_id: PROJECT_UUID,
      users: { [ACCOUNT_UUID]: { group: "owner" } },
      runtime_lifecycle_revision: 12,
    });
  });

  it("routes host-only project-host token issuance to the host bay for remote hosts", async () => {
    hasAccountProjectHostTokenHostAccessMock = jest.fn(async () => true);
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-4",
      epoch: 3,
    }));
    const { issueProjectHostAuthToken } = await import("./hosts");
    await expect(
      issueProjectHostAuthToken({
        account_id: ACCOUNT_UUID,
        host_id: HOST_UUID,
      }),
    ).resolves.toEqual({
      host_id: HOST_UUID,
      token: "remote-issued-token",
      expires_at: 777777,
    });
    expect(resolveHostBayMock).toHaveBeenCalledWith(HOST_UUID);
    expect(issueProjectHostAuthTokenJwtMock).not.toHaveBeenCalled();
    expect(projectHostAuthTokenIssueMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_UUID,
      host_id: HOST_UUID,
      project_id: undefined,
      ttl_seconds: undefined,
    });
  });
});

describe("hosts.listHosts bootstrap normalization", () => {
  beforeEach(() => {
    delete process.env.COCALC_CLUSTER_BAY_IDS;
    delete process.env.COCALC_BAY_ID;
    isAdminMock = jest.fn(async () => true);
    moveProjectToHostMock = jest.fn();
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {},
    }));
    loadProjectHostMetricsHistoryMock = jest.fn(async () => new Map());
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    hostConnectionListMock = jest.fn(async () => []);
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "CREATE TABLE IF NOT EXISTS project_host_runtime_deployments",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "CREATE INDEX IF NOT EXISTS project_host_runtime_deployments_host_idx",
        )
      ) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              deleted: null,
              last_seen: new Date("2026-04-01T21:03:00Z"),
              metadata: {
                owner: ACCOUNT_ID,
                runtime_uid_mode: { mode: "separate", reason: "configured" },
                oci_runtime: {
                  mode: "separate",
                  preflight: { status: "verified" },
                },
                observed_components: [
                  {
                    component: "conat-router",
                    artifact: "project-host",
                    upgrade_policy: "restart_now",
                    enabled: true,
                    managed: true,
                    desired_version: "build-ph-v2",
                    runtime_state: "running",
                    version_state: "aligned",
                    running_versions: ["build-ph-v2"],
                    running_pids: [3210],
                  },
                ],
                bootstrap: {
                  status: "error",
                  updated_at: "2026-04-01T20:50:00Z",
                  message: "bootstrap failed (exit 1) at line 206",
                },
                bootstrap_lifecycle: {
                  summary_status: "in_sync",
                  summary_message: "Host software is in sync",
                  last_reconcile_finished_at: "2026-04-01T21:02:00Z",
                  drift_count: 0,
                  items: [],
                },
              },
            },
          ],
        };
      }
      if (sql.includes("FROM project_host_runtime_deployments")) {
        return {
          rows: [
            {
              host_id: HOST_ID,
              target_type: "artifact",
              target: "project-host",
            },
            {
              host_id: HOST_ID,
              target_type: "component",
              target: "conat-router",
            },
            {
              host_id: HOST_ID,
              target_type: "component",
              target: "project-host",
            },
          ],
        };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("prefers newer lifecycle success over stale bootstrap failure", async () => {
    const { listHosts } = await import("./hosts");
    const hosts = await listHosts({
      account_id: ACCOUNT_ID,
      admin_view: true,
      include_deleted: true,
    });
    expect(hosts).toHaveLength(1);
    expect(hosts[0].bootstrap?.status).toBe("done");
    expect(hosts[0].bootstrap?.message).toBe("Host software is in sync");
    expect(hosts[0].observed_components).toEqual([
      expect.objectContaining({
        component: "conat-router",
        runtime_state: "running",
        version_state: "aligned",
        running_versions: ["build-ph-v2"],
      }),
    ]);
    expect(hosts[0].runtime_exception_summary).toEqual({
      host_override_count: 3,
      host_override_targets: ["conat-router", "project-host"],
      host_overrides: [
        { target_type: "artifact", target: "project-host" },
        { target_type: "component", target: "conat-router" },
        { target_type: "component", target: "project-host" },
      ],
    });
  });

  it("reports the runtime uid mode and OCI runtime to the admin view only", async () => {
    const { listHosts } = await import("./hosts");
    const [admin] = await listHosts({
      account_id: ACCOUNT_ID,
      admin_view: true,
    });
    expect(admin.runtime_uid_mode).toEqual({
      mode: "separate",
      reason: "configured",
    });
    expect(admin.oci_runtime).toEqual({
      mode: "separate",
      preflight: { status: "verified" },
    });
    // the owner, without the admin view
    isAdminMock = jest.fn(async () => false);
    const [owner] = await listHosts({ account_id: ACCOUNT_ID, catalog: true });
    expect(owner.id).toBe(HOST_ID);
    expect(owner).not.toHaveProperty("runtime_uid_mode");
    expect(owner).not.toHaveProperty("oci_runtime");
    expect(JSON.stringify(owner)).not.toMatch(/oci_runtime|preflight/);
  });

  it("uses a lightweight admin-only listing for route health", async () => {
    const { listHostsLocal } = await import("./hosts");
    const hosts = await listHostsLocal({
      account_id: ACCOUNT_ID,
      admin_view: true,
      route_health: true,
    });

    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toEqual(
      expect.objectContaining({
        id: HOST_ID,
        status: "running",
        access_role: "admin",
        can_place: false,
        can_start: false,
      }),
    );
    expect(hosts[0].backup_status).toBeUndefined();
    expect(hosts[0].metrics_history).toBeUndefined();
    expect(loadProjectHostMetricsHistoryMock).not.toHaveBeenCalled();
    expect(resolveMembershipForAccountMock).not.toHaveBeenCalled();
  });

  it("rejects route health listing outside admin view", async () => {
    const { listHostsLocal } = await import("./hosts");
    await expect(
      listHostsLocal({
        account_id: ACCOUNT_ID,
        route_health: true,
      }),
    ).rejects.toThrow("route health host listing requires admin view");
  });

  it("includes visible hosts from remote bays", async () => {
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1";
    process.env.COCALC_BAY_ID = "bay-0";
    hostConnectionListMock = jest.fn(async () => [
      {
        id: "remote-host",
        name: "remote-host",
        owner: "other-owner",
        region: "us-west3",
        size: "t2d-standard-2",
        gpu: false,
        status: "running",
        scope: "collab",
        can_place: true,
        can_start: false,
        pricing_model: "spot",
      },
    ]);

    const { listHosts } = await import("./hosts");
    const hosts = await listHosts({
      account_id: ACCOUNT_ID,
      admin_view: true,
      include_deleted: true,
    });
    expect(hosts.map((host) => host.id)).toEqual([HOST_ID, "remote-host"]);
    expect(hostConnectionListMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      admin_view: true,
      include_deleted: true,
    });
  });

  it("the strict all-bays listing fails the whole call when a bay doesn't answer", async () => {
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1,bay-2";
    process.env.COCALC_BAY_ID = "bay-0";
    hostConnectionListMock = jest.fn(async () => {
      throw new Error("bay-2 timed out");
    });
    const { listHosts, listHostsFromAllBays } = await import("./hosts");
    // (the general listing still skips a bay that fails)
    expect(
      (await listHosts({ account_id: ACCOUNT_ID, admin_view: true })).map(
        (host) => host.id,
      ),
    ).toEqual([HOST_ID]);
    await expect(
      listHostsFromAllBays({ account_id: ACCOUNT_ID, admin_view: true }),
    ).rejects.toMatchObject({
      code: "host_inventory_incomplete",
      message: "the host inventory is incomplete: a bay didn't answer",
    });
    // and it never forwards trusted options
    hostConnectionListMock = jest.fn(async () => []);
    isAdminMock = jest.fn(async () => false);
    await expect(
      listHostsFromAllBays({
        account_id: ACCOUNT_ID,
        admin_view: true,
        trusted_admin_view: true,
      } as any),
    ).rejects.toThrow("not authorized");
    expect(hostConnectionListMock).not.toHaveBeenCalled();
  });

  it("allows trusted inter-bay admin_view without a local admin row", async () => {
    isAdminMock = jest.fn(async () => false);

    const { listHostsLocal } = await import("./hosts");
    const hosts = await listHostsLocal({
      account_id: ACCOUNT_ID,
      admin_view: true,
      include_deleted: true,
      trusted_admin_view: true,
    });

    expect(hosts).toHaveLength(1);
    expect(hosts[0].id).toBe(HOST_ID);
  });

  it("refuses a caller's admin view, whatever options it sends, before asking other bays", async () => {
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1";
    process.env.COCALC_BAY_ID = "bay-0";
    isAdminMock = jest.fn(async () => false);
    hostConnectionListMock = jest.fn(async () => []);
    const { listHosts } = await import("./hosts");
    for (const extra of [{}, { trusted_admin_view: true }]) {
      await expect(
        listHosts({
          account_id: ACCOUNT_ID,
          admin_view: true,
          ...extra,
        } as any),
      ).rejects.toThrow("not authorized");
    }
    expect(hostConnectionListMock).not.toHaveBeenCalled();
  });

  it("keeps trusted options for server code, but never forwards them", async () => {
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1";
    process.env.COCALC_BAY_ID = "bay-0";
    isAdminMock = jest.fn(async () => false);
    hostConnectionListMock = jest.fn(async () => []);
    const { listHostsInternal } = await import("./hosts");
    const hosts = await listHostsInternal({
      account_id: ACCOUNT_ID,
      admin_view: true,
      trusted_admin_view: true,
    });
    expect(hosts.map((host) => host.id)).toEqual([HOST_ID]);
    expect(hostConnectionListMock).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      admin_view: true,
    });
  });

  it("keeps machine and pricing fields for cross-owner admin host lists", async () => {
    getClusterAccountsByIdsDirectMock = jest.fn(async () => [
      {
        account_id: "other-owner",
        display_name: "Dedicated Host Owner",
        email_address: "owner@example.com",
        home_bay_id: "bay-2",
      },
    ]);
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "CREATE TABLE IF NOT EXISTS project_host_runtime_deployments",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "CREATE INDEX IF NOT EXISTS project_host_runtime_deployments_host_idx",
        )
      ) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "other-owner-host",
              region: "us-central1",
              status: "running",
              deleted: null,
              metadata: {
                owner: "other-owner",
                pricing_model: "spot",
                desired_pricing_model: "spot",
                effective_pricing_model: "on_demand",
                machine: {
                  cloud: "gcp",
                  machine_type: "n2-standard-4",
                  disk_type: "pd-balanced",
                  disk_gb: 128,
                  metadata: {
                    cpu: 4,
                    ram_gb: 16,
                  },
                },
              },
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_host_runtime_deployments") ||
        sql.includes("COUNT(*) AS total")
      ) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { listHosts } = await import("./hosts");
    const hosts = await listHosts({
      account_id: ACCOUNT_ID,
      admin_view: true,
      include_deleted: true,
    });

    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toEqual(
      expect.objectContaining({
        id: HOST_ID,
        access_role: "admin",
        billing_owner_account_id: "other-owner",
        owner_display_name: "Dedicated Host Owner",
        owner_email_address: "owner@example.com",
        owner_home_bay_id: "bay-2",
        pricing_model: "spot",
        desired_pricing_model: "spot",
        effective_pricing_model: "on_demand",
        machine: expect.objectContaining({
          cloud: "gcp",
          machine_type: "n2-standard-4",
          disk_type: "pd-balanced",
          disk_gb: 128,
          metadata: expect.objectContaining({
            cpu: 4,
            ram_gb: 16,
          }),
        }),
      }),
    );
    expect(getClusterAccountsByIdsDirectMock).toHaveBeenCalledWith([
      "other-owner",
    ]);
  });

  it("does not resolve private owner identity outside admin view", async () => {
    const { listHostsLocal } = await import("./hosts");
    const hosts = await listHostsLocal({
      account_id: ACCOUNT_ID,
      include_deleted: true,
      show_all: true,
    });

    expect(hosts).toHaveLength(1);
    expect(hosts[0].owner_display_name).toBeUndefined();
    expect(hosts[0].owner_email_address).toBeUndefined();
    expect(hosts[0].owner_home_bay_id).toBeUndefined();
    expect(getClusterAccountsByIdsDirectMock).not.toHaveBeenCalled();
  });

  it("prefers deleted duplicate host rows over stale live rows", async () => {
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1";
    process.env.COCALC_BAY_ID = "bay-0";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "stale-local-host",
              status: "running",
              deleted: null,
              updated: new Date("2026-04-01T21:00:00Z"),
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      if (sql.includes("FROM project_host_runtime_deployments")) {
        return { rows: [] };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    hostConnectionListMock = jest.fn(async () => [
      {
        id: HOST_ID,
        name: "deleted-owner-host",
        owner: ACCOUNT_ID,
        bay_id: "bay-0",
        region: "",
        size: "",
        gpu: false,
        status: "deprovisioned",
        scope: "owned",
        can_place: false,
        can_start: true,
        pricing_model: "on_demand",
        updated: "2026-04-01T20:00:00.000Z",
        deleted: "2026-04-01T20:00:00.000Z",
      },
    ]);

    const { listHosts } = await import("./hosts");
    const hosts = await listHosts({
      account_id: ACCOUNT_ID,
      admin_view: true,
      include_deleted: true,
    });
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toEqual(
      expect.objectContaining({
        id: HOST_ID,
        name: "deleted-owner-host",
        status: "deprovisioned",
        deleted: "2026-04-01T20:00:00.000Z",
      }),
    );
  });

  it("keeps a local deprovisioned host row over a newer remote live duplicate", async () => {
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1";
    process.env.COCALC_BAY_ID = "bay-0";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "local-owner-host",
              status: "deprovisioned",
              deleted: null,
              updated: new Date("2026-04-01T20:00:00Z"),
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      if (sql.includes("FROM project_host_runtime_deployments")) {
        return { rows: [] };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    hostConnectionListMock = jest.fn(async () => [
      {
        id: HOST_ID,
        name: "stale-remote-host",
        owner: ACCOUNT_ID,
        bay_id: "bay-0",
        region: "",
        size: "",
        gpu: false,
        status: "running",
        scope: "owned",
        can_place: false,
        can_start: true,
        pricing_model: "on_demand",
        updated: "2026-04-01T21:00:00.000Z",
      },
    ]);

    const { listHosts } = await import("./hosts");
    const hosts = await listHosts({
      account_id: ACCOUNT_ID,
      admin_view: true,
      include_deleted: true,
    });
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toEqual(
      expect.objectContaining({
        id: HOST_ID,
        name: "local-owner-host",
        status: "deprovisioned",
        updated: "2026-04-01T20:00:00.000Z",
      }),
    );
  });

  it("prefers the newest non-deleted duplicate host row", async () => {
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1";
    process.env.COCALC_BAY_ID = "bay-0";
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "older-local-host",
              status: "running",
              deleted: null,
              updated: new Date("2026-04-01T20:00:00Z"),
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      if (sql.includes("FROM project_host_runtime_deployments")) {
        return { rows: [] };
      }
      if (sql.includes("COUNT(*) AS total")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    hostConnectionListMock = jest.fn(async () => [
      {
        id: HOST_ID,
        name: "newer-remote-host",
        owner: ACCOUNT_ID,
        bay_id: "bay-0",
        region: "",
        size: "",
        gpu: false,
        status: "error",
        scope: "owned",
        can_place: false,
        can_start: true,
        pricing_model: "on_demand",
        updated: "2026-04-01T21:00:00.000Z",
      },
    ]);

    const { listHosts } = await import("./hosts");
    const hosts = await listHosts({
      account_id: ACCOUNT_ID,
      admin_view: true,
      include_deleted: true,
    });
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toEqual(
      expect.objectContaining({
        id: HOST_ID,
        name: "newer-remote-host",
        status: "error",
        updated: "2026-04-01T21:00:00.000Z",
      }),
    );
  });

  it("includes delegated hosts in the local prefilter", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "CREATE TABLE IF NOT EXISTS project_host_runtime_deployments",
        )
      ) {
        return { rows: [] };
      }
      if (
        sql.includes(
          "CREATE INDEX IF NOT EXISTS project_host_runtime_deployments_host_idx",
        )
      ) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              status: "running",
              deleted: null,
              metadata: {},
              delegated_access_role: "manager",
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_host_runtime_deployments") ||
        sql.includes("COUNT(*) AS total")
      ) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { listHosts } = await import("./hosts");
    const hosts = await listHosts({
      account_id: ACCOUNT_ID,
      catalog: true,
    });
    expect(hosts).toHaveLength(1);
    expect(hosts[0].scope).toBe("collab");
  });

  it("does not include tier pool hosts in the non-admin management list prefilter", async () => {
    isAdminMock = jest.fn(async () => false);
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "CREATE TABLE IF NOT EXISTS project_host_runtime_deployments",
        ) ||
        sql.includes(
          "CREATE INDEX IF NOT EXISTS project_host_runtime_deployments_host_idx",
        )
      ) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return { rows: [] };
      }
      if (
        sql.includes("FROM project_host_runtime_deployments") ||
        sql.includes("COUNT(*) AS total")
      ) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { listHosts } = await import("./hosts");
    await listHosts({
      account_id: ACCOUNT_ID,
      show_all: true,
    });

    const hostListSql = queryMock.mock.calls.find(([sql]) =>
      `${sql}`.includes("SELECT * FROM project_hosts"),
    )?.[0];
    expect(hostListSql).toContain("metadata->>'owner' = $1::text");
    expect(hostListSql).not.toContain("OR tier IS NOT NULL");
  });

  it("includes but redacts tier pool hosts in catalog host lists", async () => {
    isAdminMock = jest.fn(async () => false);
    resolveMembershipForAccountMock = jest.fn(async () => ({
      entitlements: {
        features: {
          project_host_tier: 0,
        },
      },
    }));
    queryMock = jest.fn(async (sql: string) => {
      if (
        sql.includes(
          "CREATE TABLE IF NOT EXISTS project_host_runtime_deployments",
        ) ||
        sql.includes(
          "CREATE INDEX IF NOT EXISTS project_host_runtime_deployments_host_idx",
        )
      ) {
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM project_hosts")) {
        return {
          rows: [
            {
              id: HOST_ID,
              name: "tier-pool-host",
              region: "us-west1",
              status: "running",
              last_seen: new Date(),
              tier: 0,
              deleted: null,
              public_url: "https://host.example.com",
              internal_url: "http://10.0.0.1",
              ssh_server: "203.0.113.10:2222",
              capacity: {
                projects: 12,
              },
              metadata: {
                owner: "other-owner",
                size: "t2d-standard-2",
                host_cpu_count: 2,
                host_ram_gb: 8,
                gpu: false,
                pricing_model: "spot",
                interruption_restore_policy: "immediate",
                runtime_health: {
                  status: "ready",
                  ready: true,
                },
                runtime: {
                  instance_id: "provider-instance-secret",
                  public_ip: "203.0.113.10",
                  observed_at: "2026-04-01T20:00:00Z",
                },
                machine: {
                  cloud: "gcp",
                  machine_type: "t2d-standard-2",
                  disk_gb: 256,
                  disk_type: "balanced",
                  metadata: {
                    shared_disk_id: "shared-disk-secret",
                  },
                },
                metrics: {
                  current: {
                    running_project_count: 3,
                    assigned_project_count: 12,
                    memory_total_bytes: 8 * 1024 ** 3,
                    disk_device_total_bytes: 256 * 1024 ** 3,
                  },
                },
              },
            },
          ],
        };
      }
      if (
        sql.includes("FROM project_host_runtime_deployments") ||
        sql.includes("COUNT(*) AS total")
      ) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });

    const { listHosts } = await import("./hosts");
    const hosts = await listHosts({
      account_id: ACCOUNT_ID,
      catalog: true,
    });

    const hostListSql = queryMock.mock.calls.find(([sql]) =>
      `${sql}`.includes("SELECT * FROM project_hosts"),
    )?.[0];
    expect(hostListSql).toContain("OR tier IS NOT NULL");
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toEqual(
      expect.objectContaining({
        id: HOST_ID,
        name: "tier-pool-host",
        owner: "",
        scope: "pool",
        access_role: "pool",
        can_place: true,
        tier: 0,
        region: "us-west1",
        size: "t2d-standard-2",
        host_cpu_count: 2,
        host_ram_gb: 8,
        pricing_model: "spot",
        interruption_restore_policy: "immediate",
        projects: 12,
      }),
    );
    expect(hosts[0].provider_instance_id).toBeUndefined();
    expect(hosts[0].public_ip).toBeUndefined();
    expect(hosts[0].public_url).toBeUndefined();
    expect(hosts[0].internal_url).toBeUndefined();
    expect(hosts[0].ssh_server).toBeUndefined();
    expect(hosts[0].billing_owner_account_id).toBeUndefined();
    expect(hosts[0].runtime_exception_summary).toBeUndefined();
    expect(hosts[0].machine).toEqual(
      expect.objectContaining({
        cloud: "gcp",
        machine_type: "t2d-standard-2",
        disk_gb: 256,
        disk_type: "balanced",
      }),
    );
    expect(hosts[0].machine?.metadata).toBeUndefined();
    expect(hosts[0].metrics?.current?.running_project_count).toBe(3);
    expect(hosts[0].metrics?.current?.assigned_project_count).toBe(12);
  });

  it.each([
    [undefined, true],
    ["ok", true],
    ["draining", false],
    ["stopped_billing_blocked", false],
  ])(
    "reports a pool host with billing enforcement %s as placeable=%s",
    async (state, placeable) => {
      isAdminMock = jest.fn(async () => false);
      resolveMembershipForAccountMock = jest.fn(async () => ({
        entitlements: { features: { project_host_tier: 0 } },
      }));
      queryMock = jest.fn(async (sql: string) => {
        if (sql.includes("SELECT * FROM project_hosts")) {
          return {
            rows: [
              {
                id: HOST_ID,
                name: "tier-pool-host",
                region: "us-west1",
                status: "running",
                last_seen: new Date(),
                tier: 0,
                deleted: null,
                metadata: {
                  owner: "other-owner",
                  runtime_health: { status: "ready", ready: true },
                  machine: { cloud: "gcp", machine_type: "t2d-standard-2" },
                  ...(state ? { billing: { enforcement: { state } } } : {}),
                },
              },
            ],
          };
        }
        return { rows: [] };
      });

      const { listHosts } = await import("./hosts");
      const hosts = await listHosts({ account_id: ACCOUNT_ID, catalog: true });
      expect(hosts).toHaveLength(1);
      // The pool view is redacted: other bays see only can_place.
      expect(hosts[0].billing_enforcement).toBeUndefined();
      expect(hosts[0].can_place).toBe(placeable);
      if (!placeable) {
        expect(hosts[0].reason_unavailable).toBe(
          `Host billing enforcement is ${state}`,
        );
      }
    },
  );
});

describe("hosts.refreshHostCloudState", () => {
  beforeEach(() => {
    isAdminMock = jest.fn(async () => true);
    resolveHostBayMock = jest.fn(async () => ({
      bay_id: "bay-0",
      epoch: 1,
    }));
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT id, status, deleted, metadata")) {
        return {
          rows: [
            {
              id: params?.[0],
              status: "running",
              deleted: null,
              metadata: {
                machine: {
                  cloud: "gcp",
                },
                runtime: {
                  provider_status: "running",
                  observed_at: "2026-01-01T00:00:00Z",
                  public_ip: "203.0.113.10",
                  metadata: {
                    reconcile: {
                      missing_count: 0,
                    },
                  },
                },
              },
              public_url: "https://host.example.com",
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("forces an immediate provider reconcile for a cloud host", async () => {
    const { refreshHostCloudState } = await import("./hosts");
    await expect(
      refreshHostCloudState({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
      }),
    ).resolves.toMatchObject({
      host_id: HOST_ID,
      provider: "gcp",
      scope: "provider",
      ran: true,
      passes: 1,
      next_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      runtime_provider_status: "running",
      runtime_missing_count: 0,
      runtime_observed_at: "2026-01-01T00:00:00Z",
      public_ip: "203.0.113.10",
    });
    expect(bumpReconcileMock).toHaveBeenCalledWith("gcp", 0);
    expect(runReconcileOnceMock).toHaveBeenCalledWith("gcp");
  });

  it("can intentionally run two passes to confirm a missing cloud VM", async () => {
    const { refreshHostCloudState } = await import("./hosts");
    await expect(
      refreshHostCloudState({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
        confirm_missing: true,
      }),
    ).resolves.toMatchObject({
      host_id: HOST_ID,
      provider: "gcp",
      ran: true,
      passes: 2,
      status: "running",
    });
    expect(bumpReconcileMock).toHaveBeenCalledTimes(2);
    expect(runReconcileOnceMock).toHaveBeenCalledTimes(2);
  });

  it("rejects non-cloud hosts", async () => {
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT id, status, deleted, metadata")) {
        return {
          rows: [
            {
              id: params?.[0],
              deleted: null,
              metadata: {
                machine: {
                  cloud: "self-host",
                },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const { refreshHostCloudState } = await import("./hosts");
    await expect(
      refreshHostCloudState({
        account_id: ACCOUNT_ID,
        id: HOST_ID,
      }),
    ).rejects.toThrow("cloud refresh is only supported for cloud hosts");
    expect(bumpReconcileMock).not.toHaveBeenCalled();
    expect(runReconcileOnceMock).not.toHaveBeenCalled();
  });
});

describe("hosts.listHostCloudOrphans", () => {
  beforeEach(() => {
    isAdminMock = jest.fn(async () => true);
    listCloudOrphanInstancesMock = jest.fn(async () => ({
      orphans: [
        {
          provider: "gcp",
          category: "deleted-host",
          instance_id: "vm-deleted",
          matched_host_id: HOST_ID,
        },
      ],
      regions_without_answer: [],
    }));
  });

  it("lists cloud provider instances without an active host row", async () => {
    const { listHostCloudOrphans } = await import("./hosts");
    await expect(
      listHostCloudOrphans({
        account_id: ACCOUNT_ID,
        provider: "gcp",
      }),
    ).resolves.toMatchObject({
      provider: "gcp",
      count: 1,
      instances: [
        {
          category: "deleted-host",
          instance_id: "vm-deleted",
          matched_host_id: HOST_ID,
        },
      ],
    });
    expect(listCloudOrphanInstancesMock).toHaveBeenCalledWith("gcp");
  });

  it("names the regions that gave no answer", async () => {
    listCloudOrphanInstancesMock = jest.fn(async () => ({
      orphans: [],
      regions_without_answer: ["eu-west1"],
    }));
    const { listHostCloudOrphans } = await import("./hosts");
    await expect(
      listHostCloudOrphans({ account_id: ACCOUNT_ID, provider: "nebius" }),
    ).resolves.toMatchObject({
      count: 0,
      regions_without_answer: ["eu-west1"],
    });
  });

  it("rejects non-admin users", async () => {
    isAdminMock = jest.fn(async () => false);
    const { listHostCloudOrphans } = await import("./hosts");
    await expect(
      listHostCloudOrphans({
        account_id: ACCOUNT_ID,
        provider: "gcp",
      }),
    ).rejects.toThrow("not authorized");
    expect(listCloudOrphanInstancesMock).not.toHaveBeenCalled();
  });

  it("rejects non-cloud providers", async () => {
    const { listHostCloudOrphans } = await import("./hosts");
    await expect(
      listHostCloudOrphans({
        account_id: ACCOUNT_ID,
        provider: "self-host",
      }),
    ).rejects.toThrow("cloud orphan inspection is only supported");
    expect(listCloudOrphanInstancesMock).not.toHaveBeenCalled();
  });
});

describe("hosts.deleteHost and the deletion that runs later", () => {
  const OWNER = "owner-account";
  const ADMIN = "admin-account";
  const MANAGER = "manager-account";
  const STRANGER = "stranger-account";
  const KNOWN_HOSTS = process.env.COCALC_SSH_KNOWN_HOSTS_FILE;

  // Every write, so that a refusal can be shown to change nothing.
  let writes: string[];
  let admins: Set<string>;
  let host: any;

  beforeEach(() => {
    process.env.COCALC_BAY_ID = "bay-0";
    process.env.COCALC_CLUSTER_BAY_IDS = "bay-0,bay-1,bay-2";
    // No test may touch the known_hosts file of the account that runs it.
    process.env.COCALC_SSH_KNOWN_HOSTS_FILE = `${os.tmpdir()}/no-such-known-hosts`;
    writes = [];
    admins = new Set([ADMIN]);
    host = {
      id: HOST_ID,
      name: "host-name",
      status: "running",
      metadata: {
        owner: OWNER,
        machine: { cloud: "gcp", machine_type: "e2-standard-4" },
        runtime: { instance_id: "instance-1" },
      },
    };
    isAdminMock = jest.fn(async (account_id: string) => admins.has(account_id));
    resolveHostBayMock = jest.fn(async () => ({ bay_id: "bay-0", epoch: 1 }));
    eraseActiveExamRunBeforeHostStopLocalMock = jest.fn(async () => undefined);
    closeDedicatedHostPurchaseSessionForAccountMock = jest.fn(async () => true);
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return { rows: [host] };
      }
      if (sql.includes("SELECT id, metadata")) {
        return { rows: [{ id: HOST_ID, metadata: host.metadata }] };
      }
      if (sql.includes("FROM project_host_access")) {
        return { rows: params[1] === MANAGER ? [{ role: "manager" }] : [] };
      }
      if (/^\s*(INSERT|UPDATE|DELETE)\b/.test(sql)) {
        writes.push(sql);
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  afterEach(() => {
    if (KNOWN_HOSTS == null) {
      delete process.env.COCALC_SSH_KNOWN_HOSTS_FILE;
    } else {
      process.env.COCALC_SSH_KNOWN_HOSTS_FILE = KNOWN_HOSTS;
    }
  });

  // Orders the deletion; returns what the worker gets from the stored order.
  async function order(account_id: string) {
    const { deleteHost, HOST_DANGEROUS_INTERNAL_AUTH } =
      await import("./hosts");
    const { kind } = await deleteHost({
      account_id,
      id: HOST_ID,
      internalAuth: HOST_DANGEROUS_INTERNAL_AUTH,
    });
    const { created_by, scope_id } = createLroMock.mock.calls[0][0];
    return { kind, account_id: created_by, id: scope_id };
  }

  async function run(opts: {
    account_id: string;
    id: string;
    kind?: string;
    ignore_deletion_protection?: boolean;
  }) {
    const { deleteHostInternal } = await import("./hosts");
    await deleteHostInternal({
      account_id: opts.account_id,
      id: opts.id,
      keep_record: opts.kind === "host-deprovision",
      ignore_deletion_protection: opts.ignore_deletion_protection,
    });
  }

  // What the cloud worker leaves when the VM is gone.
  function vmIsGone() {
    host.status = "deprovisioned";
    host.metadata = { ...host.metadata };
    delete host.metadata.runtime;
  }

  const wrote = (text: string) => writes.some((sql) => sql.includes(text));

  it.each([
    ["the owner", OWNER],
    ["an administrator who is not the owner", ADMIN],
  ])("deprovisions a host for %s", async (_who, account_id) => {
    const op = await order(account_id);
    expect(op).toEqual({ kind: "host-deprovision", account_id, id: HOST_ID });
    expect(writes).toEqual([]);
    await run(op);
    expect(wrote("INSERT INTO cloud_vm_work")).toBe(true);
    expect(wrote("SET status=$2")).toBe(true);
  });

  it.each([
    ["the owner", OWNER],
    ["an administrator who is not the owner", ADMIN],
  ])(
    "deletes a deprovisioned host for %s and closes the owner's billing",
    async (_who, account_id) => {
      host.status = "deprovisioned";
      const op = await order(account_id);
      expect(op.kind).toBe("host-delete");
      await run(op);
      expect(wrote("SET deleted=NOW()")).toBe(true);
      expect(
        closeDedicatedHostPurchaseSessionForAccountMock.mock.calls,
      ).toEqual([[{ account_id: OWNER, host_id: HOST_ID }]]);
    },
  );

  // Billing maintenance stores its own order as the owner, without deleteHost
  // (see queueBillingDeprovisionLro).
  it("still removes an unpaid host, also one with deletion protection", async () => {
    host.status = "off";
    host.deletion_protection = true;
    await run({
      account_id: OWNER,
      id: HOST_ID,
      kind: "host-deprovision",
      ignore_deletion_protection: true,
    });
    expect(wrote("INSERT INTO cloud_vm_work")).toBe(true);
  });

  it.each(["running", "deprovisioned"])(
    "refuses a host protected after the order, untouched (%s host)",
    async (status) => {
      host.status = status;
      const op = await order(OWNER);
      host.deletion_protection = true;
      await expect(run(op)).rejects.toMatchObject({
        code: "host_deletion_protection_enabled",
      });
      expect(writes).toEqual([]);
      expect(
        closeDedicatedHostPurchaseSessionForAccountMock,
      ).not.toHaveBeenCalled();
    },
  );

  it("isn't stopped by a protection that comes after the removal began", async () => {
    const op = await order(OWNER);
    host.status = "deprovisioning";
    host.deletion_protection = true;
    await run(op);
    expect(wrote("INSERT INTO cloud_vm_work")).toBe(true);
    vmIsGone();
    writes = [];
    await run(op);
    expect(writes).toEqual([]);
  });

  it("keeps the record when a deprovision is run again after its end", async () => {
    const op = await order(OWNER);
    await run(op);
    vmIsGone();
    writes = [];
    await run(op);
    expect(writes).toEqual([]);
  });

  it("keeps the record when the billing and a person order the same", async () => {
    const op = await order(ADMIN);
    await run({ account_id: OWNER, id: HOST_ID, kind: "host-deprovision" });
    vmIsGone();
    writes = [];
    await run(op);
    expect(writes).toEqual([]);
  });

  it("deprovisions a host without a VM, keeps its record and closes the billing", async () => {
    host.status = "off";
    delete host.metadata.runtime;
    await run({ account_id: OWNER, id: HOST_ID, kind: "host-deprovision" });
    expect(wrote("SET deleted=NOW()")).toBe(false);
    expect(wrote("INSERT INTO cloud_vm_work")).toBe(false);
    const marked = queryMock.mock.calls.filter(
      ([sql, params]) =>
        sql.includes("SET status=$2") && params[1] === "deprovisioned",
    );
    expect(marked).toHaveLength(1);
    expect(closeDedicatedHostPurchaseSessionForAccountMock.mock.calls).toEqual([
      [{ account_id: OWNER, host_id: HOST_ID }],
    ]);
  });

  it("tries again when the billing of a host without a VM can't be closed", async () => {
    host.status = "off";
    delete host.metadata.runtime;
    closeDedicatedHostPurchaseSessionForAccountMock.mockRejectedValue(
      new Error("billing unavailable"),
    );
    await expect(
      run({ account_id: OWNER, id: HOST_ID, kind: "host-deprovision" }),
    ).rejects.toThrow("billing unavailable");
    expect(wrote("SET status=$2")).toBe(false);
  });

  it.each(["running", "deprovisioned"])(
    "refuses an administrator who lost the right after the order (%s host)",
    async (status) => {
      host.status = status;
      const op = await order(ADMIN);
      admins.clear();
      await expect(run(op)).rejects.toThrow("not authorized");
      expect(writes).toEqual([]);
      expect(
        closeDedicatedHostPurchaseSessionForAccountMock,
      ).not.toHaveBeenCalled();
    },
  );

  it("refuses a former owner after the host got another owner", async () => {
    const op = await order(OWNER);
    host.metadata = { ...host.metadata, owner: "new-owner-account" };
    await expect(run(op)).rejects.toThrow("not authorized");
    expect(writes).toEqual([]);
  });

  it.each([
    ["a stranger", STRANGER],
    ["a manager of the host", MANAGER],
  ])("refuses %s, for the order and for the run", async (_who, account_id) => {
    await expect(order(account_id)).rejects.toThrow("not authorized");
    expect(createLroMock).not.toHaveBeenCalled();
    await expect(run({ account_id, id: HOST_ID })).rejects.toThrow(
      "not authorized",
    );
    expect(writes).toEqual([]);
  });
});

describe("hosts.assertHostOpStillAllowed", () => {
  beforeEach(() => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [{ id: HOST_ID, metadata: { owner: "owner-account" } }],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    isAdminMock = jest.fn(
      async (account_id: string) => account_id === "admin-account",
    );
  });

  it.each([
    ["host-relocate", "admin-account", true],
    ["host-relocate", "owner-account", false],
    ["host-relocate", "former-admin-account", false],
    ["host-public-route", "admin-account", true],
    ["host-public-route", "owner-account", true],
    ["host-public-route", "former-admin-account", false],
  ] as const)("%s by %s: %s", async (kind, account_id, allowed) => {
    const { assertHostOpStillAllowed } = await import("./hosts");
    const asked = assertHostOpStillAllowed({ kind, account_id, id: HOST_ID });
    if (allowed) {
      await expect(asked).resolves.toBeUndefined();
    } else {
      await expect(asked).rejects.toThrow("not authorized");
    }
  });
});

describe("hosts.drainHostInternal", () => {
  beforeEach(() => {
    isAdminMock = jest.fn(async () => true);
    moveProjectToHostMock = jest.fn();
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT * FROM project_hosts WHERE id=$1")) {
        return {
          rows: [
            {
              id: params?.[0],
              metadata: { owner: ACCOUNT_ID },
            },
          ],
        };
      }
      if (
        sql.includes("SELECT project_id") &&
        sql.includes("WHERE host_id=$1")
      ) {
        return {
          rows: [
            { project_id: "proj-5" },
            { project_id: "proj-4" },
            { project_id: "proj-3" },
            { project_id: "proj-2" },
            { project_id: "proj-1" },
          ],
        };
      }
      if (sql.includes("SELECT u.key AS account_id")) {
        return {
          rows: [{ account_id: ACCOUNT_ID }],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  });

  it("fans out direct project moves up to the requested parallel limit", async () => {
    let started = 0;
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    moveProjectToHostMock.mockImplementation(async () => {
      started += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate;
      active -= 1;
    });

    const { drainHostInternal } = await import("./hosts");
    const promise = drainHostInternal({
      account_id: ACCOUNT_ID,
      id: HOST_ID,
      dest_host_id: "host-999",
      parallel: 3,
    });

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(started).toBe(3);
    expect(maxActive).toBe(3);

    release();

    await expect(promise).resolves.toMatchObject({
      host_id: HOST_ID,
      dest_host_id: "host-999",
      total: 5,
      moved: 5,
      failed: 0,
      parallel: 3,
    });
    expect(moveProjectToHostMock).toHaveBeenCalledTimes(5);
    expect(moveProjectToHostMock).toHaveBeenCalledWith(
      expect.objectContaining({
        managed_egress_override: "admin-host-drain",
      }),
      expect.anything(),
    );
  }, 15000);

  it("preserves published software metadata fields in version listings", async () => {
    getServerSettingsMock.mockResolvedValue({
      project_hosts_software_base_url: "https://software.example.test/software",
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/project-host/latest-linux.json")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            url: "https://software.example.test/software/project-host/v3/bundle-linux.tar.xz",
            sha256: "sha-latest",
            size_bytes: 3456,
            built_at: "2026-04-17T05:00:00.000Z",
            version: "v3",
            message: "Fix reconnect recovery for host daemons",
          }),
        };
      }
      if (url.endsWith("/project-host/versions-latest-linux.json")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            artifact: "project-host",
            channel: "latest",
            os: "linux",
            generated_at: "2026-04-17T05:01:00.000Z",
            versions: [
              {
                version: "v2",
                url: "https://software.example.test/software/project-host/v2/bundle-linux.tar.xz",
                sha256: "sha-v2",
                size_bytes: 2345,
                built_at: "2026-04-16T01:02:03.000Z",
                message: "Known stable reconnect baseline",
              },
            ],
          }),
        };
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const { listHostSoftwareVersions } = await import("./hosts");
    const rows = await listHostSoftwareVersions({
      account_id: ACCOUNT_ID,
      artifacts: ["project-host"],
      channels: ["latest"],
      history_limit: 2,
    });

    expect(rows).toEqual([
      {
        artifact: "project-host",
        channel: "latest",
        os: "linux",
        arch: "amd64",
        version: "v3",
        url: "https://software.example.test/software/project-host/v3/bundle-linux.tar.xz",
        sha256: "sha-latest",
        size_bytes: 3456,
        built_at: "2026-04-17T05:00:00.000Z",
        message: "Fix reconnect recovery for host daemons",
        available: true,
      },
      {
        artifact: "project-host",
        channel: "latest",
        os: "linux",
        arch: "amd64",
        version: "v2",
        url: "https://software.example.test/software/project-host/v2/bundle-linux.tar.xz",
        sha256: "sha-v2",
        size_bytes: 2345,
        built_at: "2026-04-16T01:02:03.000Z",
        message: "Known stable reconnect baseline",
        available: true,
      },
    ]);
  });

  it("uses architecture-specific container runtime catalogs", async () => {
    getServerSettingsMock.mockResolvedValue({
      project_hosts_software_base_url: "https://software.example.test/software",
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/container-runtime/latest-linux-amd64.json")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            url: "https://software.example.test/software/container-runtime/v2/container-runtime-linux-amd64.tar.xz",
            sha256: "sha-latest",
          }),
        };
      }
      if (url.endsWith("/container-runtime/versions-latest-linux-amd64.json")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ versions: [] }),
        };
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const { listHostSoftwareVersions } = await import("./hosts");
    const rows = await listHostSoftwareVersions({
      account_id: ACCOUNT_ID,
      artifacts: ["container-runtime"],
      channels: ["latest"],
      os: "linux",
      arch: "amd64",
      history_limit: 2,
    });

    expect(rows).toEqual([
      expect.objectContaining({
        artifact: "container-runtime",
        channel: "latest",
        os: "linux",
        arch: "amd64",
        version: "v2",
        available: true,
      }),
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://software.example.test/software/container-runtime/latest-linux-amd64.json",
      "https://software.example.test/software/container-runtime/versions-latest-linux-amd64.json",
    ]);
  });
});

describe("hosts.recordClaudeSubscriptionUsage", () => {
  const HOST_UUID = "00000000-0000-4000-8000-000000000301";
  const ACCOUNT_UUID = "00000000-0000-4000-8000-000000000302";
  const PROJECT_UUID = "00000000-0000-4000-8000-000000000303";
  const CREDENTIAL_UUID = "00000000-0000-4000-8000-000000000304";
  const resets_at = Math.floor(Date.now() / 1000) + 3600;
  const observed_at = new Date(Date.now() - 60_000).toISOString();
  const request = (usage: unknown) => ({
    host_id: HOST_UUID,
    project_id: PROJECT_UUID,
    owner_account_id: ACCOUNT_UUID,
    credential_id: CREDENTIAL_UUID,
    usage,
  });

  it("saves only the revalidated snapshot on the owner's credential", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT owning_bay_id"))
        return { rows: [{ owning_bay_id: null }], rowCount: 1 };
      if (sql.includes("jsonb_set")) return { rows: [], rowCount: 1 };
      throw Error(`unexpected query ${sql}`);
    });
    const { recordClaudeSubscriptionUsage } = await import("./hosts");
    await expect(
      recordClaudeSubscriptionUsage(
        request({
          observed_at,
          windows: { five_hour: { utilization: 0.2, resets_at } },
          provider_response: "private",
        }),
      ),
    ).resolves.toBe(true);
    const [, params] = queryMock.mock.calls.find(([sql]) =>
      sql.includes("jsonb_set"),
    )!;
    expect(params[0]).toBe(CREDENTIAL_UUID);
    expect(params).toEqual(
      expect.arrayContaining(["anthropic", "account", ACCOUNT_UUID]),
    );
    expect(params.at(-2)).toBe("claude_usage");
    expect(JSON.parse(params.at(-1))).toEqual({
      observed_at,
      windows: { five_hour: { utilization: 0.2, resets_at } },
    });
  });

  it("changes nothing for a credential the owner does not have", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT owning_bay_id"))
        return { rows: [{ owning_bay_id: null }], rowCount: 1 };
      if (sql.includes("jsonb_set")) return { rows: [], rowCount: 0 };
      throw Error(`unexpected query ${sql}`);
    });
    const { recordClaudeSubscriptionUsage } = await import("./hosts");
    await expect(
      recordClaudeSubscriptionUsage(
        request({
          observed_at,
          windows: { five_hour: { utilization: 0.2, resets_at } },
        }),
      ),
    ).resolves.toBe(false);
  });

  it("rejects invalid usage and unauthorized hosts before writing", async () => {
    queryMock = jest.fn(async () => ({ rows: [], rowCount: 0 }));
    resolveProjectReferenceAllowRemoteMock = jest.fn(async () => ({
      host_id: "another-host",
    }));
    const { recordClaudeSubscriptionUsage } = await import("./hosts");
    await expect(
      recordClaudeSubscriptionUsage(request({ windows: {} })),
    ).rejects.toThrow("invalid Claude usage");
    await expect(
      recordClaudeSubscriptionUsage(
        request({
          observed_at,
          windows: { five_hour: { utilization: 0.2, resets_at } },
        }),
      ),
    ).rejects.toThrow("host is not authorized");
    expect(
      queryMock.mock.calls.some(([sql]) => `${sql}`.includes("jsonb_set")),
    ).toBe(false);
  });
});

describe("hosts.recordCodexSubscriptionUsage", () => {
  const HOST_UUID = "00000000-0000-4000-8000-000000000301";
  const ACCOUNT_UUID = "00000000-0000-4000-8000-000000000302";
  const PROJECT_UUID = "00000000-0000-4000-8000-000000000303";
  const CREDENTIAL_UUID = "00000000-0000-4000-8000-000000000304";
  const now = Date.now();
  const five = { utilization: 0.3, resets_at: Math.floor(now / 1000) + 3600 };
  const week = {
    utilization: 0.6,
    resets_at: Math.floor(now / 1000) + 3 * 86400,
  };
  const observed_at = new Date(now - 60_000).toISOString();
  const request = (usage: unknown) => ({
    host_id: HOST_UUID,
    project_id: PROJECT_UUID,
    owner_account_id: ACCOUNT_UUID,
    credential_id: CREDENTIAL_UUID,
    usage,
  });
  const credentialRow = (metadata: Record<string, unknown>, extra = {}) => ({
    id: CREDENTIAL_UUID,
    provider: "openai",
    kind: "codex-subscription-auth-json",
    scope: "account",
    owner_account_id: ACCOUNT_UUID,
    metadata,
    created: new Date(),
    updated: new Date(),
    revoked: null,
    last_used: null,
    ...extra,
  });
  const writes = () =>
    queryMock.mock.calls
      .filter(([sql]) => `${sql}`.includes("jsonb_set"))
      .map(([, params]) => [params.at(-2), JSON.parse(params.at(-1))]);

  it("merges the report into the stored snapshot and appends its weekly reading", async () => {
    const stored = {
      observed_at: new Date(now - 3600_000).toISOString(),
      windows: { five_hour: five, seven_day: { ...week, utilization: 0.5 } },
    };
    queryMock = jest.fn(async (sql: string, params?: any[]) => {
      if (sql.includes("SELECT owning_bay_id"))
        return { rows: [{ owning_bay_id: null }], rowCount: 1 };
      if (sql.includes("FROM external_credentials")) {
        expect(params?.slice(0, 4)).toEqual([
          ACCOUNT_UUID,
          "openai",
          "codex-subscription-auth-json",
          "account",
        ]);
        return {
          rows: [credentialRow({ label: "Work", codex_usage: stored })],
          rowCount: 1,
        };
      }
      if (sql.includes("jsonb_set")) return { rows: [], rowCount: 1 };
      throw Error(`unexpected query ${sql}`);
    });
    const { recordCodexSubscriptionUsage } = await import("./hosts");
    // A rolling update with only the weekly window (and something extra).
    await expect(
      recordCodexSubscriptionUsage(
        request({
          observed_at,
          windows: { seven_day: week },
          provider_response: "private",
        }),
      ),
    ).resolves.toBe(true);
    const [snapshot, history] = writes();
    expect(snapshot).toEqual([
      "codex_usage",
      { observed_at, windows: { five_hour: five, seven_day: week } },
    ]);
    expect(history).toEqual([
      "codex_usage_history",
      [
        {
          at: Date.parse(observed_at),
          week: 0.6,
          resets_at: week.resets_at,
        },
      ],
    ]);
    expect(JSON.stringify(writes())).not.toMatch(/private/);
  });

  it("records no weekly reading from a report without one", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT owning_bay_id"))
        return { rows: [{ owning_bay_id: null }], rowCount: 1 };
      if (sql.includes("FROM external_credentials"))
        return {
          rows: [
            credentialRow({
              codex_usage: {
                observed_at: new Date(now - 3600_000).toISOString(),
                windows: { seven_day: week },
              },
            }),
          ],
          rowCount: 1,
        };
      if (sql.includes("jsonb_set")) return { rows: [], rowCount: 1 };
      throw Error(`unexpected query ${sql}`);
    });
    const { recordCodexSubscriptionUsage } = await import("./hosts");
    await expect(
      recordCodexSubscriptionUsage(
        request({ observed_at, windows: { five_hour: five } }),
      ),
    ).resolves.toBe(true);
    // The kept weekly reading is in the snapshot, not in the history.
    expect(writes()).toEqual([
      [
        "codex_usage",
        { observed_at, windows: { five_hour: five, seven_day: week } },
      ],
    ]);
  });

  it("changes nothing for a credential the owner does not have", async () => {
    queryMock = jest.fn(async (sql: string) => {
      if (sql.includes("SELECT owning_bay_id"))
        return { rows: [{ owning_bay_id: null }], rowCount: 1 };
      if (sql.includes("FROM external_credentials"))
        return {
          rows: [
            credentialRow({}, { id: "00000000-0000-4000-8000-000000000399" }),
          ],
          rowCount: 1,
        };
      throw Error(`unexpected query ${sql}`);
    });
    const { recordCodexSubscriptionUsage } = await import("./hosts");
    await expect(
      recordCodexSubscriptionUsage(
        request({ observed_at, windows: { five_hour: five } }),
      ),
    ).resolves.toBe(false);
    expect(writes()).toEqual([]);
  });

  it("rejects invalid usage and unauthorized hosts before writing", async () => {
    queryMock = jest.fn(async () => ({ rows: [], rowCount: 0 }));
    resolveProjectReferenceAllowRemoteMock = jest.fn(async () => ({
      host_id: "another-host",
    }));
    const { recordCodexSubscriptionUsage } = await import("./hosts");
    await expect(
      recordCodexSubscriptionUsage(request({ windows: {} })),
    ).rejects.toThrow("invalid Codex usage");
    await expect(
      recordCodexSubscriptionUsage(
        request({ observed_at, windows: { five_hour: five } }),
      ),
    ).rejects.toThrow("host is not authorized");
    expect(writes()).toEqual([]);
  });
});

describe("hosts.recordConvergedProjectHostUpgradeInternal", () => {
  let installedArtifacts: any[];
  beforeEach(() => {
    queryMock = jest.fn(async (sql: string) =>
      sql.includes("FROM project_hosts")
        ? { rows: [{ id: HOST_ID, status: "running", metadata: {} }] }
        : { rows: [] },
    );
    setProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    listProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    loadEffectiveProjectHostRuntimeDeploymentsMock = jest.fn(async () => []);
    installedArtifacts = [];
    routedHostControlClientMock = jest.fn(async () => ({
      getManagedComponentStatus: async () => [],
      getInstalledRuntimeArtifacts: async () => installedArtifacts,
      getHostAgentStatus: async () => ({}),
    }));
  });

  it("records other artifacts of the same request only where the host runs them", async () => {
    installedArtifacts = [
      {
        artifact: "tools",
        current_version: "tools-v2",
        installed_versions: ["tools-v2", "tools-v1"],
      },
      {
        artifact: "project-bundle",
        current_version: "project-v1",
        installed_versions: ["project-v1"],
      },
    ];
    const { recordConvergedProjectHostUpgradeInternal } =
      await import("./hosts");
    const result = await recordConvergedProjectHostUpgradeInternal({
      account_id: ACCOUNT_ID,
      host_id: HOST_ID,
      version: "ph-v2",
      targets: [
        { artifact: "tools", version: "tools-v2" },
        { artifact: "project", version: "project-v2" },
        { artifact: "project-host", version: "ph-v2" },
      ],
      previous_versions: { tools: "tools-v1", "project-bundle": "project-v1" },
    });
    expect(result.unconfirmed).toEqual([
      { artifact: "project", version: "project-v2" },
    ]);
    const call = setProjectHostRuntimeDeploymentsMock.mock.calls[0][0];
    expect(
      call.deployments
        .map((d: any) => `${d.target_type}:${d.target}=${d.desired_version}`)
        .sort(),
    ).toEqual([
      "artifact:project-host=ph-v2",
      "artifact:tools=tools-v2",
      "component:project-host=ph-v2",
    ]);
  });

  it("records no pin for an artifact that was already current, and confirms nothing it has no evidence for", async () => {
    installedArtifacts = [
      {
        artifact: "tools",
        current_version: "tools-v2",
        installed_versions: ["tools-v2"],
      },
      {
        artifact: "project-bundle",
        current_version: "project-v2",
        installed_versions: ["project-v2"],
      },
    ];
    const { recordConvergedProjectHostUpgradeInternal } =
      await import("./hosts");
    const result = await recordConvergedProjectHostUpgradeInternal({
      account_id: ACCOUNT_ID,
      host_id: HOST_ID,
      version: "ph-v2",
      targets: [
        // Already tools-v2 before the upgrade: a no-op, like a normal success.
        { artifact: "tools", version: "tools-v2" },
        // No pre-upgrade observation: cannot tell whether it changed.
        { artifact: "project", version: "project-v2" },
        // Applied only after a reply, so never confirmed by recovery.
        { artifact: "bootstrap-environment", version: "boot-v2" },
        { artifact: "project-host", version: "ph-v2" },
      ],
      previous_versions: { tools: "tools-v2" },
    });
    expect(result.unconfirmed.map((t) => t.artifact).sort()).toEqual([
      "bootstrap-environment",
      "project",
    ]);
    const call = setProjectHostRuntimeDeploymentsMock.mock.calls[0][0];
    expect(
      call.deployments
        .map((d: any) => `${d.target_type}:${d.target}=${d.desired_version}`)
        .sort(),
    ).toEqual(["artifact:project-host=ph-v2", "component:project-host=ph-v2"]);
  });

  it("checks the requested targets even when it must not record desired versions", async () => {
    installedArtifacts = [
      {
        artifact: "tools",
        current_version: "tools-v1",
        installed_versions: ["tools-v1"],
      },
    ];
    const { recordConvergedProjectHostUpgradeInternal } =
      await import("./hosts");
    const result = await recordConvergedProjectHostUpgradeInternal({
      host_id: HOST_ID,
      version: "ph-v2",
      targets: [
        // Current before, but not after: not a proven no-op.
        { artifact: "tools", version: "tools-v2" },
        { artifact: "bootstrap-environment", version: "boot-v2" },
        { artifact: "project-host", version: "ph-v2" },
      ],
      previous_versions: { tools: "tools-v2" },
      record: false,
    });
    expect(result.unconfirmed.map((t) => t.artifact).sort()).toEqual([
      "bootstrap-environment",
      "tools",
    ]);
    expect(setProjectHostRuntimeDeploymentsMock).not.toHaveBeenCalled();
  });

  it("records what a successful project-host upgrade records", async () => {
    const { recordConvergedProjectHostUpgradeInternal } =
      await import("./hosts");
    await recordConvergedProjectHostUpgradeInternal({
      account_id: ACCOUNT_ID,
      host_id: HOST_ID,
      version: "ph-v2",
      targets: [{ artifact: "project-host", version: "ph-v2" }],
    });
    expect(setProjectHostRuntimeDeploymentsMock).toHaveBeenCalledTimes(1);
    const call = setProjectHostRuntimeDeploymentsMock.mock.calls[0][0];
    expect(call).toMatchObject({
      scope_type: "host",
      host_id: HOST_ID,
      requested_by: ACCOUNT_ID,
      replace: false,
    });
    expect(
      call.deployments.map(
        (d: any) => `${d.target_type}:${d.target}=${d.desired_version}`,
      ),
    ).toEqual(["artifact:project-host=ph-v2", "component:project-host=ph-v2"]);
  });

  it("aligns the whole runtime stack when the upgrade did", async () => {
    const { recordConvergedProjectHostUpgradeInternal } =
      await import("./hosts");
    await recordConvergedProjectHostUpgradeInternal({
      account_id: ACCOUNT_ID,
      host_id: HOST_ID,
      version: "ph-v2",
      targets: [{ artifact: "project-host", version: "ph-v2" }],
      align_runtime_stack: true,
    });
    const deployments =
      setProjectHostRuntimeDeploymentsMock.mock.calls[0][0].deployments;
    expect(
      deployments.map((d: any) => `${d.target_type}:${d.target}`).sort(),
    ).toEqual([
      "artifact:project-host",
      "component:acp-worker",
      "component:conat-persist",
      "component:conat-router",
      "component:project-host",
    ]);
    expect(deployments.every((d: any) => d.desired_version === "ph-v2")).toBe(
      true,
    );
  });
});

function safeJson(value: string): any {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

describe("hosts.recordAgentTurnUsage", () => {
  const HOST_UUID = "00000000-0000-4000-8000-000000000401";
  const OWNER = "00000000-0000-4000-8000-000000000402";
  const OTHER = "00000000-0000-4000-8000-000000000405";
  const PROJECT_UUID = "00000000-0000-4000-8000-000000000403";
  const usage = (over: Record<string, unknown> = {}) => ({
    project_id: PROJECT_UUID,
    path: "a.chat",
    thread_id: "t1",
    provider: "claude",
    payment: "account-subscription",
    models: [
      {
        model: "claude-opus-5-5",
        input_tokens: 1,
        cached_input_tokens: 2,
        cache_write_tokens: 3,
        output_tokens: 4,
        reasoning_output_tokens: 0,
      },
    ],
    started_at: Date.now() - 60_000,
    ended_at: Date.now() - 1_000,
    outcome: "completed",
    ...over,
  });

  beforeEach(() => {
    recordAgentTurnUsageForAccountMock = jest.fn(
      async (_owner: string, rows: unknown[]) => rows.length,
    );
  });

  it("stores revalidated turns for owners of the host's projects", async () => {
    queryMock = jest.fn(async (sql: string, params: any[]) => {
      if (sql.includes("SELECT owning_bay_id"))
        return params[2] === OWNER
          ? { rows: [{ owning_bay_id: null }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      throw Error(`unexpected query ${sql}`);
    });
    resolveProjectReferenceAllowRemoteMock = jest.fn(async () => undefined);
    const { recordAgentTurnUsage } = await import("./hosts");
    await expect(
      recordAgentTurnUsage({
        host_id: HOST_UUID,
        reports: [
          { owner_account_id: OWNER, usage: usage({ prompt: "secret" }) },
          { owner_account_id: OWNER, usage: usage({ thread_id: "t2" }) },
          // Not a collaborator on the host's project: dropped.
          { owner_account_id: OTHER, usage: usage() },
          // Invalid: dropped.
          { owner_account_id: OWNER, usage: usage({ models: [] }) },
          // Dated far in the future: dropped.
          {
            owner_account_id: OWNER,
            usage: usage({ ended_at: Date.now() + 365 * 86_400_000 }),
          },
          { owner_account_id: "nope", usage: usage() },
        ],
      }),
    ).resolves.toEqual({ recorded: 2 });
    expect(recordAgentTurnUsageForAccountMock).toHaveBeenCalledTimes(1);
    const [owner, rows] = recordAgentTurnUsageForAccountMock.mock.calls[0];
    expect(owner).toBe(OWNER);
    expect(rows.map((r: any) => r.usage.thread_id)).toEqual(["t1", "t2"]);
    expect(rows[0].usage).not.toHaveProperty("prompt");
    expect(rows[0].host_id).toBe(HOST_UUID);
    // One authorization query for the owner/project pair, one for OTHER.
    expect(
      queryMock.mock.calls.filter(([sql]) =>
        sql.includes("SELECT owning_bay_id"),
      ),
    ).toHaveLength(2);
  });

  it("bounds a report and requires a host", async () => {
    const { recordAgentTurnUsage } = await import("./hosts");
    await expect(recordAgentTurnUsage({ reports: [] } as any)).rejects.toThrow(
      "host_id",
    );
    await expect(
      recordAgentTurnUsage({
        host_id: HOST_UUID,
        reports: Array.from({ length: 51 }, () => ({
          owner_account_id: OWNER,
          usage: usage(),
        })),
      }),
    ).rejects.toThrow("too many");
  });

  it("does not fail the report when one owner's home bay is unreachable", async () => {
    queryMock = jest.fn(async () => ({
      rows: [{ owning_bay_id: null }],
      rowCount: 1,
    }));
    recordAgentTurnUsageForAccountMock = jest.fn(async () => {
      throw Error("home bay down");
    });
    const { recordAgentTurnUsage } = await import("./hosts");
    await expect(
      recordAgentTurnUsage({
        host_id: HOST_UUID,
        reports: [{ owner_account_id: OWNER, usage: usage() }],
      }),
    ).resolves.toEqual({ recorded: 0 });
  });
});
