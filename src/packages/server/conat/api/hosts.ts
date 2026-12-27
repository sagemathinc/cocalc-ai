import { randomUUID } from "node:crypto";
import {
  assertHostSshMetadataAllowed,
  canonicalSelfHostSshTarget,
  withCanonicalSshTarget,
} from "@cocalc/server/cloud/host-ssh-metadata";
import { isCliConnectorCredentialKind } from "@cocalc/util/ai/cli-connectors";
import { delay } from "awaiting";
import type {
  Host,
  HostBackupStatus,
  HostConnectionInfo,
  HostDrainResult,
  HostFundingMode,
  HostMachine,
  HostCatalog,
  HostSoftwareArtifact,
  HostSoftwareAvailableVersion,
  HostBootstrapReconcileScope,
  HostSoftwareChannel,
  HostSoftwareUpgradeTarget,
  HostSoftwareUpgradeResponse,
  HostRuntimeArtifact,
  HostRuntimeDeploymentRecord,
  HostRuntimeDeploymentTarget,
  HostRuntimeDeploymentRollbackResult,
  HostRuntimeDeploymentReconcileResult,
  HostRuntimeDeploymentScopeType,
  HostRuntimeDeploymentStatus,
  HostRuntimeDeploymentUpsert,
  HostLroResponse,
  HostMaintenanceNotice,
  HostLroKind,
  HostPublicRouteMode,
  HostRuntimeFleetLatencyGate,
  HostRuntimeFleetRolloutRequest,
  HostRuntimeFleetRolloutResponse,
  HostProjectRow,
  HostProjectsResponse,
  HostProjectStateFilter,
  HostManagedRootfsReleaseLifecycle,
  HostRootfsGcResult,
  HostRootfsImage,
  HostPricingModel,
  HostInterruptionRestorePolicy,
  HostSpotRecoveryPolicy,
  HostMetricsHistory,
  HostManagedComponentRolloutRequest,
  HostRehomeOperationSummary,
  HostRehomeResponse,
  HostCloudRefreshResult,
  HostCloudOrphansResult,
  ProjectBackupConfig,
  ProjectBackupIndexRecord,
  HostAccessRole,
  HostAccessEntry,
  HostEffectiveAccessRole,
  AcpAdmissionDenialRecord,
  ServiceAdmissionDenialRecord,
  HostAvailabilityReport,
  HostAvailabilityEvent,
  HostAvailabilityCategory,
  HostExamCleanupMode,
  HostExamConfigInput,
  HostExamState,
} from "@cocalc/conat/hub/api/hosts";
import { getAccountProductAccessTrust } from "@cocalc/server/accounts/trusted-product-access";
import { getClusterAccountsByIdsDirect } from "@cocalc/server/accounts/cluster-directory";
import { getClusterAccountById } from "@cocalc/server/inter-bay/accounts";
import type {
  AccountUsageOverview,
  MembershipEffectiveLimits,
} from "@cocalc/conat/hub/api/purchases";
import {
  MACHINE_CHANGE_REQUIRES_NEW_INSTANCE,
  normalizeProviderId,
  type HostSpec,
  type ProviderId,
} from "@cocalc/cloud";
import { hostMachineShape } from "@cocalc/server/cloud/host-util";
import { withHostMachineChangeLock } from "@cocalc/server/hosts/machine-change-lock";
import type {
  HostManagedComponentRolloutResponse,
  HostManagedComponentStatus,
  HostRuntimeLogSource,
  ManagedComponentKind,
  ProjectMaintenanceReport,
} from "@cocalc/conat/project-host/api";
import type {
  ProjectCopyRow,
  ProjectCopyState,
  ProjectEnv,
} from "@cocalc/conat/hub/api/projects";
import { getProjectSecretsRuntimeCache } from "@cocalc/server/projects/project-secrets";
import type { ProjectSecretsRuntimeCache } from "@cocalc/util/project-secrets";
import { MIN_PROJECT_HOST_DISK_GB } from "@cocalc/util/project-host-limits";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import {
  confirmHostProjectMaintenanceAssignment,
  listHostProjectMaintenanceSchedules,
} from "@cocalc/server/conat/host-status";
import { recordProjectMaintenanceStatus } from "@cocalc/server/projects/maintenance-status";
import { resolveProjectReferenceAllowRemote } from "@cocalc/server/conat/project-remote-access";
import { getCurrentAuthSessionForSessionHash } from "@cocalc/server/auth/auth-sessions";
import { syncProjectUsersOnHost } from "@cocalc/server/project-host/control";
import {
  issueProjectAppUrlLocal,
  issueProjectContentUrlLocal,
  revokeProjectContentLinksLocal,
  type ProjectContentUrl,
  type RevokedProjectContentLinks,
} from "./project-content-url";
import centralLog from "@cocalc/database/postgres/central-log";
import {
  recordServiceAdmissionDenialLocal as recordServiceAdmissionDenialCentralLog,
  recordServiceAdmissionNearLimitLocal as recordServiceAdmissionNearLimitCentralLog,
} from "./service-admission-denials";
import { appendProjectOutboxEventForProject } from "@cocalc/database/postgres/project-events-outbox";
import { publishProjectAccountFeedEventsBestEffort } from "@cocalc/server/account/project-feed";
import {
  computePlacementPermission,
  getUserHostTier,
  hostIoPlacementConformant,
} from "@cocalc/server/project-host/placement";
import {
  getHostAccessForAccount,
  hostAccessRoleCan,
  listHostAccessEntries,
  requireHostPermission,
  removeHostAccessEntry,
  setHostAccessEntry,
} from "@cocalc/server/project-host/access";
import { maybeAutoGrowHostDiskForReservationFailure } from "@cocalc/server/project-host/auto-grow";
import { resolveMembershipForAccount } from "@cocalc/server/membership/resolve";
import { getEffectiveMembershipUsageLimits } from "@cocalc/server/membership/effective-limits";
import { getProjectUsageAccountId } from "@cocalc/server/membership/project-usage";
import { releaseHostContentDns } from "@cocalc/server/cloud/host-content-dns";
import adminAlert from "@cocalc/server/messages/admin-alert";
import {
  enqueueCloudVmWork,
  listCloudVmLog,
  logCloudVmEvent,
  refreshCloudCatalogNow,
  deleteHostDns,
  hasDns,
  runReconcileOnce,
  bumpReconcile,
  listCloudOrphanInstances,
} from "@cocalc/server/cloud";
import { sendSelfHostCommand } from "@cocalc/server/self-host/commands";
import isAdmin from "@cocalc/server/accounts/is-admin";
import {
  assertSafeHostSoftwareSelection,
  HOST_SOFTWARE_ADMIN_ONLY,
  loadTrustedEffectiveRuntimeDeployments,
  safeHostSoftwareVersionOrUndefined,
  UNSAFE_HOST_SOFTWARE_SELECTION,
  unsafeHostSoftwareSelection,
} from "./host-software-admin";
import { isIP } from "node:net";
import {
  gcpSafeName,
  getProviderPrefix,
  getServerProvider,
  listServerProviders,
} from "@cocalc/server/cloud/providers";
import { getProviderContext } from "@cocalc/server/cloud/provider-context";
import { getNebiusComputeCapacityAdvice } from "@cocalc/server/compute/provider";
import { assertNebiusProjectHostSpotRefused } from "@cocalc/util/consts/nebius-spot";
import {
  assertHostProviderNotTurnedOff,
  assertProjectHostProviderOffered,
} from "@cocalc/server/cloud/project-host-provider-offered";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { revokeProjectHostTokensForHost } from "@cocalc/server/project-host/bootstrap-token";
import {
  claimPendingCopies as claimPendingCopiesDb,
  updateCopyStatus as updateCopyStatusDb,
} from "@cocalc/server/projects/copy-db";
import sshKeys from "@cocalc/server/projects/get-ssh-keys";
import {
  createLro,
  getLro,
  listLro,
  updateLro,
} from "@cocalc/server/lro/lro-db";
import { publishStoredLroSummary } from "@cocalc/server/lro/publish-stored";
import { publishLroEvent } from "@cocalc/server/lro/stream";
import { lroStreamName } from "@cocalc/conat/lro/names";
import { DEFAULT_PROJECT_IMAGE } from "@cocalc/util/db-schema/defaults";
import { SERVICE as PERSIST_SERVICE } from "@cocalc/conat/persist/util";
import {
  machineHasGpu,
  normalizeMachineGpuInPlace,
} from "@cocalc/server/cloud/host-gpu";
import {
  revokeConnector,
  createPairingTokenForHost,
} from "@cocalc/server/self-host/connector-tokens";
import {
  createExternalCredentialRouted,
  ensureDefaultExternalCredentialRouted,
  getExternalCredentialByIdRouted,
  getExternalCredentialRouted,
  hasExternalCredentialRouted,
  listAccountExternalCredentialsRouted,
  refreshCodexSubscriptionAuthRouted,
  revokeExternalCredentialByIdAndSelectorRouted,
  touchExternalCredentialByIdRouted,
  touchExternalCredentialRouted,
  updateExternalCredentialByIdRouted,
  setExternalCredentialMetadataValueByIdRouted,
  upsertExternalCredentialRouted,
} from "@cocalc/server/external-credentials/routing";
import {
  ANTHROPIC_API_PROVIDER,
  CLAUDE_SUBSCRIPTION_KIND,
} from "@cocalc/util/ai/external-credential-profiles";
import {
  CLAUDE_USAGE_METADATA_KEY,
  parseClaudeRateLimitSnapshot,
} from "@cocalc/util/ai/claude-usage";
import { appendClaudeUsageHistory } from "@cocalc/util/ai/claude-pool";
import {
  CODEX_USAGE_HISTORY_METADATA_KEY,
  CODEX_USAGE_METADATA_KEY,
  mergeCodexUsage,
} from "@cocalc/util/ai/codex-usage";
import { type ExternalCredentialScope } from "@cocalc/server/external-credentials/store";
import {
  ensureSelfHostReverseTunnel,
  runConnectorInstallOverSsh,
} from "@cocalc/server/self-host/ssh-target";
import {
  clearProjectHostMetrics,
  loadProjectHostMetricsHistory,
} from "@cocalc/database/postgres/project-host-metrics";
import {
  clearProjectHostRuntimeDeployments,
  ensureProjectHostRuntimeDeploymentsSchema,
  listProjectHostRuntimeDeployments,
  setProjectHostRuntimeDeployments,
} from "@cocalc/database/postgres/project-host-runtime-deployments";
import {
  hostOverridesAnyRolloutTarget,
  hostOverridesEveryRolloutTarget,
  loadHostRuntimeDeploymentTargetKeys,
  runtimeFleetDeploymentTargetKeys,
} from "@cocalc/server/hosts/runtime-fleet-overrides";
import {
  deleteCloudflareTunnel,
  hasCloudflareTunnel,
} from "@cocalc/server/cloud/cloudflare-tunnel";
import {
  getBackupConfig as getBackupConfigLocalInternal,
  getProjectBackupIndexes as getProjectBackupIndexesLocalInternal,
  recordProjectBackupIndex as recordProjectBackupIndexLocalInternal,
  recordProjectBackup as recordProjectBackupLocalInternal,
  deleteProjectBackupIndex as deleteProjectBackupIndexLocalInternal,
  syncProjectBackupIndexes as syncProjectBackupIndexesLocalInternal,
} from "@cocalc/server/project-backup";
import {
  ensureProjectChangeTrackingColumns,
  markProjectChanged as markProjectChangedLocalInternal,
} from "@cocalc/server/projects/change-tracking";
import { to_bool } from "@cocalc/util/db-schema/site-defaults";
import { is_valid_email_address, isValidUUID } from "@cocalc/util/misc";
import { parseAgentTurnUsage } from "@cocalc/util/ai/agent-turn-usage";
import { recordAgentTurnUsageForAccount } from "@cocalc/server/agents/payment-selections";
import { displayNameFromAccount } from "@cocalc/util/accounts/display-name";
import { getAIUsageStatus } from "@cocalc/server/ai/usage-status";
import {
  aiUsageUnitsToMicrousd,
  computeAIUsageUnits,
} from "@cocalc/server/ai/usage-units";
import {
  recordSiteFundedCodexAccountUsage,
  saveAIResponse,
} from "@cocalc/server/ai/save-response";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import {
  assertSiteFundedCodexReservationHost,
  extendSiteFundedCodexTurn as extendSiteFundedCodexTurnLocal,
  finishSiteFundedCodexTurn as finishSiteFundedCodexTurnLocal,
  getSiteFundedCodexPoolStatus as getSiteFundedCodexPoolStatusLocal,
  heartbeatSiteFundedCodexTurn as heartbeatSiteFundedCodexTurnLocal,
  recordSiteFundedCodexUsageEvent as recordSiteFundedCodexUsageEventLocal,
  reserveSiteFundedCodexTurn as reserveSiteFundedCodexTurnLocal,
  type ExtendSiteFundedCodexTurnOptions,
  type ReserveSiteFundedCodexTurnOptions,
} from "@cocalc/server/ai/site-funded-codex-reservations";
import {
  getSiteFundedClaudeConfiguration,
  getSiteFundedCodexConfiguration,
} from "@cocalc/server/ai/site-funded-codex-policy";
import { recordSiteFundedAdmissionLocal } from "@cocalc/server/ai/site-funded-admissions";
import { getSiteFundedProviderKeyForReservation } from "@cocalc/server/ai/site-funded-provider-keys";
import {
  DEFAULT_SITE_FUNDED_CODEX_POLICY,
  formatSiteFundedLimitDetail,
  siteFundedUsageWarning,
} from "@cocalc/util/ai/site-funded-codex";
import type {
  SiteFundedAdmissionOutcome,
  SiteFundedAdmissionRecord,
  SiteFundedCodexAdmission,
  SiteFundedCodexExtension,
  SiteFundedCodexPoolStatus,
  SiteFundedCodexReservation,
  SiteFundedCodexUsageEvent,
  SiteFundedCodexUsageRecordResult,
  SiteFundedProvider,
  SiteFundedUsageWindowUse,
} from "@cocalc/util/ai/site-funded-codex";
import { moneyToDbString, type MoneyValue } from "@cocalc/util/money";
import type { DedicatedHostPricingSnapshot } from "@cocalc/util/db-schema/purchases";
import {
  isCoreLanguageModel,
  type LanguageModelCore,
} from "@cocalc/util/db-schema/ai-models";
import { type RootfsUploadedArtifactResult } from "@cocalc/util/rootfs-images";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  getConfiguredClusterBayIdsForStaticEnumerationOnly,
  getConfiguredClusterSeedBayId,
} from "@cocalc/server/cluster-config";
import {
  resolveHostBay,
  resolveProjectBay,
} from "@cocalc/server/inter-bay/directory";
import { resolveAccountHomeBay } from "@cocalc/server/bay-directory";
import { assertHostOwnedHere } from "@cocalc/server/inter-bay/host-owned-here";
import { getClusterAccountByEmail } from "@cocalc/server/inter-bay/accounts";
import { validateHostActionAuth } from "@cocalc/server/auth/host-action-auth";
import { getInterBayBridge } from "@cocalc/server/inter-bay/bridge";
import { getRoutedHostControlClient } from "@cocalc/server/project-host/client";
import {
  assertDedicatedHostAdmissionForAccount,
  applyDedicatedHostFundingModeOverride,
  getDedicatedHostPolicySnapshotForAccount,
  isBillableDedicatedHostCloud,
  selectDedicatedHostFundingLane,
  type DedicatedHostFundingMode,
} from "@cocalc/server/project-host/admission";
import {
  closeDedicatedHostPurchaseSessionForAccount,
  estimateDedicatedHostRate,
  getDedicatedHostWindowUsageForHostLocal,
  reconcileDedicatedHostPurchaseSessionForAccount,
  type DedicatedHostFundingLane,
} from "@cocalc/server/project-host/spend";
import {
  billingEnforcementBlocksPlacement,
  evaluateDedicatedHostBillingEnforcement,
} from "@cocalc/server/project-host/spend-enforcement";
import { resolveFreshAuthSessionHash } from "@cocalc/server/conat/socketio/fresh-auth-session";
import { requireDangerousSessionAuth } from "./dangerous-session-auth";
import {
  ensureHostOwnerSshTrust as ensureHostOwnerSshTrustInternal,
  getHostRehomeOperation as getHostRehomeOperationInternal,
  reconcileHostRehome as reconcileHostRehomeInternal,
  rehomeHost as rehomeHostInternal,
} from "@cocalc/server/project-host/rehome";
import {
  assertUserHostCreateAllowed,
  isAiLaunchDisabled,
} from "@cocalc/server/launch/kill-switches";
import {
  hostManagedComponentRolloutDedupeKey,
  hostUpgradeDedupeKey,
  listHostSoftwareVersions as listHostSoftwareVersionsInternal,
  mapUpgradeArtifact,
  normalizeManagedComponentKindsForDedupe,
  resolveHostSoftwareBaseUrl,
  resolveReachableUpgradeBaseUrl,
  rolloutComponentsForUpgradeResults as rolloutComponentsForUpgradeResultsInternal,
} from "./hosts-software";
import {
  computeAutomaticArtifactUpgradeTargets,
  computeHostRuntimeDeploymentReconcilePlan,
  normalizeRuntimeArtifactTarget,
  normalizeRuntimeDeploymentUpserts,
  runtimeDeploymentsForAlignedProjectHostVersion,
  runtimeDeploymentsForComponentRollout,
  runtimeDeploymentConvergenceScope,
  runtimeDeploymentsForUpgradeResults,
} from "./hosts-runtime-deployment-planning";
import {
  assertSharedScratchAutoGrowConfig,
  MAX_SHARED_SCRATCH_AUTO_GROW_STEP_GB,
  MAX_SHARED_SCRATCH_DISK_GB,
  normalizeSharedScratchMachineInPlace,
} from "./hosts-shared-scratch";
import {
  installedProjectHostArtifactVersion,
  isProjectHostLocalRollbackError as isProjectHostLocalRollbackErrorInternal,
  observedRuntimeArtifactsFromMetadata,
  resolveRollbackVersion,
  targetKeyForRuntimeDeployment,
} from "./hosts-runtime-observation";
import {
  recordProjectHostLocalRollbackInternal as recordProjectHostLocalRollbackInternalHelper,
  rollbackProjectHostOverSshInternal as rollbackProjectHostOverSshInternalHelper,
  setLastKnownGoodArtifactVersionInternal,
} from "./hosts-project-host-rollbacks";
import {
  getHostRuntimeDeploymentStatusInternal,
  listRunningHostIdsForAutomaticRuntimeDeploymentReconcile,
  loadHostRowForRuntimeDeploymentsInternal,
  resolveRuntimeStatusIncludeSizes,
} from "./hosts-runtime-deployment-status";
import {
  bestEffortQueueAutomaticArtifactDeploymentReconcileForHostsInternal,
  hostSoftwareChangeOpInFlight,
  bestEffortQueueAutomaticRuntimeDeploymentReconcileForHostsInternal,
  ensureAutomaticHostArtifactDeploymentsReconcileInternal,
  ensureAutomaticHostRuntimeDeploymentsReconcileInternal,
} from "./hosts-runtime-deployment-queue";
import {
  reconcileHostRuntimeDeploymentsInternalHelper,
  rollbackHostRuntimeDeploymentsInternalHelper,
} from "./hosts-runtime-deployment-execution";
import {
  type HostSoftwareRolloutProgressUpdate,
  rolloutHostManagedComponentsInternalHelper,
  upgradeHostSoftwareInternalHelper,
} from "./hosts-software-execution";
import {
  deleteHostInternalHelper,
  forceDeprovisionHostInternalHelper,
  markHostDeprovisionedInternal as markHostDeprovisionedInternalHelper,
  removeSelfHostConnectorInternalHelper,
  setHostDesiredStateInternal as setHostDesiredStateInternalHelper,
} from "./hosts-teardown";
import { upgradeHostConnectorInternalHelper } from "./hosts-self-host-connectors";
import {
  createExamRunLocal,
  eraseActiveExamRunBeforeHostStopLocal,
  getExamStateLocal,
  increaseExamCapacityLocal,
  openExamRunLocal,
  rotateExamTokenLocal,
  setExamConfigLocal,
  stopAndEraseExamRunLocal,
  updateExamDeadlineLocal,
} from "@cocalc/server/project-host/exam";
import {
  assertCloudHostBootstrapReconcileSupported,
  reconcileCloudHostBootstrapOverSsh,
} from "./hosts-bootstrap-reconcile";
import {
  createHostInternalHelper,
  normalizeProjectHostTitle,
  restartHostInternalHelper,
  startHostInternalHelper,
  stopHostInternalHelper,
} from "./hosts-cloud-lifecycle";
import {
  drainHostInternalHelper,
  loadHostForDrainInternal,
  resolveDrainParallelInternal,
} from "./hosts-drain";
import {
  issueProjectHostAgentAuthTokenInternalHelper,
  issueProjectHostHubAuthTokenInternalHelper,
  issueProjectHostAuthTokenLocalHelper,
  resolveHostConnectionLocalHelper,
} from "./hosts-connection-auth";
import {
  computeHostOperationalAvailability,
  defaultInterruptionRestorePolicy,
  normalizeHostInterruptionRestorePolicy,
  normalizeHostPricingModel,
  normalizeHostTier,
  parseRow,
} from "./hosts-normalization";
import { normalizeSpotRecoveryPolicy } from "@cocalc/server/cloud/spot-restore";
import {
  enrichHostRootfsImages,
  getManagedRootfsReleaseArtifactInternal,
  listManagedRootfsReleaseLifecycleInternal,
  recordManagedRootfsReleaseReplicaInternal,
} from "./hosts-rootfs-releases";
import {
  annotateHostAvailabilityEvent as annotateHostAvailabilityEventInternal,
  getHostAvailabilityReport,
} from "@cocalc/server/hosts/availability";
function pool() {
  return getPool();
}

import { planRelocation } from "@cocalc/server/hosts/relocate";
import {
  acquireRelocationLease,
  attachRelocationLeaseOp,
  hostLifecycleFenced,
  MAX_EXPECTED_MINUTES,
  releaseRelocationLease,
  scheduledMaintenanceNotice,
  setHostMaintenanceMetadata,
} from "@cocalc/server/hosts/maintenance";
const CODEX_SUBSCRIPTION_KIND = "codex-subscription-auth-json";
const CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY = "cocalc_default";
const HOST_CONNECTION_CACHE_TTL_MS = 5_000;
const HOST_CONNECTION_CACHE_MAX_ENTRIES = 5_000;

type HostConnectionCacheEntry = {
  expires_at: number;
  value: HostConnectionInfo;
};

const hostConnectionCache = new Map<string, HostConnectionCacheEntry>();
const hostConnectionInFlight = new Map<string, Promise<HostConnectionInfo>>();

function hostConnectionCacheKey({
  account_id,
  host_id,
  project_id,
  public_directory_share_id,
}: {
  account_id: string;
  host_id: string;
  project_id?: string;
  public_directory_share_id?: string;
}): string {
  return JSON.stringify({
    account_id,
    host_id,
    project_id: project_id ?? "",
    public_directory_share_id: public_directory_share_id ?? "",
  });
}

function getCachedHostConnection(
  key: string,
  now = Date.now(),
): HostConnectionInfo | undefined {
  const cached = hostConnectionCache.get(key);
  if (cached == null) return;
  if (cached.expires_at <= now) {
    hostConnectionCache.delete(key);
    return;
  }
  return cached.value;
}

function pruneHostConnectionCache(now = Date.now()): void {
  if (hostConnectionCache.size <= HOST_CONNECTION_CACHE_MAX_ENTRIES) return;
  for (const [key, entry] of hostConnectionCache) {
    if (
      entry.expires_at <= now ||
      hostConnectionCache.size > HOST_CONNECTION_CACHE_MAX_ENTRIES
    ) {
      hostConnectionCache.delete(key);
    }
  }
}

function setCachedHostConnection(
  key: string,
  value: HostConnectionInfo,
  now = Date.now(),
): void {
  hostConnectionCache.set(key, {
    expires_at: now + HOST_CONNECTION_CACHE_TTL_MS,
    value,
  });
  pruneHostConnectionCache(now);
}

function normalizeDelegatedHostAccessRole(
  role: unknown,
): HostAccessRole | undefined {
  const normalized = `${role ?? ""}`.trim();
  return normalized === "user" || normalized === "manager"
    ? normalized
    : undefined;
}

async function resolveLoadedHostAccessRole({
  row,
  account_id,
}: {
  row: any;
  account_id: string;
}): Promise<HostEffectiveAccessRole | undefined> {
  const metadata = row?.metadata ?? {};
  if (`${metadata.owner ?? ""}`.trim() === account_id) {
    return "owner";
  }
  if (await isAdmin(account_id)) {
    return "admin";
  }
  const access = await getHostAccessForAccount({
    host_id: row.id,
    account_id,
  });
  return access.role;
}

async function requireLoadedHostPermission({
  row,
  account_id,
  permission,
}: {
  row: any;
  account_id: string;
  permission: Parameters<typeof hostAccessRoleCan>[1];
}) {
  const role = await resolveLoadedHostAccessRole({ row, account_id });
  if (!hostAccessRoleCan(role, permission)) {
    throw new Error("not authorized");
  }
  return role;
}

async function loadHostRuntimeExceptionSummaries(
  host_ids: string[],
): Promise<Map<string, Host["runtime_exception_summary"]>> {
  const uniqueHostIds = Array.from(
    new Set(host_ids.map((id) => `${id ?? ""}`.trim()).filter(Boolean)),
  );
  if (!uniqueHostIds.length) {
    return new Map();
  }
  await ensureProjectHostRuntimeDeploymentsSchema();
  const { rows } = await pool().query<{
    host_id: string;
    target_type: "component" | "artifact";
    target: string;
  }>(
    `SELECT host_id::text AS host_id, target_type, target
     FROM project_host_runtime_deployments
     WHERE scope_type='host'
       AND host_id::text = ANY($1::text[])
     ORDER BY host_id, target_type, target`,
    [uniqueHostIds],
  );
  const summaries = new Map<string, Host["runtime_exception_summary"]>();
  for (const row of rows) {
    const host_id = `${row?.host_id ?? ""}`.trim();
    const target = `${row?.target ?? ""}`.trim() as HostRuntimeDeploymentTarget;
    const target_type = row?.target_type;
    if (
      !host_id ||
      !target ||
      (target_type !== "component" && target_type !== "artifact")
    ) {
      continue;
    }
    const current = summaries.get(host_id) ?? {
      host_override_count: 0,
      host_override_targets: [],
      host_overrides: [],
    };
    if (
      !current.host_overrides?.some(
        (entry) => entry.target_type === target_type && entry.target === target,
      )
    ) {
      current.host_overrides?.push({ target_type, target });
      current.host_overrides?.sort((left, right) =>
        `${left.target_type}:${left.target}`.localeCompare(
          `${right.target_type}:${right.target}`,
        ),
      );
      current.host_override_count = current.host_overrides?.length ?? 0;
    }
    if (!current.host_override_targets.includes(target)) {
      current.host_override_targets.push(target);
      current.host_override_targets.sort((left, right) =>
        left.localeCompare(right),
      );
    }
    summaries.set(host_id, current);
  }
  return summaries;
}

type HostRuntimeDesiredArtifactsSummary = {
  project_host?: string;
  container_runtime?: string;
  project_bundle?: string;
  tools?: string;
  updated_at?: string;
};

async function loadHostRuntimeDesiredArtifactSummaries(
  host_ids: string[],
): Promise<Map<string, HostRuntimeDesiredArtifactsSummary>> {
  const uniqueHostIds = Array.from(
    new Set(host_ids.map((id) => `${id ?? ""}`.trim()).filter(Boolean)),
  );
  if (!uniqueHostIds.length) {
    return new Map();
  }
  await ensureProjectHostRuntimeDeploymentsSchema();
  const globalRows = await listProjectHostRuntimeDeployments({
    scope_type: "global",
  });
  const { rows } = await pool().query<{
    host_id: string;
    target: string;
    desired_version: string;
    updated_at: Date | string;
  }>(
    `SELECT host_id::text AS host_id, target, desired_version, updated_at
     FROM project_host_runtime_deployments
     WHERE scope_type='host'
       AND target_type='artifact'
       AND host_id::text = ANY($1::text[])
       AND target = ANY($2::text[])`,
    [
      uniqueHostIds,
      ["project-host", "container-runtime", "project-bundle", "tools"],
    ],
  );
  const setSummaryValue = (
    summary: HostRuntimeDesiredArtifactsSummary,
    target: string,
    desired_version: string,
    updated_at?: string,
  ) => {
    switch (target) {
      case "project-host":
        summary.project_host = desired_version;
        break;
      case "container-runtime":
        summary.container_runtime = desired_version;
        break;
      case "project-bundle":
        summary.project_bundle = desired_version;
        break;
      case "tools":
        summary.tools = desired_version;
        break;
      default:
        return;
    }
    if (!summary.updated_at) {
      summary.updated_at = updated_at;
      return;
    }
    if (!updated_at) return;
    const currentMs = new Date(summary.updated_at).getTime();
    const nextMs = new Date(updated_at).getTime();
    if (
      Number.isFinite(nextMs) &&
      (!Number.isFinite(currentMs) || nextMs > currentMs)
    ) {
      summary.updated_at = updated_at;
    }
  };
  const globalSummary: HostRuntimeDesiredArtifactsSummary = {};
  for (const record of globalRows) {
    if (record.target_type !== "artifact") continue;
    setSummaryValue(
      globalSummary,
      record.target,
      record.desired_version,
      record.updated_at,
    );
  }
  const summaries = new Map<string, HostRuntimeDesiredArtifactsSummary>();
  for (const host_id of uniqueHostIds) {
    summaries.set(host_id, { ...globalSummary });
  }
  for (const row of rows) {
    const host_id = `${row?.host_id ?? ""}`.trim();
    const desired_version = `${row?.desired_version ?? ""}`.trim();
    const target = `${row?.target ?? ""}`.trim();
    if (!host_id || !desired_version || !target) continue;
    const summary = summaries.get(host_id) ?? {};
    setSummaryValue(
      summary,
      target,
      desired_version,
      new Date(row.updated_at).toISOString(),
    );
    summaries.set(host_id, summary);
  }
  return summaries;
}

const SELF_HOST_RESIZE_TIMEOUT_MS = 5 * 60 * 1000;
const HOST_START_LRO_KIND = "host-start";
const HOST_STOP_LRO_KIND = "host-stop";
const HOST_RESTART_LRO_KIND = "host-restart";
const HOST_DRAIN_LRO_KIND = "host-drain";
const HOST_BACKUP_ALL_LRO_KIND = "host-backup-all";
const HOST_RECONCILE_LRO_KIND = "host-reconcile-software";
const HOST_RECONCILE_RUNTIME_DEPLOYMENTS_LRO_KIND =
  "host-reconcile-runtime-deployments";
const HOST_ROLLBACK_RUNTIME_DEPLOYMENTS_LRO_KIND =
  "host-rollback-runtime-deployments";
const HOST_UPGRADE_LRO_KIND = "host-upgrade-software";
const HOST_RUNTIME_FLEET_ROLLOUT_LRO_KIND = "host-runtime-fleet-rollout";
const HOST_ROLLOUT_MANAGED_COMPONENTS_LRO_KIND =
  "host-rollout-managed-components";
const HOST_PUBLIC_ROUTE_LRO_KIND = "host-public-route";
const HOST_RELOCATE_LRO_KIND = "host-relocate";
const HOST_DEPROVISION_LRO_KIND = "host-deprovision";
const HOST_DELETE_LRO_KIND = "host-delete";
const HOST_FORCE_DEPROVISION_LRO_KIND = "host-force-deprovision";
const HOST_REMOVE_CONNECTOR_LRO_KIND = "host-remove-connector";
const BACKUP_EXPOSURE_GRACE_MINUTES = 5;
// Non-serializable capability used only by trusted in-process inter-bay
// handlers. Public Conat API callers cannot supply this value over JSON.
export const HOST_DANGEROUS_INTERNAL_AUTH = Symbol(
  "host-dangerous-internal-auth",
);
const HOST_DESTRUCTIVE_LRO_KINDS = [
  HOST_RELOCATE_LRO_KIND,
  HOST_DEPROVISION_LRO_KIND,
  HOST_DELETE_LRO_KIND,
  HOST_FORCE_DEPROVISION_LRO_KIND,
  HOST_REMOVE_CONNECTOR_LRO_KIND,
] as const;
const HOST_PREEMPTED_BY_DESTRUCTIVE_LRO_KINDS = [
  HOST_START_LRO_KIND,
  HOST_RESTART_LRO_KIND,
] as const;
const logger = getLogger("server:conat:api:hosts");
const PROJECT_HOST_LOCAL_ROLLBACK_ERROR_CODE = "PROJECT_HOST_LOCAL_ROLLBACK";

export const isProjectHostLocalRollbackError =
  isProjectHostLocalRollbackErrorInternal;

const AUTOMATIC_RUNTIME_DEPLOYMENT_RECONCILE_REASON =
  "automatic_runtime_deployment_reconcile";

async function assertRuntimeDeploymentGlobalAccess(account_id?: string) {
  const owner = requireAccount(account_id);
  if (!(await isAdmin(owner))) {
    throw new Error("not authorized");
  }
  return owner;
}

function requestedByForRuntimeDeployments({
  account_id,
  row,
}: {
  account_id?: string;
  row?: any;
}): string {
  return (
    `${account_id ?? row?.metadata?.owner ?? row?.metadata?.owner_account_id ?? "system"}`.trim() ||
    "system"
  );
}

const HOST_PROJECTS_DEFAULT_LIMIT = 200;
const HOST_PROJECTS_MAX_LIMIT = 5000;
const HOST_ROOTFS_RPC_TIMEOUT_MS = 30 * 60 * 1000;
const HOST_DRAIN_DEFAULT_PARALLEL = 10;
const HOST_DRAIN_OWNER_MAX_PARALLEL = 15;
const HOST_BOOTSTRAP_RECONCILE_TIMEOUT_MS = 20 * 60 * 1000;
const HOST_BOOTSTRAP_RECONCILE_POLL_MS = 5_000;
const HOST_RUNNING_STATUSES = new Set(["running", "active"]);

async function hostControlClient(host_id: string, timeout?: number) {
  return await getRoutedHostControlClient({
    host_id,
    timeout,
  });
}

async function waitForHostHeartbeatAfter({
  host_id,
  since,
}: {
  host_id: string;
  since: number;
}): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < HOST_BOOTSTRAP_RECONCILE_TIMEOUT_MS) {
    const { rows } = await pool().query(
      `SELECT deleted, last_seen FROM project_hosts WHERE id=$1 LIMIT 1`,
      [host_id],
    );
    const row = rows[0];
    if (!row || row.deleted) {
      throw new Error("host not found");
    }
    const lastSeen = row.last_seen
      ? new Date(row.last_seen as any).getTime()
      : 0;
    if (lastSeen && lastSeen >= since) {
      return;
    }
    await delay(HOST_BOOTSTRAP_RECONCILE_POLL_MS);
  }
  throw new Error("timeout waiting for host heartbeat");
}

function logStatusUpdate(id: string, status: string, source: string) {
  const stack = new Error().stack;
  logger.debug("status update", {
    host_id: id,
    status,
    source,
    stack,
  });
}

function requireAccount(account_id?: string): string {
  if (!account_id) {
    throw new Error("must be signed in to manage hosts");
  }
  return account_id;
}

async function loadHostBackupStatus(
  hostIds: string[],
): Promise<Map<string, HostBackupStatus>> {
  if (!hostIds.length) return new Map();
  const { rows } = await pool().query<{
    host_id: string;
    total: string;
    provisioned: string;
    running: string;
    provisioned_up_to_date: string;
    provisioned_needs_backup: string;
  }>(
    `
      SELECT
        host_id,
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE provisioned IS TRUE) AS provisioned,
        COUNT(*) FILTER (
          WHERE COALESCE(state->>'state', '') IN ('running','starting')
        ) AS running,
        COUNT(*) FILTER (
          WHERE provisioned IS TRUE
            AND last_backup IS NOT NULL
            AND (
              COALESCE((to_jsonb(projects)->>'last_changed')::TIMESTAMP, last_edited) IS NULL
              OR COALESCE((to_jsonb(projects)->>'last_changed')::TIMESTAMP, last_edited) <= last_backup + ($2::int * INTERVAL '1 minute')
            )
        ) AS provisioned_up_to_date,
        COUNT(*) FILTER (
          WHERE provisioned IS TRUE
            AND (
              last_backup IS NULL
              OR (
                COALESCE((to_jsonb(projects)->>'last_changed')::TIMESTAMP, last_edited) IS NOT NULL
                AND COALESCE((to_jsonb(projects)->>'last_changed')::TIMESTAMP, last_edited) > last_backup + ($2::int * INTERVAL '1 minute')
              )
            )
        ) AS provisioned_needs_backup
      FROM projects
      WHERE deleted IS NOT true
        AND host_id = ANY($1)
      GROUP BY host_id
    `,
    [hostIds, BACKUP_EXPOSURE_GRACE_MINUTES],
  );
  const map = new Map<string, HostBackupStatus>();
  for (const row of rows) {
    map.set(row.host_id, {
      total: Number(row.total ?? 0),
      provisioned: Number(row.provisioned ?? 0),
      running: Number(row.running ?? 0),
      provisioned_up_to_date: Number(row.provisioned_up_to_date ?? 0),
      provisioned_needs_backup: Number(row.provisioned_needs_backup ?? 0),
      backup_exposure_grace_minutes: BACKUP_EXPOSURE_GRACE_MINUTES,
    });
  }
  return map;
}

function compareHostProjectRows(a: HostProjectRow, b: HostProjectRow): number {
  const aTime = a.last_edited == null ? 0 : new Date(a.last_edited).valueOf();
  const bTime = b.last_edited == null ? 0 : new Date(b.last_edited).valueOf();
  if (aTime !== bTime) {
    return bTime - aTime;
  }
  if (a.project_id === b.project_id) {
    return 0;
  }
  return a.project_id < b.project_id ? 1 : -1;
}

function rowMatchesHostProjectsCursor(
  row: HostProjectRow,
  cursor: { project_id: string; last_edited: string | null },
): boolean {
  const rowTime =
    row.last_edited == null ? 0 : new Date(row.last_edited).valueOf();
  const cursorTime =
    cursor.last_edited == null ? 0 : new Date(cursor.last_edited).valueOf();
  if (rowTime !== cursorTime) {
    return rowTime < cursorTime;
  }
  return row.project_id < cursor.project_id;
}

async function loadOwnedHost(id: string, account_id?: string): Promise<any> {
  const owner = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  if (row.metadata?.owner !== owner) {
    throw new Error("not authorized");
  }
  return row;
}

async function loadHostForMachineUpdate(
  id: string,
  account_id?: string,
): Promise<any> {
  const actor = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  const owner = `${row.metadata?.owner ?? ""}`.trim();
  if (owner !== actor && !(await isAdmin(actor))) {
    throw new Error("not authorized");
  }
  return row;
}

function hostBillingOwnerAccountId(row: any, fallback: string): string {
  // Permission and fresh-auth checks follow the actor, but every billing
  // decision must follow the persisted host owner, including for admin calls.
  return `${row?.metadata?.owner ?? ""}`.trim() || fallback;
}

async function loadHostForDestructiveAction(
  id: string,
  account_id?: string,
): Promise<any> {
  const actor = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  await requireLoadedHostPermission({
    row,
    account_id: actor,
    permission: "destructive",
  });
  // (after the permission check, before anything is changed)
  assertHostProviderNotTurnedOff(row.metadata?.machine?.cloud);
  return row;
}

async function loadHostForRootfsManagement(
  id: string,
  account_id?: string,
): Promise<any> {
  const owner = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  if (await isAdmin(owner)) {
    return row;
  }
  // A host without a recorded owner is managed by admins only.
  if (`${row.metadata?.owner ?? ""}`.trim() !== owner) {
    throw new Error("not authorized");
  }
  return row;
}

export { HOST_SOFTWARE_ADMIN_ONLY };

// Checked first, before any host lookup, so that a non-admin learns nothing
// about the host either.
async function assertHostSoftwareAdmin(account_id?: string): Promise<string> {
  const actor = requireAccount(account_id);
  if (!(await isAdmin(actor))) {
    throw new Error(HOST_SOFTWARE_ADMIN_ONLY);
  }
  return actor;
}

// The software lifecycle of a host -- what it runs or boots: upgrades,
// reconciles, rollouts, rollbacks, runtime deployments, rootfs images and the
// connector -- is managed by site admins only, whoever owns the host.
async function loadHostForSoftwareLifecycle(
  id: string,
  account_id?: string,
): Promise<any> {
  const actor = await assertHostSoftwareAdmin(account_id);
  return await loadHostForRootfsManagement(id, actor);
}

const HOST_SOFTWARE_LIFECYCLE_OP_KINDS = new Set<string>([
  HOST_UPGRADE_LRO_KIND,
  HOST_RECONCILE_LRO_KIND,
  HOST_ROLLOUT_MANAGED_COMPONENTS_LRO_KIND,
  HOST_RECONCILE_RUNTIME_DEPLOYMENTS_LRO_KIND,
  HOST_ROLLBACK_RUNTIME_DEPLOYMENTS_LRO_KIND,
]);

// Why a queued host operation must not run, checked again when it runs (an
// operation may have been queued before the software lifecycle became
// admin-only). A lifecycle operation runs only for an admin, or as the
// site's own automatic convergence, which names no software source.
export async function hostSoftwareLifecycleOpRefusal({
  kind,
  account_id,
  input,
}: {
  kind: string;
  account_id?: string;
  input?: any;
}): Promise<string | undefined> {
  if (!HOST_SOFTWARE_LIFECYCLE_OP_KINDS.has(kind)) return undefined;
  if (unsafeHostSoftwareSelection(input)) {
    logger.warn("host software operation with an unsafe version refused", {
      kind,
      account_id,
      host_id: input?.id,
    });
    return UNSAFE_HOST_SOFTWARE_SELECTION;
  }
  if (input?.automatic === true && input?.base_url == null) return undefined;
  if (account_id && (await isAdmin(account_id))) return undefined;
  logger.warn("host software operation refused", {
    kind,
    account_id,
    host_id: input?.id,
  });
  return HOST_SOFTWARE_ADMIN_ONLY;
}

// The host of a software base URL for a log line: never the path or the
// query, and a fixed token for a non-https URL or an address literal.
function softwareBaseUrlHostForLog(value: unknown): string {
  try {
    const parsed = new URL(`${value}`);
    if (parsed.protocol !== "https:") return "non-https";
    if (isIP(parsed.hostname.replace(/^\[|\]$/g, ""))) return "ip-literal";
    return parsed.hostname;
  } catch {
    return "invalid-url";
  }
}

// Every software source an admin chooses is logged.
function logAdminSoftwareBaseUrl({
  account_id,
  host_id,
  base_url,
  entry,
}: {
  account_id?: string;
  host_id?: string;
  base_url?: string;
  entry: string;
}): void {
  if (base_url == null) return;
  logger.warn("host software base url from admin", {
    account_id,
    host_id,
    entry,
    source_host: softwareBaseUrlHostForLog(base_url),
  });
}

async function loadHostForStartStop(
  id: string,
  account_id?: string,
): Promise<any> {
  const actor = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  await requireLoadedHostPermission({
    row,
    account_id: actor,
    permission: "start-stop",
  });
  // (after the permission check, before anything is changed)
  assertHostProviderNotTurnedOff(row.metadata?.machine?.cloud);
  return row;
}

async function loadHostForListing(
  id: string,
  account_id?: string,
): Promise<any> {
  const actor = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  await requireLoadedHostPermission({
    row,
    account_id: actor,
    permission: "view-projects",
  });
  return row;
}

async function loadHostForAvailability(
  id: string,
  account_id?: string,
): Promise<{ row: any; full_view: boolean }> {
  const actor = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  const role = await resolveLoadedHostAccessRole({ row, account_id: actor });
  if (hostAccessRoleCan(role, "view")) {
    return { row, full_view: true };
  }
  const tier = normalizeHostTier(row.tier);
  if (tier == null) {
    throw new Error("not authorized");
  }
  const membership = await loadMembership(actor);
  const userTier = getUserHostTier(membership.entitlements);
  if (userTier < tier) {
    throw new Error("not authorized");
  }
  return { row, full_view: false };
}

async function resolveRemoteHostBayIfAuthoritative(
  host_id: string,
): Promise<string | undefined> {
  const ownership = await resolveHostBay(host_id);
  const bay_id = `${ownership?.bay_id ?? ""}`.trim();
  if (!bay_id || bay_id === getConfiguredBayId()) {
    return;
  }
  return bay_id;
}

type HostProjectsCursor = {
  last_edited: string | null;
  project_id: string;
};

function encodeHostProjectsCursor(cursor: HostProjectsCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64");
}

function decodeHostProjectsCursor(cursor: string): HostProjectsCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64").toString("utf8"),
    ) as HostProjectsCursor;
    if (!parsed?.project_id) {
      throw new Error("missing project_id");
    }
    return {
      project_id: String(parsed.project_id),
      last_edited:
        parsed.last_edited == null ? null : String(parsed.last_edited),
    };
  } catch (err) {
    throw new Error(`invalid cursor: ${err}`);
  }
}

function normalizeHostProjectsLimit(limit?: number): number {
  if (!limit || Number.isNaN(limit)) {
    return HOST_PROJECTS_DEFAULT_LIMIT;
  }
  return Math.max(1, Math.min(HOST_PROJECTS_MAX_LIMIT, Math.floor(limit)));
}

function normalizeDate(value: any): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) return null;
  return date.toISOString();
}

async function markHostActionPending(id: string, action: string) {
  await pool().query(
    `
      UPDATE project_hosts
      SET metadata = jsonb_set(
        jsonb_set(
          jsonb_set(
            jsonb_set(
              COALESCE(metadata, '{}'::jsonb),
              '{last_action}', to_jsonb($2::text)
            ),
            '{last_action_at}', to_jsonb(NOW())
          ),
          '{last_action_status}', to_jsonb('pending'::text)
        ),
        '{last_action_error}', 'null'::jsonb
      ),
      updated=NOW()
      WHERE id=$1 AND deleted IS NULL
    `,
    [id, action],
  );
}

async function setHostDesiredState(
  id: string,
  desiredState: "running" | "stopped",
) {
  await setHostDesiredStateInternalHelper({
    id,
    desiredState,
    updateHostDesiredState: async (id, desiredState) => {
      await pool().query(
        `
          UPDATE project_hosts
          SET metadata = jsonb_set(
                COALESCE(metadata, '{}'::jsonb),
                '{desired_state}',
                to_jsonb($2::text)
              ),
              ${BUMP_DESIRED_STATE_GENERATION},
              updated = NOW()
          WHERE id=$1 AND deleted IS NULL
        `,
        [id, desiredState],
      );
    },
  });
}

async function markHostDeprovisioned(row: any, action: string) {
  await markHostDeprovisionedInternalHelper({
    row,
    action,
    logStatusUpdate,
    revokeProjectHostTokensForHost,
    hasCloudflareTunnel,
    deleteCloudflareTunnel,
    hasDns,
    deleteHostDns,
    releaseHostContentDns,
    alertAdmin: async ({ subject, body }) => {
      await adminAlert({
        subject,
        body,
        dedupMinutes: 60,
        dedupBySubject: true,
      });
    },
    logWarn: (message, payload) => logger.warn(message, payload),
    updateHostDeprovisionedRecord: async ({ row, nextMetadata }) => {
      await pool().query(
        `UPDATE project_hosts
           SET status=$2,
               public_url=NULL,
               internal_url=NULL,
               ssh_server=NULL,
               last_seen=$3,
               metadata=$4,
               ${BUMP_DESIRED_STATE_GENERATION},
               updated=NOW()
        WHERE id=$1 AND deleted IS NULL`,
        [row.id, "deprovisioned", new Date(), nextMetadata],
      );
    },
    markHostProjectsUnprovisioned,
    clearProjectHostMetrics,
    clearHostRuntimeDeployments: async ({ host_id }) => {
      await clearProjectHostRuntimeDeployments({
        scope_type: "host",
        host_id,
      });
    },
    logCloudVmEvent,
    normalizeProviderId,
  });
}

async function markHostProjectsUnprovisioned(host_id: string) {
  await pool().query(
    `
      UPDATE projects
      SET provisioned=FALSE,
          provisioned_checked_at=NOW()
      WHERE host_id=$1
        AND deleted IS NOT TRUE
        AND provisioned IS DISTINCT FROM FALSE
    `,
    [host_id],
  );
}

async function loadHostForView(id: string, account_id?: string): Promise<any> {
  const actor = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  await requireLoadedHostPermission({
    row,
    account_id: actor,
    permission: "view",
  });
  return row;
}

async function loadMembership(account_id: string) {
  return await resolveMembershipForAccount(account_id);
}

function requireCreateHosts(entitlements: any) {
  const canCreate = entitlements?.features?.create_hosts === true;
  if (!canCreate) {
    throw new Error("membership does not allow host creation");
  }
}

function hostActionRequiresInteractiveFreshAuth(cloud?: string): boolean {
  const provider = normalizeProviderId(cloud);
  return !!provider && provider !== "local" && provider !== "self-host";
}

async function maybeRequireFreshAuthForInteractiveHostAction({
  account_id,
  browser_id,
  session_hash,
  required,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  required: boolean;
}): Promise<{
  allow_second_factor_override?: boolean;
  session_hash?: string;
}> {
  const owner = requireAccount(account_id);
  if (!required) {
    return {};
  }
  const resolvedSessionHash = resolveFreshAuthSessionHash({
    account_id: owner,
    browser_id,
    session_hash,
  });
  if (!resolvedSessionHash) {
    throw Object.assign(new Error("fresh auth is required"), {
      code: "fresh_auth_required",
    });
  }
  const auth = await validateHostActionAuth({
    account_id: owner,
    session_hash: resolvedSessionHash,
  });
  return {
    allow_second_factor_override:
      auth.allow_second_factor_override || undefined,
    session_hash: resolvedSessionHash,
  };
}

async function requireDangerousHostMutationAuth({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
}): Promise<void> {
  if (internalAuth === HOST_DANGEROUS_INTERNAL_AUTH) {
    return;
  }
  await requireDangerousSessionAuth({
    account_id,
    browser_id,
    session_hash,
    require_second_factor: true,
  });
}

function currentHostFundingMode(
  metadata: any,
): "account-prepaid" | "account-postpaid" | "site-funded" | undefined {
  const value = `${metadata?.billing?.funding_mode ?? ""}`.trim().toLowerCase();
  if (
    value === "account-prepaid" ||
    value === "account-postpaid" ||
    value === "site-funded"
  ) {
    return value;
  }
  return undefined;
}

function assertHostBillingEnforcementAllowsStart(metadata: any): void {
  const ownerSpendState = `${
    metadata?.billing?.owner_spend_limit_status?.state ?? ""
  }`
    .trim()
    .toLowerCase();
  if (ownerSpendState === "stopped_limit_exceeded") {
    throw Object.assign(
      new Error(
        "owner spend cap must be raised or removed before this dedicated host can be started",
      ),
      {
        code: "owner_host_spend_limit_exceeded",
        details: metadata?.billing?.owner_spend_limit_status,
      },
    );
  }
  const state = `${metadata?.billing?.enforcement?.state ?? ""}`
    .trim()
    .toLowerCase();
  if (
    ![
      "at_risk",
      "draining",
      "stopped_billing_blocked",
      "deprovision_pending",
      "deprovisioned_recoverable",
    ].includes(state)
  ) {
    return;
  }
  throw Object.assign(
    new Error(
      "host billing must be resolved before this dedicated host can be started",
    ),
    {
      code: "host_billing_enforcement_blocked",
      details: metadata?.billing?.enforcement,
    },
  );
}

function normalizeRequestedHostFundingMode(
  value: unknown,
): DedicatedHostFundingMode | undefined {
  if (value == null || value === "") {
    return undefined;
  }
  const normalized = `${value}`.trim().toLowerCase();
  if (
    normalized === "account-prepaid" ||
    normalized === "account-postpaid" ||
    normalized === "site-funded"
  ) {
    return normalized;
  }
  throw new Error(`invalid funding_mode '${value}'`);
}

function hasPositiveDedicatedHostLimit(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

async function assertRequestedHostFundingModeAllowed({
  account_id,
  machine_cloud,
  funding_mode,
}: {
  account_id: string;
  machine_cloud?: string | null;
  funding_mode?: DedicatedHostFundingMode;
}): Promise<void> {
  if (funding_mode == null) {
    if (!isBillableDedicatedHostCloud(machine_cloud)) {
      return;
    }
    const snapshot = await getDedicatedHostPolicySnapshotForAccount({
      account_id,
    });
    if (
      snapshot.funding_mode === "site-funded" &&
      !(await isAdmin(account_id))
    ) {
      throw Object.assign(
        new Error("site-funded dedicated hosts are limited to admins"),
        { code: "site_funded_requires_admin" },
      );
    }
    return;
  }
  if (!isBillableDedicatedHostCloud(machine_cloud)) {
    throw new Error(
      "funding_mode is only supported for billable dedicated cloud hosts",
    );
  }
  if (funding_mode === "site-funded") {
    if (!(await isAdmin(account_id))) {
      throw Object.assign(
        new Error("site-funded dedicated hosts are limited to admins"),
        {
          code: "site_funded_requires_admin",
        },
      );
    }
    return;
  }
  const snapshot = await getDedicatedHostPolicySnapshotForAccount({
    account_id,
  });
  const limits = snapshot.effective_limits ?? {};
  if (
    funding_mode === "account-prepaid" &&
    !(
      hasPositiveDedicatedHostLimit(limits.prepaid_host_usage_limit_5h_usd) ||
      hasPositiveDedicatedHostLimit(limits.prepaid_host_usage_limit_7d_usd)
    )
  ) {
    throw Object.assign(
      new Error(
        "membership tier does not currently configure prepaid dedicated-host spending",
      ),
      { code: "membership_host_spend_not_configured" },
    );
  }
  if (
    funding_mode === "account-postpaid" &&
    !(
      hasPositiveDedicatedHostLimit(limits.credit_spend_limit_5h_usd) ||
      hasPositiveDedicatedHostLimit(limits.credit_spend_limit_7d_usd)
    )
  ) {
    throw Object.assign(
      new Error(
        "membership tier does not currently configure postpaid dedicated-host spending",
      ),
      { code: "membership_host_spend_not_configured" },
    );
  }
}

export { rolloutComponentsForUpgradeResultsInternal as rolloutComponentsForUpgradeResults };

export async function listProjectMaintenanceSchedules(opts: {
  host_id: string;
  active_days?: number;
  limit?: number;
  cursor_project_id?: string;
  project_ids?: string[];
}) {
  return await listHostProjectMaintenanceSchedules(opts);
}

export async function confirmProjectMaintenanceAssignment(opts: {
  host_id: string;
  project_id: string;
  kind: "snapshot" | "backup";
  schedule_revision: string;
  observed_change_at: string | null;
}) {
  return await confirmHostProjectMaintenanceAssignment(opts);
}

export async function reportProjectMaintenance(opts: ProjectMaintenanceReport) {
  await recordProjectMaintenanceStatus(opts);
}

export async function getBackupConfig({
  host_id,
  project_id,
  host_region,
  host_machine,
}: {
  host_id?: string;
  project_id?: string;
  host_region?: string | null;
  host_machine?: HostMachine | null;
}): Promise<ProjectBackupConfig> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  const ownership = await resolveProjectBay(project_id);
  if (ownership?.bay_id && ownership.bay_id !== getConfiguredBayId()) {
    const { rows } = await pool().query<{
      region: string | null;
      metadata: any;
    }>(
      "SELECT region, metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL",
      [host_id],
    );
    const row = rows[0];
    if (!row) {
      throw new Error("host not found");
    }
    return await getInterBayBridge()
      .hostConnection(ownership.bay_id)
      .getBackupConfig({
        host_id,
        project_id,
        host_region: row.region ?? host_region ?? null,
        host_machine: (row.metadata?.machine ??
          host_machine ??
          null) as HostMachine | null,
      });
  }
  return await getBackupConfigLocalInternal({
    host_id,
    project_id,
    host_region,
    host_machine,
  });
}

export { getPressurePolicy } from "@cocalc/server/project-host/pressure-policy";

export async function getBackupConfigLocal({
  host_id,
  project_id,
  host_region,
  host_machine,
}: {
  host_id?: string;
  project_id?: string;
  host_region?: string | null;
  host_machine?: HostMachine | null;
}): Promise<ProjectBackupConfig> {
  return await getBackupConfigLocalInternal({
    host_id,
    project_id,
    host_region,
    host_machine,
  });
}

// Project hosts not yet upgraded still enforce the retired rolling
// created-turn limits, and fall back to 500 (5 hours) and 2000 (7 days) when
// the hub sends none. Send them a value no account reaches. Remove once
// every project host runs a release without those limits. Added at the
// host-facing boundary too, since a bay not yet upgraded may answer for
// another bay's host.
export const RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS = {
  acp_max_created_5h_per_account: 1_000_000_000,
  acp_max_created_7d_per_account: 1_000_000_000,
};

export async function getProjectOwnerEffectiveLimits({
  host_id,
  project_id,
}: {
  host_id?: string;
  project_id?: string;
}): Promise<MembershipEffectiveLimits> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  const ownership = await resolveProjectBay(project_id);
  if (ownership?.bay_id && ownership.bay_id !== getConfiguredBayId()) {
    return {
      ...(await getInterBayBridge()
        .hostConnection(ownership.bay_id)
        .getProjectOwnerEffectiveLimits({
          host_id,
          project_id,
        })),
      ...RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS,
    };
  }
  return await getProjectOwnerEffectiveLimitsLocal({ project_id });
}

export async function getProjectOwnerEffectiveLimitsLocal({
  project_id,
}: {
  host_id?: string;
  project_id?: string;
}): Promise<MembershipEffectiveLimits> {
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  const account_id =
    `${(await getProjectUsageAccountId(project_id)) ?? ""}`.trim();
  if (!account_id) {
    return {};
  }
  const trust = await getAccountProductAccessTrust(account_id);
  if (!trust.trusted) {
    return {
      acp_max_queued_per_account: 0,
      acp_max_queued_per_thread: 0,
      acp_max_running_per_account: 0,
      acp_max_running_per_project: 0,
      ...RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS,
    };
  }
  const resolution = await resolveMembershipForAccount(account_id);
  return {
    ...(resolution.effective_limits ?? {}),
    ...RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS,
  };
}

export async function getAccountEffectiveLimits({
  host_id,
  account_id,
}: {
  host_id?: string;
  account_id?: string;
}): Promise<MembershipEffectiveLimits> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  const accountId = `${account_id ?? ""}`.trim();
  if (!accountId) {
    throw new Error("account_id must be specified");
  }
  const location = await resolveAccountHomeBay({
    account_id: accountId,
    user_account_id: accountId,
  });
  const homeBayId =
    `${location.home_bay_id ?? ""}`.trim() || getConfiguredBayId();
  if (homeBayId !== getConfiguredBayId()) {
    return {
      ...(await getInterBayBridge()
        .hostConnection(homeBayId)
        .getAccountEffectiveLimits({
          host_id,
          account_id: accountId,
        })),
      ...RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS,
    };
  }
  return await getAccountEffectiveLimitsLocal({ account_id: accountId });
}

export async function getAccountEffectiveLimitsLocal({
  account_id,
}: {
  host_id?: string;
  account_id?: string;
}): Promise<MembershipEffectiveLimits> {
  const accountId = `${account_id ?? ""}`.trim();
  if (!accountId) {
    throw new Error("account_id must be specified");
  }
  const trust = await getAccountProductAccessTrust(accountId);
  if (!trust.trusted) {
    return {
      acp_max_queued_per_account: 0,
      acp_max_queued_per_thread: 0,
      acp_max_running_per_account: 0,
      acp_max_running_per_project: 0,
      ...RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS,
    };
  }
  const resolution = await resolveMembershipForAccount(accountId);
  return {
    ...(resolution.effective_limits ?? {}),
    ...RETIRED_CREATED_TURN_LIMITS_FOR_OLD_HOSTS,
  };
}

function nonnegativeInteger(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

function optionalString(value: unknown, maxLength: number): string | undefined {
  const trimmed = `${value ?? ""}`.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

export async function recordAcpAdmissionDenial({
  host_id,
  project_id,
  account_id,
  path,
  thread_id,
  limit,
  current,
  maximum,
  source,
  time,
}: AcpAdmissionDenialRecord): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  const ownership = await resolveProjectBay(project_id);
  if (ownership?.bay_id && ownership.bay_id !== getConfiguredBayId()) {
    await getInterBayBridge()
      .hostConnection(ownership.bay_id)
      .recordAcpAdmissionDenial({
        host_id,
        project_id,
        account_id,
        path,
        thread_id,
        limit,
        current,
        maximum,
        source,
        time,
      });
    return;
  }
  await recordAcpAdmissionDenialLocal({
    host_id,
    project_id,
    account_id,
    path,
    thread_id,
    limit,
    current,
    maximum,
    source,
    time,
  });
}

export async function recordAcpAdmissionDenialLocal({
  host_id,
  project_id,
  account_id,
  path,
  thread_id,
  limit,
  current,
  maximum,
  source,
  time,
}: AcpAdmissionDenialRecord): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
  });
  await centralLog({
    event: "acp_admission_denied",
    value: {
      host_id,
      project_id,
      account_id: optionalString(account_id, 80),
      path: optionalString(path, 1024),
      thread_id: optionalString(thread_id, 256),
      limit: optionalString(limit, 80),
      current: nonnegativeInteger(current),
      maximum: nonnegativeInteger(maximum),
      source: optionalString(source, 80) ?? "unknown",
      time:
        typeof time === "number" && Number.isFinite(time)
          ? new Date(time).toISOString()
          : new Date().toISOString(),
    },
  });
}

export async function recordServiceAdmissionDenial({
  host_id,
  project_id,
  ...event
}: ServiceAdmissionDenialRecord): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  const ownership = await resolveProjectBay(project_id);
  if (ownership?.bay_id && ownership.bay_id !== getConfiguredBayId()) {
    await getInterBayBridge()
      .hostConnection(ownership.bay_id)
      .recordServiceAdmissionDenial({
        host_id,
        project_id,
        ...event,
      });
    return;
  }
  await recordServiceAdmissionDenialLocal({
    host_id,
    project_id,
    ...event,
  });
}

export async function recordServiceAdmissionDenialLocal({
  host_id,
  project_id,
  ...event
}: ServiceAdmissionDenialRecord): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
  });
  await recordServiceAdmissionDenialCentralLog({
    host_id,
    project_id,
    ...event,
  });
}

export async function recordServiceAdmissionNearLimit({
  host_id,
  project_id,
  ...event
}: ServiceAdmissionDenialRecord): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  const ownership = await resolveProjectBay(project_id);
  if (ownership?.bay_id && ownership.bay_id !== getConfiguredBayId()) {
    await getInterBayBridge()
      .hostConnection(ownership.bay_id)
      .recordServiceAdmissionNearLimit({
        host_id,
        project_id,
        ...event,
      });
    return;
  }
  await recordServiceAdmissionNearLimitLocal({
    host_id,
    project_id,
    ...event,
  });
}

export async function recordServiceAdmissionNearLimitLocal({
  host_id,
  project_id,
  ...event
}: ServiceAdmissionDenialRecord): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
  });
  await recordServiceAdmissionNearLimitCentralLog({
    host_id,
    project_id,
    ...event,
  });
}

export async function recordProjectBackup({
  host_id,
  project_id,
  time,
  generation,
}: {
  host_id?: string;
  project_id: string;
  time: Date;
  generation?: number | null;
}): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  await recordProjectBackupLocalInternal({
    host_id,
    project_id,
    time,
    generation,
  });
}

export async function recordProjectBackupIndex({
  host_id,
  project_id,
  backup_id,
  backup_time,
  status,
  storage_backend,
  object_key,
  compression,
  sqlite_bytes,
  object_bytes,
  sha256,
  error,
}: {
  host_id?: string;
  project_id: string;
  backup_id: string;
  backup_time: Date | string;
  status: "complete" | "failed";
  storage_backend?: "r2-object-store";
  object_key?: string | null;
  compression?: string | null;
  sqlite_bytes?: number | null;
  object_bytes?: number | null;
  sha256?: string | null;
  error?: string | null;
}): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  await recordProjectBackupIndexLocalInternal({
    host_id,
    project_id,
    backup_id,
    backup_time,
    status,
    storage_backend,
    object_key,
    compression,
    sqlite_bytes,
    object_bytes,
    sha256,
    error,
  });
}

export async function getProjectBackupIndexes({
  host_id,
  project_id,
}: {
  host_id?: string;
  project_id: string;
}): Promise<ProjectBackupIndexRecord[]> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  return await getProjectBackupIndexesLocalInternal({ host_id, project_id });
}

export async function syncProjectBackupIndexes({
  host_id,
  project_id,
  backup_ids,
}: {
  host_id?: string;
  project_id: string;
  backup_ids: string[];
}): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  await syncProjectBackupIndexesLocalInternal({
    host_id,
    project_id,
    backup_ids,
  });
}

export async function deleteProjectBackupIndex({
  host_id,
  project_id,
  backup_id,
}: {
  host_id?: string;
  project_id: string;
  backup_id: string;
}): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  await deleteProjectBackupIndexLocalInternal({
    host_id,
    project_id,
    backup_id,
  });
}

export async function touchProject({
  host_id,
  project_id,
  account_id,
  account_ids,
}: {
  host_id?: string;
  project_id: string;
  account_id?: string;
  account_ids?: string[];
}): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  const activeAccountIds = Array.from(
    new Set(
      [account_id, ...(account_ids ?? [])].filter(
        (id): id is string => typeof id === "string" && isValidUUID(id),
      ),
    ),
  );
  const activeByAccount = Object.fromEntries(
    activeAccountIds.map((account_id) => [account_id, new Date()]),
  );
  await ensureProjectChangeTrackingColumns();
  const { rowCount } = await pool().query(
    `
      UPDATE projects
      SET last_edited=NOW(),
          last_changed=NOW(),
          last_active=CASE
            WHEN $3::JSONB = '{}'::JSONB THEN last_active
            ELSE COALESCE(last_active, '{}'::JSONB) || COALESCE(
              (
                SELECT jsonb_object_agg(active.key, active.value)
                  FROM jsonb_each($3::JSONB) AS active(key, value)
                 WHERE users ? active.key
              ),
              '{}'::JSONB
            )
          END
      WHERE project_id=$1
        AND host_id=$2
        AND deleted IS NOT true
        AND (
          $4::TEXT[] = '{}'::TEXT[]
          OR EXISTS (
            SELECT 1
              FROM unnest($4::TEXT[]) AS active_account_id
             WHERE users ? active_account_id
          )
        )
    `,
    [project_id, host_id, JSON.stringify(activeByAccount), activeAccountIds],
  );
  if (!rowCount) {
    logger.debug("touchProject ignored (host mismatch)", {
      host_id,
      project_id,
    });
    return;
  }
  await appendProjectOutboxEventForProject({
    event_type: "project.summary_changed",
    project_id,
    default_bay_id: getConfiguredBayId(),
  });
  await publishProjectAccountFeedEventsBestEffort({
    project_id,
    default_bay_id: getConfiguredBayId(),
  });
}

// An agent turn is running on the project's host. Unlike touchProject this
// moves last_edited only: a running turn is activity, not a content change
// (last_changed drives backups) and not any account's own activity
// (last_active). With summary, the project's summary event is queued in the
// same transaction, so collaborators' project lists (fed by the outbox, not
// by this table) get the new last_edited; the host sends it at the start and
// end of a turn and at most every 30 minutes in between.
export async function touchProjectActivity({
  host_id,
  project_id,
  summary,
}: {
  host_id?: string;
  project_id: string;
  summary?: boolean;
}): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!isValidUUID(project_id)) {
    throw new Error("project_id must be a valid uuid");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      `UPDATE projects
          SET last_edited=NOW()
        WHERE project_id=$1
          AND host_id=$2
          AND deleted IS NOT true`,
      [project_id, host_id],
    );
    if (rowCount && summary === true) {
      await appendProjectOutboxEventForProject({
        db: client,
        event_type: "project.summary_changed",
        project_id,
        default_bay_id: getConfiguredBayId(),
      });
    }
    await client.query("COMMIT");
    if (!rowCount) {
      logger.debug("touchProjectActivity ignored (host mismatch)", {
        host_id,
        project_id,
      });
    }
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function markProjectChanged({
  host_id,
  project_id,
  changed_at,
  generation,
}: {
  host_id?: string;
  project_id: string;
  changed_at?: Date | string | null;
  generation?: number | null;
}): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  const updated = await markProjectChangedLocalInternal({
    host_id,
    project_id,
    changed_at,
    generation,
  });
  if (!updated) {
    logger.debug("markProjectChanged ignored (host mismatch)", {
      host_id,
      project_id,
    });
  }
}

export async function getManagedRootfsReleaseArtifact({
  host_id,
  image,
}: {
  host_id?: string;
  image: string;
}) {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  return await getManagedRootfsReleaseArtifactInternal({
    host_id,
    image,
  });
}

export async function recordManagedRootfsReleaseReplica({
  host_id,
  image,
  upload,
}: {
  host_id?: string;
  image: string;
  upload: Extract<RootfsUploadedArtifactResult, { backend: "rustic" }>;
}) {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  return await recordManagedRootfsReleaseReplicaInternal({ image, upload });
}

export async function listManagedRootfsReleaseLifecycle({
  host_id,
  images,
}: {
  host_id?: string;
  images: string[];
}): Promise<HostManagedRootfsReleaseLifecycle[]> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  return await listManagedRootfsReleaseLifecycleInternal({
    images: images ?? [],
  });
}

export async function claimPendingCopies({
  host_id,
  project_id,
  limit,
}: {
  host_id?: string;
  project_id?: string;
  limit?: number;
}): Promise<ProjectCopyRow[]> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  return await claimPendingCopiesDb({ host_id, project_id, limit });
}

export async function getProjectStartMetadata({
  host_id,
  project_id,
}: {
  host_id?: string;
  project_id: string;
}): Promise<{
  title?: string;
  users?: any;
  image?: string;
  authorized_keys?: string;
  run_quota?: any;
  run_quota_revision?: number;
  runtime_lifecycle_revision?: number;
  users_revision?: number;
  env?: ProjectEnv;
  autostart_enabled?: boolean | null;
  project_secrets_cache?: ProjectSecretsRuntimeCache;
}> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  // Routed to the project's owning bay (see @cocalc/conat/hub/api/routes).
  const metadata = await getProjectStartMetadataLocal({
    host_id,
    project_id,
    allowMissing: true,
  });
  if (metadata) {
    return metadata;
  }
  throw new Error(
    `project ${project_id} is not assigned to host ${host_id} or is unavailable`,
  );
}

async function getProjectStartMetadataLocal({
  host_id,
  project_id,
  allowMissing = false,
}: {
  host_id?: string;
  project_id: string;
  allowMissing?: boolean;
}): Promise<{
  title?: string;
  users?: any;
  image?: string;
  authorized_keys?: string;
  run_quota?: any;
  run_quota_revision?: number;
  runtime_lifecycle_revision?: number;
  users_revision?: number;
  env?: ProjectEnv;
  autostart_enabled?: boolean | null;
  project_secrets_cache?: ProjectSecretsRuntimeCache;
} | null> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  let rows: any[];
  try {
    ({ rows } = await pool().query(
      `SELECT title, users, rootfs_image AS image, run_quota,
              COALESCE(run_quota_revision, 0)::bigint AS run_quota_revision,
              COALESCE(runtime_lifecycle_revision, 0)::bigint AS runtime_lifecycle_revision,
              COALESCE(runtime_authority_revision, 0)::bigint AS users_revision, env,
              autostart_enabled
         FROM projects
        WHERE project_id=$1
          AND host_id=$2
          AND deleted IS NOT true
        LIMIT 1`,
      [project_id, host_id],
    ));
  } catch (err) {
    if ((err as { code?: string })?.code !== "42703") {
      throw err;
    }
    ({ rows } = await pool().query(
      `SELECT title, users, rootfs_image AS image, run_quota, env,
              autostart_enabled
         FROM projects
        WHERE project_id=$1
          AND host_id=$2
          AND deleted IS NOT true
        LIMIT 1`,
      [project_id, host_id],
    ));
  }
  const row = rows[0];
  if (!row) {
    if (allowMissing) {
      return null;
    }
    throw new Error(
      `project ${project_id} is not assigned to host ${host_id} or is unavailable`,
    );
  }
  const keys = await sshKeys(project_id);
  const authorized_keys = Object.values(keys)
    .map((key: any) => key.value)
    .join("\n");
  const image = `${row.image ?? ""}`.trim() || DEFAULT_PROJECT_IMAGE;
  return {
    title: row.title ?? undefined,
    users: row.users ?? undefined,
    image,
    authorized_keys: authorized_keys || undefined,
    run_quota: row.run_quota ?? undefined,
    run_quota_revision: Number(row.run_quota_revision ?? 0),
    runtime_lifecycle_revision: Number(row.runtime_lifecycle_revision ?? 0),
    ...(row.users_revision == null
      ? {}
      : { users_revision: Number(row.users_revision) }),
    env: row.env ?? undefined,
    autostart_enabled: row.autostart_enabled,
    project_secrets_cache: await getProjectSecretsRuntimeCache({ project_id }),
  };
}

export async function updateCopyStatus({
  host_id,
  copy_id,
  src_project_id,
  src_path,
  dest_project_id,
  dest_path,
  status,
  last_error,
}: {
  host_id?: string;
  copy_id?: string;
  src_project_id?: string;
  src_path?: string;
  dest_project_id?: string;
  dest_path?: string;
  status: ProjectCopyState;
  last_error?: string;
}): Promise<void> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (
    !copy_id &&
    (!src_project_id || !src_path || !dest_project_id || !dest_path)
  ) {
    throw new Error("copy_id or copy key must be specified");
  }
  await updateCopyStatusDb({
    copy_id,
    key: {
      src_project_id: src_project_id ?? "",
      src_path: src_path ?? "",
      dest_project_id: dest_project_id ?? "",
      dest_path: dest_path ?? "",
    },
    status,
    last_error,
  });
}

async function assertHostCredentialProjectAccess({
  host_id,
  project_id,
  owner_account_id,
}: {
  host_id: string;
  project_id: string;
  owner_account_id?: string;
}): Promise<string> {
  const { rows, rowCount } = await pool().query<{
    owning_bay_id: string | null;
  }>(
    `
      SELECT owning_bay_id
      FROM projects
      WHERE project_id=$1
        AND host_id=$2
        AND deleted IS NOT true
        AND ($3::text IS NULL OR users ? $3::text)
      LIMIT 1
    `,
    [project_id, host_id, owner_account_id ?? null],
  );
  if (!rowCount) {
    if (owner_account_id) {
      const reference = await resolveProjectReferenceAllowRemote({
        account_id: owner_account_id,
        project_id,
        warmRoute: false,
      });
      if (reference?.host_id === host_id) {
        return reference.owning_bay_id ?? getConfiguredBayId();
      }
    }
    // Project hosts match this text (credentialLookupError, HUB_REASON_PATTERNS).
    throw new Error("host is not authorized for this credential project");
  }
  return rows[0]?.owning_bay_id ?? getConfiguredBayId();
}

async function restrictedBrowserSessionExpiration({
  account_id,
  session_hash,
}: {
  account_id: string;
  session_hash?: string;
}): Promise<number | undefined> {
  if (!session_hash) return;
  const session = await getCurrentAuthSessionForSessionHash({
    account_id,
    session_hash,
  });
  if (session.metadata?.testing_account !== true) return;
  const expiresAtMs = new Date(session.expire ?? 0).valueOf();
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new Error("testing browser session has expired");
  }
  return Math.floor(expiresAtMs / 1000);
}

export async function issueProjectHostAuthToken({
  account_id,
  session_hash,
  host_id,
  project_id,
  public_directory_share_id,
  ttl_seconds,
}: {
  account_id?: string;
  session_hash?: string;
  host_id: string;
  project_id?: string;
  public_directory_share_id?: string;
  ttl_seconds?: number;
}): Promise<{
  host_id: string;
  token: string;
  expires_at: number;
}> {
  const owner = requireAccount(account_id);
  const browser_session_exp_s = await restrictedBrowserSessionExpiration({
    account_id: owner,
    session_hash,
  });
  const hostBay = await resolveHostBay(host_id);
  if (hostBay && hostBay.bay_id !== getConfiguredBayId()) {
    const request = {
      account_id: owner,
      host_id,
      project_id,
      ttl_seconds,
      ...(browser_session_exp_s == null ? {} : { browser_session_exp_s }),
      ...(public_directory_share_id ? { public_directory_share_id } : {}),
    };
    return await getInterBayBridge()
      .projectHostAuthToken(hostBay.bay_id)
      .issue(request);
  }
  return await issueProjectHostAuthTokenLocal({
    account_id: owner,
    host_id,
    project_id,
    public_directory_share_id,
    ttl_seconds,
    browser_session_exp_s,
  });
}

export async function issueProjectContentUrl({
  account_id,
  session_hash,
  project_id,
  path,
}: {
  account_id?: string;
  session_hash?: string;
  project_id: string;
  path: string;
}): Promise<ProjectContentUrl> {
  const owner = requireAccount(account_id);
  const browser_session_exp_s = await restrictedBrowserSessionExpiration({
    account_id: owner,
    session_hash,
  });
  return await issueProjectContentUrlLocal({
    account_id: owner,
    project_id,
    path,
    browser_session_exp_s,
  });
}

export async function issueProjectAppUrl({
  account_id,
  session_hash,
  project_id,
  path,
  app_id,
  root,
}: {
  account_id?: string;
  session_hash?: string;
  project_id: string;
  path: string;
  app_id?: string;
  root?: boolean;
}): Promise<ProjectContentUrl> {
  const owner = requireAccount(account_id);
  const browser_session_exp_s = await restrictedBrowserSessionExpiration({
    account_id: owner,
    session_hash,
  });
  return await issueProjectAppUrlLocal({
    account_id: owner,
    project_id,
    path,
    app_id,
    browser_session_exp_s,
    root: root === true,
  });
}

export async function issueProjectAppFrameUrl({
  account_id,
  session_hash,
  project_id,
  path,
  app_id,
  root,
}: {
  account_id?: string;
  session_hash?: string;
  project_id: string;
  path: string;
  app_id?: string;
  root?: boolean;
}): Promise<ProjectContentUrl> {
  const owner = requireAccount(account_id);
  const browser_session_exp_s = await restrictedBrowserSessionExpiration({
    account_id: owner,
    session_hash,
  });
  return await issueProjectAppUrlLocal({
    account_id: owner,
    project_id,
    path,
    app_id,
    browser_session_exp_s,
    root: root === true,
    frame: true,
  });
}

export async function revokeProjectContentLinks({
  account_id,
  project_id,
}: {
  account_id?: string;
  project_id: string;
}): Promise<RevokedProjectContentLinks> {
  return await revokeProjectContentLinksLocal({
    account_id: requireAccount(account_id),
    project_id,
    syncHost: async (project_id) =>
      await syncProjectUsersOnHost({ project_id }),
  });
}

export async function issueProjectHostAuthTokenLocal({
  account_id,
  actor,
  host_id,
  project_id,
  public_directory_share_id,
  ttl_seconds,
  browser_session_exp_s,
}: {
  account_id?: string;
  actor?: "account" | "hub";
  host_id: string;
  project_id?: string;
  public_directory_share_id?: string;
  ttl_seconds?: number;
  browser_session_exp_s?: number;
}): Promise<{
  host_id: string;
  token: string;
  expires_at: number;
}> {
  if (actor === "hub") {
    return await issueProjectHostHubAuthTokenInternalHelper({
      host_id,
      ttl_seconds,
    });
  }
  const owner = requireAccount(account_id);
  return await issueProjectHostAuthTokenLocalHelper({
    account_id: owner,
    host_id,
    project_id,
    public_directory_share_id,
    ttl_seconds,
    browser_session_exp_s,
    loadHostForListing,
  });
}

export async function issueProjectHostAgentAuthToken({
  host_id,
  account_id,
  project_id,
  ttl_seconds,
  session_id,
}: {
  host_id?: string;
  account_id: string;
  project_id: string;
  ttl_seconds?: number;
  session_id?: string;
}): Promise<{
  host_id: string;
  token: string;
  expires_at: number;
}> {
  const resolvedHostId = `${host_id ?? ""}`.trim();
  if (!resolvedHostId) {
    throw new Error("host_id must be specified");
  }
  return await issueProjectHostAgentAuthTokenInternalHelper({
    host_id: resolvedHostId,
    account_id,
    project_id,
    ttl_seconds,
    session_id,
  });
}

export function normalizeExternalCredentialSelector({
  provider,
  kind,
  scope,
  owner_account_id,
  project_id,
  organization_id,
}: {
  provider: string;
  kind: string;
  scope: ExternalCredentialScope;
  owner_account_id?: string;
  project_id?: string;
  organization_id?: string;
}) {
  const normalizedProvider = `${provider ?? ""}`.trim().toLowerCase();
  const normalizedKind = `${kind ?? ""}`.trim().toLowerCase();
  const normalizedScope = `${scope ?? ""}`
    .trim()
    .toLowerCase() as ExternalCredentialScope;
  if (!normalizedProvider) throw new Error("provider must be specified");
  if (!normalizedKind) throw new Error("kind must be specified");
  // Agent memory is reachable only through its dedicated APIs, which enforce
  // the account's opt-in and validation.
  if (normalizedProvider === "cocalc" && normalizedKind === "agent-memory")
    throw new Error("agent memory is not available through this API");
  // Connector tokens reach a project only as per-turn access tokens.
  if (isCliConnectorCredentialKind(normalizedKind))
    throw new Error("connector credentials are not available through this API");
  if (
    normalizedScope !== "account" &&
    normalizedScope !== "project" &&
    normalizedScope !== "organization" &&
    normalizedScope !== "site"
  ) {
    throw new Error(`unsupported scope '${scope}'`);
  }
  if (normalizedScope === "site") {
    throw new Error("site scope is not writable via host API");
  }
  return {
    provider: normalizedProvider,
    kind: normalizedKind,
    scope: normalizedScope,
    owner_account_id,
    project_id,
    organization_id,
  };
}

function assertExternalCredentialId(id: string | undefined): void {
  if (id != null && !isValidUUID(id)) {
    throw new Error("credential_id must be a UUID");
  }
}

// A refusal is logged here, where the error's own text may be kept: the
// calling host shows only a fixed reason (project-host codex-auth-registry).
// Never the payload or metadata.
export async function upsertExternalCredential(
  opts: Parameters<typeof upsertExternalCredentialUnlogged>[0],
): Promise<{ id: string; created: boolean }> {
  try {
    return await upsertExternalCredentialUnlogged(opts);
  } catch (err) {
    logger.warn("hosts.upsertExternalCredential refused", {
      host_id: opts?.host_id,
      project_id: opts?.project_id,
      provider: opts?.selector?.provider,
      kind: opts?.selector?.kind,
      scope: opts?.selector?.scope,
      owner_account_id: opts?.selector?.owner_account_id,
      credential_id: opts?.credential_id,
      create: opts?.create,
      err: `${(err as any)?.message ?? err}`,
    });
    throw err;
  }
}

async function upsertExternalCredentialUnlogged({
  host_id,
  project_id,
  selector,
  payload,
  metadata,
  credential_id,
  create,
  max_active,
  deduplicate_metadata,
  expected_payload_sha256,
}: {
  host_id?: string;
  project_id: string;
  selector: {
    provider: string;
    kind: string;
    scope: ExternalCredentialScope;
    owner_account_id?: string;
    project_id?: string;
    organization_id?: string;
  };
  payload: string;
  metadata?: Record<string, any>;
  credential_id?: string;
  create?: boolean;
  max_active?: number;
  deduplicate_metadata?: { key: string; value: string };
  expected_payload_sha256?: string;
}): Promise<{ id: string; created: boolean }> {
  assertExternalCredentialId(credential_id);
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  if (!selector) {
    throw new Error("selector must be specified");
  }

  const normalized = normalizeExternalCredentialSelector(selector);
  const selectorProjectId =
    normalized.project_id ??
    (normalized.scope === "project" ? project_id : undefined);
  if (normalized.scope === "account" && !normalized.owner_account_id) {
    throw new Error("owner_account_id must be specified for account scope");
  }
  if (normalized.scope === "organization" && !normalized.organization_id) {
    throw new Error("organization_id must be specified for organization scope");
  }
  if (normalized.scope === "project" && !selectorProjectId) {
    throw new Error("project_id must be specified for project scope");
  }

  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id: normalized.owner_account_id,
  });
  if (selectorProjectId && selectorProjectId !== project_id) {
    await assertHostCredentialProjectAccess({
      host_id,
      project_id: selectorProjectId,
      owner_account_id: normalized.owner_account_id,
    });
  }

  const routedSelector = {
    provider: normalized.provider,
    kind: normalized.kind,
    scope: normalized.scope,
    owner_account_id: normalized.owner_account_id,
    project_id: selectorProjectId,
    organization_id: normalized.organization_id,
  };
  const isAccountSubscription =
    routedSelector.provider === "openai" &&
    routedSelector.kind === CODEX_SUBSCRIPTION_KIND &&
    routedSelector.scope === "account";
  const safeMetadata = { ...(metadata ?? {}) };
  if (isAccountSubscription) {
    delete safeMetadata[CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY];
  }
  if (credential_id) {
    const existing = await getExternalCredentialByIdRouted({
      id: credential_id,
      selector: routedSelector,
      touchLastUsed: false,
    });
    if (!existing) throw new Error("credential is unavailable");
    if (
      isAccountSubscription &&
      existing.metadata?.provider_account_id &&
      safeMetadata.provider_account_id !== existing.metadata.provider_account_id
    ) {
      throw new Error(
        "reconnect must use the same ChatGPT account; add a new subscription instead",
      );
    }
    const updated = await updateExternalCredentialByIdRouted({
      id: credential_id,
      selector: routedSelector,
      payload,
      metadata: safeMetadata,
      expected_payload_sha256,
    });
    if (!updated) throw new Error("credential is unavailable");
    return { id: credential_id, created: false };
  }
  if (create) {
    return await createExternalCredentialRouted({
      selector: routedSelector,
      payload,
      metadata: safeMetadata,
      maxActive: max_active,
      deduplicateMetadata: deduplicate_metadata,
      defaultMetadataKey: isAccountSubscription
        ? CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY
        : undefined,
    });
  }
  if (isAccountSubscription) {
    const currentDefault = await ensureDefaultExternalCredentialRouted({
      selector: routedSelector,
      metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
    });
    if (currentDefault) {
      const updated = await updateExternalCredentialByIdRouted({
        id: currentDefault.id,
        selector: routedSelector,
        payload,
        metadata: safeMetadata,
        revive: currentDefault.revoked != null,
      });
      if (!updated) throw new Error("credential is unavailable");
      return { id: currentDefault.id, created: false };
    }
    const historic = await listAccountExternalCredentialsRouted({
      owner_account_id: routedSelector.owner_account_id!,
      provider: routedSelector.provider,
      kind: routedSelector.kind,
      scope: "account",
      includeRevoked: true,
    });
    if (historic.length) {
      throw new Error("default credential is unavailable");
    }
    const created = await createExternalCredentialRouted({
      selector: routedSelector,
      payload,
      metadata: safeMetadata,
      maxActive: max_active ?? 10,
      deduplicateMetadata: deduplicate_metadata,
      defaultMetadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
    });
    await ensureDefaultExternalCredentialRouted({
      selector: routedSelector,
      metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
    });
    return created;
  }
  const result = await upsertExternalCredentialRouted({
    selector: routedSelector,
    payload,
    metadata: safeMetadata,
  });
  return result;
}

export async function getAgentMemoryContext({
  host_id,
  project_id,
  owner_account_id,
  chat_path,
  thread_id,
  report_off,
}: {
  host_id?: string;
  project_id: string;
  owner_account_id: string;
  chat_path?: string;
  thread_id?: string;
  report_off?: boolean;
}): Promise<{
  notes: number;
  index: string;
  off?: true;
  /** The account's note limit (its membership may raise it). */
  max_notes?: number;
} | null> {
  if (!host_id) throw new Error("host_id must be specified");
  if (!project_id) throw new Error("project_id must be specified");
  if (!isValidUUID(owner_account_id))
    throw new Error("owner_account_id must be a UUID");
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id,
  });
  const { withMemoryHome } = await import("@cocalc/server/agents/memory-home");
  // The registered agent of this chat thread, if any: its own scope comes
  // first in the index. Identities live with the project, on this bay.
  let agent: { agent_id: string; name: string } | undefined;
  if (typeof chat_path === "string" && typeof thread_id === "string") {
    try {
      const { agentStore } = await import("@cocalc/server/agents/store");
      const identity = await agentStore().find(
        project_id,
        chat_path,
        thread_id,
      );
      if (identity)
        agent = { agent_id: identity.agent_id, name: identity.name };
    } catch (err) {
      logger.debug("agent memory context: no agent identity", {
        project_id,
        err: `${err}`,
      });
    }
  }
  return (
    (await withMemoryHome(owner_account_id, {
      kind: "turn-index",
      project_id,
      ...(agent ? { agent } : {}),
      ...(report_off === true ? { report_off: true } : {}),
    })) ?? null
  );
}

export async function getExternalCredential({
  host_id,
  project_id,
  selector,
  credential_id,
}: {
  host_id?: string;
  project_id: string;
  selector: {
    provider: string;
    kind: string;
    scope: ExternalCredentialScope;
    owner_account_id?: string;
    project_id?: string;
    organization_id?: string;
  };
  credential_id?: string;
}): Promise<
  | {
      id: string;
      payload: string;
      metadata: Record<string, any>;
      created: Date;
      updated: Date;
      revoked: Date | null;
      last_used: Date | null;
    }
  | undefined
> {
  assertExternalCredentialId(credential_id);
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  if (!selector) {
    throw new Error("selector must be specified");
  }

  const normalized = normalizeExternalCredentialSelector(selector);
  const selectorProjectId =
    normalized.project_id ??
    (normalized.scope === "project" ? project_id : undefined);
  if (normalized.scope === "account" && !normalized.owner_account_id) {
    throw new Error("owner_account_id must be specified for account scope");
  }
  if (normalized.scope === "organization" && !normalized.organization_id) {
    throw new Error("organization_id must be specified for organization scope");
  }
  if (normalized.scope === "project" && !selectorProjectId) {
    throw new Error("project_id must be specified for project scope");
  }

  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id: normalized.owner_account_id,
  });
  if (selectorProjectId && selectorProjectId !== project_id) {
    await assertHostCredentialProjectAccess({
      host_id,
      project_id: selectorProjectId,
      owner_account_id: normalized.owner_account_id,
    });
  }

  const routedSelector = {
    provider: normalized.provider,
    kind: normalized.kind,
    scope: normalized.scope,
    owner_account_id: normalized.owner_account_id,
    project_id: selectorProjectId,
    organization_id: normalized.organization_id,
  };
  let resolvedCredentialId = credential_id;
  if (
    !resolvedCredentialId &&
    routedSelector.provider === "openai" &&
    routedSelector.kind === CODEX_SUBSCRIPTION_KIND &&
    routedSelector.scope === "account"
  ) {
    resolvedCredentialId = (
      await ensureDefaultExternalCredentialRouted({
        selector: routedSelector,
        metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
      })
    )?.id;
  }
  const isDefaultSubscriptionLookup =
    !credential_id &&
    routedSelector.provider === "openai" &&
    routedSelector.kind === CODEX_SUBSCRIPTION_KIND &&
    routedSelector.scope === "account";
  if (isDefaultSubscriptionLookup && !resolvedCredentialId) {
    return undefined;
  }
  const result = resolvedCredentialId
    ? await getExternalCredentialByIdRouted({
        id: resolvedCredentialId,
        selector: routedSelector,
      })
    : await getExternalCredentialRouted({ selector: routedSelector });
  if (!result) {
    return undefined;
  }
  return {
    id: result.id,
    payload: result.payload,
    metadata: result.metadata,
    created: result.created,
    updated: result.updated,
    revoked: result.revoked,
    last_used: result.last_used,
  };
}

export async function refreshCodexSubscriptionAuth({
  host_id,
  project_id,
  owner_account_id,
  credential_id,
  previous_access_token_hash,
}: {
  host_id?: string;
  project_id: string;
  owner_account_id: string;
  credential_id?: string;
  previous_access_token_hash: string;
}): Promise<{
  payload: string;
  updated: Date;
  refreshed: boolean;
}> {
  assertExternalCredentialId(credential_id);
  if (!host_id) throw new Error("host_id must be specified");
  if (!project_id) throw new Error("project_id must be specified");
  if (!owner_account_id) {
    throw new Error("owner_account_id must be specified");
  }
  if (!/^[a-f0-9]{64}$/i.test(previous_access_token_hash)) {
    throw new Error("previous_access_token_hash must be a SHA-256 hash");
  }
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id,
  });
  return await refreshCodexSubscriptionAuthRouted({
    owner_account_id,
    credential_id,
    previous_access_token_hash,
  });
}

export async function hasExternalCredential({
  host_id,
  project_id,
  selector,
  credential_id,
}: {
  host_id?: string;
  project_id: string;
  selector: {
    provider: string;
    kind: string;
    scope: ExternalCredentialScope;
    owner_account_id?: string;
    project_id?: string;
    organization_id?: string;
  };
  credential_id?: string;
}): Promise<boolean> {
  assertExternalCredentialId(credential_id);
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  if (!selector) {
    throw new Error("selector must be specified");
  }

  const normalized = normalizeExternalCredentialSelector(selector);
  const selectorProjectId =
    normalized.project_id ??
    (normalized.scope === "project" ? project_id : undefined);
  if (normalized.scope === "account" && !normalized.owner_account_id) {
    throw new Error("owner_account_id must be specified for account scope");
  }
  if (normalized.scope === "organization" && !normalized.organization_id) {
    throw new Error("organization_id must be specified for organization scope");
  }
  if (normalized.scope === "project" && !selectorProjectId) {
    throw new Error("project_id must be specified for project scope");
  }

  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id: normalized.owner_account_id,
  });
  if (selectorProjectId && selectorProjectId !== project_id) {
    await assertHostCredentialProjectAccess({
      host_id,
      project_id: selectorProjectId,
      owner_account_id: normalized.owner_account_id,
    });
  }

  const routedSelector = {
    provider: normalized.provider,
    kind: normalized.kind,
    scope: normalized.scope,
    owner_account_id: normalized.owner_account_id,
    project_id: selectorProjectId,
    organization_id: normalized.organization_id,
  };
  if (credential_id) {
    return !!(await getExternalCredentialByIdRouted({
      id: credential_id,
      selector: routedSelector,
      touchLastUsed: false,
    }));
  }
  if (
    routedSelector.provider === "openai" &&
    routedSelector.kind === CODEX_SUBSCRIPTION_KIND &&
    routedSelector.scope === "account"
  ) {
    const designated = await ensureDefaultExternalCredentialRouted({
      selector: routedSelector,
      metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
    });
    return designated?.revoked == null && designated != null;
  }
  return await hasExternalCredentialRouted({ selector: routedSelector });
}

export async function recordClaudeSubscriptionUsage({
  host_id,
  project_id,
  owner_account_id,
  credential_id,
  usage,
}: {
  host_id?: string;
  project_id: string;
  owner_account_id: string;
  credential_id: string;
  usage: unknown;
}): Promise<boolean> {
  if (!host_id) throw new Error("host_id must be specified");
  if (!project_id) throw new Error("project_id must be specified");
  if (!isValidUUID(owner_account_id))
    throw new Error("owner_account_id must be a UUID");
  assertExternalCredentialId(credential_id);
  if (!credential_id) throw new Error("credential_id must be specified");
  // Store only revalidated numbers, never what the host sent.
  const snapshot = parseClaudeRateLimitSnapshot(usage);
  if (!snapshot) throw new Error("invalid Claude usage");
  // Trusted-host attribution, as for fetching the credential: a host running
  // one of the owner's projects may report usage for any of the owner's Claude
  // subscriptions. It is not tied to the controller that used the credential,
  // so a host can at worst misstate the displayed usage numbers.
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id,
  });
  return await setExternalCredentialMetadataValueByIdRouted({
    id: credential_id,
    selector: {
      provider: ANTHROPIC_API_PROVIDER,
      kind: CLAUDE_SUBSCRIPTION_KIND,
      scope: "account",
      owner_account_id,
    },
    key: CLAUDE_USAGE_METADATA_KEY,
    value: snapshot,
  });
}

export async function recordCodexSubscriptionUsage({
  host_id,
  project_id,
  owner_account_id,
  credential_id,
  usage,
}: {
  host_id?: string;
  project_id: string;
  owner_account_id: string;
  credential_id: string;
  usage: unknown;
}): Promise<boolean> {
  if (!host_id) throw new Error("host_id must be specified");
  if (!project_id) throw new Error("project_id must be specified");
  if (!isValidUUID(owner_account_id))
    throw new Error("owner_account_id must be a UUID");
  assertExternalCredentialId(credential_id);
  if (!credential_id) throw new Error("credential_id must be specified");
  // Store only revalidated numbers, never what the host sent.
  const snapshot = parseClaudeRateLimitSnapshot(usage);
  if (!snapshot) throw new Error("invalid Codex usage");
  // Trusted-host attribution, exactly as for Claude usage: a host running one
  // of the owner's projects may report usage for the owner's Codex
  // subscriptions, so it can at worst misstate the numbers shown.
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id,
  });
  const selector = {
    provider: "openai",
    kind: CODEX_SUBSCRIPTION_KIND,
    scope: "account" as const,
    owner_account_id,
  };
  // The stored values, from the metadata-only listing (no credential payload
  // leaves its bay). An unknown or revoked credential changes nothing.
  const current = (
    await listAccountExternalCredentialsRouted({
      owner_account_id,
      provider: selector.provider,
      kind: selector.kind,
      scope: selector.scope,
    })
  ).find((row) => row.id === credential_id && !row.revoked);
  if (!current) return false;
  const now = Date.now();
  // Rolling updates may carry one window: keep the other until it resets.
  // The history takes only what this report carries, so a kept weekly
  // reading is never recorded as a new one. Concurrent reports for one
  // subscription may each drop the other's history point (one in 30
  // minutes); the snapshot itself is always a reported value.
  const history = appendClaudeUsageHistory(
    current.metadata?.[CODEX_USAGE_HISTORY_METADATA_KEY],
    snapshot,
    now,
  );
  const saved = await setExternalCredentialMetadataValueByIdRouted({
    id: credential_id,
    selector,
    key: CODEX_USAGE_METADATA_KEY,
    value: mergeCodexUsage(
      current.metadata?.[CODEX_USAGE_METADATA_KEY],
      snapshot,
      now,
    ),
  });
  if (saved && history)
    await setExternalCredentialMetadataValueByIdRouted({
      id: credential_id,
      selector,
      key: CODEX_USAGE_HISTORY_METADATA_KEY,
      value: history,
    });
  return saved;
}

/** At most this many turns per report (the host batches 50). */
const MAX_AGENT_TURN_USAGE_REPORTS = 50;

export async function recordAgentTurnUsage({
  host_id,
  reports,
}: {
  host_id?: string;
  reports: Array<{ owner_account_id: string; usage: unknown }>;
}): Promise<{ recorded: number }> {
  if (!host_id) throw new Error("host_id must be specified");
  if (!Array.isArray(reports)) throw new Error("reports must be an array");
  if (reports.length > MAX_AGENT_TURN_USAGE_REPORTS)
    throw new Error("too many turn usage reports");
  // Trusted-host attribution, as for subscription usage: a host reports only
  // for owners of projects it runs. A host can at worst misstate the numbers.
  const allowed = new Map<string, boolean>();
  const byOwner = new Map<string, Array<{ usage: unknown; host_id: string }>>();
  for (const report of reports) {
    const owner = report?.owner_account_id;
    const usage = parseAgentTurnUsage(report?.usage);
    if (!usage || !isValidUUID(owner)) continue;
    const key = `${owner}/${usage.project_id}`;
    if (!allowed.has(key)) {
      allowed.set(
        key,
        await assertHostCredentialProjectAccess({
          host_id,
          project_id: usage.project_id,
          owner_account_id: owner,
        }).then(
          () => true,
          () => false,
        ),
      );
    }
    if (!allowed.get(key)) continue;
    const rows = byOwner.get(owner) ?? [];
    rows.push({ usage, host_id });
    byOwner.set(owner, rows);
  }
  let recorded = 0;
  for (const [owner, rows] of byOwner) {
    try {
      recorded += await recordAgentTurnUsageForAccount(owner, rows);
    } catch (error) {
      logger.debug("agent turn usage not stored", {
        owner_account_id: owner,
        error: `${error}`,
      });
    }
  }
  return { recorded };
}

export async function touchExternalCredential({
  host_id,
  project_id,
  selector,
  credential_id,
}: {
  host_id?: string;
  project_id: string;
  selector: {
    provider: string;
    kind: string;
    scope: ExternalCredentialScope;
    owner_account_id?: string;
    project_id?: string;
    organization_id?: string;
  };
  credential_id?: string;
}): Promise<boolean> {
  assertExternalCredentialId(credential_id);
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  if (!selector) {
    throw new Error("selector must be specified");
  }

  const normalized = normalizeExternalCredentialSelector(selector);
  const selectorProjectId =
    normalized.project_id ??
    (normalized.scope === "project" ? project_id : undefined);
  if (normalized.scope === "account" && !normalized.owner_account_id) {
    throw new Error("owner_account_id must be specified for account scope");
  }
  if (normalized.scope === "organization" && !normalized.organization_id) {
    throw new Error("organization_id must be specified for organization scope");
  }
  if (normalized.scope === "project" && !selectorProjectId) {
    throw new Error("project_id must be specified for project scope");
  }

  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id: normalized.owner_account_id,
  });
  if (selectorProjectId && selectorProjectId !== project_id) {
    await assertHostCredentialProjectAccess({
      host_id,
      project_id: selectorProjectId,
      owner_account_id: normalized.owner_account_id,
    });
  }

  const routedSelector = {
    provider: normalized.provider,
    kind: normalized.kind,
    scope: normalized.scope,
    owner_account_id: normalized.owner_account_id,
    project_id: selectorProjectId,
    organization_id: normalized.organization_id,
  };
  let resolvedCredentialId = credential_id;
  if (
    !resolvedCredentialId &&
    routedSelector.provider === "openai" &&
    routedSelector.kind === CODEX_SUBSCRIPTION_KIND &&
    routedSelector.scope === "account"
  ) {
    const designated = await ensureDefaultExternalCredentialRouted({
      selector: routedSelector,
      metadataKey: CODEX_SUBSCRIPTION_DEFAULT_METADATA_KEY,
    });
    if (!designated || designated.revoked) return false;
    resolvedCredentialId = designated.id;
  }
  return resolvedCredentialId
    ? await touchExternalCredentialByIdRouted({
        id: resolvedCredentialId,
        selector: routedSelector,
      })
    : await touchExternalCredentialRouted({ selector: routedSelector });
}

export async function releaseCodexDeviceAuthLease({
  host_id,
  project_id,
  owner_account_id,
  lease_id,
}: {
  host_id?: string;
  project_id: string;
  owner_account_id: string;
  lease_id: string;
}): Promise<boolean> {
  if (!host_id) throw new Error("host_id must be specified");
  if (!isValidUUID(project_id)) throw new Error("invalid project_id");
  if (!isValidUUID(owner_account_id)) {
    throw new Error("invalid owner_account_id");
  }
  assertExternalCredentialId(lease_id);
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id,
  });
  return await revokeExternalCredentialByIdAndSelectorRouted({
    id: lease_id,
    selector: {
      provider: "openai",
      kind: "codex-device-auth-lease",
      scope: "account",
      owner_account_id,
    },
  });
}

export async function getSiteOpenAiApiKey({
  host_id,
}: {
  host_id?: string;
}): Promise<{
  enabled: boolean;
  has_api_key: boolean;
  api_key?: string;
}> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  const settings = await getServerSettings();
  const enabled =
    to_bool(settings.openai_enabled) && !(await isAiLaunchDisabled());
  const apiKey = `${settings.openai_api_key ?? ""}`.trim();
  const has_api_key = apiKey.length > 0;
  return {
    enabled,
    has_api_key,
    api_key: enabled && has_api_key ? apiKey : undefined,
  };
}

function formatUsageLimitMessage({
  window,
  limit,
  reset_in,
}: {
  window: "5h" | "7d";
  limit: number;
  reset_in?: string;
}): string {
  if (limit <= 0) {
    return "CoCalc AI usage is not included on this site. To use AI in CoCalc, sign up for a ChatGPT plan at https://chatgpt.com/pricing, then connect it in CoCalc AI settings.";
  }
  const label = window === "5h" ? "5-hour" : "7-day";
  return `You have reached your ${label} AI usage limit.${reset_in ? ` Limit resets in ${reset_in}.` : ""} To keep using AI in CoCalc, connect a ChatGPT plan in CoCalc AI settings.`;
}

export async function checkCodexSiteUsageAllowance({
  host_id,
  project_id,
  account_id,
  model: _model,
}: {
  host_id?: string;
  project_id: string;
  account_id: string;
  model?: string;
}): Promise<{
  allowed: boolean;
  reason?: string;
  window?: "5h" | "7d";
  reset_in?: string;
}> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  if (!account_id) {
    throw new Error("account_id must be specified");
  }
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id: account_id,
  });
  if (await isAiLaunchDisabled()) {
    return {
      allowed: false,
      reason:
        "AI and Codex are temporarily disabled by the site administrator.",
    };
  }

  const status = await getAIUsageStatus({ account_id });
  for (const window of status.windows) {
    const limit = window.limit;
    if (limit == null) {
      continue;
    }
    // Deny once usage reaches the configured limit (not only after exceeding).
    if (limit <= 0 || window.used >= limit) {
      return {
        allowed: false,
        reason: formatUsageLimitMessage({
          window: window.window,
          limit,
          reset_in: window.reset_in,
        }),
        window: window.window,
        reset_in: window.reset_in,
      };
    }
  }

  return { allowed: true };
}

function getCodexFallbackBillingModel(): LanguageModelCore {
  const configured = (
    process.env.COCALC_CODEX_SITE_USAGE_FALLBACK_MODEL ?? "gpt-5-mini"
  ).trim();
  if (isCoreLanguageModel(configured)) {
    return configured;
  }
  return "gpt-5-mini";
}

async function computeCodexSiteUsageUnits({
  model,
  prompt_tokens,
  completion_tokens,
}: {
  model?: string;
  prompt_tokens: number;
  completion_tokens: number;
}): Promise<{
  usage_units: number;
  billed_model: string;
}> {
  const normalized = `${model ?? ""}`.trim();
  if (isCoreLanguageModel(normalized)) {
    return {
      usage_units: await computeAIUsageUnits({
        model: normalized,
        prompt_tokens,
        completion_tokens,
      }),
      billed_model: normalized,
    };
  }
  const fallback = getCodexFallbackBillingModel();
  return {
    usage_units: await computeAIUsageUnits({
      model: fallback,
      prompt_tokens,
      completion_tokens,
    }),
    billed_model: fallback,
  };
}

export async function recordCodexSiteUsage({
  host_id,
  project_id,
  account_id,
  model,
  path,
  prompt_tokens,
  completion_tokens,
  total_time_s,
}: {
  host_id?: string;
  project_id: string;
  account_id: string;
  model?: string;
  path?: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_time_s: number;
}): Promise<{ usage_units: number }> {
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  if (!project_id) {
    throw new Error("project_id must be specified");
  }
  if (!account_id) {
    throw new Error("account_id must be specified");
  }
  await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id: account_id,
  });

  const prompt = Math.max(0, Math.floor(prompt_tokens));
  const completion = Math.max(0, Math.floor(completion_tokens));
  const totalTokens = prompt + completion;
  const { usage_units, billed_model } = await computeCodexSiteUsageUnits({
    model,
    prompt_tokens: prompt,
    completion_tokens: completion,
  });

  await saveAIResponse({
    account_id,
    analytics_cookie: undefined,
    history: [],
    input: `[codex-site-key] model=${model ?? "unknown"}`,
    model: billed_model,
    output: "",
    path,
    project_id,
    prompt_tokens: prompt,
    system: "",
    tag: "codex-site-key",
    total_time_s: Math.max(0, Number(total_time_s) || 0),
    total_tokens: totalTokens,
    usage_units,
  });

  return { usage_units };
}

function windowUse(
  window: "5h" | "7d",
  used: unknown,
  limit: unknown,
  resetsAt: unknown,
): SiteFundedUsageWindowUse | undefined {
  const usedNumber = Number(used);
  const limitNumber = Number(limit);
  if (!Number.isFinite(usedNumber) || !Number.isFinite(limitNumber)) return;
  const reset = resetsAt == null ? NaN : new Date(resetsAt as any).valueOf();
  return {
    window,
    used: usedNumber,
    limit: limitNumber,
    ...(Number.isFinite(reset)
      ? { resetAt: new Date(reset).toISOString() }
      : {}),
  };
}

function usageLimitAndRemainingMicrousd(
  status: Awaited<ReturnType<typeof getAIUsageStatus>>,
  window: "5h" | "7d",
): {
  limit: number;
  remaining: number;
  creditsByFundedTurn: Record<string, number>;
  use?: SiteFundedUsageWindowUse;
} {
  const usage = status.windows.find((entry) => entry.window === window);
  return {
    limit: aiUsageUnitsToMicrousd(usage?.limit),
    remaining: aiUsageUnitsToMicrousd(usage?.remaining),
    creditsByFundedTurn: usage?.site_funded_credits_microusd ?? {},
    use: windowUse(
      window,
      usage?.used,
      usage?.limit,
      usage?.resets_at ?? usage?.reset_at,
    ),
  };
}

function overviewLimitAndRemainingMicrousd(
  overview: AccountUsageOverview,
  window: "5h" | "7d",
): {
  limit: number;
  remaining: number;
  creditsByFundedTurn: Record<string, number>;
  use?: SiteFundedUsageWindowUse;
} {
  const meter = overview.meters.find(({ id }) => id === `ai-${window}`);
  const credits = overview.site_funded_codex_credits?.windows.find(
    (entry) => entry.window === window,
  );
  return {
    limit: aiUsageUnitsToMicrousd(meter?.limit),
    remaining: aiUsageUnitsToMicrousd(meter?.remaining),
    creditsByFundedTurn: credits?.credits_microusd ?? {},
    use: windowUse(
      window,
      meter?.used,
      meter?.limit,
      meter?.resets_at ?? meter?.reset_at,
    ),
  };
}

function remoteSiteFundedCodexSeed() {
  const seedBayId = getConfiguredClusterSeedBayId();
  if (seedBayId === getConfiguredBayId()) return;
  return getInterBayBridge().bayOps(seedBayId, { timeout_ms: 20_000 });
}

type ReserveSiteFundedCodexTurnArgs = {
  host_id?: string;
  project_id: string;
  account_id: string;
  funded_turn_id: string;
  idempotency_key: string;
  path?: string;
  /** "anthropic": a site-funded Claude turn. Default Codex. */
  provider?: SiteFundedProvider;
  /** The host extends the reservation as the turn runs (rolling). */
  rolling?: boolean;
};

/** What admission learned, for the admission funnel. */
type SiteFundedAdmissionNote = {
  /** The host was authorized for this project and account. */
  authorized?: boolean;
  /** A finer reason than the denial code, for early refusals. */
  outcome?: SiteFundedAdmissionOutcome;
  membershipTier?: string;
};

function siteFundedSurface(path?: string): string {
  return path?.endsWith(".ipynb")
    ? "jupyter"
    : path?.endsWith(".chat")
      ? "chat"
      : path
        ? "editor"
        : "unknown";
}

// Best effort: the funnel never delays or fails an admission. Everything,
// finding the seed included, runs inside the promise, so not even a
// synchronous failure can escape.
function recordSiteFundedAdmission(record: SiteFundedAdmissionRecord): void {
  void (async () => {
    const remoteSeed = remoteSiteFundedCodexSeed();
    await (remoteSeed
      ? remoteSeed.recordSiteFundedAdmission(record)
      : recordSiteFundedAdmissionLocal(record));
  })().catch((err) =>
    logger.debug("site-funded admission not recorded", { err: `${err}` }),
  );
}

export async function reserveSiteFundedCodexTurn(
  args: ReserveSiteFundedCodexTurnArgs,
): Promise<SiteFundedCodexAdmission> {
  const note: SiteFundedAdmissionNote = {};
  let admission: SiteFundedCodexAdmission | undefined;
  try {
    admission = await admitSiteFundedCodexTurn(args, note);
    return admission;
  } finally {
    if (note.authorized) {
      recordSiteFundedAdmission({
        fundedTurnId: args.funded_turn_id,
        accountId: args.account_id,
        provider: args.provider ?? "openai",
        outcome: !admission
          ? "error"
          : admission.allowed
            ? "allowed"
            : (note.outcome ?? admission.code),
        membershipTier: note.membershipTier,
        surface: siteFundedSurface(args.path),
      });
    }
  }
}

/**
 * An account's membership and remaining included-AI allowance, from its home
 * bay (with each funded turn's credited usage, so reservations are not
 * counted twice).
 */
async function siteFundedAccountAllowance({
  account_id,
  homeBayId,
}: {
  account_id: string;
  homeBayId: string;
}) {
  if (homeBayId === getConfiguredBayId()) {
    const [membership, usageStatus] = await Promise.all([
      resolveMembershipForAccount(account_id),
      getAIUsageStatus({
        account_id,
        include_site_funded_credits: true,
      }),
    ]);
    return [
      membership,
      usageLimitAndRemainingMicrousd(usageStatus, "5h"),
      usageLimitAndRemainingMicrousd(usageStatus, "7d"),
    ] as const;
  }
  const accountHome = createInterBayAccountLocalClient({
    client: getInterBayFabricClient(),
    dest_bay: homeBayId,
  });
  const [membership, overview] = await Promise.all([
    accountHome.getMembership({ account_id }),
    accountHome.getAccountUsageOverview({
      account_id,
      include_site_funded_codex_credits: true,
    }),
  ]);
  return [
    membership,
    overviewLimitAndRemainingMicrousd(overview, "5h"),
    overviewLimitAndRemainingMicrousd(overview, "7d"),
  ] as const;
}

async function admitSiteFundedCodexTurn(
  {
    host_id,
    project_id,
    account_id,
    funded_turn_id,
    idempotency_key,
    path,
    provider = "openai",
    rolling,
  }: ReserveSiteFundedCodexTurnArgs,
  note: SiteFundedAdmissionNote,
): Promise<SiteFundedCodexAdmission> {
  if (!host_id) throw new Error("host_id must be specified");
  if (provider !== "openai" && provider !== "anthropic") {
    throw new Error("provider must be openai or anthropic");
  }
  const product = provider === "anthropic" ? "Claude" : "Codex";
  const alternative =
    provider === "anthropic"
      ? "Connect a Claude subscription or personal Anthropic API key"
      : "Connect a ChatGPT plan or personal OpenAI API key";
  if (!project_id) throw new Error("project_id must be specified");
  if (!account_id) throw new Error("account_id must be specified");
  if (!isValidUUID(funded_turn_id)) {
    throw new Error("funded_turn_id must be a UUID");
  }
  const owningBayId = await assertHostCredentialProjectAccess({
    host_id,
    project_id,
    owner_account_id: account_id,
  });
  note.authorized = true;
  if (await isAiLaunchDisabled()) {
    note.outcome = "ai_disabled";
    return {
      allowed: false,
      code: "disabled",
      reason:
        "AI and Codex are temporarily disabled by the site administrator.",
    };
  }
  let configuration;
  try {
    configuration =
      provider === "anthropic"
        ? await getSiteFundedClaudeConfiguration()
        : await getSiteFundedCodexConfiguration();
  } catch (err) {
    logger.error(`invalid site-funded ${product} pricing or policy`, {
      err: `${err}`,
    });
    return {
      allowed: false,
      code: "missing_price",
      reason: `Site-funded ${product} pricing is not configured safely.`,
    };
  }
  if (!configuration.enabled) {
    return {
      allowed: false,
      code: "disabled",
      reason: `Site-funded ${product} is disabled. ${alternative} to continue.`,
    };
  }
  // The host's bay need not store the executing human's account or directory row.
  const account = await getClusterAccountById(account_id);
  if (!account || account.banned || !account.email_address_verified) {
    note.outcome = !account
      ? "ineligible"
      : account.banned
        ? "banned"
        : "unverified_email";
    return {
      allowed: false,
      code: "ineligible",
      reason: `A verified, active CoCalc account is required for included ${product} usage.`,
    };
  }
  const homeBayId =
    `${account.home_bay_id ?? ""}`.trim() || getConfiguredBayId();
  const [membership, account5h, account7d] = await siteFundedAccountAllowance({
    account_id,
    homeBayId,
  });
  const paid = membership.source !== "free";
  note.membershipTier = membership.class;
  const accountConcurrency =
    getEffectiveMembershipUsageLimits(membership).acp_max_running_per_account ??
    configuration.policy?.maxConcurrentTurnsPerAccount ??
    DEFAULT_SITE_FUNDED_CODEX_POLICY.maxConcurrentTurnsPerAccount;
  if (account5h.limit <= 0 || account7d.limit <= 0) {
    note.outcome = "no_allowance";
    return {
      allowed: false,
      code: "ineligible",
      reason: `Your CoCalc membership does not include site-funded ${product} usage. ${alternative} to continue.`,
    };
  }
  const reservationOptions: ReserveSiteFundedCodexTurnOptions = {
    fundedTurnId: funded_turn_id,
    idempotencyKey: idempotency_key,
    poolId: paid ? "site-funded-codex-paid" : "site-funded-codex-free",
    poolLimitMicrousd: paid
      ? configuration.paidPoolWeeklyLimitMicrousd
      : configuration.freePoolWeeklyLimitMicrousd,
    globalPoolLimitMicrousd: configuration.globalPoolWeeklyLimitMicrousd,
    globalConcurrency: configuration.globalConcurrency,
    accountId: account_id,
    projectId: project_id,
    hostId: host_id,
    homeBayId,
    owningBayId,
    membershipTier: membership.class,
    policy: {
      ...configuration.policy,
      maxConcurrentTurnsPerAccount: accountConcurrency,
    },
    provider,
    accountRemaining5hMicrousd: account5h.remaining,
    accountRemaining7dMicrousd: account7d.remaining,
    accountCredited5hMicrousdByFundedTurn: account5h.creditsByFundedTurn,
    accountCredited7dMicrousdByFundedTurn: account7d.creditsByFundedTurn,
    surface: siteFundedSurface(path),
    ...(rolling ? { rolling: true } : {}),
  };
  const remoteSeed = remoteSiteFundedCodexSeed();
  const admission = remoteSeed
    ? await remoteSeed.reserveSiteFundedCodexTurn(reservationOptions)
    : await reserveSiteFundedCodexTurnLocal(reservationOptions);
  return withSiteFundedUsageContext(admission, [account5h.use, account7d.use]);
}

// Says how much of the account's included-AI windows is used: a warning on an
// admitted turn at 80% and 95%, and for a refused one the reset time.
export function withSiteFundedUsageContext(
  admission: SiteFundedCodexAdmission,
  windows: (SiteFundedUsageWindowUse | undefined)[],
  now: number = Date.now(),
): SiteFundedCodexAdmission {
  const uses = windows.filter(
    (use): use is SiteFundedUsageWindowUse => use != null,
  );
  if (admission.allowed) {
    const usageWarning = siteFundedUsageWarning(uses);
    return usageWarning ? { ...admission, usageWarning } : admission;
  }
  if (
    admission.code !== "account_limit_5h" &&
    admission.code !== "account_limit_7d"
  ) {
    return admission;
  }
  const use = uses.find(
    ({ window }) =>
      window === (admission.code === "account_limit_7d" ? "7d" : "5h"),
  );
  const detail = formatSiteFundedLimitDetail(use?.resetAt, now);
  return {
    ...admission,
    reason: detail
      ? admission.reason.replace(/allowance\./, `allowance.${detail}`)
      : admission.reason,
    ...(use?.resetAt ? { resetAt: use.resetAt } : {}),
  };
}

/** The site key funding an active Claude turn, for the host running it. */
export async function getSiteFundedClaudeKey({
  host_id,
  reservation_id,
}: {
  host_id?: string;
  reservation_id: string;
}): Promise<{ api_key: string }> {
  if (!host_id) throw new Error("host_id must be specified");
  if (await isAiLaunchDisabled()) {
    throw new Error("AI is temporarily disabled by the site administrator.");
  }
  const remoteSeed = remoteSiteFundedCodexSeed();
  const api_key = remoteSeed
    ? (
        await remoteSeed.getSiteFundedProviderKey({
          reservationId: reservation_id,
          hostId: host_id,
        })
      ).apiKey
    : await getSiteFundedProviderKeyForReservation({
        reservationId: reservation_id,
        hostId: host_id,
      });
  return { api_key };
}

export async function heartbeatSiteFundedCodexTurn({
  host_id,
  reservation_id,
}: {
  host_id?: string;
  reservation_id: string;
}): Promise<{ active: boolean }> {
  if (!host_id) throw new Error("host_id must be specified");
  const remoteSeed = remoteSiteFundedCodexSeed();
  if (remoteSeed) {
    return await remoteSeed.heartbeatSiteFundedCodexTurn({
      reservationId: reservation_id,
      hostId: host_id,
    });
  }
  await assertSiteFundedCodexReservationHost({
    reservationId: reservation_id,
    hostId: host_id,
  });
  return {
    active: await heartbeatSiteFundedCodexTurnLocal({
      reservationId: reservation_id,
    }),
  };
}

/**
 * Extends a rolling reservation for the host running its turn, against the
 * account's remaining allowance as its home bay reports it now.
 */
export async function extendSiteFundedCodexTurn({
  host_id,
  reservation_id,
  account_id,
  funded_turn_id,
  sequence,
}: {
  host_id?: string;
  reservation_id: string;
  account_id: string;
  funded_turn_id: string;
  sequence: number;
}): Promise<SiteFundedCodexExtension> {
  if (!host_id) throw new Error("host_id must be specified");
  if (!isValidUUID(reservation_id)) {
    throw new Error("reservation_id must be a UUID");
  }
  if (!isValidUUID(account_id)) throw new Error("account_id must be a UUID");
  if (!isValidUUID(funded_turn_id)) {
    throw new Error("funded_turn_id must be a UUID");
  }
  if (await isAiLaunchDisabled()) {
    throw new Error("AI is temporarily disabled by the site administrator.");
  }
  const account = await getClusterAccountById(account_id);
  if (!account || account.banned) {
    throw new Error("site-funded extension requires an active account");
  }
  const homeBayId =
    `${account.home_bay_id ?? ""}`.trim() || getConfiguredBayId();
  const [, account5h, account7d] = await siteFundedAccountAllowance({
    account_id,
    homeBayId,
  });
  const options: ExtendSiteFundedCodexTurnOptions = {
    reservationId: reservation_id,
    hostId: host_id,
    accountId: account_id,
    fundedTurnId: funded_turn_id,
    sequence,
    accountRemaining5hMicrousd: account5h.remaining,
    accountRemaining7dMicrousd: account7d.remaining,
    accountCredited5hMicrousdByFundedTurn: account5h.creditsByFundedTurn,
    accountCredited7dMicrousdByFundedTurn: account7d.creditsByFundedTurn,
  };
  const remoteSeed = remoteSiteFundedCodexSeed();
  const extension = remoteSeed
    ? await remoteSeed.extendSiteFundedCodexTurn(options)
    : await extendSiteFundedCodexTurnLocal(options);
  if (
    extension.granted ||
    (extension.code !== "account_limit_5h" &&
      extension.code !== "account_limit_7d")
  ) {
    return extension;
  }
  // Say when the allowance resets, as admission does.
  const context = withSiteFundedUsageContext(
    { allowed: false, code: extension.code, reason: extension.reason },
    [account5h.use, account7d.use],
  );
  return context.allowed
    ? extension
    : {
        ...extension,
        reason: context.reason,
        ...(context.resetAt ? { resetAt: context.resetAt } : {}),
      };
}

export async function recordSiteFundedCodexUsageEvent({
  host_id,
  event,
}: {
  host_id?: string;
  event: SiteFundedCodexUsageEvent;
}): Promise<{ costMicrousd: number; inserted: boolean }> {
  if (!host_id) throw new Error("host_id must be specified");
  const remoteSeed = remoteSiteFundedCodexSeed();
  let result: SiteFundedCodexUsageRecordResult;
  if (remoteSeed) {
    result = await remoteSeed.recordSiteFundedCodexUsage({
      hostId: host_id,
      event,
    });
  } else {
    await assertSiteFundedCodexReservationHost({
      reservationId: event.reservationId,
      hostId: host_id,
    });
    result = await recordSiteFundedCodexUsageEventLocal(event);
  }
  const usage = {
    account_id: result.accountId,
    funded_turn_id: result.fundedTurnId,
    project_id: result.projectId,
    event,
    cost_microusd: result.costMicrousd,
    price_version: result.priceVersion,
    long_context: result.longContext,
  };
  const homeBayId = `${result.homeBayId ?? ""}`.trim() || getConfiguredBayId();
  if (homeBayId === getConfiguredBayId()) {
    await recordSiteFundedCodexAccountUsage(usage);
  } else {
    await createInterBayAccountLocalClient({
      client: getInterBayFabricClient(),
      dest_bay: homeBayId,
    }).recordSiteFundedCodexUsage(usage);
  }
  return {
    costMicrousd: result.costMicrousd,
    inserted: result.inserted,
  };
}

export async function finishSiteFundedCodexTurn({
  host_id,
  reservation_id,
  status,
  outcome,
}: {
  host_id?: string;
  reservation_id: string;
  status: "committed" | "interrupted" | "failed" | "released";
  outcome?: string;
}): Promise<SiteFundedCodexReservation> {
  if (!host_id) throw new Error("host_id must be specified");
  const remoteSeed = remoteSiteFundedCodexSeed();
  let reservation: SiteFundedCodexReservation;
  if (remoteSeed) {
    reservation = await remoteSeed.finishSiteFundedCodexTurn({
      reservationId: reservation_id,
      hostId: host_id,
      status,
      outcome,
    });
  } else {
    await assertSiteFundedCodexReservationHost({
      reservationId: reservation_id,
      hostId: host_id,
    });
    reservation = await finishSiteFundedCodexTurnLocal({
      reservationId: reservation_id,
      status,
      outcome,
    });
  }
  return reservation;
}

export async function getSiteFundedCodexPoolStatus({
  host_id,
}: {
  host_id?: string;
}): Promise<SiteFundedCodexPoolStatus[]> {
  if (!host_id) throw new Error("host_id must be specified");
  const remoteSeed = remoteSiteFundedCodexSeed();
  if (remoteSeed) {
    return (await remoteSeed.getSiteFundedCodexStatus({})).pools;
  }
  return await getSiteFundedCodexPoolStatusLocal();
}

type ListHostsOptions = {
  account_id?: string;
  admin_view?: boolean;
  include_deleted?: boolean;
  catalog?: boolean;
  show_all?: boolean;
  trusted_admin_view?: boolean;
  route_health?: boolean;
};

function sanitizeMachineForPlacement(
  machine?: HostMachine,
): HostMachine | undefined {
  if (!machine) return undefined;
  return {
    cloud: machine.cloud,
    machine_type: machine.machine_type,
    gpu_type: machine.gpu_type,
    gpu_count: machine.gpu_count,
    storage_mode: machine.storage_mode,
    disk_gb: machine.disk_gb,
    disk_type: machine.disk_type,
    shared_disk_gb: machine.shared_disk_gb,
    shared_disk_type: machine.shared_disk_type,
    zone: machine.zone,
  };
}

function sanitizeHostForPlacement(host: Host): Host {
  return {
    id: host.id,
    name: host.name,
    owner: "",
    bay_id: host.bay_id,
    region: host.region,
    size: host.size,
    host_cpu_count: host.host_cpu_count,
    host_ram_gb: host.host_ram_gb,
    host_ram_mb: host.host_ram_mb,
    project_ram_limit_mb: host.project_ram_limit_mb,
    gpu: host.gpu,
    status: host.status,
    updated: host.updated,
    metrics: host.metrics,
    pressure: host.pressure,
    placement: host.placement,
    machine: sanitizeMachineForPlacement(host.machine),
    projects: host.projects,
    last_seen: host.last_seen,
    tier: host.tier,
    scope: host.scope,
    access_role: host.access_role,
    can_start: false,
    can_place: host.can_place,
    reason_unavailable: host.reason_unavailable,
    starred: host.starred,
    pricing_model: host.pricing_model,
    desired_pricing_model: host.desired_pricing_model,
    effective_pricing_model: host.effective_pricing_model,
    interruption_restore_policy: host.interruption_restore_policy,
    spot_recovery_policy: host.spot_recovery_policy,
    spot_recovery_state: host.spot_recovery_state,
    recovery_phase: host.recovery_phase,
    desired_state: host.desired_state,
    provider_observed_at: host.provider_observed_at,
    deleted: host.deleted,
  };
}

function sanitizeAvailabilityEventForPlacement(
  event: HostAvailabilityEvent,
): HostAvailabilityEvent {
  return {
    id: event.id,
    host_id: event.host_id,
    started_at: event.started_at,
    ended_at: event.ended_at,
    state: event.state,
    planned: event.planned,
    category: event.category,
    source: event.source,
    summary: event.summary,
    ...(event.admin_note_visibility === "public" && event.admin_note
      ? {
          admin_note: event.admin_note,
          admin_note_visibility: "public" as const,
        }
      : {}),
  };
}

function sanitizeAvailabilityReportForPlacement(
  report: HostAvailabilityReport,
): HostAvailabilityReport {
  return {
    ...report,
    summary: {
      ...report.summary,
      current_event: report.summary.current_event
        ? sanitizeAvailabilityEventForPlacement(report.summary.current_event)
        : undefined,
    },
    days: report.days.map((day) => ({
      ...day,
      events: day.events.map(sanitizeAvailabilityEventForPlacement),
    })),
    events: report.events.map(sanitizeAvailabilityEventForPlacement),
  };
}

export async function listHostsLocal({
  account_id,
  admin_view,
  include_deleted,
  catalog,
  show_all,
  trusted_admin_view,
  route_health,
}: ListHostsOptions): Promise<Host[]> {
  const owner = requireAccount(account_id);
  const isTrustedAdminView =
    !!admin_view && (trusted_admin_view || (await isAdmin(owner)));
  if (admin_view && !trusted_admin_view && !(await isAdmin(owner))) {
    throw new Error("not authorized");
  }
  if (route_health && !isTrustedAdminView) {
    throw new Error("route health host listing requires admin view");
  }
  const filters: string[] = [];
  const params: any[] = [owner];
  const includePoolHosts = !!catalog;
  if (!admin_view) {
    filters.push(
      `(metadata->>'owner' = $1::text
        OR EXISTS (
          SELECT 1
          FROM project_host_access access
          WHERE access.host_id = project_hosts.id
            AND access.account_id::text = $1::text
            AND access.revoked_at IS NULL
        )
        ${includePoolHosts ? "OR tier IS NOT NULL" : ""})`,
    );
  }
  if (!include_deleted) {
    filters.push("deleted IS NULL");
  }
  const whereClause = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts
       LEFT JOIN LATERAL (
              SELECT access.role AS delegated_access_role
              FROM project_host_access access
              WHERE access.host_id = project_hosts.id
                AND access.account_id::text = $1::text
                AND access.revoked_at IS NULL
              LIMIT 1
            ) delegated_access ON TRUE
      ${whereClause}
      ORDER BY updated DESC NULLS LAST, created DESC NULLS LAST`,
    params,
  );
  if (route_health) {
    // Release smoke only needs stable routing identifiers. Avoid the expensive
    // backup, metrics, runtime, owner-directory, and spend-window enrichments.
    return rows.map((row) =>
      parseRow(row, {
        scope: "shared",
        access_role: "admin",
        can_place: false,
        can_start: false,
      }),
    );
  }
  const backupStatus = await loadHostBackupStatus(rows.map((row) => row.id));

  const membership = await loadMembership(owner);
  const userTier = getUserHostTier(membership.entitlements);

  const visibleRows: Array<{
    row: any;
    scope: Host["scope"];
    access_role: HostEffectiveAccessRole;
    can_place: boolean;
    can_start: boolean;
    reason_unavailable?: string;
    starred: boolean;
  }> = [];
  for (const row of rows) {
    const metadata = row.metadata ?? {};
    const rowOwner = metadata.owner ?? "";
    const isOwner = rowOwner === owner;
    const delegatedRole = normalizeDelegatedHostAccessRole(
      row.delegated_access_role,
    );
    const tier = normalizeHostTier(row.tier);
    const shared = tier != null;
    const starredBy = (row.starred_by ?? []) as string[];
    const starred = starredBy.includes(owner);
    const accessRole: HostEffectiveAccessRole = isOwner
      ? "owner"
      : delegatedRole != null
        ? delegatedRole
        : isTrustedAdminView
          ? "admin"
          : shared
            ? "pool"
            : "shared";

    const scope: Host["scope"] = isOwner
      ? "owned"
      : delegatedRole != null
        ? "collab"
        : shared
          ? "pool"
          : "shared";

    const placement = computePlacementPermission({
      tier,
      userTier,
      isOwner,
      accessRole,
      hasDedicatedAccess: delegatedRole != null,
    });
    if (!hostAccessRoleCan(accessRole, "view") && !placement.can_place) {
      continue;
    }
    const availability = computeHostOperationalAvailability(row);
    const ioPlacementConformant = hostIoPlacementConformant(row);
    // Decided here, by the host's bay: listings for other bays omit the
    // billing state, and their automatic selection relies on can_place.
    const billingState = billingEnforcementBlocksPlacement(metadata);
    const can_place =
      placement.can_place &&
      availability.operational &&
      ioPlacementConformant &&
      !billingState;
    const reason_unavailable =
      placement.reason_unavailable ??
      (!ioPlacementConformant
        ? "Host I/O containment policy is not validated"
        : billingState
          ? `Host billing enforcement is ${billingState}`
          : availability.operational
            ? undefined
            : availability.reason_unavailable);

    const can_start = hostAccessRoleCan(accessRole, "start-stop");

    const showAll = admin_view || catalog || show_all;
    // If catalog=false, filter out what user cannot place
    if (!showAll && !can_place) {
      continue;
    }

    visibleRows.push({
      row,
      scope,
      access_role: accessRole,
      can_place,
      can_start,
      reason_unavailable,
      starred,
    });
  }
  const metricsHistory = await loadProjectHostMetricsHistory({
    host_ids: visibleRows.map(({ row }) => row.id),
    window_minutes: 60,
    max_points: 60,
  });
  const runtimeExceptionSummaries = await loadHostRuntimeExceptionSummaries(
    visibleRows.map(({ row }) => row.id),
  );
  const runtimeDesiredArtifactSummaries =
    await loadHostRuntimeDesiredArtifactSummaries(
      visibleRows.map(({ row }) => row.id),
    );
  const ownerDirectory = new Map(
    isTrustedAdminView
      ? (
          await getClusterAccountsByIdsDirect(
            visibleRows
              .map(({ row }) => row.metadata?.owner)
              .filter(
                (account_id): account_id is string =>
                  typeof account_id === "string" && account_id.length > 0,
              ),
          )
        ).map((entry) => [entry.account_id, entry] as const)
      : [],
  );
  const ownerSpendUsage = new Map<
    string,
    Awaited<ReturnType<typeof getDedicatedHostWindowUsageForHostLocal>>
  >();
  await Promise.all(
    visibleRows.map(async ({ row }) => {
      const ownerAccountId =
        typeof row.metadata?.owner === "string" ? row.metadata.owner : "";
      const billing = row.metadata?.billing ?? {};
      if (
        !ownerAccountId ||
        (billing.owner_spend_limit_5h_usd == null &&
          billing.owner_spend_limit_7d_usd == null)
      ) {
        return;
      }
      ownerSpendUsage.set(
        row.id,
        await getDedicatedHostWindowUsageForHostLocal({
          account_id: ownerAccountId,
          host_id: row.id,
        }),
      );
    }),
  );

  return visibleRows.map(
    ({
      row,
      scope,
      access_role,
      can_place,
      can_start,
      reason_unavailable,
      starred,
    }) => {
      const ownerAccountId =
        typeof row.metadata?.owner === "string" ? row.metadata.owner : "";
      const ownerEntry = ownerDirectory.get(ownerAccountId);
      const host = parseRow(row, {
        scope,
        access_role,
        can_place,
        can_start,
        can_manage_access: hostAccessRoleCan(access_role, "manage-access"),
        can_view_host_projects: hostAccessRoleCan(access_role, "view-projects"),
        reason_unavailable,
        billing_owner_account_id: ownerAccountId || undefined,
        owner_display_name: ownerEntry
          ? displayNameFromAccount(ownerEntry) || undefined
          : undefined,
        owner_email_address: ownerEntry?.email_address ?? undefined,
        owner_home_bay_id: ownerEntry?.home_bay_id ?? undefined,
        runtime_reports: isTrustedAdminView,
        backup_status: backupStatus.get(row.id),
        starred,
        owner_spend_5h_usd:
          ownerSpendUsage.get(row.id)?.spend_5h_usd == null
            ? undefined
            : moneyToDbString(ownerSpendUsage.get(row.id)!.spend_5h_usd),
        owner_spend_7d_usd:
          ownerSpendUsage.get(row.id)?.spend_7d_usd == null
            ? undefined
            : moneyToDbString(ownerSpendUsage.get(row.id)!.spend_7d_usd),
        owner_spend_limit_state:
          row.metadata?.billing?.owner_spend_limit_status?.state,
        metrics_history: metricsHistory.get(row.id),
        runtime_exception_summary: runtimeExceptionSummaries.get(row.id),
        runtime_desired_artifacts: runtimeDesiredArtifactSummaries.get(row.id),
      });
      return hostAccessRoleCan(access_role, "view")
        ? host
        : sanitizeHostForPlacement(host);
    },
  );
}

// Options only server code may set: a caller's request never carries them.
function withoutTrustedOptions(opts: ListHostsOptions): ListHostsOptions {
  return Object.fromEntries(
    Object.entries(opts ?? {}).filter(([key]) => !key.startsWith("trusted_")),
  ) as ListHostsOptions;
}

// The hub API method: the caller's options, without the trusted_* ones.
export async function listHosts(opts: ListHostsOptions): Promise<Host[]> {
  return await listHostsInternal(withoutTrustedOptions(opts));
}

// For server code, which may set trusted_* options.
export async function listHostsInternal(
  opts: ListHostsOptions,
): Promise<Host[]> {
  return await listHostsAcrossBays(opts, { strict: false });
}

/** Thrown by the strict listing when a bay doesn't answer: the inventory
 * would be incomplete. Its message is fixed (the bay is only logged). */
export class HostInventoryIncompleteError extends Error {
  code = "host_inventory_incomplete";
  constructor() {
    super("the host inventory is incomplete: a bay didn't answer");
  }
}

/** Every bay's hosts or an error: a bay that fails or times out fails the
 * whole call (never a partial list). For monitoring, which must not read a
 * missing bay as hosts that are gone. The caller's options, without trusted_*. */
export async function listHostsFromAllBays(
  opts: ListHostsOptions,
): Promise<Host[]> {
  return await listHostsAcrossBays(withoutTrustedOptions(opts), {
    strict: true,
  });
}

async function listHostsAcrossBays(
  opts: ListHostsOptions,
  { strict }: { strict: boolean },
): Promise<Host[]> {
  // Local authorization first: listHostsLocal refuses a request this account
  // may not make before any remote bay is asked.  The remote bays get the
  // options without trusted_* (each decides what it trusts).
  const local = await listHostsLocal(opts);
  const remoteOpts = withoutTrustedOptions(opts);
  const remoteHosts = await Promise.all(
    getConfiguredClusterBayIdsForStaticEnumerationOnly()
      .filter((bay_id) => bay_id !== getConfiguredBayId())
      .map(async (bay_id) => {
        try {
          return await getInterBayBridge()
            // (strict: a bay that doesn't answer in time fails the call)
            .hostConnection(bay_id, strict ? { timeout_ms: 30_000 } : {})
            .list(remoteOpts);
        } catch (err) {
          logger.warn(
            `listHosts: failed to load hosts from remote bay ${bay_id} -- ${err}`,
          );
          if (strict) throw new HostInventoryIncompleteError();
          return [];
        }
      }),
  );
  const deduped = new Map<
    string,
    {
      host: Host;
      source: "local" | "remote";
    }
  >();
  for (const host of local) {
    deduped.set(
      host.id,
      preferredHostRow(deduped.get(host.id), {
        host,
        source: "local",
      }),
    );
  }
  for (const host of remoteHosts.flat()) {
    deduped.set(
      host.id,
      preferredHostRow(deduped.get(host.id), {
        host,
        source: "remote",
      }),
    );
  }
  return Array.from(deduped.values(), ({ host }) => host);
}

function serializeHostAccessEntry(
  entry?: HostAccessEntry,
): HostAccessEntry | undefined {
  if (!entry) return undefined;
  const normalizeDate = (value: HostAccessEntry["created_at"]) =>
    value instanceof Date ? value.toISOString() : value;
  return {
    ...entry,
    created_at: normalizeDate(entry.created_at),
    updated_at: normalizeDate(entry.updated_at),
    revoked_at: normalizeDate(entry.revoked_at),
  };
}

async function resolveHostAccessTargetAccount({
  target_account_id,
  target_email_address,
}: {
  target_account_id?: string;
  target_email_address?: string;
}): Promise<string> {
  const accountId = `${target_account_id ?? ""}`.trim();
  const emailAddress = `${target_email_address ?? ""}`.trim().toLowerCase();
  if (!!accountId === !!emailAddress) {
    throw new Error(
      "specify exactly one of target_account_id or target_email_address",
    );
  }
  if (accountId) {
    return accountId;
  }
  if (!is_valid_email_address(emailAddress)) {
    throw new Error("target_email_address is not a valid email address");
  }
  const account = await getClusterAccountByEmail(emailAddress);
  if (!account?.account_id) {
    throw new Error(`no account found with email address ${emailAddress}`);
  }
  return account.account_id;
}

export async function listHostAccess({
  account_id,
  id,
  include_revoked,
}: {
  account_id?: string;
  id: string;
  include_revoked?: boolean;
}): Promise<HostAccessEntry[]> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForView(id, account_id);
  await requireLoadedHostPermission({
    row,
    account_id: requireAccount(account_id),
    permission: "manage-access",
  });
  return (
    await listHostAccessEntries({
      host_id: row.id,
      include_revoked,
    })
  ).map((entry) => serializeHostAccessEntry(entry)!);
}

export async function setHostAccess({
  account_id,
  browser_id,
  session_hash,
  id,
  target_account_id,
  target_email_address,
  role,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  target_account_id?: string;
  target_email_address?: string;
  role: HostAccessRole;
}): Promise<HostAccessEntry> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  if (role === "manager") {
    await maybeRequireFreshAuthForInteractiveHostAction({
      account_id,
      browser_id,
      session_hash,
      required: true,
    });
  }
  const entry = await setHostAccessEntry({
    host_id: id,
    actor_account_id: requireAccount(account_id),
    target_account_id: await resolveHostAccessTargetAccount({
      target_account_id,
      target_email_address,
    }),
    role,
  });
  return serializeHostAccessEntry(entry)!;
}

export async function removeHostAccess({
  account_id,
  browser_id,
  session_hash,
  id,
  target_account_id,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  id: string;
  target_account_id: string;
}): Promise<HostAccessEntry | undefined> {
  await requireDangerousHostMutationAuth({
    account_id,
    browser_id,
    session_hash,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  return serializeHostAccessEntry(
    await removeHostAccessEntry({
      host_id: id,
      actor_account_id: requireAccount(account_id),
      target_account_id,
    }),
  );
}

function normalizeHostRamMb(row: any): number | undefined {
  const metadata = row?.metadata ?? {};
  const candidates = [
    metadata.host_ram_mb,
    typeof metadata.host_ram_gb === "number"
      ? metadata.host_ram_gb * 1024
      : undefined,
    typeof metadata.machine?.metadata?.ram_gb === "number"
      ? metadata.machine.metadata.ram_gb * 1024
      : undefined,
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
  }
  return undefined;
}

function normalizeProjectRamLimitMb({
  value,
  row,
}: {
  value?: number | null;
  row: any;
}): number | undefined {
  if (value == null) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error("project_ram_limit_mb must be a number");
  }
  const normalized = Math.floor(parsed);
  const hostRamMb = normalizeHostRamMb(row);
  if (hostRamMb == null) {
    throw new Error("host RAM is not known");
  }
  const max = hostRamMb - 3072;
  if (max < 500) {
    throw new Error("host does not have enough RAM for a project RAM override");
  }
  if (normalized < 500 || normalized > max) {
    throw new Error(`project_ram_limit_mb must be between 500 and ${max}`);
  }
  return normalized;
}

function normalizeOptionalPositiveUsd(
  value?: number | null,
): number | undefined {
  if (value == null) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("spend limits must be positive numbers");
  }
  return parsed;
}

export async function setHostProjectRamLimit({
  account_id,
  browser_id,
  session_hash,
  id,
  project_ram_limit_mb,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  project_ram_limit_mb?: number | null;
}): Promise<Host> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForView(id, account_id);
  await requireLoadedHostPermission({
    row,
    account_id: requireAccount(account_id),
    permission: "configure-project-ram",
  });
  await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: true,
  });
  const normalizedLimit = normalizeProjectRamLimitMb({
    value: project_ram_limit_mb,
    row,
  });
  const metadata = { ...(row.metadata ?? {}) };
  const resources = { ...(metadata.resources ?? {}) };
  if (normalizedLimit == null) {
    delete resources.project_ram_limit_mb;
  } else {
    resources.project_ram_limit_mb = normalizedLimit;
  }
  if (Object.keys(resources).length) {
    metadata.resources = resources;
  } else {
    delete metadata.resources;
  }
  const { rows } = await pool().query(
    `UPDATE project_hosts
     SET metadata=$2, updated=NOW()
     WHERE id=$1 AND deleted IS NULL
     RETURNING *`,
    [id, metadata],
  );
  if (!rows[0]) {
    throw new Error("host not found");
  }
  return parseRow(rows[0]);
}

export async function setHostOwnerSpendLimits(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  owner_spend_limit_5h_usd?: number | null;
  owner_spend_limit_7d_usd?: number | null;
}): Promise<Host> {
  const { account_id, id } = opts;
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForView(id, account_id);
  await requireLoadedHostPermission({
    row,
    account_id: requireAccount(account_id),
    permission: "configure-spend-caps",
  });
  await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
    required: true,
  });
  const metadata = { ...(row.metadata ?? {}) };
  const billing = { ...(metadata.billing ?? {}) };
  if (Object.prototype.hasOwnProperty.call(opts, "owner_spend_limit_5h_usd")) {
    if (opts.owner_spend_limit_5h_usd == null) {
      delete billing.owner_spend_limit_5h_usd;
    } else {
      billing.owner_spend_limit_5h_usd = normalizeOptionalPositiveUsd(
        opts.owner_spend_limit_5h_usd,
      );
    }
  }
  if (Object.prototype.hasOwnProperty.call(opts, "owner_spend_limit_7d_usd")) {
    if (opts.owner_spend_limit_7d_usd == null) {
      delete billing.owner_spend_limit_7d_usd;
    } else {
      billing.owner_spend_limit_7d_usd = normalizeOptionalPositiveUsd(
        opts.owner_spend_limit_7d_usd,
      );
    }
  }
  delete billing.owner_spend_limit_status;
  if (Object.keys(billing).length) {
    metadata.billing = billing;
  } else {
    delete metadata.billing;
  }
  const { rows } = await pool().query(
    `UPDATE project_hosts
     SET metadata=$2, updated=NOW()
     WHERE id=$1 AND deleted IS NULL
     RETURNING *`,
    [id, metadata],
  );
  if (!rows[0]) {
    throw new Error("host not found");
  }
  return parseRow(rows[0]);
}

function normalizePoolAccessTier(value?: number | null): number | null {
  if (value == null) {
    return null;
  }
  const tier = Number(value);
  if (!Number.isInteger(tier) || tier < 0) {
    throw new Error("host pool tier must be a non-negative integer");
  }
  return tier;
}

export async function setHostPoolAccess({
  account_id,
  browser_id,
  session_hash,
  id,
  tier,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  tier?: number | null;
}): Promise<Host> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const actor = requireAccount(account_id);
  if (!(await isAdmin(actor))) {
    throw new Error("only admins can configure public host pool access");
  }
  const normalizedTier = normalizePoolAccessTier(tier);
  await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: true,
  });
  const { rows } = await pool().query(
    `UPDATE project_hosts
     SET tier=$2, updated=NOW()
     WHERE id=$1 AND deleted IS NULL
     RETURNING *`,
    [id, normalizedTier],
  );
  if (!rows[0]) {
    throw new Error("host not found");
  }
  return parseRow(rows[0]);
}

function timestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function isTerminalHostRow(host: Host): boolean {
  return !!host.deleted || host.status === "deprovisioned";
}

function preferredHostRow(
  existing:
    | {
        host: Host;
        source: "local" | "remote";
      }
    | undefined,
  candidate: {
    host: Host;
    source: "local" | "remote";
  },
): {
  host: Host;
  source: "local" | "remote";
} {
  if (existing == null) return candidate;
  const existingLocalTerminal =
    existing.source === "local" && isTerminalHostRow(existing.host);
  const candidateLocalTerminal =
    candidate.source === "local" && isTerminalHostRow(candidate.host);
  if (existingLocalTerminal && !candidateLocalTerminal) return existing;
  if (candidateLocalTerminal && !existingLocalTerminal) return candidate;
  if (candidate.host.deleted && !existing.host.deleted) return candidate;
  if (existing.host.deleted && !candidate.host.deleted) return existing;
  const existingUpdated = timestampMs(existing.host.updated);
  const candidateUpdated = timestampMs(candidate.host.updated);
  if (candidateUpdated == null) return existing;
  if (existingUpdated == null) return candidate;
  return candidateUpdated > existingUpdated ? candidate : existing;
}

export async function resolveHostConnection({
  account_id,
  host_id,
  project_id,
  public_directory_share_id,
}: {
  account_id?: string;
  host_id: string;
  project_id?: string;
  public_directory_share_id?: string;
}): Promise<HostConnectionInfo> {
  const owner = requireAccount(account_id);
  if (!host_id) {
    throw new Error("host_id must be specified");
  }
  const cacheKey = hostConnectionCacheKey({
    account_id: owner,
    host_id,
    project_id,
    public_directory_share_id,
  });
  const cached = getCachedHostConnection(cacheKey);
  if (cached != null) {
    return cached;
  }
  const inFlight = hostConnectionInFlight.get(cacheKey);
  if (inFlight != null) {
    return await inFlight;
  }
  const pending = resolveHostConnectionUncached({
    account_id: owner,
    host_id,
    project_id,
    public_directory_share_id,
  }).then((result) => {
    setCachedHostConnection(cacheKey, result);
    return result;
  });
  hostConnectionInFlight.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    hostConnectionInFlight.delete(cacheKey);
  }
}

async function resolveHostConnectionUncached({
  account_id,
  host_id,
  project_id,
  public_directory_share_id,
}: {
  account_id: string;
  host_id: string;
  project_id?: string;
  public_directory_share_id?: string;
}): Promise<HostConnectionInfo> {
  const remoteBay = await resolveRemoteHostBayIfAuthoritative(host_id);
  if (remoteBay) {
    return await getInterBayBridge().hostConnection(remoteBay).get({
      account_id,
      host_id,
      project_id,
      public_directory_share_id,
    });
  }
  const local = await resolveHostConnectionLocal({
    account_id,
    host_id,
    project_id,
    public_directory_share_id,
    allowMissing: true,
  });
  if (local) {
    return local;
  }
  const hostBay = await resolveHostBay(host_id);
  if (!hostBay || hostBay.bay_id === getConfiguredBayId()) {
    throw new Error("host not found");
  }
  return await getInterBayBridge()
    .hostConnection(hostBay.bay_id)
    .get({ account_id, host_id, project_id, public_directory_share_id });
}

export async function resolveHostConnectionLocal({
  account_id,
  host_id,
  project_id,
  public_directory_share_id,
  allowMissing = false,
}: {
  account_id?: string;
  host_id: string;
  project_id?: string;
  public_directory_share_id?: string;
  allowMissing?: boolean;
}): Promise<HostConnectionInfo | undefined> {
  const owner = requireAccount(account_id);
  return await resolveHostConnectionLocalHelper({
    account_id: owner,
    host_id,
    project_id,
    public_directory_share_id,
    allowMissing,
    loadMembership,
  });
}

export async function listHostProjects({
  account_id,
  id,
  limit,
  cursor,
  risk_only,
  free_only,
  state_filter,
  project_state,
}: {
  account_id?: string;
  id: string;
  limit?: number;
  cursor?: string;
  risk_only?: boolean;
  free_only?: boolean;
  state_filter?: HostProjectStateFilter;
  project_state?: string;
}): Promise<HostProjectsResponse> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const host = await loadHostForListing(id, account_id);
  const cappedLimit = normalizeHostProjectsLimit(limit);
  const snapshot = await listHostProjectsLocalSnapshot({
    id,
    risk_only,
    free_only,
    state_filter,
    project_state,
  });
  let rows = snapshot.rows.sort(compareHostProjectRows);
  if (cursor) {
    const decoded = decodeHostProjectsCursor(cursor);
    const cursorDate =
      decoded.last_edited == null
        ? null
        : normalizeDate(new Date(decoded.last_edited));
    if (decoded.last_edited != null && cursorDate == null) {
      throw new Error("invalid cursor timestamp");
    }
    rows = rows.filter((row) =>
      rowMatchesHostProjectsCursor(row, {
        project_id: decoded.project_id,
        last_edited: cursorDate,
      }),
    );
  }
  const trimmed = rows.slice(0, cappedLimit);

  let next_cursor: string | undefined;
  if (rows.length > cappedLimit && trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1];
    next_cursor = encodeHostProjectsCursor({
      project_id: last.project_id,
      last_edited: last.last_edited,
    });
  }

  return {
    rows: trimmed,
    summary: snapshot.summary,
    next_cursor,
    host_last_seen: normalizeDate(host.last_seen) ?? undefined,
  };
}

export async function listHostProjectsLocalSnapshot({
  id,
  risk_only,
  free_only,
  state_filter,
  project_state,
}: {
  id: string;
  risk_only?: boolean;
  free_only?: boolean;
  state_filter?: HostProjectStateFilter;
  project_state?: string;
}): Promise<HostProjectsResponse> {
  const { params, filters, needsBackupSql } = buildHostProjectsBaseQuery({
    host_id: id,
    state_filter,
    project_state,
  });

  if (risk_only) {
    filters.push(`(${needsBackupSql})`);
  }
  if (free_only) {
    filters.push(
      `(CASE
        WHEN jsonb_typeof(run_quota->'shared_compute_priority') = 'number'
          THEN (run_quota->>'shared_compute_priority')::numeric
        ELSE 0
      END = 0)`,
    );
  }

  const whereClause = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const { rows } = await pool().query<{
    project_id: string;
    title: string | null;
    state: string | null;
    provisioned: boolean | null;
    last_edited: Date | null;
    last_changed: Date | null;
    last_backup: Date | null;
    needs_backup: boolean;
    collab_count: string;
  }>(
    `
      SELECT
        project_id,
        LEFT(COALESCE(title, ''), 80) AS title,
        COALESCE(state->>'state', '') AS state,
        provisioned,
        last_edited,
        (to_jsonb(projects)->>'last_changed')::TIMESTAMP AS last_changed,
        last_backup,
        (${needsBackupSql}) AS needs_backup,
        COALESCE(
          (
            SELECT COUNT(*)
            FROM jsonb_object_keys(COALESCE(users::jsonb, '{}'::jsonb))
          ),
          0
        ) AS collab_count
      FROM projects
      ${whereClause}
      ORDER BY COALESCE(last_edited, to_timestamp(0)) DESC, project_id DESC
    `,
    params,
  );

  const summaryMap = await loadHostBackupStatus([id]);
  const summary = summaryMap.get(id) ?? {
    total: 0,
    provisioned: 0,
    running: 0,
    provisioned_up_to_date: 0,
    provisioned_needs_backup: 0,
    backup_exposure_grace_minutes: BACKUP_EXPOSURE_GRACE_MINUTES,
  };

  const resultRows: HostProjectRow[] = rows.map((row) => ({
    project_id: row.project_id,
    title: row.title ?? "",
    state: row.state ?? "",
    provisioned: row.provisioned ?? null,
    last_edited: normalizeDate(row.last_edited),
    last_changed: normalizeDate(row.last_changed),
    last_backup: normalizeDate(row.last_backup),
    needs_backup: !!row.needs_backup,
    collab_count: Number(row.collab_count ?? 0),
  }));

  return {
    rows: resultRows,
    summary,
  };
}

const HOST_PROJECT_RUNNING_STATES_SQL = `COALESCE(state->>'state', '') IN ('running','starting')`;

function normalizeHostProjectStateFilter(
  state_filter?: HostProjectStateFilter,
): HostProjectStateFilter {
  const normalized = `${state_filter ?? "all"}`.trim().toLowerCase() || "all";
  if (
    normalized === "all" ||
    normalized === "running" ||
    normalized === "stopped" ||
    normalized === "unprovisioned"
  ) {
    return normalized;
  }
  throw new Error(
    "invalid state_filter; expected all, running, stopped, or unprovisioned",
  );
}

function buildHostProjectsBaseQuery({
  host_id,
  state_filter,
  project_state,
}: {
  host_id: string;
  state_filter?: HostProjectStateFilter;
  project_state?: string;
}) {
  const needsBackupSql = `
    provisioned IS TRUE
    AND (
      last_backup IS NULL
      OR (
        COALESCE((to_jsonb(projects)->>'last_changed')::TIMESTAMP, last_edited) IS NOT NULL
        AND COALESCE((to_jsonb(projects)->>'last_changed')::TIMESTAMP, last_edited) > last_backup + ($2::int * INTERVAL '1 minute')
      )
    )
  `;
  const params: any[] = [host_id, BACKUP_EXPOSURE_GRACE_MINUTES];
  const filters: string[] = ["deleted IS NOT true", "host_id = $1"];
  const normalizedStateFilter = normalizeHostProjectStateFilter(state_filter);

  if (normalizedStateFilter === "running") {
    filters.push(`(${HOST_PROJECT_RUNNING_STATES_SQL})`);
  } else if (normalizedStateFilter === "stopped") {
    filters.push(
      `(provisioned IS TRUE AND NOT (${HOST_PROJECT_RUNNING_STATES_SQL}))`,
    );
  } else if (normalizedStateFilter === "unprovisioned") {
    filters.push(`(provisioned IS NOT TRUE)`);
  }

  const normalizedProjectState = `${project_state ?? ""}`.trim();
  if (normalizedProjectState) {
    params.push(normalizedProjectState);
    filters.push(`(COALESCE(state->>'state', '') = $${params.length})`);
  }

  return {
    params,
    filters,
    needsBackupSql,
    normalizedStateFilter,
    normalizedProjectState,
  };
}

async function selectHostProjectActionRows({
  account_id,
  id,
  risk_only,
  free_only,
  state_filter,
  project_state,
}: {
  account_id?: string;
  id: string;
  risk_only?: boolean;
  free_only?: boolean;
  state_filter?: HostProjectStateFilter;
  project_state?: string;
}): Promise<{
  host: Awaited<ReturnType<typeof loadHostForListing>>;
  state_filter: HostProjectStateFilter;
  project_state?: string;
  rows: Array<{ project_id: string; state: string }>;
}> {
  const host = await loadHostForListing(id, account_id);
  const { normalizedStateFilter, normalizedProjectState } =
    buildHostProjectsBaseQuery({
      host_id: id,
      state_filter,
      project_state,
    });
  const snapshot = await listHostProjectsLocalSnapshot({
    id,
    risk_only,
    free_only,
    state_filter,
    project_state,
  });
  const rows = snapshot.rows.sort(compareHostProjectRows);

  return {
    host,
    state_filter: normalizedStateFilter,
    project_state: normalizedProjectState || undefined,
    rows: rows.map((row) => ({
      project_id: row.project_id,
      state: row.state ?? "",
    })),
  };
}

export async function getCatalog({
  account_id,
  provider,
}: {
  account_id?: string;
  provider?: string;
}): Promise<HostCatalog> {
  const owner = requireAccount(account_id);
  const cloud = provider ?? "gcp";
  if (cloud === "self-host") {
    if (!(await isAdmin(owner))) {
      throw new Error("self-hosted hosts are limited to admins");
    }
    const { rows } = await pool().query<{
      connector_id: string;
      name: string | null;
      last_seen: Date | null;
      metadata: any;
    }>(
      `SELECT connector_id, name, last_seen, metadata
         FROM self_host_connectors
        WHERE account_id=$1 AND revoked IS NOT TRUE
        ORDER BY created DESC`,
      [account_id],
    );
    const connectors = rows.map((row) => ({
      id: row.connector_id,
      name: row.name ?? undefined,
      last_seen: row.last_seen ? row.last_seen.toISOString() : undefined,
      version: row.metadata?.version,
    }));
    const { project_hosts_self_host_alpha_enabled } = await getServerSettings();
    const modes = (await hasCloudflareTunnel())
      ? ["cloudflare", "local"]
      : ["local"];
    const kinds = ["direct"];
    if (project_hosts_self_host_alpha_enabled) {
      kinds.push("multipass");
    }
    return {
      provider: cloud,
      entries: [
        {
          kind: "connectors",
          scope: "account",
          payload: connectors,
        },
        {
          kind: "self_host_modes",
          scope: "account",
          payload: modes,
        },
        {
          kind: "self_host_kinds",
          scope: "account",
          payload: kinds,
        },
      ],
      provider_capabilities: Object.fromEntries(
        listServerProviders().map((entry) => [
          entry.id,
          entry.entry.capabilities,
        ]),
      ),
    };
  }
  const { rows } = await pool().query(
    `SELECT kind, scope, payload
       FROM cloud_catalog_cache
      WHERE provider=$1`,
    [cloud],
  );

  const catalog: HostCatalog = {
    provider: cloud,
    entries: rows.map((row) => ({
      kind: row.kind,
      scope: row.scope,
      payload: row.payload,
    })),
    provider_capabilities: Object.fromEntries(
      listServerProviders().map((entry) => [
        entry.id,
        entry.entry.capabilities,
      ]),
    ),
  };

  if (cloud === "nebius") {
    try {
      const capacity = await getNebiusComputeCapacityAdvice();
      catalog.entries = catalog.entries.filter(
        ({ kind }) => kind !== "capacity_advice",
      );
      catalog.entries.push({
        kind: "capacity_advice",
        scope: "global",
        payload: capacity,
      });
    } catch {
      // Capacity advice is best effort and must not hide the base catalog.
    }
  }

  return catalog;
}

async function queueHostProjectsAction({
  kind,
  account_id,
  id,
  state_filter,
  project_state,
  risk_only,
  free_only,
  parallel,
}: {
  kind: "host-stop-projects" | "host-restart-projects";
  account_id?: string;
  id: string;
  state_filter?: HostProjectStateFilter;
  project_state?: string;
  risk_only?: boolean;
  free_only?: boolean;
  parallel?: number;
}): Promise<HostLroResponse> {
  const effectiveStateFilter =
    kind === "host-restart-projects" ? "running" : state_filter;
  if (
    kind === "host-restart-projects" &&
    state_filter != null &&
    normalizeHostProjectStateFilter(state_filter) !== "running"
  ) {
    throw new Error("host project restart is limited to running projects");
  }
  const normalizedProjectState = `${project_state ?? ""}`.trim();
  if (
    kind === "host-restart-projects" &&
    normalizedProjectState &&
    normalizedProjectState !== "running" &&
    normalizedProjectState !== "starting"
  ) {
    throw new Error("host project restart is limited to running projects");
  }
  const {
    host,
    rows,
    state_filter: normalizedStateFilter,
  } = await selectHostProjectActionRows({
    account_id,
    id,
    state_filter: effectiveStateFilter,
    project_state,
    risk_only,
    free_only,
  });
  return await createHostLro({
    kind,
    row: host,
    account_id,
    input: {
      id: host.id,
      account_id,
      state_filter: normalizedStateFilter,
      project_state: normalizedProjectState || undefined,
      risk_only: !!risk_only,
      free_only: !!free_only,
      parallel,
      projects: rows,
    },
    dedupe_key: `${kind}:${host.id}:${normalizedStateFilter}:${`${project_state ?? ""}`.trim()}:${!!risk_only}:${!!free_only}`,
  });
}

export async function backupHostProjects({
  account_id,
  id,
  parallel,
}: {
  account_id?: string;
  id: string;
  parallel?: number;
}): Promise<HostLroResponse> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForStartStop(id, account_id);
  const snapshot = await listHostProjectsLocalSnapshot({
    id: row.id,
    state_filter: "all",
  });
  const projects = snapshot.rows
    .sort(compareHostProjectRows)
    .map((project) => ({
      project_id: project.project_id,
      state: project.state ?? "",
      provisioned: project.provisioned,
      last_edited: project.last_edited,
      last_changed: project.last_changed,
      last_backup: project.last_backup,
      needs_backup: project.needs_backup,
    }));
  return await createHostLro({
    kind: HOST_BACKUP_ALL_LRO_KIND,
    row,
    account_id,
    input: {
      id: row.id,
      account_id,
      parallel,
      projects,
    },
    dedupe_key: `${HOST_BACKUP_ALL_LRO_KIND}:${row.id}`,
  });
}

export async function stopHostProjects({
  account_id,
  browser_id,
  session_hash,
  id,
  state_filter,
  project_state,
  risk_only,
  free_only,
  parallel,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  state_filter?: HostProjectStateFilter;
  project_state?: string;
  risk_only?: boolean;
  free_only?: boolean;
  parallel?: number;
}): Promise<HostLroResponse> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: true,
  });
  return await queueHostProjectsAction({
    kind: "host-stop-projects",
    account_id,
    id,
    state_filter,
    project_state,
    risk_only,
    free_only,
    parallel,
  });
}

export async function restartHostProjects({
  account_id,
  browser_id,
  session_hash,
  id,
  state_filter,
  project_state,
  risk_only,
  parallel,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  state_filter?: HostProjectStateFilter;
  project_state?: string;
  risk_only?: boolean;
  parallel?: number;
}): Promise<HostLroResponse> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: true,
  });
  return await queueHostProjectsAction({
    kind: "host-restart-projects",
    account_id,
    id,
    state_filter,
    project_state,
    risk_only,
    parallel,
  });
}

export async function updateCloudCatalog({
  account_id,
  provider,
}: {
  account_id?: string;
  provider?: string;
}): Promise<void> {
  const owner = requireAccount(account_id);
  if (!(await isAdmin(owner))) {
    throw new Error("not authorized");
  }
  await refreshCloudCatalogNow({
    provider: provider as ProviderId | undefined,
    wait: true,
  });
}

export async function getHostLog({
  account_id,
  id,
  limit,
}: {
  account_id?: string;
  id: string;
  limit?: number;
}): Promise<
  {
    id: string;
    vm_id: string;
    ts?: string | null;
    action: string;
    status: string;
    provider?: string | null;
    spec?: Record<string, any> | null;
    error?: string | null;
  }[]
> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  await loadHostForView(id, account_id);
  const entries = await listCloudVmLog({ vm_id: id, limit });
  return entries.map((entry) => ({
    id: entry.id,
    vm_id: entry.vm_id,
    ts: entry.ts ? entry.ts.toISOString() : null,
    action: entry.action,
    status: entry.status,
    provider: entry.provider ?? null,
    spec: entry.spec ?? null,
    error: entry.error ?? null,
  }));
}

export async function getHostAvailability({
  account_id,
  id,
  days,
}: {
  account_id?: string;
  id: string;
  days?: number;
}): Promise<HostAvailabilityReport> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { full_view } = await loadHostForAvailability(id, account_id);
  const report = await getHostAvailabilityReport({ host_id: id, days });
  return full_view ? report : sanitizeAvailabilityReportForPlacement(report);
}

export async function annotateHostAvailabilityEvent({
  account_id,
  id,
  event_id,
  admin_note,
  admin_note_visibility,
  category,
  planned,
  summary,
}: {
  account_id?: string;
  id: string;
  event_id: string;
  admin_note?: string | null;
  admin_note_visibility?: "private" | "public";
  category?: HostAvailabilityCategory;
  planned?: boolean;
  summary?: string | null;
}): Promise<HostAvailabilityEvent> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForView(id, account_id);
  if (account_id) {
    await requireLoadedHostPermission({
      row,
      account_id,
      permission: "manage-access",
    });
  }
  return await annotateHostAvailabilityEventInternal({
    event_id,
    admin_note,
    admin_note_visibility,
    category,
    planned,
    summary,
  });
}

function normalizeHostRuntimeLogLines(lines?: number): number {
  const n = Number(lines ?? 200);
  if (!Number.isFinite(n)) return 200;
  return Math.max(1, Math.min(5000, Math.floor(n)));
}

export async function getHostRuntimeLog({
  account_id,
  id,
  lines,
  source,
}: {
  account_id?: string;
  id: string;
  lines?: number;
  source?: HostRuntimeLogSource;
}): Promise<{ host_id: string; source: string; lines: number; text: string }> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  await loadOwnedHost(id, account_id);
  const client = await hostControlClient(id);
  const response = await client.getRuntimeLog({
    lines: normalizeHostRuntimeLogLines(lines),
    source,
  });
  return {
    host_id: id,
    source: response.source,
    lines: response.lines,
    text: response.text,
  };
}

export async function getHostMetricsHistory({
  account_id,
  id,
  window_minutes,
  max_points,
}: {
  account_id?: string;
  id: string;
  window_minutes?: number;
  max_points?: number;
}): Promise<HostMetricsHistory> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const host = await loadHostForListing(id, account_id);
  const history = await loadProjectHostMetricsHistory({
    host_ids: [host.id],
    window_minutes,
    max_points,
  });
  return (
    history.get(host.id) ?? {
      window_minutes: Math.max(5, Math.floor(Number(window_minutes ?? 60))),
      point_count: 0,
      points: [],
    }
  );
}

export async function listHostRootfsImages({
  account_id,
  id,
}: {
  account_id?: string;
  id: string;
}): Promise<HostRootfsImage[]> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForRootfsManagement(id, account_id);
  const availability = computeHostOperationalAvailability(row);
  if (!availability.operational) {
    throw new Error(
      availability.reason_unavailable ??
        "host must be running to inspect RootFS cache",
    );
  }
  const client = await hostControlClient(id, HOST_ROOTFS_RPC_TIMEOUT_MS);
  return await enrichHostRootfsImages(await client.listRootfsImages());
}

export async function pullHostRootfsImage({
  account_id,
  session_hash,
  internalAuth,
  id,
  image,
}: {
  account_id?: string;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  image: string;
}): Promise<HostRootfsImage> {
  await assertHostSoftwareAdmin(account_id);
  await requireDangerousHostMutationAuth({
    account_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForSoftwareLifecycle(id, account_id);
  const availability = computeHostOperationalAvailability(row);
  if (!availability.operational) {
    throw new Error(
      availability.reason_unavailable ??
        "host must be running to pull RootFS images",
    );
  }
  const client = await hostControlClient(id, HOST_ROOTFS_RPC_TIMEOUT_MS);
  try {
    return await client.pullRootfsImage({ image });
  } catch (err) {
    const autoGrow = await maybeAutoGrowHostDiskForReservationFailure({
      host_id: id,
      err,
    });
    if (autoGrow.grown) {
      return await client.pullRootfsImage({ image });
    }
    throw err;
  }
}

export async function deleteHostRootfsImage({
  account_id,
  session_hash,
  internalAuth,
  id,
  image,
}: {
  account_id?: string;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  image: string;
}): Promise<{ removed: boolean }> {
  await assertHostSoftwareAdmin(account_id);
  await requireDangerousHostMutationAuth({
    account_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForSoftwareLifecycle(id, account_id);
  const availability = computeHostOperationalAvailability(row);
  if (!availability.operational) {
    throw new Error(
      availability.reason_unavailable ??
        "host must be running to delete RootFS images",
    );
  }
  const client = await hostControlClient(id, HOST_ROOTFS_RPC_TIMEOUT_MS);
  return await client.deleteRootfsImage({ image });
}

export async function gcDeletedHostRootfsImages({
  account_id,
  session_hash,
  internalAuth,
  id,
}: {
  account_id?: string;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
}): Promise<HostRootfsGcResult> {
  await assertHostSoftwareAdmin(account_id);
  await requireDangerousHostMutationAuth({
    account_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForSoftwareLifecycle(id, account_id);
  const availability = computeHostOperationalAvailability(row);
  if (!availability.operational) {
    throw new Error(
      availability.reason_unavailable ??
        "host must be running to garbage collect RootFS images",
    );
  }
  const client = await hostControlClient(id, HOST_ROOTFS_RPC_TIMEOUT_MS);
  const entries = await enrichHostRootfsImages(await client.listRootfsImages());
  const items: HostRootfsGcResult["items"] = [];
  for (const entry of entries) {
    if (!entry.host_gc_eligible) {
      items.push({
        image: entry.image,
        status: "skipped",
        reason: entry.managed
          ? entry.release_gc_status === "deleted"
            ? "image is still referenced on this host"
            : entry.release_gc_status
              ? `central release status is ${entry.release_gc_status}`
              : "central release is still active"
          : "image is not managed by the RootFS release registry",
      });
      continue;
    }
    try {
      const result = await client.deleteRootfsImage({ image: entry.image });
      items.push({
        image: entry.image,
        status: result.removed ? "removed" : "skipped",
        reason: result.removed ? undefined : "image was not present in cache",
      });
    } catch (err) {
      items.push({
        image: entry.image,
        status: "failed",
        reason: err instanceof Error ? err.message : `${err}`,
      });
    }
  }
  return {
    scanned: entries.length,
    removed: items.filter((item) => item.status === "removed").length,
    skipped: items.filter((item) => item.status === "skipped").length,
    failed: items.filter((item) => item.status === "failed").length,
    items,
  };
}

async function loadHostForExam({
  id,
  account_id,
  require_entitlement,
}: {
  id: string;
  account_id?: string;
  require_entitlement: boolean;
}): Promise<{ row: any; eligible: boolean; eligibility_reason?: string }> {
  const actor = requireAccount(account_id);
  const access = await requireHostPermission({
    host_id: id,
    account_id: actor,
    permission: "start-stop",
    admin_view: true,
  });
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error("host not found");
  const membership = await loadMembership(actor);
  const eligible =
    access.is_admin || membership.entitlements?.features?.exam_mode === true;
  const eligibility_reason = eligible
    ? undefined
    : "Exam mode is currently available only to explicitly enabled accounts.";
  if (require_entitlement && !eligible) {
    throw new Error(eligibility_reason);
  }
  return { row, eligible, eligibility_reason };
}

async function requireFreshExamMutation({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
}): Promise<string | undefined> {
  if (internalAuth === HOST_DANGEROUS_INTERNAL_AUTH) {
    return session_hash ?? undefined;
  }
  const auth = await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id: browser_id ?? undefined,
    session_hash: session_hash ?? undefined,
    required: true,
  });
  return auth.session_hash ?? session_hash ?? undefined;
}

export async function getHostExamState({
  account_id,
  id,
}: {
  account_id?: string;
  id: string;
}): Promise<HostExamState> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row, eligible, eligibility_reason } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: false,
  });
  return await getExamStateLocal({ host: row, eligible, eligibility_reason });
}

export async function setHostExamConfig({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
  config,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  config: HostExamConfigInput;
}): Promise<HostExamState> {
  await requireFreshExamMutation({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: true,
  });
  await setExamConfigLocal({
    host: row,
    actor_account_id: requireAccount(account_id),
    input: config,
  });
  return await getExamStateLocal({ host: row, eligible: true });
}

export async function createHostExamRun({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
  rootfs_image,
  cleanup_mode,
  scheduled_stop_at,
  stop_host_at_deadline,
  idempotency_key,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  rootfs_image: string;
  cleanup_mode?: HostExamCleanupMode;
  scheduled_stop_at?: string;
  stop_host_at_deadline?: boolean;
  idempotency_key: string;
}): Promise<HostExamState & { token: string }> {
  await requireFreshExamMutation({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: true,
  });
  const { token } = await createExamRunLocal({
    host: row,
    actor_account_id: requireAccount(account_id),
    rootfs_image,
    cleanup_mode,
    scheduled_stop_at,
    stop_host_at_deadline,
    idempotency_key,
  });
  return {
    ...(await getExamStateLocal({ host: row, eligible: true })),
    token,
  };
}

export async function rotateHostExamToken({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
  run_id,
  idempotency_key,
  token: requestedToken,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  run_id: string;
  idempotency_key: string;
  token?: string;
}): Promise<HostExamState & { token: string }> {
  await requireFreshExamMutation({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: true,
  });
  const { token } = await rotateExamTokenLocal({
    host: row,
    run_id,
    idempotency_key,
    token: requestedToken,
  });
  return {
    ...(await getExamStateLocal({ host: row, eligible: true })),
    token,
  };
}

export async function openHostExamRun({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
  run_id,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  run_id: string;
  idempotency_key: string;
}): Promise<HostExamState> {
  await requireFreshExamMutation({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: true,
  });
  await openExamRunLocal({ host: row, run_id });
  return await getExamStateLocal({ host: row, eligible: true });
}

export async function updateHostExamDeadline({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
  run_id,
  cleanup_mode,
  scheduled_stop_at,
  stop_host_at_deadline,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  run_id: string;
  cleanup_mode?: HostExamCleanupMode;
  scheduled_stop_at?: string;
  stop_host_at_deadline?: boolean;
  idempotency_key: string;
}): Promise<HostExamState> {
  await requireFreshExamMutation({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: true,
  });
  await updateExamDeadlineLocal({
    host: row,
    run_id,
    cleanup_mode,
    scheduled_stop_at,
    stop_host_at_deadline,
  });
  return await getExamStateLocal({ host: row, eligible: true });
}

export async function increaseHostExamCapacity({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
  run_id,
  max_projects,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  run_id: string;
  max_projects: number;
  idempotency_key: string;
}): Promise<HostExamState> {
  await requireFreshExamMutation({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: true,
  });
  await increaseExamCapacityLocal({ host: row, run_id, max_projects });
  return await getExamStateLocal({ host: row, eligible: true });
}

export async function stopAndEraseHostExamRun({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
  run_id,
  stop_host = true,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  run_id: string;
  stop_host?: boolean;
  idempotency_key: string;
}): Promise<HostExamState> {
  await requireFreshExamMutation({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: true,
  });
  await stopAndEraseExamRunLocal({
    host: row,
    run_id,
    poweroff: false,
  });
  if (stop_host) {
    await stopHostInternal({ account_id, id });
  }
  // The row loaded before cleanup still says "running". Reload it after a
  // requested shutdown so state rendering does not try to contact the now
  // disconnected project-host or briefly re-enable preparation controls.
  const { row: currentRow } = await loadHostForExam({
    id,
    account_id,
    require_entitlement: true,
  });
  return await getExamStateLocal({ host: currentRow, eligible: true });
}

export async function listHostSshAuthorizedKeys({
  account_id,
  id,
}: {
  account_id?: string;
  id: string;
}): Promise<{
  host_id: string;
  user: string;
  home: string;
  path: string;
  keys: string[];
}> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  await loadOwnedHost(id, account_id);
  const client = await hostControlClient(id);
  const response = await client.listHostSshAuthorizedKeys();
  return {
    host_id: id,
    user: response.user,
    home: response.home,
    path: response.path,
    keys: response.keys ?? [],
  };
}

export async function addHostSshAuthorizedKey({
  account_id,
  session_hash,
  internalAuth,
  id,
  public_key,
  user,
}: {
  account_id?: string;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  public_key: string;
  user?: string;
}): Promise<{
  host_id: string;
  user: string;
  home: string;
  path: string;
  keys: string[];
  added: boolean;
}> {
  await requireDangerousHostMutationAuth({
    account_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  await loadOwnedHost(id, account_id);
  const client = await hostControlClient(id);
  const response = await client.addHostSshAuthorizedKey({ public_key, user });
  return {
    host_id: id,
    user: response.user,
    home: response.home,
    path: response.path,
    keys: response.keys ?? [],
    added: !!response.added,
  };
}

export async function removeHostSshAuthorizedKey({
  account_id,
  session_hash,
  internalAuth,
  id,
  public_key,
}: {
  account_id?: string;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  public_key: string;
}): Promise<{
  host_id: string;
  user: string;
  home: string;
  path: string;
  keys: string[];
  removed: boolean;
}> {
  await requireDangerousHostMutationAuth({
    account_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  await loadOwnedHost(id, account_id);
  const client = await hostControlClient(id);
  const response = await client.removeHostSshAuthorizedKey({ public_key });
  return {
    host_id: id,
    user: response.user,
    home: response.home,
    path: response.path,
    keys: response.keys ?? [],
    removed: !!response.removed,
  };
}

export async function createHost({
  account_id,
  browser_id,
  session_hash,
  name,
  region,
  size,
  gpu = false,
  funding_mode,
  pricing_model,
  interruption_restore_policy,
  spot_recovery_policy,
  start_after_create = true,
  machine,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  name: string;
  region: string;
  size: string;
  gpu?: boolean;
  funding_mode?: HostFundingMode;
  pricing_model?: HostPricingModel;
  interruption_restore_policy?: HostInterruptionRestorePolicy;
  spot_recovery_policy?: HostSpotRecoveryPolicy;
  start_after_create?: boolean;
  machine?: Host["machine"];
}): Promise<Host> {
  const owner = requireAccount(account_id);
  // The bay later runs ssh with machine metadata values: refuse bad ones
  // first, and store a self-host target in its canonical form.
  assertHostSshMetadataAllowed(machine?.metadata);
  machine = withCanonicalSshTarget(machine);
  const title = normalizeProjectHostTitle(name);
  const requestedFundingMode = normalizeRequestedHostFundingMode(funding_mode);
  await assertUserHostCreateAllowed({ account_id: owner });
  assertProjectHostDiskTypeSupported({
    cloud: machine?.cloud,
    disk_type: machine?.disk_type,
  });
  if (normalizeProviderId(machine?.cloud) === "local") {
    // A development/test provider with no VM; its runtime comes from the
    // request, so it is never offered to non-admins.
    if (!(await isAdmin(owner))) {
      throw new Error("local hosts are limited to admins");
    }
  }
  if (normalizeProviderId(machine?.cloud) === "self-host") {
    if (!(await isAdmin(owner))) {
      throw new Error("self-hosted hosts are limited to admins");
    }
    const settings = await getServerSettings();
    if (settings.project_hosts_self_host_alpha_enabled !== true) {
      throw new Error(
        "self-hosted project hosts are disabled in site settings",
      );
    }
  }
  const auth = await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: hostActionRequiresInteractiveFreshAuth(machine?.cloud),
  });
  const membership = await loadMembership(owner);
  requireCreateHosts(membership.entitlements);
  await assertRequestedHostFundingModeAllowed({
    account_id: owner,
    machine_cloud: machine?.cloud,
    funding_mode: requestedFundingMode,
  });
  await assertDedicatedHostAdmissionForAccount({
    account_id: owner,
    action: "create",
    machine_cloud: machine?.cloud,
    has_active_second_factor_override: auth.allow_second_factor_override,
    funding_mode_override: requestedFundingMode,
  });
  return await createHostInternalHelper({
    owner,
    name: title,
    region,
    size,
    gpu,
    funding_mode: requestedFundingMode,
    pricing_model,
    interruption_restore_policy,
    spot_recovery_policy,
    start_after_create,
    machine,
    normalizeHostPricingModel,
    normalizeHostInterruptionRestorePolicy,
    defaultInterruptionRestorePolicy,
    parseRow,
  });
}

function assertProjectHostDiskTypeSupported({
  cloud,
  disk_type,
}: {
  cloud?: HostMachine["cloud"];
  disk_type?: HostMachine["disk_type"];
}) {
  if (normalizeProviderId(cloud) === "gcp" && disk_type === "standard") {
    throw new Error(
      "GCP standard persistent disks are not supported for project hosts; use balanced or ssd",
    );
  }
}

// What a pending machine change was going from and to (no secrets, no ids).
function machineChangeSummary(machine: HostMachine) {
  return {
    machine_type: machine.machine_type ?? null,
    gpu_type: machine.gpu_type ?? null,
    gpu_count: machine.gpu_count ?? 0,
  };
}

async function setMachineChangePending(
  host_id: string,
  marker: Record<string, any> | null,
): Promise<void> {
  if (marker == null) {
    await pool().query(
      `UPDATE project_hosts SET metadata = metadata - 'machine_change_pending', updated=NOW() WHERE id=$1 AND deleted IS NULL`,
      [host_id],
    );
    return;
  }
  await pool().query(
    `UPDATE project_hosts SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{machine_change_pending}', $2::jsonb), updated=NOW() WHERE id=$1 AND deleted IS NULL`,
    [host_id, JSON.stringify(marker)],
  );
}

// A request that changes nothing, on a host whose machine change did not
// finish, settles it: the VM is set to the host's recorded machine (a no-op
// if it already is) and the pending mark is cleared.
async function settleUnfinishedMachineChange(row: any): Promise<Host> {
  const metadata = row.metadata ?? {};
  const machine: HostMachine = metadata.machine ?? {};
  const machineCloud = normalizeProviderId(machine.cloud);
  const runtime = metadata.runtime ?? {};
  const hasVm = row.status !== "deprovisioned" && !!runtime.instance_id;
  if (hasVm && row.status !== "off") {
    throw new Error(
      "stop the host before settling its unfinished machine change",
    );
  }
  if (hasVm && machineCloud === "gcp") {
    const { entry, creds } = await getProviderContext(machineCloud, {
      region: row.region,
    });
    if (entry.provider.updateMachine) {
      const settled = await entry.provider.updateMachine(
        runtime,
        hostMachineShape({
          ...row,
          metadata: { ...metadata, machine, gpu: machineHasGpu(machine) },
        }),
        creds,
      );
      await pool().query(
        `UPDATE project_hosts SET metadata = jsonb_set(metadata - 'machine_change_pending', '{runtime}', $2::jsonb), updated=NOW() WHERE id=$1 AND deleted IS NULL`,
        [row.id, JSON.stringify(settled)],
      );
    }
  } else {
    await setMachineChangePending(row.id, null);
  }
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [row.id],
  );
  if (!rows[0]) throw new Error("host not found");
  return parseRow(rows[0]);
}

function assertNoUnfinishedMachineChange(row: {
  status?: string | null;
  metadata?: any;
}) {
  // Without a VM (deprovisioned) the next start provisions one from the row,
  // so there is nothing that could differ.
  const hasVm =
    row.status !== "deprovisioned" && !!row.metadata?.runtime?.instance_id;
  if (hasVm && row.metadata?.machine_change_pending) {
    throw Object.assign(
      new Error(
        "a machine change for this host did not finish; apply the change again, or submit the host's current settings unchanged to settle it, before starting the host",
      ),
      { code: "host_machine_change_unfinished" },
    );
  }
}

// Host operations that must not run while a machine change is being applied
// to the host's VM, nor be queued while one is.
const HOST_MACHINE_CHANGE_CONFLICTING_LRO_KINDS: readonly string[] = [
  HOST_START_LRO_KIND,
  HOST_STOP_LRO_KIND,
  HOST_RESTART_LRO_KIND,
  // a billing rescue drain starts the host
  HOST_DRAIN_LRO_KIND,
  HOST_RELOCATE_LRO_KIND,
  HOST_DEPROVISION_LRO_KIND,
  HOST_DELETE_LRO_KIND,
  HOST_FORCE_DEPROVISION_LRO_KIND,
];

async function createHostLro(
  opts: Parameters<typeof createHostLroUnlocked>[0],
): Promise<HostLroResponse> {
  if (HOST_MACHINE_CHANGE_CONFLICTING_LRO_KINDS.includes(opts.kind)) {
    return await withHostMachineChangeLock(opts.row.id, () =>
      createHostLroUnlocked(opts),
    );
  }
  return await createHostLroUnlocked(opts);
}

async function createHostLroUnlocked({
  kind,
  row,
  account_id,
  input,
  dedupe_key,
}: {
  kind: HostLroKind;
  row: { id: string };
  account_id?: string;
  input: any;
  dedupe_key?: string;
}): Promise<HostLroResponse> {
  const op = await createLro({
    kind,
    scope_type: "host",
    scope_id: row.id,
    created_by: account_id,
    routing: "hub",
    input,
    dedupe_key,
    status: "queued",
  });
  // Not awaited: the operation is stored.
  void publishStoredLroSummary(op);
  publishLroEvent({
    scope_type: op.scope_type,
    scope_id: op.scope_id,
    op_id: op.op_id,
    event: {
      type: "progress",
      ts: Date.now(),
      phase: "queued",
      message: "queued",
      progress: 0,
      detail: input,
    },
  }).catch(() => {});
  return {
    op_id: op.op_id,
    scope_type: "host",
    scope_id: row.id,
    service: PERSIST_SERVICE,
    stream_name: lroStreamName(op.op_id),
    kind,
  };
}

async function listActiveHostLrosForKinds({
  host_id,
  kinds,
}: {
  host_id: string;
  kinds: readonly string[];
}) {
  const active = await listLro({
    scope_type: "host",
    scope_id: host_id,
  });
  return active.filter(
    (op) =>
      (op.status === "queued" || op.status === "running") &&
      kinds.includes(op.kind),
  );
}

// Upgrades and rollouts restart project-host, which then registers before the
// op has recorded the host's new desired versions; automatic convergence
// waits for them (see hostSoftwareChangeOpInFlight).
const HOST_SOFTWARE_CHANGE_LRO_KINDS = [
  HOST_UPGRADE_LRO_KIND,
  HOST_ROLLOUT_MANAGED_COMPONENTS_LRO_KIND,
] as const;
async function hostSoftwareChangeInFlight(host_id: string): Promise<boolean> {
  const now = Date.now();
  return (
    await listActiveHostLrosForKinds({
      host_id,
      kinds: HOST_SOFTWARE_CHANGE_LRO_KINDS,
    })
  ).some((op) => hostSoftwareChangeOpInFlight(op, now));
}

async function assertNoPendingDestructiveHostOp(host_id: string) {
  const active = await listActiveHostLrosForKinds({
    host_id,
    kinds: HOST_DESTRUCTIVE_LRO_KINDS,
  });
  if (active.length === 0) {
    return;
  }
  const kinds = Array.from(new Set(active.map((op) => op.kind)))
    .sort()
    .join(", ");
  throw Object.assign(
    new Error(
      `host already has a pending destructive operation (${kinds}); wait for it to finish before starting or restarting`,
    ),
    { code: "host_deprovision_pending" },
  );
}

async function cancelHostOpsPreemptedByDestructiveAction(host_id: string) {
  const active = await listActiveHostLrosForKinds({
    host_id,
    kinds: HOST_PREEMPTED_BY_DESTRUCTIVE_LRO_KINDS,
  });
  for (const op of active) {
    const updated = await updateLro({
      op_id: op.op_id,
      status: "canceled",
      error:
        "canceled because a destructive host operation was requested for this host",
      // It may have ended since it was listed; then its ending stays.
      if_status: ["queued", "running"],
    });
    // Not awaited: the cancel is stored.
    void publishStoredLroSummary(updated);
  }
}

export async function startHost({
  account_id,
  browser_id,
  session_hash,
  id,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
}): Promise<HostLroResponse> {
  const actor = requireAccount(account_id);
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForStartStop(id, actor);
  // A local host's runtime comes from its stored request values; only an
  // admin may start one (the start worker checks this again).
  if (
    normalizeProviderId(row.metadata?.machine?.cloud) === "local" &&
    !(await isAdmin(actor))
  ) {
    throw new Error("local hosts are limited to admins");
  }
  assertHostNotUnderMaintenance(row);
  assertNoUnfinishedMachineChange(row);
  const billingOwner = hostBillingOwnerAccountId(row, actor);
  assertHostBillingEnforcementAllowsStart(row.metadata);
  const auth = await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: hostActionRequiresInteractiveFreshAuth(
      row.metadata?.machine?.cloud,
    ),
  });
  await assertRequestedHostFundingModeAllowed({
    account_id: billingOwner,
    machine_cloud: row.metadata?.machine?.cloud,
    funding_mode: currentHostFundingMode(row.metadata),
  });
  await assertNoPendingDestructiveHostOp(row.id);
  await assertDedicatedHostAdmissionForAccount({
    account_id: billingOwner,
    action: "start",
    machine_cloud: row.metadata?.machine?.cloud,
    has_active_second_factor_override: auth.allow_second_factor_override,
    funding_mode_override: currentHostFundingMode(row.metadata),
  });
  return await createHostLro({
    kind: HOST_START_LRO_KIND,
    row,
    account_id,
    input: { id: row.id, account_id },
    dedupe_key: `${HOST_START_LRO_KIND}:${row.id}`,
  });
}

export async function startHostInternal({
  account_id,
  id,
  billing_rescue,
  onWorkQueued,
}: {
  account_id?: string;
  id: string;
  billing_rescue?: boolean;
  onWorkQueued?: (workId: string) => void;
}): Promise<Host> {
  return await startHostInternalHelper({
    account_id,
    id,
    billing_rescue,
    onWorkQueued,
    // Internal starts (billing rescue, drains, recovery) also refuse a host
    // whose machine change did not finish.
    loadHostForStartStop: async (
      ...args: Parameters<typeof loadHostForStartStop>
    ) => {
      const row = await loadHostForStartStop(...args);
      assertNoUnfinishedMachineChange(row);
      return row;
    },
    markHostActionPending,
    logStatusUpdate,
    parseRow,
  });
}

export async function stopHost({
  account_id,
  browser_id,
  session_hash,
  id,
  skip_backups,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  skip_backups?: boolean;
}): Promise<HostLroResponse> {
  await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: true,
  });
  return await queueHostStop({ account_id, id, skip_backups });
}

/**
 * Queue a stop of a host owned by this bay, as `account_id` (who must be
 * allowed to stop it). No fresh-auth check: stopHost does that for users,
 * and trusted server code calls this as a system action.
 */
export async function queueHostStop({
  account_id,
  id,
  skip_backups,
}: {
  account_id?: string;
  id: string;
  skip_backups?: boolean;
}): Promise<HostLroResponse> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForStartStop(id, account_id);
  assertHostNotUnderMaintenance(row);
  await eraseActiveExamRunBeforeHostStopLocal({ host: row });
  return await createHostLro({
    kind: HOST_STOP_LRO_KIND,
    row,
    account_id,
    input: { id: row.id, account_id, skip_backups: !!skip_backups },
    dedupe_key: `${HOST_STOP_LRO_KIND}:${row.id}`,
  });
}

export async function stopHostInternal({
  account_id,
  id,
}: {
  account_id?: string;
  id: string;
}): Promise<Host> {
  return await stopHostInternalHelper({
    account_id,
    id,
    loadHostForStartStop,
    markHostActionPending,
    logStatusUpdate,
    parseRow,
  });
}

export async function restartHost({
  account_id,
  browser_id,
  session_hash,
  id,
  mode,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  mode?: "reboot" | "hard";
}): Promise<HostLroResponse> {
  await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: true,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForStartStop(id, account_id);
  assertHostNotUnderMaintenance(row);
  await assertNoPendingDestructiveHostOp(row.id);
  return await createHostLro({
    kind: HOST_RESTART_LRO_KIND,
    row,
    account_id,
    input: { id: row.id, account_id, mode },
    dedupe_key: `${HOST_RESTART_LRO_KIND}:${row.id}:${mode ?? "reboot"}`,
  });
}

export async function restartHostInternal({
  account_id,
  id,
  mode,
  onWorkQueued,
}: {
  account_id?: string;
  id: string;
  mode?: "reboot" | "hard";
  onWorkQueued?: (workId: string) => void;
}): Promise<Host> {
  return await restartHostInternalHelper({
    account_id,
    id,
    mode,
    onWorkQueued,
    loadHostForStartStop,
    markHostActionPending,
    logStatusUpdate,
    parseRow,
  });
}

export async function drainHost({
  account_id,
  browser_id,
  session_hash,
  id,
  dest_host_id,
  force,
  allow_offline,
  parallel,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  id: string;
  dest_host_id?: string;
  force?: boolean;
  allow_offline?: boolean;
  parallel?: number;
}): Promise<HostLroResponse> {
  await requireDangerousHostMutationAuth({
    account_id,
    browser_id,
    session_hash,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const owner = requireAccount(account_id);
  const row = await loadHostForDrainInternal({ id, owner });
  assertHostNotUnderMaintenance(row);
  const destination = `${dest_host_id ?? ""}`.trim() || undefined;
  const drainParallel = await resolveDrainParallelInternal({
    owner,
    parallel,
    defaultParallel: HOST_DRAIN_DEFAULT_PARALLEL,
    ownerMaxParallel: HOST_DRAIN_OWNER_MAX_PARALLEL,
  });
  if (destination === row.id) {
    throw new Error("destination host must differ from source host");
  }
  if (destination) {
    await loadHostForListing(destination, owner);
  }
  return await createHostLro({
    kind: HOST_DRAIN_LRO_KIND,
    row,
    account_id: owner,
    input: {
      id: row.id,
      account_id: owner,
      dest_host_id: destination,
      force: !!force,
      allow_offline: !!allow_offline,
      parallel: drainParallel,
    },
    dedupe_key: `${HOST_DRAIN_LRO_KIND}:${row.id}:${destination ?? "auto"}:${force ? "force" : "safe"}:${allow_offline ? "allow-offline" : "strict"}:p${drainParallel}`,
  });
}

export async function drainHostInternal({
  account_id,
  id,
  dest_host_id,
  force,
  allow_offline,
  parallel,
  managed_egress_override,
  shouldCancel,
  onProgress,
}: {
  account_id?: string;
  id: string;
  dest_host_id?: string;
  force?: boolean;
  allow_offline?: boolean;
  parallel?: number;
  managed_egress_override?: "admin-host-drain";
  shouldCancel?: () => Promise<boolean>;
  onProgress?: (update: {
    message: string;
    detail?: Record<string, any>;
    progress?: number;
  }) => Promise<void> | void;
}): Promise<HostDrainResult> {
  const owner = requireAccount(account_id);
  return await drainHostInternalHelper({
    owner,
    id,
    dest_host_id,
    force,
    allow_offline,
    parallel,
    managed_egress_override,
    defaultParallel: HOST_DRAIN_DEFAULT_PARALLEL,
    ownerMaxParallel: HOST_DRAIN_OWNER_MAX_PARALLEL,
    loadHostForListing,
    shouldCancel,
    onProgress,
  });
}

export async function forceDeprovisionHost({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
}): Promise<HostLroResponse> {
  await requireDangerousHostMutationAuth({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadOwnedHost(id, account_id);
  const machineCloud = normalizeProviderId(row.metadata?.machine?.cloud);
  if (machineCloud !== "self-host") {
    throw new Error("force deprovision is only supported for self-hosted VMs");
  }
  await cancelHostOpsPreemptedByDestructiveAction(row.id);
  return await createHostLro({
    kind: HOST_FORCE_DEPROVISION_LRO_KIND,
    row,
    account_id,
    input: { id: row.id, account_id },
    dedupe_key: `${HOST_FORCE_DEPROVISION_LRO_KIND}:${row.id}`,
  });
}

export async function ensureHostOwnerSshTrust({
  account_id,
  id,
}: {
  account_id?: string;
  id: string;
}) {
  return await ensureHostOwnerSshTrustInternal({
    account_id,
    host_id: id,
  });
}

export async function rehomeHost({
  account_id,
  browser_id,
  session_hash,
  id,
  dest_bay_id,
  reason,
  campaign_id,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  id: string;
  dest_bay_id: string;
  reason?: string | null;
  campaign_id?: string | null;
}): Promise<HostRehomeResponse> {
  await requireDangerousHostMutationAuth({
    account_id,
    browser_id,
    session_hash,
  });
  return await rehomeHostInternal({
    account_id,
    host_id: id,
    dest_bay_id,
    reason,
    campaign_id,
  });
}

export async function getHostRehomeOperation({
  account_id,
  op_id,
}: {
  account_id?: string;
  op_id: string;
}): Promise<HostRehomeOperationSummary | null> {
  const owner = requireAccount(account_id);
  if (!(await isAdmin(owner))) {
    throw new Error("not authorized");
  }
  return (await getHostRehomeOperationInternal(op_id)) ?? null;
}

export async function reconcileHostRehome({
  account_id,
  op_id,
}: {
  account_id?: string;
  op_id: string;
}): Promise<HostRehomeResponse> {
  return await reconcileHostRehomeInternal({
    account_id,
    op_id,
  });
}

export async function refreshHostCloudState({
  account_id,
  id,
  confirm_missing,
}: {
  account_id?: string;
  id: string;
  confirm_missing?: boolean;
}): Promise<HostCloudRefreshResult> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const owner = requireAccount(account_id);
  if (!(await isAdmin(owner))) {
    throw new Error("not authorized");
  }
  const { rows } = await pool().query<{
    id: string;
    status?: string | null;
    deleted: Date | null;
    metadata?: Record<string, any> | null;
  }>(
    `SELECT id, status, deleted, metadata
     FROM project_hosts
     WHERE id=$1`,
    [id],
  );
  const row = rows[0];
  if (!row || row.deleted) {
    throw new Error("host not found");
  }
  const provider = normalizeProviderId(row.metadata?.machine?.cloud);
  if (!provider || provider === "local" || provider === "self-host") {
    throw new Error("cloud refresh is only supported for cloud hosts");
  }
  const requestedPasses = confirm_missing ? 2 : 1;
  let ranPasses = 0;
  let skipped: HostCloudRefreshResult["skipped"] | undefined;
  let nextAt: string | undefined;
  for (let i = 0; i < requestedPasses; i++) {
    await bumpReconcile(provider, 0);
    const result = await runReconcileOnce(provider);
    nextAt = result?.next_at?.toISOString();
    if (result?.ran) {
      ranPasses += 1;
      continue;
    }
    skipped = result?.skipped ?? (result == null ? "locked" : undefined);
    break;
  }
  const { rows: refreshedRows } = await pool().query<{
    id: string;
    status?: string | null;
    deleted: Date | null;
    metadata?: Record<string, any> | null;
  }>(
    `SELECT id, status, deleted, metadata
     FROM project_hosts
     WHERE id=$1`,
    [id],
  );
  const refreshed = refreshedRows[0] ?? row;
  const runtime = refreshed.metadata?.runtime ?? {};
  const reconcileMetadata = runtime.metadata?.reconcile ?? {};
  return {
    host_id: id,
    provider,
    scope: "provider",
    refreshed_at: new Date().toISOString(),
    ran: ranPasses > 0,
    passes: ranPasses,
    skipped,
    next_at: nextAt,
    status: refreshed.status ?? null,
    deleted: !!refreshed.deleted,
    runtime_provider_status:
      typeof runtime.provider_status === "string"
        ? runtime.provider_status
        : null,
    runtime_missing_count: Number.isFinite(
      Number(reconcileMetadata.missing_count),
    )
      ? Number(reconcileMetadata.missing_count)
      : null,
    runtime_observed_at:
      typeof runtime.observed_at === "string" ? runtime.observed_at : null,
    public_ip: typeof runtime.public_ip === "string" ? runtime.public_ip : null,
  };
}

export async function listHostCloudOrphans({
  account_id,
  provider,
}: {
  account_id?: string;
  provider: string;
}): Promise<HostCloudOrphansResult> {
  const owner = requireAccount(account_id);
  if (!(await isAdmin(owner))) {
    throw new Error("not authorized");
  }
  const normalizedProvider = normalizeProviderId(provider);
  if (
    !normalizedProvider ||
    normalizedProvider === "local" ||
    normalizedProvider === "self-host"
  ) {
    throw new Error(
      "cloud orphan inspection is only supported for cloud hosts",
    );
  }
  const { orphans: instances, regions_without_answer } =
    await listCloudOrphanInstances(normalizedProvider);
  return {
    provider: normalizedProvider,
    refreshed_at: new Date().toISOString(),
    count: instances.length,
    instances,
    ...(regions_without_answer.length ? { regions_without_answer } : {}),
  };
}

export async function forceDeprovisionHostInternal({
  account_id,
  id,
}: {
  account_id?: string;
  id: string;
}): Promise<void> {
  await forceDeprovisionHostInternalHelper({
    account_id,
    id,
    loadOwnedHost,
    normalizeProviderId,
    markHostDeprovisionedInternal: async ({ row, action }) =>
      await markHostDeprovisioned(row, action),
  });
}

export async function removeSelfHostConnector({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
}): Promise<HostLroResponse> {
  await requireDangerousHostMutationAuth({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadOwnedHost(id, account_id);
  const machineCloud = normalizeProviderId(row.metadata?.machine?.cloud);
  if (machineCloud !== "self-host") {
    throw new Error("host is not self-hosted");
  }
  await cancelHostOpsPreemptedByDestructiveAction(row.id);
  return await createHostLro({
    kind: HOST_REMOVE_CONNECTOR_LRO_KIND,
    row,
    account_id,
    input: { id: row.id, account_id },
    dedupe_key: `${HOST_REMOVE_CONNECTOR_LRO_KIND}:${row.id}`,
  });
}

export async function removeSelfHostConnectorInternal({
  account_id,
  id,
}: {
  account_id?: string;
  id: string;
}): Promise<void> {
  await removeSelfHostConnectorInternalHelper({
    account_id,
    id,
    loadOwnedHost,
    normalizeProviderId,
    markHostDeprovisionedInternal: async ({ row, action }) =>
      await markHostDeprovisioned(row, action),
    revokeConnector,
  });
}

export async function renameHost({
  account_id,
  id,
  name,
}: {
  account_id?: string;
  id: string;
  name: string;
}): Promise<Host> {
  const row = await loadOwnedHost(id, account_id);
  const cleaned = name?.trim();
  if (!cleaned) {
    throw new Error("name must be provided");
  }
  await pool().query(
    `UPDATE project_hosts SET name=$2, updated=NOW() WHERE id=$1 AND deleted IS NULL`,
    [id, cleaned],
  );
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [id],
  );
  if (!rows[0]) throw new Error("host not found");
  await logCloudVmEvent({
    vm_id: id,
    action: "rename",
    status: "success",
    provider: normalizeProviderId(row?.metadata?.machine?.cloud),
    spec: { before: { name: row?.name ?? null }, after: { name: cleaned } },
  });
  return parseRow(rows[0]);
}

export async function setHostStar({
  account_id,
  id,
  starred,
}: {
  account_id?: string;
  id: string;
  starred: boolean;
}): Promise<void> {
  const owner = requireAccount(account_id);
  const { rows } = await pool().query(
    `SELECT id, metadata, tier, deleted, starred_by
     FROM project_hosts
     WHERE id=$1`,
    [id],
  );
  const row = rows[0];
  if (!row || row.deleted) {
    throw new Error("host not found");
  }
  const shared = row.tier != null;
  const access = await getHostAccessForAccount({
    host_id: row.id,
    account_id: owner,
    admin_view: true,
  });
  if (!hostAccessRoleCan(access.role, "view") && !shared) {
    throw new Error("not authorized");
  }
  const current = (row.starred_by ?? []) as string[];
  const next = new Set(current);
  if (starred) {
    next.add(owner);
  } else {
    next.delete(owner);
  }
  await pool().query(
    `UPDATE project_hosts
     SET starred_by=$2, updated=NOW()
     WHERE id=$1`,
    [id, [...next]],
  );
}

type UpdateHostMachineArgs = Parameters<typeof updateHostMachineLocked>[0];

// Serialized per host from reading the row to writing it back: an in-place
// machine change calls the cloud provider in between, and a concurrent change
// (or a start or delete queued meanwhile) must not interleave with it.
export async function updateHostMachine(
  args: UpdateHostMachineArgs,
): Promise<Host> {
  return await withHostMachineChangeLock(args.id, () =>
    updateHostMachineLocked(args),
  );
}

async function updateHostMachineLocked({
  account_id,
  browser_id,
  session_hash,
  id,
  cloud,
  funding_mode,
  cpu,
  ram_gb,
  disk_gb,
  disk_type,
  shared_disk_gb,
  shared_disk_type,
  delete_shared_scratch,
  machine_type,
  gpu_type,
  gpu_count,
  storage_mode,
  region,
  zone,
  self_host_ssh_target,
  auto_grow_enabled,
  auto_grow_max_disk_gb,
  auto_grow_growth_step_gb,
  auto_grow_min_grow_interval_minutes,
  shared_scratch_auto_grow_enabled,
  shared_scratch_auto_grow_max_disk_gb,
  shared_scratch_auto_grow_growth_step_gb,
  shared_scratch_auto_grow_min_grow_interval_minutes,
  pricing_model,
  interruption_restore_policy,
  spot_recovery_policy,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  cloud?: HostMachine["cloud"];
  funding_mode?: HostFundingMode;
  cpu?: number;
  ram_gb?: number;
  disk_gb?: number;
  disk_type?: HostMachine["disk_type"];
  shared_disk_gb?: number;
  shared_disk_type?: HostMachine["shared_disk_type"];
  delete_shared_scratch?: boolean;
  machine_type?: HostMachine["machine_type"];
  gpu_type?: HostMachine["gpu_type"];
  gpu_count?: number;
  storage_mode?: HostMachine["storage_mode"];
  region?: string;
  zone?: string;
  self_host_ssh_target?: string;
  auto_grow_enabled?: boolean;
  auto_grow_max_disk_gb?: number;
  auto_grow_growth_step_gb?: number;
  auto_grow_min_grow_interval_minutes?: number;
  shared_scratch_auto_grow_enabled?: boolean;
  shared_scratch_auto_grow_max_disk_gb?: number;
  shared_scratch_auto_grow_growth_step_gb?: number;
  shared_scratch_auto_grow_min_grow_interval_minutes?: number;
  pricing_model?: HostPricingModel;
  interruption_restore_policy?: HostInterruptionRestorePolicy;
  spot_recovery_policy?: HostSpotRecoveryPolicy;
  timeout?: number;
}): Promise<Host> {
  const actor = requireAccount(account_id);
  const row = await loadHostForMachineUpdate(id, actor);
  assertHostProviderNotTurnedOff(row.metadata?.machine?.cloud);
  assertHostNotUnderMaintenance(row);
  const billingOwner = hostBillingOwnerAccountId(row, actor);
  const metadata = row.metadata ?? {};
  const machine: HostMachine = metadata.machine ?? {};
  const machineCloud = normalizeProviderId(machine.cloud);
  const auth = await maybeRequireFreshAuthForInteractiveHostAction({
    account_id: actor,
    browser_id,
    session_hash,
    required: hostActionRequiresInteractiveFreshAuth(machineCloud),
  });
  const requestedFundingMode = normalizeRequestedHostFundingMode(funding_mode);
  const isSelfHost = machineCloud === "self-host";
  const isDeprovisioned = row.status === "deprovisioned";
  let nextMachine: HostMachine = {
    ...machine,
    metadata: { ...(machine.metadata ?? {}) },
  };
  let changed = false;
  let nonDiskChange = false;
  let regionChanged = false;
  let zoneChanged = false;
  let storageModeChanged = false;
  let diskTypeChanged = false;
  let machineChanged = false;
  let sharedScratchEnsureGb: number | undefined;
  let sharedScratchResizeGb: number | undefined;
  let deleteSharedScratch = false;
  let reconcileSharedScratchMount = false;
  let nextRegion = row.region ?? "";
  const requestedCloudRaw = typeof cloud === "string" ? cloud : undefined;
  const requestedCloud = normalizeProviderId(requestedCloudRaw);
  if (requestedCloud && requestedCloud !== machineCloud) {
    await assertProjectHostProviderOffered(requestedCloud);
  }
  const effectiveFundingCloud = requestedCloud ?? machineCloud;
  assertProjectHostDiskTypeSupported({
    cloud: effectiveFundingCloud,
    disk_type: disk_type,
  });
  if (
    (requestedCloud === "self-host" || machineCloud === "self-host") &&
    !(await isAdmin(actor))
  ) {
    throw new Error("self-hosted hosts are limited to admins");
  }
  if (
    (requestedCloud === "local" || machineCloud === "local") &&
    !(await isAdmin(actor))
  ) {
    throw new Error("local hosts are limited to admins");
  }
  // The bay later runs ssh with this target: refuse one that is not allowed,
  // and store it in its canonical form.
  const canonicalTarget =
    typeof self_host_ssh_target === "string" && self_host_ssh_target.trim()
      ? canonicalSelfHostSshTarget(self_host_ssh_target)
      : "";
  if (requestedCloud === "self-host" && machineCloud !== "self-host") {
    const settings = await getServerSettings();
    if (settings.project_hosts_self_host_alpha_enabled !== true) {
      throw new Error(
        "self-hosted project hosts are disabled in site settings",
      );
    }
  }
  const currentFundingMode = currentHostFundingMode(metadata);
  await assertRequestedHostFundingModeAllowed({
    account_id: billingOwner,
    machine_cloud: effectiveFundingCloud,
    funding_mode: requestedFundingMode,
  });
  await assertDedicatedHostAdmissionForAccount({
    account_id: billingOwner,
    action: "resize",
    machine_cloud: effectiveFundingCloud,
    has_active_second_factor_override: auth.allow_second_factor_override,
    funding_mode_override:
      requestedFundingMode ?? currentHostFundingMode(metadata),
  });
  const cloudChanged =
    requestedCloudRaw !== undefined && requestedCloud !== machineCloud;
  const isLiveSiteFundedCorrection =
    currentFundingMode === "site-funded" &&
    (requestedFundingMode === "account-prepaid" ||
      requestedFundingMode === "account-postpaid") &&
    HOST_RUNNING_STATUSES.has(String(row.status ?? ""));
  if (
    requestedFundingMode !== undefined &&
    requestedFundingMode !== currentFundingMode &&
    !isLiveSiteFundedCorrection &&
    !(
      isDeprovisioned ||
      row.status === "off" ||
      (row.status === "error" && !!metadata.reprovision_required)
    )
  ) {
    throw new Error("host must be stopped before changing how it is funded");
  }
  const buildConfigSpec = (
    specMachine: HostMachine,
    regionValue: string | null | undefined,
  ) => ({
    cloud: normalizeProviderId(specMachine.cloud) ?? specMachine.cloud ?? null,
    name: row.name ?? null,
    region: regionValue ?? null,
    zone: specMachine.zone ?? null,
    machine_type: specMachine.machine_type ?? null,
    gpu_type: specMachine.gpu_type ?? null,
    gpu_count: specMachine.gpu_count ?? null,
    cpu: specMachine.metadata?.cpu ?? null,
    ram_gb: specMachine.metadata?.ram_gb ?? null,
    disk_gb: specMachine.disk_gb ?? null,
    disk_type: specMachine.disk_type ?? null,
    shared_disk_gb: specMachine.shared_disk_gb ?? null,
    shared_disk_type: specMachine.shared_disk_type ?? null,
    storage_mode: specMachine.storage_mode ?? null,
    auto_grow: specMachine.metadata?.auto_grow ?? null,
    shared_scratch_auto_grow:
      specMachine.metadata?.shared_scratch_auto_grow ?? null,
    pricing_model:
      normalizeHostPricingModel(metadata.pricing_model) ?? "on_demand",
    interruption_restore_policy:
      normalizeHostInterruptionRestorePolicy(
        metadata.interruption_restore_policy,
      ) ??
      defaultInterruptionRestorePolicy(
        normalizeHostPricingModel(metadata.pricing_model),
      ),
  });
  const beforeSpec = buildConfigSpec(machine, row.region);

  const parsePositiveInt = (value: unknown, label: string) => {
    if (value == null) return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`${label} must be a positive number`);
    }
    return Math.floor(parsed);
  };
  const parseBooleanLike = (value: unknown, label: string) => {
    if (value == null) return undefined;
    if (typeof value === "boolean") return value;
    if (value === 1 || value === "1" || value === "true") return true;
    if (value === 0 || value === "0" || value === "false") return false;
    throw new Error(`${label} must be a boolean`);
  };

  const nextCpu = parsePositiveInt(cpu, "cpu");
  const nextRam = parsePositiveInt(ram_gb, "ram_gb");
  const nextDisk = parsePositiveInt(disk_gb, "disk_gb");
  const nextSharedDisk = parsePositiveInt(shared_disk_gb, "shared_disk_gb");
  const requestedDeleteSharedScratch = parseBooleanLike(
    delete_shared_scratch,
    "delete_shared_scratch",
  );
  const nextGpuCount = parsePositiveInt(gpu_count, "gpu_count");
  const nextAutoGrowEnabled = parseBooleanLike(
    auto_grow_enabled,
    "auto_grow_enabled",
  );
  const nextAutoGrowMaxDisk = parsePositiveInt(
    auto_grow_max_disk_gb,
    "auto_grow_max_disk_gb",
  );
  const nextAutoGrowGrowthStep = parsePositiveInt(
    auto_grow_growth_step_gb,
    "auto_grow_growth_step_gb",
  );
  const nextAutoGrowMinInterval = parsePositiveInt(
    auto_grow_min_grow_interval_minutes,
    "auto_grow_min_grow_interval_minutes",
  );
  const nextSharedScratchAutoGrowEnabled = parseBooleanLike(
    shared_scratch_auto_grow_enabled,
    "shared_scratch_auto_grow_enabled",
  );
  const nextSharedScratchAutoGrowMaxDisk = parsePositiveInt(
    shared_scratch_auto_grow_max_disk_gb,
    "shared_scratch_auto_grow_max_disk_gb",
  );
  const nextSharedScratchAutoGrowGrowthStep = parsePositiveInt(
    shared_scratch_auto_grow_growth_step_gb,
    "shared_scratch_auto_grow_growth_step_gb",
  );
  const nextSharedScratchAutoGrowMinInterval = parsePositiveInt(
    shared_scratch_auto_grow_min_grow_interval_minutes,
    "shared_scratch_auto_grow_min_grow_interval_minutes",
  );
  const currentPricingModel =
    normalizeHostPricingModel(
      metadata.desired_pricing_model ?? metadata.pricing_model,
    ) ?? "on_demand";
  const currentEffectivePricingModel =
    normalizeHostPricingModel(metadata.effective_pricing_model) ??
    currentPricingModel;
  const requestedPricingModel = normalizeHostPricingModel(pricing_model);
  if (pricing_model != null && !requestedPricingModel) {
    throw new Error(`invalid pricing_model '${pricing_model}'`);
  }
  const nextPricingModel = requestedPricingModel ?? currentPricingModel;
  if (requestedPricingModel || requestedCloud) {
    assertNebiusProjectHostSpotRefused(effectiveFundingCloud, nextPricingModel);
  }
  const currentInterruptionRestorePolicy =
    normalizeHostInterruptionRestorePolicy(
      metadata.interruption_restore_policy,
    ) ?? defaultInterruptionRestorePolicy(currentPricingModel);
  const requestedInterruptionRestorePolicy =
    normalizeHostInterruptionRestorePolicy(interruption_restore_policy);
  if (
    interruption_restore_policy != null &&
    !requestedInterruptionRestorePolicy
  ) {
    throw new Error(
      `invalid interruption_restore_policy '${interruption_restore_policy}'`,
    );
  }
  const nextInterruptionRestorePolicy =
    requestedInterruptionRestorePolicy ??
    (requestedPricingModel
      ? defaultInterruptionRestorePolicy(nextPricingModel)
      : currentInterruptionRestorePolicy);
  const currentSpotRecoveryPolicy =
    normalizeSpotRecoveryPolicy(metadata.spot_recovery_policy) ??
    (currentPricingModel === "spot" &&
    currentInterruptionRestorePolicy === "immediate"
      ? normalizeSpotRecoveryPolicy({})
      : undefined);
  const requestedSpotRecoveryPolicy =
    spot_recovery_policy == null
      ? undefined
      : normalizeSpotRecoveryPolicy({
          ...(currentSpotRecoveryPolicy ?? {}),
          ...(spot_recovery_policy ?? {}),
        });
  let nextEffectivePricingModel =
    currentEffectivePricingModel === currentPricingModel
      ? nextPricingModel
      : currentEffectivePricingModel;
  if (nextPricingModel !== "spot") {
    nextEffectivePricingModel = nextPricingModel;
  }
  const nextSpotRecoveryPolicy =
    requestedSpotRecoveryPolicy ??
    (nextPricingModel === "spot" &&
    nextInterruptionRestorePolicy === "immediate"
      ? (currentSpotRecoveryPolicy ?? normalizeSpotRecoveryPolicy({}))
      : undefined);

  if (cloudChanged) {
    if (!isDeprovisioned) {
      throw new Error("provider can only be changed when deprovisioned");
    }
    nextMachine = {
      cloud: requestedCloud,
      metadata: {},
    };
    changed = true;
    nonDiskChange = true;
    machineChanged = true;
    storageModeChanged = true;
    diskTypeChanged = true;
  }

  if (nextCpu != null && nextCpu !== machine.metadata?.cpu) {
    nextMachine.metadata = { ...(nextMachine.metadata ?? {}), cpu: nextCpu };
    changed = true;
    nonDiskChange = true;
  }
  if (nextRam != null && nextRam !== machine.metadata?.ram_gb) {
    nextMachine.metadata = { ...(nextMachine.metadata ?? {}), ram_gb: nextRam };
    changed = true;
    nonDiskChange = true;
  }
  if (isSelfHost && typeof self_host_ssh_target === "string") {
    const nextTarget = canonicalTarget;
    const currentTarget = String(machine.metadata?.self_host_ssh_target ?? "");
    if (nextTarget !== currentTarget) {
      nextMachine.metadata = {
        ...(nextMachine.metadata ?? {}),
        self_host_ssh_target: nextTarget || undefined,
      };
      changed = true;
      nonDiskChange = true;
    }
  }
  if (nextDisk != null) {
    const requestedStorageMode =
      typeof storage_mode === "string"
        ? storage_mode
        : nextMachine.storage_mode;
    const targetCloud = effectiveFundingCloud ?? machineCloud;
    if (
      targetCloud &&
      targetCloud !== "self-host" &&
      targetCloud !== "local" &&
      requestedStorageMode !== "ephemeral" &&
      nextDisk < MIN_PROJECT_HOST_DISK_GB
    ) {
      throw new Error(
        `disk_gb must be at least ${MIN_PROJECT_HOST_DISK_GB} GB`,
      );
    }
    const currentDisk = Number(machine.disk_gb);
    if (
      !isDeprovisioned &&
      Number.isFinite(currentDisk) &&
      currentDisk > 0 &&
      nextDisk < currentDisk
    ) {
      throw new Error("disk size can only increase");
    }
    if (nextDisk !== nextMachine.disk_gb) {
      nextMachine.disk_gb = nextDisk;
      changed = true;
    }
  }
  if (
    typeof machine_type === "string" &&
    machine_type !== nextMachine.machine_type
  ) {
    nextMachine.machine_type = machine_type || undefined;
    changed = true;
    nonDiskChange = true;
    machineChanged = true;
  }
  if (typeof gpu_type === "string" && gpu_type !== nextMachine.gpu_type) {
    if (gpu_type === "none") {
      nextMachine.gpu_type = undefined;
      nextMachine.gpu_count = 0;
    } else {
      nextMachine.gpu_type = gpu_type || undefined;
    }
    changed = true;
    nonDiskChange = true;
    machineChanged = true;
  }
  if (nextGpuCount != null && nextGpuCount !== nextMachine.gpu_count) {
    nextMachine.gpu_count = nextGpuCount;
    changed = true;
    nonDiskChange = true;
    machineChanged = true;
  }
  if (
    typeof storage_mode === "string" &&
    storage_mode !== nextMachine.storage_mode
  ) {
    nextMachine.storage_mode = storage_mode;
    changed = true;
    nonDiskChange = true;
    storageModeChanged = true;
  }
  if (typeof disk_type === "string" && disk_type !== nextMachine.disk_type) {
    nextMachine.disk_type = disk_type;
    changed = true;
    nonDiskChange = true;
    diskTypeChanged = true;
  }
  if (requestedDeleteSharedScratch) {
    if (nextSharedDisk != null || shared_disk_type != null) {
      throw new Error(
        "cannot set shared scratch size/type while deleting shared scratch",
      );
    }
    if (Number(machine.shared_disk_gb ?? 0) > 0) {
      deleteSharedScratch = true;
      delete nextMachine.shared_disk_gb;
      delete nextMachine.shared_disk_type;
      if (nextMachine.metadata) {
        delete nextMachine.metadata.shared_disk_mount;
        delete nextMachine.metadata.shared_disk_filesystem;
        delete nextMachine.metadata.shared_disk_state;
        delete nextMachine.metadata.shared_scratch_auto_grow;
      }
      changed = true;
    }
  } else if (nextSharedDisk != null) {
    const currentSharedDisk = Number(machine.shared_disk_gb ?? 0);
    if (
      shared_disk_type != null &&
      machine.shared_disk_type != null &&
      shared_disk_type !== machine.shared_disk_type
    ) {
      throw new Error(
        "shared scratch disk type changes require deleting and recreating the scratch disk",
      );
    }
    nextMachine.shared_disk_gb = nextSharedDisk;
    if (shared_disk_type != null) {
      nextMachine.shared_disk_type = shared_disk_type;
    }
    normalizeSharedScratchMachineInPlace(nextMachine, {
      current: machine,
      allowShrink: isDeprovisioned,
    });
    const normalizedSharedDisk = Number(nextMachine.shared_disk_gb ?? 0);
    if (
      !isDeprovisioned &&
      currentSharedDisk <= 0 &&
      normalizedSharedDisk > 0 &&
      !!`${metadata.runtime?.instance_id ?? ""}`.trim()
    ) {
      sharedScratchEnsureGb = normalizedSharedDisk;
    }
    if (
      nextMachine.shared_disk_gb !== machine.shared_disk_gb ||
      nextMachine.shared_disk_type !== machine.shared_disk_type
    ) {
      changed = true;
    }
    if (
      !isDeprovisioned &&
      currentSharedDisk > 0 &&
      normalizedSharedDisk > currentSharedDisk
    ) {
      sharedScratchResizeGb = normalizedSharedDisk;
    }
  } else if (shared_disk_type != null) {
    if (!nextMachine.shared_disk_gb) {
      throw new Error(
        "shared_disk_gb is required when setting shared_disk_type",
      );
    }
    if (
      machine.shared_disk_type != null &&
      shared_disk_type !== machine.shared_disk_type
    ) {
      throw new Error(
        "shared scratch disk type changes require deleting and recreating the scratch disk",
      );
    }
    nextMachine.shared_disk_type = shared_disk_type;
    normalizeSharedScratchMachineInPlace(nextMachine, {
      current: machine,
      allowShrink: isDeprovisioned,
    });
    if (nextMachine.shared_disk_type !== machine.shared_disk_type) {
      changed = true;
      nonDiskChange = true;
    }
  }
  if (typeof zone === "string" && zone && zone !== nextMachine.zone) {
    nextMachine.zone = zone;
    changed = true;
    nonDiskChange = true;
    zoneChanged = true;
  }
  if (typeof region === "string" && region && region !== row.region) {
    nextRegion = region;
    changed = true;
    nonDiskChange = true;
    regionChanged = true;
  }
  const currentAutoGrow = {
    ...((machine.metadata?.auto_grow ?? {}) as Record<string, any>),
  };
  const nextAutoGrow = {
    ...((nextMachine.metadata?.auto_grow ?? {}) as Record<string, any>),
  };
  let autoGrowChanged = false;
  if (
    nextAutoGrowEnabled !== undefined &&
    nextAutoGrowEnabled !== currentAutoGrow.enabled
  ) {
    nextAutoGrow.enabled = nextAutoGrowEnabled;
    autoGrowChanged = true;
  }
  if (
    nextAutoGrowMaxDisk != null &&
    nextAutoGrowMaxDisk !== currentAutoGrow.max_disk_gb
  ) {
    nextAutoGrow.max_disk_gb = nextAutoGrowMaxDisk;
    autoGrowChanged = true;
  }
  if (
    nextAutoGrowGrowthStep != null &&
    nextAutoGrowGrowthStep !== currentAutoGrow.growth_step_gb
  ) {
    nextAutoGrow.growth_step_gb = nextAutoGrowGrowthStep;
    autoGrowChanged = true;
  }
  if (
    nextAutoGrowMinInterval != null &&
    nextAutoGrowMinInterval !== currentAutoGrow.min_grow_interval_minutes
  ) {
    nextAutoGrow.min_grow_interval_minutes = nextAutoGrowMinInterval;
    autoGrowChanged = true;
  }
  if (autoGrowChanged) {
    const effectiveDisk = nextDisk ?? nextMachine.disk_gb;
    if (
      nextAutoGrow.max_disk_gb != null &&
      effectiveDisk != null &&
      nextAutoGrow.max_disk_gb < effectiveDisk
    ) {
      throw new Error(
        "auto-grow max disk must be at least the configured disk",
      );
    }
    nextMachine.metadata = {
      ...(nextMachine.metadata ?? {}),
      auto_grow: nextAutoGrow,
    };
    changed = true;
  }
  const currentSharedScratchAutoGrow = {
    ...((machine.metadata?.shared_scratch_auto_grow ?? {}) as Record<
      string,
      any
    >),
  };
  const nextSharedScratchAutoGrow = {
    ...((nextMachine.metadata?.shared_scratch_auto_grow ?? {}) as Record<
      string,
      any
    >),
  };
  let sharedScratchAutoGrowChanged = false;
  if (
    nextSharedScratchAutoGrowEnabled !== undefined &&
    nextSharedScratchAutoGrowEnabled !== currentSharedScratchAutoGrow.enabled
  ) {
    nextSharedScratchAutoGrow.enabled = nextSharedScratchAutoGrowEnabled;
    sharedScratchAutoGrowChanged = true;
  }
  if (
    nextSharedScratchAutoGrowMaxDisk != null &&
    nextSharedScratchAutoGrowMaxDisk !==
      currentSharedScratchAutoGrow.max_disk_gb
  ) {
    nextSharedScratchAutoGrow.max_disk_gb = nextSharedScratchAutoGrowMaxDisk;
    sharedScratchAutoGrowChanged = true;
  }
  if (
    nextSharedScratchAutoGrowGrowthStep != null &&
    nextSharedScratchAutoGrowGrowthStep !==
      currentSharedScratchAutoGrow.growth_step_gb
  ) {
    nextSharedScratchAutoGrow.growth_step_gb =
      nextSharedScratchAutoGrowGrowthStep;
    sharedScratchAutoGrowChanged = true;
  }
  if (
    nextSharedScratchAutoGrowMinInterval != null &&
    nextSharedScratchAutoGrowMinInterval !==
      currentSharedScratchAutoGrow.min_grow_interval_minutes
  ) {
    nextSharedScratchAutoGrow.min_grow_interval_minutes =
      nextSharedScratchAutoGrowMinInterval;
    sharedScratchAutoGrowChanged = true;
  }
  if (sharedScratchAutoGrowChanged) {
    const effectiveSharedDisk = nextMachine.shared_disk_gb;
    if (nextSharedScratchAutoGrow.enabled) {
      const provider = machineCloud ? getServerProvider(machineCloud) : null;
      if (!provider?.entry.capabilities.sharedScratchDisk?.autoGrowable) {
        throw new Error(
          "shared scratch auto-grow requires a provider with online scratch disk resize",
        );
      }
    }
    if (nextSharedScratchAutoGrow.enabled && !effectiveSharedDisk) {
      throw new Error(
        "shared scratch auto-grow requires a shared scratch disk",
      );
    }
    if (
      nextSharedScratchAutoGrow.max_disk_gb != null &&
      effectiveSharedDisk != null &&
      nextSharedScratchAutoGrow.max_disk_gb < effectiveSharedDisk
    ) {
      throw new Error(
        "shared scratch auto-grow max disk must be at least the configured scratch disk",
      );
    }
    if (
      nextSharedScratchAutoGrow.max_disk_gb != null &&
      nextSharedScratchAutoGrow.max_disk_gb > MAX_SHARED_SCRATCH_DISK_GB
    ) {
      throw new Error(
        `shared scratch auto-grow max disk must be at most ${MAX_SHARED_SCRATCH_DISK_GB.toLocaleString()} GB`,
      );
    }
    if (
      nextSharedScratchAutoGrow.growth_step_gb != null &&
      nextSharedScratchAutoGrow.growth_step_gb >
        MAX_SHARED_SCRATCH_AUTO_GROW_STEP_GB
    ) {
      throw new Error(
        `shared scratch auto-grow growth step must be at most ${MAX_SHARED_SCRATCH_AUTO_GROW_STEP_GB.toLocaleString()} GB`,
      );
    }
    nextMachine.metadata = {
      ...(nextMachine.metadata ?? {}),
      shared_scratch_auto_grow: nextSharedScratchAutoGrow,
    };
    assertSharedScratchAutoGrowConfig(nextMachine);
    changed = true;
  }

  if (
    nextPricingModel !== currentPricingModel ||
    nextEffectivePricingModel !== currentEffectivePricingModel
  ) {
    metadata.pricing_model = nextPricingModel;
    metadata.desired_pricing_model = nextPricingModel;
    metadata.effective_pricing_model = nextEffectivePricingModel;
    changed = true;
  }
  if (nextInterruptionRestorePolicy !== currentInterruptionRestorePolicy) {
    metadata.interruption_restore_policy = nextInterruptionRestorePolicy;
    changed = true;
  }
  if (
    JSON.stringify(nextSpotRecoveryPolicy ?? null) !==
    JSON.stringify(currentSpotRecoveryPolicy ?? null)
  ) {
    if (nextSpotRecoveryPolicy) {
      metadata.spot_recovery_policy = nextSpotRecoveryPolicy;
    } else {
      delete metadata.spot_recovery_policy;
      delete metadata.spot_recovery_state;
    }
    changed = true;
  }
  if (
    requestedFundingMode !== undefined &&
    requestedFundingMode !== currentFundingMode
  ) {
    changed = true;
  }

  if (!changed) {
    if (metadata.machine_change_pending) {
      return await settleUnfinishedMachineChange(row);
    }
    return parseRow(row);
  }

  normalizeMachineGpuInPlace(nextMachine);
  const nextMachineCloud = normalizeProviderId(nextMachine.cloud);
  const nextBillingFundingMode = isBillableDedicatedHostCloud(nextMachineCloud)
    ? (requestedFundingMode ?? currentFundingMode)
    : undefined;
  let activeBillableSession:
    | {
        funding_mode: "account-prepaid";
        funding_lane: "prepaid";
        hourly_cost_usd: MoneyValue;
        pricing_snapshot: DedicatedHostPricingSnapshot;
      }
    | {
        funding_mode: "account-postpaid";
        funding_lane: "credit";
        hourly_cost_usd: MoneyValue;
        pricing_snapshot: DedicatedHostPricingSnapshot;
      }
    | {
        funding_mode: "site-funded";
      }
    | undefined;

  if (
    nextBillingFundingMode &&
    isBillableDedicatedHostCloud(nextMachineCloud) &&
    HOST_RUNNING_STATUSES.has(String(row.status ?? ""))
  ) {
    const rate = await estimateDedicatedHostRate({
      provider: nextMachineCloud,
      region: nextRegion,
      zone: nextMachine.zone,
      machine_type: nextMachine.machine_type ?? metadata.size,
      provider_platform: nextMachine.metadata?.platform,
      disk_gb: nextMachine.disk_gb,
      disk_type: nextMachine.disk_type,
      shared_disk_gb: nextMachine.shared_disk_gb,
      shared_disk_type: nextMachine.shared_disk_type,
      storage_mode: nextMachine.storage_mode,
      gpu_type: nextMachine.gpu_type,
      gpu_count: nextMachine.gpu_count,
      pricing_model:
        normalizeHostPricingModel(metadata.pricing_model) ?? "on_demand",
      billing_state: "running",
    });
    if (!rate) {
      throw Object.assign(
        new Error(
          `unable to determine the resize hourly rate for provider '${nextMachineCloud}'`,
        ),
        { code: "host_pricing_unavailable" },
      );
    }
    const snapshot = applyDedicatedHostFundingModeOverride(
      await getDedicatedHostPolicySnapshotForAccount({
        account_id: billingOwner,
        funding_mode_override: nextBillingFundingMode,
      }),
      nextBillingFundingMode,
    );
    if (snapshot.funding_mode === "site-funded") {
      activeBillableSession = { funding_mode: "site-funded" };
    } else {
      const fundingLane = selectDedicatedHostFundingLane(snapshot);
      if (!fundingLane) {
        throw new Error(
          `dedicated-host funding is not currently available for account ${billingOwner}`,
        );
      }
      const enforcement = evaluateDedicatedHostBillingEnforcement({
        snapshot,
        funding_lane: fundingLane as DedicatedHostFundingLane,
        hourly_cost_usd: rate.hourly_cost_usd,
        lane_allowed: true,
      });
      if (enforcement.action === "request_drain") {
        throw Object.assign(
          new Error(
            `dedicated-host funding runway is too low for this resize: ${enforcement.reason}`,
          ),
          {
            code: "dedicated_host_billing_runway_too_low",
            details: enforcement,
          },
        );
      }
      if (snapshot.funding_mode === "account-prepaid") {
        activeBillableSession = {
          funding_mode: "account-prepaid",
          funding_lane: "prepaid",
          hourly_cost_usd: rate.hourly_cost_usd,
          pricing_snapshot: rate.pricing_snapshot,
        };
      } else {
        activeBillableSession = {
          funding_mode: "account-postpaid",
          funding_lane: "credit",
          hourly_cost_usd: rate.hourly_cost_usd,
          pricing_snapshot: rate.pricing_snapshot,
        };
      }
    }
  }

  if (isDeprovisioned) {
    // No VM: a machine change that didn't finish no longer matters.
    const { machine_change_pending: _noVm, ...withoutPending } =
      metadata as Record<string, any>;
    const nextMetadata: Record<string, any> = {
      ...withoutPending,
      machine: nextMachine,
    };
    if (machine_type) {
      nextMetadata.size = machine_type;
    }
    nextMetadata.gpu = machineHasGpu(nextMachine);
    if (nextBillingFundingMode) {
      nextMetadata.billing = { funding_mode: nextBillingFundingMode };
    } else {
      delete nextMetadata.billing;
    }
    delete nextMetadata.reprovision_required;
    await pool().query(
      `UPDATE project_hosts SET region=$2, metadata=$3, updated=NOW() WHERE id=$1 AND deleted IS NULL`,
      [row.id, nextRegion, nextMetadata],
    );
    const { rows } = await pool().query(
      `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
      [row.id],
    );
    if (!rows[0]) throw new Error("host not found");
    await logCloudVmEvent({
      vm_id: row.id,
      action: "update_config",
      status: "success",
      provider: normalizeProviderId(nextMachine.cloud),
      spec: {
        before: beforeSpec,
        after: buildConfigSpec(nextMachine, nextRegion),
      },
    });
    return parseRow(rows[0]);
  }

  if (!isDeprovisioned && (regionChanged || zoneChanged)) {
    throw new Error("region/zone can only be changed when deprovisioned");
  }

  if (!isDeprovisioned && (storageModeChanged || diskTypeChanged)) {
    throw new Error("disk type/storage mode changes require deprovisioning");
  }

  const canEditErroredReprovision =
    row.status === "error" && !!metadata.reprovision_required;
  const requiresReprovision =
    !isSelfHost &&
    nonDiskChange &&
    (row.status === "off" || canEditErroredReprovision);

  if (
    !isSelfHost &&
    nonDiskChange &&
    row.status !== "off" &&
    !canEditErroredReprovision
  ) {
    throw new Error(
      "host must be stopped before changing CPU/RAM/machine type",
    );
  }

  let resizeWarning: string | undefined;
  let runtime = metadata.runtime ?? {};
  if (!runtime.instance_id && machineCloud === "gcp") {
    const zone = runtime.zone ?? nextMachine.zone ?? machine.zone ?? undefined;
    if (zone) {
      const prefix = getProviderPrefix(machineCloud, await getServerSettings());
      const provider = getServerProvider(machineCloud);
      const normalizeName = provider?.normalizeName ?? gcpSafeName;
      const baseName = row.id.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
      runtime = {
        ...runtime,
        instance_id: normalizeName(prefix, baseName),
        zone,
      };
    }
  }
  // On GCP a stopped host's machine is changed in place (keeping its boot
  // disk) rather than recreated at the next start; see below.
  const inPlaceMachineChange =
    requiresReprovision &&
    !metadata.reprovision_required &&
    machineCloud === "gcp" &&
    !!runtime.instance_id &&
    !storageModeChanged &&
    !diskTypeChanged;
  if (inPlaceMachineChange) {
    // Disks only grow and can't be undone, so a disk change can't be rolled
    // back if the machine change then fails: one or the other per request.
    const currentDisk = Number(machine.disk_gb);
    if (
      (nextDisk != null && nextDisk !== currentDisk) ||
      sharedScratchResizeGb != null ||
      sharedScratchEnsureGb != null ||
      deleteSharedScratch
    ) {
      throw Object.assign(
        new Error(
          "change the machine and the disks in separate requests: first one, then the other",
        ),
        { code: "host_machine_and_disk_change" },
      );
    }
  }
  const instanceName =
    runtime.metadata?.instance_name ?? runtime.instance_id ?? undefined;
  if (isSelfHost) {
    const connectorId =
      row.region ??
      machine.metadata?.connector_id ??
      machine.metadata?.connectorId ??
      undefined;
    if (connectorId && instanceName) {
      const payload: Record<string, any> = {
        host_id: row.id,
        name: instanceName,
      };
      if (nextCpu != null) payload.cpus = nextCpu;
      if (nextRam != null) payload.mem_gb = nextRam;
      if (nextDisk != null) payload.disk_gb = nextDisk;
      await sendSelfHostCommand({
        connector_id: connectorId,
        action: "resize",
        payload,
        timeoutMs: SELF_HOST_RESIZE_TIMEOUT_MS,
      });
    }
  } else if (machineCloud && nextDisk != null) {
    const provider = getServerProvider(machineCloud);
    if (!provider?.entry.capabilities.supportsDiskResize) {
      throw new Error("disk resize is not supported for this provider");
    }
    const diskResizeRequiresStop = (
      provider.entry.capabilities as { diskResizeRequiresStop?: boolean }
    ).diskResizeRequiresStop;
    if (nextMachine.storage_mode === "ephemeral") {
      throw new Error("disk resize is only available for persistent storage");
    }
    if (diskResizeRequiresStop && row.status !== "off") {
      throw new Error("disk resize requires the host to be stopped");
    }
    if (!runtime.instance_id) {
      throw new Error("host is not provisioned");
    }
    const { entry, creds } = await getProviderContext(machineCloud, {
      region: row.region,
    });
    const observedDisk = await entry.provider.resizeDisk(
      runtime,
      nextDisk,
      creds,
    );
    const effectiveDisk =
      typeof observedDisk === "number" &&
      Number.isFinite(observedDisk) &&
      observedDisk > 0
        ? Math.floor(observedDisk)
        : nextDisk;
    nextMachine.disk_gb = effectiveDisk;
    const configuredAutoGrow = nextMachine.metadata?.auto_grow;
    if (
      configuredAutoGrow?.max_disk_gb != null &&
      Number(configuredAutoGrow.max_disk_gb) < effectiveDisk
    ) {
      nextMachine.metadata = {
        ...(nextMachine.metadata ?? {}),
        auto_grow: {
          ...configuredAutoGrow,
          max_disk_gb: effectiveDisk,
        },
      };
    }
    if (row.status !== "off") {
      const client = await hostControlClient(row.id);
      try {
        await client.growBtrfs({ disk_gb: effectiveDisk });
      } catch (err) {
        resizeWarning =
          "disk resized in cloud, but online filesystem resize failed; run sudo /usr/local/sbin/cocalc-runtime-storage grow-btrfs";
        console.warn("growBtrfs failed after disk resize", err);
      }
    }
  }
  if (!isSelfHost && machineCloud && sharedScratchResizeGb != null) {
    const provider = getServerProvider(machineCloud);
    if (!provider?.entry.capabilities.sharedScratchDisk?.supported) {
      throw new Error(
        "shared scratch disks are not supported for this provider",
      );
    }
    if (!provider.entry.provider.resizeSharedScratchDisk) {
      throw new Error(
        "shared scratch disk resize is not supported for this provider",
      );
    }
    if (!runtime.instance_id) {
      throw new Error("host is not provisioned");
    }
    const { entry, creds } = await getProviderContext(machineCloud, {
      region: row.region,
    });
    if (!entry.provider.resizeSharedScratchDisk) {
      throw new Error(
        "shared scratch disk resize is not supported for this provider",
      );
    }
    await entry.provider.resizeSharedScratchDisk(
      runtime,
      sharedScratchResizeGb,
      creds,
    );
    if (row.status !== "off") {
      const client = await hostControlClient(row.id);
      try {
        await client.growSharedScratch({ disk_gb: sharedScratchResizeGb });
      } catch (err) {
        resizeWarning =
          "shared scratch disk resized in cloud, but online filesystem resize did not complete; retry reconcile or restart the host if the provider has not exposed the new block size yet";
        reconcileSharedScratchMount = true;
        console.warn("growSharedScratch failed after disk resize", err);
      }
    }
  }
  if (!isSelfHost && machineCloud && sharedScratchEnsureGb != null) {
    const provider = getServerProvider(machineCloud);
    if (!provider?.entry.capabilities.sharedScratchDisk?.supported) {
      throw new Error(
        "shared scratch disks are not supported for this provider",
      );
    }
    if (!runtime.instance_id) {
      throw new Error("host is not provisioned");
    }
    const { entry, creds } = await getProviderContext(machineCloud, {
      region: row.region,
    });
    if (!entry.provider.ensureSharedScratchDisk) {
      throw new Error(
        "shared scratch disk runtime attach is not supported for this provider",
      );
    }
    const prefix = getProviderPrefix(machineCloud, await getServerSettings());
    const baseName = row.id.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    const hostName = (provider.normalizeName ?? gcpSafeName)(prefix, baseName);
    const scratchSpec: HostSpec = {
      name: hostName,
      region: row.region ?? nextMachine.zone ?? "",
      zone: nextMachine.zone,
      cpu: Math.max(1, Number(nextMachine.metadata?.cpu ?? 1)),
      ram_gb: Math.max(1, Number(nextMachine.metadata?.ram_gb ?? 1)),
      disk_gb: Math.max(1, Number(nextMachine.disk_gb ?? machine.disk_gb ?? 1)),
      disk_type:
        nextMachine.disk_type === "ssd" ||
        nextMachine.disk_type === "standard" ||
        nextMachine.disk_type === "ssd_io_m3"
          ? nextMachine.disk_type
          : "balanced",
      shared_disk_gb: sharedScratchEnsureGb,
      shared_disk_type: nextMachine.shared_disk_type,
      metadata: {
        ...(nextMachine.metadata ?? {}),
      },
    };
    runtime = await entry.provider.ensureSharedScratchDisk(
      runtime,
      scratchSpec,
      creds,
    );
    metadata.runtime = runtime;
    reconcileSharedScratchMount = HOST_RUNNING_STATUSES.has(
      String(row.status ?? ""),
    );
  }
  if (deleteSharedScratch) {
    if (isSelfHost || !machineCloud) {
      throw new Error("shared scratch disks are not supported for this host");
    }
    const provider = getServerProvider(machineCloud);
    if (!provider?.entry.capabilities.sharedScratchDisk?.supported) {
      throw new Error(
        "shared scratch disks are not supported for this provider",
      );
    }
    if (row.status !== "deprovisioned") {
      if (!runtime.instance_id) {
        throw new Error("host is not provisioned");
      }
      if (HOST_RUNNING_STATUSES.has(String(row.status ?? ""))) {
        const client = await hostControlClient(row.id);
        try {
          await client.unmountSharedScratch({});
        } catch (err) {
          throw new Error(
            `shared scratch could not be unmounted; stop or restart projects using /scratch and try again: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      const { entry, creds } = await getProviderContext(machineCloud, {
        region: row.region,
      });
      if (!entry.provider.deleteSharedScratchDisk) {
        throw new Error(
          "shared scratch disk delete is not supported for this provider",
        );
      }
      await entry.provider.deleteSharedScratchDisk(
        {
          ...runtime,
          metadata:
            runtime.metadata == null
              ? runtime.metadata
              : JSON.parse(JSON.stringify(runtime.metadata)),
        },
        creds,
      );
    }
    const runtimeMetadata = { ...((runtime.metadata ?? {}) as any) };
    const diskIds = { ...(runtimeMetadata.diskIds ?? {}) };
    delete diskIds.scratch;
    runtimeMetadata.diskIds = diskIds;
    delete runtimeMetadata.shared_disk_id;
    delete runtimeMetadata.shared_disk_name;
    delete runtimeMetadata.scratchDiskTypeCode;
    runtime = {
      ...runtime,
      metadata: runtimeMetadata,
    };
    metadata.runtime = runtime;
  }

  // On GCP, change the stopped instance in place and keep its boot disk.
  // Only a change GCP can't make in place still recreates the VM at the next
  // start (reprovision, which keeps just the data disk).
  let machineChangedInPlace = false;
  let machineChangeNote: string | undefined;
  // Puts the VM back to the row's current machine if the final write fails.
  let revertMachineChange: (() => Promise<void>) | undefined;
  if (inPlaceMachineChange) {
    const pending = await listActiveHostLrosForKinds({
      host_id: row.id,
      kinds: HOST_MACHINE_CHANGE_CONFLICTING_LRO_KINDS,
    });
    if (pending.length > 0) {
      throw Object.assign(
        new Error(
          `host has a pending operation (${Array.from(
            new Set(pending.map((op) => op.kind)),
          )
            .sort()
            .join(", ")}); wait for it to finish before changing the machine`,
        ),
        { code: "host_operation_pending" },
      );
    }
    const { entry, creds } = await getProviderContext(machineCloud, {
      region: row.region,
    });
    const updateMachine = entry.provider.updateMachine?.bind(entry.provider);
    if (updateMachine) {
      // The target GPU state, as saved below: the old metadata.gpu is a
      // legacy default that would bring back a removed GPU.
      const shapeOf = (m: HostMachine) =>
        hostMachineShape({
          ...row,
          metadata: { ...metadata, machine: m, gpu: machineHasGpu(m) },
        });
      // Recorded before the VM is touched and cleared by the final write, so
      // the row says so if the VM may differ from it; startHost refuses
      // while it is set, and the next machine change clears it.
      await setMachineChangePending(row.id, {
        from: machineChangeSummary(machine),
        to: machineChangeSummary(nextMachine),
        at: new Date().toISOString(),
      });
      const previousRuntime = runtime;
      try {
        runtime = await updateMachine(runtime, shapeOf(nextMachine), creds);
        metadata.runtime = runtime;
        machineChangedInPlace = true;
        revertMachineChange = async () => {
          await updateMachine(previousRuntime, shapeOf(machine), creds);
        };
      } catch (err) {
        const unchanged =
          (err as any)?.code === MACHINE_CHANGE_REQUIRES_NEW_INSTANCE ||
          (err as any)?.unchanged === true;
        if (unchanged) {
          await setMachineChangePending(row.id, null).catch(() => undefined);
        }
        if ((err as any)?.code !== MACHINE_CHANGE_REQUIRES_NEW_INSTANCE) {
          throw err;
        }
        machineChangeNote = err instanceof Error ? err.message : `${err}`;
      }
    }
  }

  // An unfinished machine change is settled only when this request makes the
  // VM match the row: the change was applied in place, or the VM will be
  // recreated from the row at the next start. Any other update (pricing,
  // auto-grow, ...) keeps the mark and leaves the VM alone.
  const recreateAtNextStart = requiresReprovision && !machineChangedInPlace;
  const { machine_change_pending: _finishedMachineChange, ...settledMetadata } =
    metadata as Record<string, any>;
  const nextMetadata: Record<string, any> = {
    ...(machineChangedInPlace || recreateAtNextStart
      ? settledMetadata
      : metadata),
    machine: nextMachine,
    ...(recreateAtNextStart ? { reprovision_required: true } : {}),
    ...(machineChanged ? { gpu: machineHasGpu(nextMachine) } : {}),
    ...(resizeWarning
      ? {
          last_action: "resize_disk",
          last_action_status: `warning: ${resizeWarning}`,
          last_action_error: resizeWarning,
          last_action_at: new Date().toISOString(),
        }
      : {}),
  };
  if (machineChanged && nextMachine.machine_type) {
    nextMetadata.size = nextMachine.machine_type;
  }
  if (nextBillingFundingMode) {
    if (activeBillableSession?.funding_mode === "account-prepaid") {
      nextMetadata.billing = {
        funding_mode: activeBillableSession.funding_mode,
        funding_lane: activeBillableSession.funding_lane,
        hourly_cost_usd: activeBillableSession.hourly_cost_usd,
        pricing_snapshot: activeBillableSession.pricing_snapshot,
        started_at:
          currentFundingMode === activeBillableSession.funding_mode &&
          metadata.billing?.funding_lane === activeBillableSession.funding_lane
            ? (metadata.billing?.started_at ?? metadata.billing?.updated_at)
            : new Date().toISOString(),
      };
    } else if (activeBillableSession?.funding_mode === "account-postpaid") {
      nextMetadata.billing = {
        funding_mode: activeBillableSession.funding_mode,
        funding_lane: activeBillableSession.funding_lane,
        hourly_cost_usd: activeBillableSession.hourly_cost_usd,
        pricing_snapshot: activeBillableSession.pricing_snapshot,
        started_at:
          currentFundingMode === activeBillableSession.funding_mode &&
          metadata.billing?.funding_lane === activeBillableSession.funding_lane
            ? (metadata.billing?.started_at ?? metadata.billing?.updated_at)
            : new Date().toISOString(),
      };
    } else if (activeBillableSession?.funding_mode === "site-funded") {
      nextMetadata.billing = {
        funding_mode: "site-funded",
        started_at:
          currentFundingMode === "site-funded"
            ? (metadata.billing?.started_at ?? metadata.billing?.updated_at)
            : new Date().toISOString(),
      };
    } else {
      nextMetadata.billing = { funding_mode: nextBillingFundingMode };
    }
  } else {
    delete nextMetadata.billing;
  }
  try {
    await pool().query(
      `UPDATE project_hosts SET region=$2, metadata=$3, updated=NOW() WHERE id=$1 AND deleted IS NULL`,
      [row.id, nextRegion, nextMetadata],
    );
  } catch (err) {
    if (!revertMachineChange) throw err;
    // The VM has the new machine. Whether the row recorded it is unknown: the
    // write may have committed and only its acknowledgement been lost. The
    // final write is what removes the pending mark, so read the row again.
    let committed: boolean | undefined;
    try {
      const { rows: durable } = await pool().query(
        `SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
        [row.id],
      );
      if (durable[0]) {
        committed = durable[0].metadata?.machine_change_pending == null;
      }
    } catch {
      committed = undefined;
    }
    if (committed !== true) {
      // Only a write known not to have committed is compensated: reverting
      // after a write that did commit would leave the row with the new
      // machine, no pending mark, and an old VM. When it's unknown, the VM is
      // left as it is; the pending mark (still set unless the write
      // committed) keeps the host from starting until the change is settled.
      let reverted = false;
      if (committed === false) {
        try {
          await revertMachineChange();
          reverted = true;
          await setMachineChangePending(row.id, null).catch(() => undefined);
        } catch (revertErr) {
          logger.warn(
            "updateHostMachine: unable to revert the machine change",
            {
              host_id: row.id,
              err: `${revertErr}`,
            },
          );
        }
      }
      throw Object.assign(
        new Error(
          `unable to record the machine change (${err instanceof Error ? err.message : err}); ${
            reverted
              ? "the VM was changed back to the host's settings"
              : committed === false
                ? "the VM could not be changed back and may differ from the host settings"
                : "it is not known whether the host settings were updated, so the VM was left with the new machine"
          }. Apply the change again, or submit the host's current settings unchanged to settle it, before starting the host.`,
        ),
        { code: "host_machine_change_unfinished", cause: err },
      );
    }
  }
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL`,
    [row.id],
  );
  if (!rows[0]) throw new Error("host not found");
  if (
    activeBillableSession &&
    activeBillableSession.funding_mode !== "site-funded" &&
    nextMachineCloud
  ) {
    await reconcileDedicatedHostPurchaseSessionForAccount({
      account_id: billingOwner,
      host_id: row.id,
      resource_kind: "project-host",
      host_name: row.name ?? undefined,
      host_bay_id: getConfiguredBayId(),
      provider: nextMachineCloud,
      region: nextRegion,
      billing_state: "running",
      machine_type: nextMachine.machine_type ?? metadata.size,
      pricing_model:
        normalizeHostPricingModel(metadata.pricing_model) ?? "on_demand",
      funding_lane: activeBillableSession.funding_lane,
      hourly_cost_usd: activeBillableSession.hourly_cost_usd,
      pricing_snapshot: activeBillableSession.pricing_snapshot,
    });
  }
  await logCloudVmEvent({
    vm_id: row.id,
    action: "update_config",
    status: "success",
    provider: normalizeProviderId(nextMachine.cloud),
    spec: {
      before: beforeSpec,
      after: buildConfigSpec(nextMachine, nextRegion),
      ...(machineChangedInPlace
        ? { machine_change: "in_place" }
        : requiresReprovision
          ? {
              machine_change: "recreate_at_next_start",
              ...(machineChangeNote ? { reason: machineChangeNote } : {}),
            }
          : {}),
    },
  });
  if (reconcileSharedScratchMount) {
    await reconcileCloudHostBootstrapOverSsh({ host_id: row.id, row: rows[0] });
  }
  return parseRow(rows[0]);
}

function normalizeFleetRolloutInteger({
  value,
  fallback,
  min,
  max,
  name,
}: {
  value: unknown;
  fallback: number;
  min: number;
  max: number;
  name: string;
}): number {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer from ${min} through ${max}`);
  }
  return parsed;
}

const HOST_RUNTIME_FLEET_COMPONENT_ORDER: ManagedComponentKind[] = [
  "project-host",
  "conat-router",
  "conat-persist",
  "acp-worker",
];
const HOST_RUNTIME_FLEET_COMPONENTS = new Set<ManagedComponentKind>(
  HOST_RUNTIME_FLEET_COMPONENT_ORDER,
);

function normalizeFleetRolloutComponents(
  components: ManagedComponentKind[] | undefined,
): ManagedComponentKind[] {
  const requested = components == null ? ["project-host"] : components;
  const normalized = Array.from(
    new Set(
      requested.map((component) => `${component ?? ""}`.trim()).filter(Boolean),
    ),
  );
  if (!normalized.length) {
    throw new Error("fleet rollout requires at least one managed component");
  }
  const invalid = normalized.filter(
    (component) =>
      !HOST_RUNTIME_FLEET_COMPONENTS.has(component as ManagedComponentKind),
  );
  if (invalid.length) {
    throw new Error(`unsupported managed component(s): ${invalid.join(", ")}`);
  }
  const selected = new Set(normalized as ManagedComponentKind[]);
  return HOST_RUNTIME_FLEET_COMPONENT_ORDER.filter((component) =>
    selected.has(component),
  );
}

export async function rolloutHostRuntimeFleet({
  account_id,
  host_ids,
  artifact,
  version,
  components,
  base_url,
  canary_host_id,
  max_concurrent,
  canary_stabilize_seconds,
  stabilize_seconds,
  promote_global,
  reason,
  latency_gate,
}: HostRuntimeFleetRolloutRequest & {
  account_id?: string;
}): Promise<HostRuntimeFleetRolloutResponse> {
  const requested_by = await assertRuntimeDeploymentGlobalAccess(account_id);
  assertSafeHostSoftwareSelection({ version });
  logAdminSoftwareBaseUrl({
    account_id: requested_by,
    base_url: `${base_url ?? ""}`.trim() || undefined,
    entry: "rolloutHostRuntimeFleet",
  });
  const latencyGate = normalizeFleetRolloutLatencyGate(latency_gate);
  if (artifact !== "project-host") {
    throw new Error("paced fleet rollout currently supports project-host only");
  }
  const desiredVersion = `${version ?? ""}`.trim();
  if (!desiredVersion) {
    throw new Error("runtime fleet rollout version is required");
  }
  const normalizedComponents = normalizeFleetRolloutComponents(components);
  const uniqueHostIds = Array.from(
    new Set((host_ids ?? []).map((id) => `${id ?? ""}`.trim()).filter(Boolean)),
  );
  if (!uniqueHostIds.length) {
    throw new Error("runtime fleet rollout requires at least one host");
  }
  const canaryHostId = `${canary_host_id ?? ""}`.trim() || uniqueHostIds[0];
  if (!uniqueHostIds.includes(canaryHostId)) {
    throw new Error("canary host must be included in the rollout host cohort");
  }
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id::text = ANY($1::text[]) AND deleted IS NULL`,
    [uniqueHostIds],
  );
  const rowsById = new Map(rows.map((row) => [`${row.id}`, row]));
  const missing = uniqueHostIds.filter((id) => !rowsById.has(id));
  if (missing.length) {
    throw new Error(`runtime rollout host(s) not found: ${missing.join(", ")}`);
  }
  const localBayId = getConfiguredBayId();
  const remote = uniqueHostIds.filter((id) => {
    const bayId = `${rowsById.get(id)?.bay_id ?? ""}`.trim();
    return bayId && bayId !== localBayId;
  });
  if (remote.length) {
    throw new Error(
      `runtime fleet rollout is bay-local; create a separate campaign on the authoritative bay for: ${remote.join(", ")}`,
    );
  }
  const rolloutTargetKeys =
    runtimeFleetDeploymentTargetKeys(normalizedComponents);
  let fleetRows = rows;
  if (promote_global === true) {
    ({ rows: fleetRows } = await pool().query(
      `SELECT * FROM project_hosts WHERE deleted IS NULL`,
    ));
  }
  const localFleetRows = fleetRows.filter((row) => {
    const bayId = `${row.bay_id ?? ""}`.trim();
    return !bayId || bayId === localBayId;
  });
  const overrideKeysByHost = await loadHostRuntimeDeploymentTargetKeys(
    localFleetRows.map((row) => `${row.id}`),
  );
  const pinnedCohortHosts = uniqueHostIds
    .filter((hostId) =>
      hostOverridesAnyRolloutTarget({
        hostId,
        overrideKeysByHost,
        rolloutTargetKeys,
      }),
    )
    .map((hostId) => `${rowsById.get(hostId)?.name ?? hostId}`);
  if (pinnedCohortHosts.length) {
    throw new Error(
      `runtime fleet rollout would overwrite host-scoped deployment overrides: ${pinnedCohortHosts.join(", ")}`,
    );
  }
  const unavailable = uniqueHostIds.flatMap((id) => {
    const row = rowsById.get(id);
    const availability = computeHostOperationalAvailability(row);
    return availability.operational
      ? []
      : [
          `${row?.name ?? id}: ${availability.reason_unavailable ?? "unavailable"}`,
        ];
  });
  if (unavailable.length) {
    throw new Error(
      `runtime fleet rollout requires an initially healthy cohort: ${unavailable.join("; ")}`,
    );
  }
  if (promote_global === true) {
    const omittedHealthyHosts = localFleetRows
      .filter((row) => {
        const hostId = `${row.id}`;
        return (
          computeHostOperationalAvailability(row).operational &&
          !rowsById.has(hostId) &&
          !hostOverridesEveryRolloutTarget({
            hostId,
            overrideKeysByHost,
            rolloutTargetKeys,
          })
        );
      })
      .map((row) => `${row.name ?? row.id}`);
    if (omittedHealthyHosts.length) {
      throw new Error(
        `cannot promote global runtime defaults while omitting healthy local hosts: ${omittedHealthyHosts.join(", ")}`,
      );
    }
  }
  const normalizedMaxConcurrent = normalizeFleetRolloutInteger({
    value: max_concurrent,
    fallback: 2,
    min: 1,
    max: 5,
    name: "max_concurrent",
  });
  const normalizedCanaryStabilizeSeconds = normalizeFleetRolloutInteger({
    value: canary_stabilize_seconds,
    fallback: 180,
    min: 0,
    max: 1800,
    name: "canary_stabilize_seconds",
  });
  const normalizedStabilizeSeconds = normalizeFleetRolloutInteger({
    value: stabilize_seconds,
    fallback: 60,
    min: 0,
    max: 600,
    name: "stabilize_seconds",
  });
  const orderedHostIds = [
    canaryHostId,
    ...uniqueHostIds
      .filter((id) => id !== canaryHostId)
      .sort((left, right) => {
        const leftName = `${rowsById.get(left)?.name ?? left}`;
        const rightName = `${rowsById.get(right)?.name ?? right}`;
        return leftName.localeCompare(rightName);
      }),
  ];
  const scope_id = randomUUID();
  const op = await createLro({
    kind: HOST_RUNTIME_FLEET_ROLLOUT_LRO_KIND,
    scope_type: "hub",
    scope_id,
    created_by: requested_by,
    routing: "hub",
    input: {
      host_ids: orderedHostIds,
      artifact,
      version: desiredVersion,
      components: normalizedComponents,
      base_url: `${base_url ?? ""}`.trim() || undefined,
      canary_host_id: canaryHostId,
      max_concurrent: normalizedMaxConcurrent,
      canary_stabilize_seconds: normalizedCanaryStabilizeSeconds,
      stabilize_seconds: normalizedStabilizeSeconds,
      promote_global: promote_global === true,
      reason: `${reason ?? ""}`.trim() || "paced_runtime_fleet_rollout",
      latency_gate: latencyGate,
    },
    dedupe_key: `${HOST_RUNTIME_FLEET_ROLLOUT_LRO_KIND}:${JSON.stringify({
      artifact,
      version: desiredVersion,
      components: normalizedComponents,
      host_ids: [...orderedHostIds].sort(),
    })}`,
    status: "queued",
  });
  // Not awaited: the operation is stored.
  void publishStoredLroSummary(op);
  void publishLroEvent({
    scope_type: op.scope_type,
    scope_id: op.scope_id,
    op_id: op.op_id,
    event: {
      type: "progress",
      ts: Date.now(),
      phase: "queued",
      message: "paced project-host rollout queued",
      progress: 0,
      detail: op.input,
    },
  }).catch(() => undefined);
  return {
    op_id: op.op_id,
    scope_type: "hub",
    scope_id,
    service: PERSIST_SERVICE,
    stream_name: lroStreamName(op.op_id),
    kind: HOST_RUNTIME_FLEET_ROLLOUT_LRO_KIND,
    host_ids: orderedHostIds,
  };
}

function normalizeFleetRolloutLatencyGate(
  value: unknown,
): HostRuntimeFleetLatencyGate {
  if (value == null || value === "") return "enforce";
  if (value === "enforce" || value === "advisory") return value;
  throw new Error('latency_gate must be "enforce" or "advisory"');
}

export async function upgradeHostSoftware({
  account_id,
  id,
  targets,
  base_url,
  align_runtime_stack,
  record_runtime_deployments,
}: {
  account_id?: string;
  id: string;
  targets: HostSoftwareUpgradeTarget[];
  base_url?: string;
  align_runtime_stack?: boolean;
  record_runtime_deployments?: boolean;
}): Promise<HostLroResponse> {
  await assertHostSoftwareAdmin(account_id);
  assertSafeHostSoftwareSelection({ targets });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForSoftwareLifecycle(id, account_id);
  assertHostRunningForUpgrade(row);
  logAdminSoftwareBaseUrl({
    account_id,
    host_id: row.id,
    base_url,
    entry: "upgradeHostSoftware",
  });
  return await createHostLro({
    kind: HOST_UPGRADE_LRO_KIND,
    row,
    account_id,
    input: {
      id: row.id,
      account_id,
      targets,
      base_url,
      align_runtime_stack,
      record_runtime_deployments,
    },
    dedupe_key: hostUpgradeDedupeKey({
      hostId: row.id,
      targets,
      baseUrl: base_url,
      alignRuntimeStack: align_runtime_stack,
    }),
  });
}

export async function reconcileHostSoftware({
  account_id,
  id,
  force_bootstrap = false,
  bootstrap_scope,
}: {
  account_id?: string;
  id: string;
  force_bootstrap?: boolean;
  bootstrap_scope?: HostBootstrapReconcileScope;
}): Promise<HostLroResponse> {
  await assertHostSoftwareAdmin(account_id);
  if (
    bootstrap_scope != null &&
    bootstrap_scope !== "full" &&
    bootstrap_scope !== "helpers" &&
    bootstrap_scope !== "environment"
  ) {
    throw new Error("bootstrap_scope must be full, helpers, or environment");
  }
  if (bootstrap_scope && !force_bootstrap) {
    throw new Error("bootstrap_scope requires force_bootstrap");
  }
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForSoftwareLifecycle(id, account_id);
  assertHostRunningForUpgrade(row);
  return await createHostLro({
    kind: HOST_RECONCILE_LRO_KIND,
    row,
    account_id,
    input: {
      id: row.id,
      account_id,
      ...(force_bootstrap ? { force_bootstrap: true } : {}),
      ...(bootstrap_scope ? { bootstrap_scope } : {}),
    },
    dedupe_key: force_bootstrap
      ? `${HOST_RECONCILE_LRO_KIND}:${row.id}:force-bootstrap:${bootstrap_scope ?? "full"}`
      : `${HOST_RECONCILE_LRO_KIND}:${row.id}`,
  });
}

export async function setHostPublicRouteMode({
  account_id,
  browser_id,
  session_hash,
  id,
  mode,
}: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  mode: HostPublicRouteMode;
}): Promise<HostLroResponse> {
  if (mode !== "cloudflare-tunnel" && mode !== "cloudflare-proxy") {
    throw new Error(
      "public route mode must be cloudflare-tunnel or cloudflare-proxy",
    );
  }
  // Changes the host's public ingress and DNS routing.
  await maybeRequireFreshAuthForInteractiveHostAction({
    account_id,
    browser_id,
    session_hash,
    required: true,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForRootfsManagement(id, account_id);
  assertHostRunningForUpgrade(row);
  return await createHostLro({
    kind: HOST_PUBLIC_ROUTE_LRO_KIND,
    row,
    account_id,
    input: { id: row.id, account_id, mode },
    dedupe_key: `${HOST_PUBLIC_ROUTE_LRO_KIND}:${row.id}`,
  });
}

// While a relocation (or other maintenance) is in progress, its operation
// owns the host's lifecycle; other starts, stops and changes would race it.
function assertHostNotUnderMaintenance(row: any): void {
  if (hostLifecycleFenced(row?.maintenance)) {
    throw Object.assign(
      new Error(
        "this host is in a scheduled maintenance window; try again when it is over",
      ),
      { code: "host_maintenance_in_progress" },
    );
  }
}

// Relocation and maintenance notices are site-admin operations. For a host
// owned by another bay the call is forwarded there, where these checks run
// again against its own host row (admin status resolves via the account's
// home bay; fresh auth via the caller's session).
async function requireHostMaintenanceAdmin(
  account_id: string | undefined,
): Promise<string> {
  const owner = requireAccount(account_id);
  if (!(await isAdmin(owner))) {
    throw new Error("not authorized");
  }
  return owner;
}

async function requireAdminForHostMaintenance(
  account_id: string | undefined,
  id: string,
): Promise<{ owner: string; row: any }> {
  const owner = await requireHostMaintenanceAdmin(account_id);
  return { owner, row: await loadHostForRootfsManagement(id, owner) };
}

// The rule of the order, asked again by the worker before the operation
// changes anything on the host.
export async function assertHostOpStillAllowed({
  kind,
  account_id,
  id,
}: {
  kind: "host-relocate" | "host-public-route";
  account_id?: string;
  id: string;
}): Promise<void> {
  if (kind === HOST_RELOCATE_LRO_KIND) {
    await requireAdminForHostMaintenance(account_id, id);
  } else {
    await loadHostForRootfsManagement(id, account_id);
  }
}

export async function relocateHost({
  account_id,
  browser_id,
  session_hash,
  id,
  zone,
  machine_type,
  expected_minutes,
  message,
  skip_backups,
  keep_snapshot,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  id: string;
  zone?: string;
  machine_type?: string;
  expected_minutes?: number;
  message?: string;
  skip_backups?: boolean;
  keep_snapshot?: boolean;
}): Promise<HostLroResponse> {
  // Deletes and recreates the VM and its data disk: same second-factor
  // policy as deprovisioning.
  await requireDangerousHostMutationAuth({
    account_id,
    browser_id,
    session_hash,
  });
  await requireHostMaintenanceAdmin(account_id);
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { owner, row } = await requireAdminForHostMaintenance(account_id, id);
  assertHostNotUnderMaintenance(row);
  // Validate now, so a bad request fails here instead of in the worker.
  planRelocation(row, { zone, machine_type });
  if (
    expected_minutes != null &&
    !(expected_minutes > 0 && expected_minutes <= MAX_EXPECTED_MINUTES)
  ) {
    throw new Error(
      `expected minutes must be between 1 and ${MAX_EXPECTED_MINUTES}`,
    );
  }
  const text = `${message ?? ""}`.trim();
  if (text.length > 500) {
    throw new Error("message is longer than 500 characters");
  }
  await assertNoPendingDestructiveHostOp(row.id);
  // The lease is taken here, atomically and before the operation is queued,
  // so a second relocation or any other host change admitted concurrently
  // is refused instead of racing it.
  const lease_id = randomUUID();
  if (!(await acquireRelocationLease({ host_id: row.id, lease_id }))) {
    throw Object.assign(
      new Error(
        "another relocation or maintenance window holds this host; wait for it or clear it",
      ),
      { code: "host_maintenance_in_progress" },
    );
  }
  let op: HostLroResponse;
  try {
    op = await createHostLro({
      kind: HOST_RELOCATE_LRO_KIND,
      row,
      account_id: owner,
      input: {
        id: row.id,
        account_id: owner,
        lease_id,
        zone,
        machine_type,
        expected_minutes,
        message: text || undefined,
        skip_backups: !!skip_backups,
        keep_snapshot: !!keep_snapshot,
      },
      dedupe_key: `${HOST_RELOCATE_LRO_KIND}:${row.id}:${lease_id}`,
    });
  } catch (err) {
    await releaseRelocationLease({ host_id: row.id, lease_id });
    throw err;
  }
  try {
    await attachRelocationLeaseOp({
      host_id: row.id,
      lease_id,
      op_id: op.op_id,
    });
  } catch (err) {
    // An admin cleared the lease in between; the queued operation would
    // fail its own lease check, so retire it now.
    await updateLro({
      op_id: op.op_id,
      status: "canceled",
      error: `${err}`,
    }).catch(() => undefined);
    throw err;
  }
  return op;
}

// A relocation lease that has no operation yet is still being admitted:
// relocateHost takes it, queues the operation and attaches its id within
// seconds. Only an older one can be a leftover from an interrupted admission.
const PREPARING_LEASE_ADMISSION_MS = 10 * 60_000;

export async function setHostMaintenanceNotice({
  account_id,
  browser_id,
  session_hash,
  id,
  scheduled_for,
  expected_minutes,
  message,
  clear,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  id: string;
  scheduled_for?: string;
  expected_minutes?: number;
  message?: string;
  clear?: boolean;
}): Promise<HostMaintenanceNotice | null> {
  await requireHostMaintenanceAdmin(account_id);
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const { row } = await requireAdminForHostMaintenance(account_id, id);
  const current = row.maintenance;
  if (hostLifecycleFenced(current)) {
    // Only clearable once the operation that owns the window is gone (e.g.
    // the bay restarted mid-relocation), so a stuck fence can be lifted.
    const op = current.op_id ? await getLro(current.op_id) : undefined;
    const live = op && ["queued", "running"].includes(`${op.status}`);
    if (!clear || live) {
      throw new Error(
        live
          ? `maintenance operation ${current.op_id} is still running on this host`
          : "a relocation holds this host; only --clear can lift it",
      );
    }
    const leaseAge = Date.now() - Date.parse(`${current.updated_at ?? ""}`);
    if (
      current.state === "preparing" &&
      !current.op_id &&
      !(leaseAge >= PREPARING_LEASE_ADMISSION_MS)
    ) {
      throw Object.assign(
        new Error(
          "a relocation is being admitted on this host; try again in a few minutes",
        ),
        { code: "host_maintenance_in_progress" },
      );
    }
    // Lifting the fence lets project starts and provider reconciliation act
    // on a host whose relocation did not finish, so it needs the same
    // second-factor check as relocating. Notices themselves do not.
    await requireDangerousHostMutationAuth({
      account_id,
      browser_id,
      session_hash,
    });
  }
  const changedMeanwhile = () =>
    Object.assign(
      new Error(
        "the host's maintenance state changed meanwhile (a relocation may have started); check it and try again",
      ),
      { code: "host_maintenance_in_progress" },
    );
  if (clear) {
    if (
      !(await setHostMaintenanceMetadata(row.id, null, { expected: current }))
    ) {
      throw changedMeanwhile();
    }
    return null;
  }
  if (!scheduled_for || expected_minutes == null) {
    throw new Error("scheduled_for and expected_minutes are required");
  }
  const notice = scheduledMaintenanceNotice({
    scheduled_for,
    expected_minutes,
    message,
  });
  if (
    !(await setHostMaintenanceMetadata(row.id, notice, { expected: current }))
  ) {
    throw changedMeanwhile();
  }
  return notice;
}

function bootstrapLifecycleSummaryStatus(row: any): string | undefined {
  const summary = `${row?.metadata?.bootstrap_lifecycle?.summary_status ?? ""}`
    .trim()
    .toLowerCase();
  return summary || undefined;
}

export function desiredSoftwareTargetsForReconcile(
  row: any,
  desiredArtifacts?: HostRuntimeDesiredArtifactsSummary,
): HostSoftwareUpgradeTarget[] {
  const software = row?.metadata?.software ?? {};
  const observed = new Map(
    observedRuntimeArtifactsFromMetadata(row).map((artifact) => [
      artifact.artifact,
      `${artifact.current_version ?? ""}`.trim() || undefined,
    ]),
  );
  const targets: HostSoftwareUpgradeTarget[] = [];
  const maybePush = (
    artifact: HostSoftwareArtifact,
    observedArtifact: HostRuntimeArtifact,
    desiredVersion?: string,
  ) => {
    // The fallbacks (row.version, metadata.software) are host-reported, so
    // a version that is not safe is skipped, never sent.
    const desired = safeHostSoftwareVersionOrUndefined(
      `${desiredVersion ?? ""}`.trim(),
      row?.id,
      `reconcile ${artifact}`,
    );
    if (!desired) return;
    if ((observed.get(observedArtifact) ?? "") === desired) return;
    targets.push({ artifact, version: desired });
  };
  maybePush(
    "project-host",
    "project-host",
    `${desiredArtifacts?.project_host ?? software.project_host ?? row?.version ?? ""}`.trim() ||
      undefined,
  );
  maybePush(
    "container-runtime",
    "container-runtime",
    `${desiredArtifacts?.container_runtime ?? software.container_runtime ?? ""}`.trim() ||
      undefined,
  );
  maybePush(
    "project",
    "project-bundle",
    `${desiredArtifacts?.project_bundle ?? software.project_bundle ?? ""}`.trim() ||
      undefined,
  );
  maybePush(
    "tools",
    "tools",
    `${desiredArtifacts?.tools ?? software.tools ?? ""}`.trim() || undefined,
  );
  return targets;
}

export async function listHostRuntimeDeployments({
  account_id,
  scope_type,
  id,
}: {
  account_id?: string;
  scope_type: HostRuntimeDeploymentScopeType;
  id?: string;
}): Promise<HostRuntimeDeploymentRecord[]> {
  if (scope_type === "global") {
    await assertRuntimeDeploymentGlobalAccess(account_id);
    return await listProjectHostRuntimeDeployments({ scope_type: "global" });
  }
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id ?? "");
  const row = await loadHostForRootfsManagement(id ?? "", account_id);
  return await listProjectHostRuntimeDeployments({
    scope_type: "host",
    host_id: row.id,
  });
}

export async function getHostRuntimeDeploymentStatus({
  account_id,
  id,
  include_sizes,
}: {
  account_id?: string;
  id: string;
  include_sizes?: boolean;
}): Promise<HostRuntimeDeploymentStatus> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForListing(id, account_id);
  return await getHostRuntimeDeploymentStatusInternal({
    id,
    row,
    running_statuses: HOST_RUNNING_STATUSES,
    hostControlClient,
    include_sizes: await resolveRuntimeStatusIncludeSizes({
      include_sizes,
      account_id,
      isAdmin,
    }),
  });
}

export async function setHostRuntimeDeployments({
  account_id,
  scope_type,
  id,
  deployments,
  replace,
  align_runtime_stack,
}: {
  account_id?: string;
  scope_type: HostRuntimeDeploymentScopeType;
  id?: string;
  deployments: HostRuntimeDeploymentUpsert[];
  replace?: boolean;
  align_runtime_stack?: boolean;
}): Promise<HostRuntimeDeploymentRecord[]> {
  await assertHostSoftwareAdmin(account_id);
  assertSafeHostSoftwareSelection({ deployments });
  const expandedDeployments = (deployments ?? []).flatMap((deployment) => {
    if (
      align_runtime_stack &&
      deployment?.target_type === "artifact" &&
      normalizeRuntimeArtifactTarget(
        deployment.target as HostRuntimeArtifact,
      ) === "project-host"
    ) {
      return [
        ...runtimeDeploymentsForAlignedProjectHostVersion({
          version: deployment.desired_version,
          rolloutReason: deployment.rollout_reason,
        }),
        deployment,
      ];
    }
    return [deployment];
  });
  const normalized = normalizeRuntimeDeploymentUpserts(expandedDeployments);
  if (scope_type === "global") {
    const requested_by = await assertRuntimeDeploymentGlobalAccess(account_id);
    const before = await listProjectHostRuntimeDeployments({
      scope_type: "global",
    });
    const result = await setProjectHostRuntimeDeployments({
      scope_type: "global",
      deployments: normalized,
      requested_by,
      replace,
    });
    triggerAutomaticGlobalRuntimeDeploymentConvergence(
      runtimeDeploymentConvergenceScope({ before, after: result }),
    );
    return result;
  }
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id ?? "");
  const row = await loadHostForSoftwareLifecycle(id ?? "", account_id);
  const before = await listProjectHostRuntimeDeployments({
    scope_type: "host",
    host_id: row.id,
  });
  const result = await setProjectHostRuntimeDeployments({
    scope_type: "host",
    host_id: row.id,
    deployments: normalized,
    requested_by: requestedByForRuntimeDeployments({ account_id, row }),
    replace,
  });
  triggerAutomaticRuntimeDeploymentConvergenceForHosts({
    host_ids: [row.id],
    reason: AUTOMATIC_RUNTIME_DEPLOYMENT_RECONCILE_REASON,
    ...runtimeDeploymentConvergenceScope({ before, after: result }),
  });
  return result;
}

export async function reconcileHostRuntimeDeployments({
  account_id,
  id,
  components,
  reason,
}: {
  account_id?: string;
  id: string;
  components?: ManagedComponentKind[];
  reason?: string;
}): Promise<HostLroResponse> {
  await assertHostSoftwareAdmin(account_id);
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForSoftwareLifecycle(id, account_id);
  assertHostRunningForUpgrade(row);
  return await createHostLro({
    kind: HOST_RECONCILE_RUNTIME_DEPLOYMENTS_LRO_KIND,
    row,
    account_id,
    input: { id: row.id, account_id, components, reason },
    dedupe_key: `${HOST_RECONCILE_RUNTIME_DEPLOYMENTS_LRO_KIND}:${row.id}:${JSON.stringify(
      {
        components: normalizeManagedComponentKindsForDedupe(components ?? []),
        reason: `${reason ?? ""}`.trim() || null,
      },
    )}`,
  });
}

export async function ensureAutomaticHostRuntimeDeploymentsReconcile({
  host_id,
  reason,
  components,
}: {
  host_id: string;
  reason?: string;
  components?: ManagedComponentKind[];
}): Promise<
  | {
      queued: false;
      host_id: string;
      reason:
        | "host_missing"
        | "host_not_running"
        | "host_upgrade_in_flight"
        | "no_reconcile_needed"
        | "observation_failed";
      observation_error?: string;
    }
  | {
      queued: true;
      host_id: string;
      components: ManagedComponentKind[];
      op_id: string;
    }
> {
  return await ensureAutomaticHostRuntimeDeploymentsReconcileInternal({
    host_id,
    reason,
    components,
    running_statuses: HOST_RUNNING_STATUSES,
    loadHostRowForRuntimeDeploymentsInternal,
    getHostRuntimeDeploymentStatusInternal: ({ id, row }) =>
      getHostRuntimeDeploymentStatusInternal({
        id,
        row,
        running_statuses: HOST_RUNNING_STATUSES,
        hostControlClient,
      }),
    computeHostRuntimeDeploymentReconcilePlan,
    createHostLro,
    normalizeManagedComponentKindsForDedupe,
    reconcile_lro_kind: HOST_RECONCILE_RUNTIME_DEPLOYMENTS_LRO_KIND,
    automatic_reason: AUTOMATIC_RUNTIME_DEPLOYMENT_RECONCILE_REASON,
    hostUpgradeInFlight: hostSoftwareChangeInFlight,
  });
}

export async function ensureAutomaticHostArtifactDeploymentsReconcile({
  host_id,
}: {
  host_id: string;
}): Promise<
  | {
      queued: false;
      host_id: string;
      reason:
        | "host_missing"
        | "host_not_running"
        | "host_upgrade_in_flight"
        | "no_reconcile_needed"
        | "observation_failed";
      observation_error?: string;
    }
  | {
      queued: true;
      host_id: string;
      targets: HostSoftwareUpgradeTarget[];
      op_id: string;
    }
> {
  return await ensureAutomaticHostArtifactDeploymentsReconcileInternal({
    host_id,
    running_statuses: HOST_RUNNING_STATUSES,
    loadHostRowForRuntimeDeploymentsInternal,
    getHostRuntimeDeploymentStatusInternal: ({ id, row }) =>
      getHostRuntimeDeploymentStatusInternal({
        id,
        row,
        running_statuses: HOST_RUNNING_STATUSES,
        hostControlClient,
      }),
    computeAutomaticArtifactUpgradeTargets,
    createHostLro,
    hostUpgradeDedupeKey,
    upgrade_lro_kind: HOST_UPGRADE_LRO_KIND,
    hostUpgradeInFlight: hostSoftwareChangeInFlight,
  });
}

async function bestEffortQueueAutomaticRuntimeDeploymentReconcileForHosts({
  host_ids,
  reason,
  components,
}: {
  host_ids: string[];
  reason?: string;
  components?: ManagedComponentKind[];
}): Promise<void> {
  await bestEffortQueueAutomaticRuntimeDeploymentReconcileForHostsInternal({
    host_ids,
    reason,
    ensureAutomaticHostRuntimeDeploymentsReconcile: ({ host_id, reason }) =>
      ensureAutomaticHostRuntimeDeploymentsReconcile({
        host_id,
        reason,
        components,
      }),
    logWarn: (message, payload) => logger.warn(message, payload),
  });
}

async function bestEffortQueueAutomaticArtifactDeploymentReconcileForHosts({
  host_ids,
}: {
  host_ids: string[];
}): Promise<void> {
  await bestEffortQueueAutomaticArtifactDeploymentReconcileForHostsInternal({
    host_ids,
    ensureAutomaticHostArtifactDeploymentsReconcile,
    logWarn: (message, payload) => logger.warn(message, payload),
  });
}

function triggerAutomaticRuntimeDeploymentConvergenceForHosts({
  host_ids,
  reason,
  artifacts,
  components,
}: {
  host_ids: string[];
  reason?: string;
  artifacts: boolean;
  components: ManagedComponentKind[];
}): void {
  if (!artifacts && components.length === 0) return;
  setImmediate(() => {
    void (async () => {
      if (artifacts) {
        await bestEffortQueueAutomaticArtifactDeploymentReconcileForHosts({
          host_ids,
        });
      }
      if (components.length > 0) {
        await bestEffortQueueAutomaticRuntimeDeploymentReconcileForHosts({
          host_ids,
          reason,
          components,
        });
      }
    })().catch((err) => {
      logger.warn("background runtime deployment convergence fanout failed", {
        host_ids,
        reason,
        err: `${err}`,
      });
    });
  });
}

function triggerAutomaticGlobalRuntimeDeploymentConvergence({
  artifacts,
  components,
}: {
  artifacts: boolean;
  components: ManagedComponentKind[];
}): void {
  if (!artifacts && components.length === 0) return;
  setImmediate(() => {
    void (async () => {
      const runningHostIds =
        await listRunningHostIdsForAutomaticRuntimeDeploymentReconcile({
          running_statuses: HOST_RUNNING_STATUSES,
        });
      if (artifacts) {
        await bestEffortQueueAutomaticArtifactDeploymentReconcileForHosts({
          host_ids: runningHostIds,
        });
      }
      if (components.length > 0) {
        await bestEffortQueueAutomaticRuntimeDeploymentReconcileForHosts({
          host_ids: runningHostIds,
          reason: AUTOMATIC_RUNTIME_DEPLOYMENT_RECONCILE_REASON,
          components,
        });
      }
    })().catch((err) => {
      logger.warn(
        "background global runtime deployment convergence fanout failed",
        { err: `${err}` },
      );
    });
  });
}

export async function rollbackHostRuntimeDeployments({
  account_id,
  id,
  target_type,
  target,
  version,
  last_known_good,
  reason,
}: {
  account_id?: string;
  id: string;
  target_type: "component" | "artifact";
  target: HostRuntimeDeploymentTarget;
  version?: string;
  last_known_good?: boolean;
  reason?: string;
}): Promise<HostLroResponse> {
  await assertHostSoftwareAdmin(account_id);
  assertSafeHostSoftwareSelection({ version });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForSoftwareLifecycle(id, account_id);
  assertHostRunningForUpgrade(row);
  const normalizedTarget =
    target_type === "component"
      ? normalizeManagedComponentKindsForDedupe([
          target as ManagedComponentKind,
        ])[0]
      : normalizeRuntimeArtifactTarget(target as HostRuntimeArtifact);
  if (!normalizedTarget) {
    throw new Error("invalid rollback target");
  }
  const rollbackVersion = `${version ?? ""}`.trim() || null;
  return await createHostLro({
    kind: HOST_ROLLBACK_RUNTIME_DEPLOYMENTS_LRO_KIND,
    row,
    account_id,
    input: {
      id: row.id,
      account_id,
      target_type,
      target: normalizedTarget,
      version: rollbackVersion,
      last_known_good: !!last_known_good,
      reason,
    },
    dedupe_key: `${HOST_ROLLBACK_RUNTIME_DEPLOYMENTS_LRO_KIND}:${row.id}:${JSON.stringify(
      {
        target_type,
        target: normalizedTarget,
        version: rollbackVersion,
        last_known_good: !!last_known_good,
        reason: `${reason ?? ""}`.trim() || null,
      },
    )}`,
  });
}

export async function getHostManagedComponentStatus({
  account_id,
  id,
}: {
  account_id?: string;
  id: string;
}): Promise<HostManagedComponentStatus[]> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForRootfsManagement(id, account_id);
  assertHostRunningForUpgrade(row);
  const client = await hostControlClient(id, 30_000);
  return await client.getManagedComponentStatus();
}

export async function rolloutHostManagedComponents({
  account_id,
  id,
  components,
  desired_version,
  record_runtime_deployments,
  base_url,
  reason,
}: {
  account_id?: string;
  id: string;
  components: ManagedComponentKind[];
  desired_version?: string;
  record_runtime_deployments?: boolean;
  base_url?: string;
  reason?: string;
}): Promise<HostLroResponse> {
  await assertHostSoftwareAdmin(account_id);
  assertSafeHostSoftwareSelection({ desired_version });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForSoftwareLifecycle(id, account_id);
  assertHostRunningForUpgrade(row);
  logAdminSoftwareBaseUrl({
    account_id,
    host_id: row.id,
    base_url,
    entry: "rolloutHostManagedComponents",
  });
  return await createHostLro({
    kind: HOST_ROLLOUT_MANAGED_COMPONENTS_LRO_KIND,
    row,
    account_id,
    input: {
      id: row.id,
      account_id,
      components,
      desired_version,
      record_runtime_deployments,
      base_url,
      reason,
    },
    dedupe_key: hostManagedComponentRolloutDedupeKey({
      hostId: row.id,
      components,
      desiredVersion: desired_version,
      recordRuntimeDeployments: record_runtime_deployments,
      baseUrl: base_url,
      reason,
    }),
  });
}

export async function upgradeHostConnector({
  account_id,
  id,
  version,
}: {
  account_id?: string;
  id: string;
  version?: string;
}): Promise<void> {
  await assertHostSoftwareAdmin(account_id);
  assertSafeHostSoftwareSelection({ version });
  await upgradeHostConnectorInternalHelper({
    account_id,
    id,
    version,
    loadHostForStartStop: loadHostForSoftwareLifecycle,
    ensureSelfHostReverseTunnel,
    createPairingTokenForHost,
    getServerSettings,
    runConnectorInstallOverSsh,
  });
}

export async function reconcileHostSoftwareInternal({
  account_id,
  id,
  force_bootstrap = false,
  bootstrap_scope,
}: {
  account_id?: string;
  id: string;
  force_bootstrap?: boolean;
  bootstrap_scope?: HostBootstrapReconcileScope;
}): Promise<void> {
  if (
    bootstrap_scope != null &&
    bootstrap_scope !== "full" &&
    bootstrap_scope !== "helpers" &&
    bootstrap_scope !== "environment"
  ) {
    throw new Error("bootstrap_scope must be full, helpers, or environment");
  }
  if (bootstrap_scope && !force_bootstrap) {
    throw new Error("bootstrap_scope requires force_bootstrap");
  }
  const row = await loadHostForStartStop(id, account_id);
  assertHostRunningForUpgrade(row);
  if (force_bootstrap) {
    assertCloudHostBootstrapReconcileSupported(row);
    await reconcileCloudHostBootstrapOverSsh({
      host_id: id,
      row,
      scope: bootstrap_scope ?? "full",
    });
    return;
  }
  const availability = computeHostOperationalAvailability(row);
  let fallbackReason: string | undefined;
  let artifactOnlyRuntimeReconcile = false;

  if (availability.online) {
    try {
      const effective = await loadTrustedEffectiveRuntimeDeployments({
        host_id: row.id,
      });
      const desiredArtifacts: HostRuntimeDesiredArtifactsSummary = {};
      for (const record of effective) {
        if (record.target_type !== "artifact") continue;
        switch (`${record.target ?? ""}`.trim()) {
          case "project-host":
            desiredArtifacts.project_host =
              `${record.desired_version ?? ""}`.trim() || undefined;
            break;
          case "container-runtime":
            desiredArtifacts.container_runtime =
              `${record.desired_version ?? ""}`.trim() || undefined;
            break;
          case "project-bundle":
            desiredArtifacts.project_bundle =
              `${record.desired_version ?? ""}`.trim() || undefined;
            break;
          case "tools":
            desiredArtifacts.tools =
              `${record.desired_version ?? ""}`.trim() || undefined;
            break;
        }
      }
      const targets = desiredSoftwareTargetsForReconcile(row, desiredArtifacts);
      const shouldRollManagedComponents = targets.some(
        (target) => target.artifact === "project-host",
      );
      artifactOnlyRuntimeReconcile =
        targets.length > 0 && !shouldRollManagedComponents;
      const touchedHostControl =
        targets.length > 0 || shouldRollManagedComponents;
      const startedAt = touchedHostControl ? Date.now() : 0;
      if (targets.length > 0) {
        await upgradeHostSoftwareInternal({
          account_id,
          id,
          targets,
          record_runtime_deployments: false,
        });
      }
      if (shouldRollManagedComponents) {
        await rolloutHostManagedComponentsInternal({
          account_id,
          id,
          components: [
            "project-host",
            "conat-router",
            "conat-persist",
            "acp-worker",
          ],
          reason: "host_software_reconcile",
          record_runtime_deployments: false,
        });
      }
      // Project bundles, tools, and container runtimes are immutable artifacts.
      // Installing them must never escalate into a full bootstrap, which would
      // restart unrelated host services. Running projects select these bundles
      // independently when they start.
      if (artifactOnlyRuntimeReconcile) {
        return;
      }
      let refreshedRow = row;
      if (touchedHostControl) {
        await waitForHostHeartbeatAfter({ host_id: id, since: startedAt });
        refreshedRow = await loadHostForRootfsManagement(id, account_id);
      }
      if (bootstrapLifecycleSummaryStatus(refreshedRow) === "in_sync") {
        return;
      }
      fallbackReason =
        `${bootstrapLifecycleSummaryStatus(refreshedRow) ?? "unknown"}`.trim() ||
        "bootstrap_lifecycle_not_in_sync";
      logger.warn(
        "host software reconcile: runtime reconcile did not converge bootstrap lifecycle; falling back to ssh",
        {
          host_id: id,
          reason: fallbackReason,
        },
      );
    } catch (err) {
      if (artifactOnlyRuntimeReconcile) {
        throw err;
      }
      fallbackReason = `${err}`;
      logger.warn(
        "host software reconcile: host-agent path failed; falling back to ssh",
        {
          host_id: id,
          err: `${err}`,
        },
      );
    }
  } else {
    fallbackReason = availability.reason_unavailable ?? "host_offline";
    logger.warn(
      "host software reconcile: host heartbeat is stale; using bootstrap reconcile fallback",
      {
        host_id: id,
        reason: fallbackReason,
      },
    );
  }

  assertCloudHostBootstrapReconcileSupported(row);
  await reconcileCloudHostBootstrapOverSsh({ host_id: id, row });
}

function assertHostRunningForUpgrade(row: any) {
  const status = String(row.status ?? "");
  if (status !== "active" && status !== "running") {
    throw new Error("host must be running to upgrade software");
  }
}

async function recordProjectHostLocalRollbackInternal({
  account_id,
  id,
  version,
  reason,
}: {
  account_id?: string;
  id: string;
  version: string;
  reason?: string;
}): Promise<{
  host_id: string;
  rollback_version: string;
  source: "host-agent";
}> {
  const row = await loadHostForRootfsManagement(id, account_id);
  return await recordProjectHostLocalRollbackInternalHelper({
    row,
    requested_by: requestedByForRuntimeDeployments({ account_id, row }),
    version,
    reason,
  });
}

export async function rollbackProjectHostOverSshInternal({
  account_id,
  id,
  version,
  reason,
}: {
  account_id?: string;
  id: string;
  version: string;
  reason?: string;
}): Promise<{
  host_id: string;
  rollback_version: string;
}> {
  const row = await loadHostForRootfsManagement(id, account_id);
  return await rollbackProjectHostOverSshInternalHelper({
    row,
    requested_by: requestedByForRuntimeDeployments({ account_id, row }),
    version,
    reason,
    reconcileCloudHostBootstrapOverSsh,
  });
}

export async function reconcileHostRuntimeDeploymentsInternal({
  account_id,
  id,
  components,
  reason,
  onProgress,
}: {
  account_id?: string;
  id: string;
  components?: ManagedComponentKind[];
  reason?: string;
  onProgress?: (
    update: HostSoftwareRolloutProgressUpdate,
  ) => Promise<void> | void;
}): Promise<HostRuntimeDeploymentReconcileResult> {
  return await reconcileHostRuntimeDeploymentsInternalHelper({
    account_id,
    id,
    components,
    reason,
    loadHostForStartStop: loadHostForRootfsManagement,
    assertHostRunningForUpgrade,
    getHostRuntimeDeploymentStatus,
    computeHostRuntimeDeploymentReconcilePlan,
    rolloutHostManagedComponentsInternal,
    onProgress,
  });
}

export async function rollbackHostRuntimeDeploymentsInternal({
  account_id,
  id,
  target_type,
  target,
  version,
  last_known_good,
  reason,
}: {
  account_id?: string;
  id: string;
  target_type: "component" | "artifact";
  target: HostRuntimeDeploymentTarget;
  version?: string;
  last_known_good?: boolean;
  reason?: string;
}): Promise<HostRuntimeDeploymentRollbackResult> {
  return await rollbackHostRuntimeDeploymentsInternalHelper({
    account_id,
    id,
    target_type,
    target,
    version,
    last_known_good,
    reason,
    loadHostForStartStop: loadHostForRootfsManagement,
    assertHostRunningForUpgrade,
    getHostRuntimeDeploymentStatus,
    targetKeyForRuntimeDeployment,
    resolveRollbackVersion,
    requestedByForRuntimeDeployments,
    setProjectHostRuntimeDeployments,
    upgradeHostSoftwareInternal,
    reconcileProjectHostComponent: async ({
      account_id,
      id,
      component,
      reason,
    }) =>
      await reconcileHostRuntimeDeploymentsInternal({
        account_id,
        id,
        components: [component],
        reason,
      }),
    rolloutProjectHostArtifact: async ({ account_id, id, reason }) =>
      (
        await rolloutHostManagedComponentsInternal({
          account_id,
          id,
          components: ["project-host"],
          reason,
        })
      ).results ?? [],
    rollbackProjectHostOverSsh: async ({ account_id, id, version, reason }) =>
      await rollbackProjectHostOverSshInternal({
        account_id,
        id,
        version,
        reason,
      }),
    assertCloudHostBootstrapReconcileSupported,
    reconcileCloudHostBootstrapOverSsh,
  });
}

export async function listHostSoftwareVersions({
  account_id,
  base_url,
  artifacts,
  channels,
  os,
  arch,
  history_limit,
}: {
  account_id?: string;
  base_url?: string;
  artifacts?: HostSoftwareArtifact[];
  channels?: HostSoftwareChannel[];
  os?: "linux" | "darwin";
  arch?: "amd64" | "arm64";
  history_limit?: number;
}): Promise<HostSoftwareAvailableVersion[]> {
  const actor = requireAccount(account_id);
  if (base_url != null) {
    // Only a site admin chooses where host software comes from.
    if (!(await isAdmin(actor))) {
      throw new Error(HOST_SOFTWARE_ADMIN_ONLY);
    }
    logAdminSoftwareBaseUrl({
      account_id: actor,
      base_url,
      entry: "listHostSoftwareVersions",
    });
  }
  return await listHostSoftwareVersionsInternal({
    base_url,
    artifacts,
    channels,
    os,
    arch,
    history_limit,
  });
}

// The host's current artifact versions (runtime artifact -> version), taken
// before an upgrade so that a lost-reply recovery can tell which requested
// artifacts the upgrade changed.  Undefined when the host can't be observed.
export async function observeHostArtifactVersionsInternal(
  host_id: string,
): Promise<Record<string, string | undefined> | undefined> {
  try {
    const row = await loadHostRowForRuntimeDeploymentsInternal(host_id);
    if (!row) return undefined;
    const status = await getHostRuntimeDeploymentStatusInternal({
      id: host_id,
      row,
      running_statuses: HOST_RUNNING_STATUSES,
      hostControlClient,
    });
    if (!(status.observed_artifacts ?? []).length) return undefined;
    const versions: Record<string, string | undefined> = {};
    for (const artifact of status.observed_artifacts ?? []) {
      versions[artifact.artifact] =
        `${artifact.current_version ?? ""}`.trim() || undefined;
    }
    return versions;
  } catch (err) {
    logger.warn("could not observe host artifact versions", {
      host_id,
      err: `${err}`,
    });
    return undefined;
  }
}

// An upgrade whose reply was lost (project-host restarted during the call)
// but that the host was then seen to complete: record the desired versions
// a normal success records, or automatic convergence would revert it.  The
// lost reply also carried the results of any other artifacts in the same
// request (installed before project-host).  Like a normal success, record an
// artifact only if this upgrade changed it: the host runs the requested
// version now and did not before (previous_versions, observed before the
// upgrade).  Anything else requested is returned as unconfirmed, including a
// bootstrap-environment target, which is only applied after a reply.  The
// targets are always checked; the desired rows are written only if `record`.
export async function recordConvergedProjectHostUpgradeInternal({
  account_id,
  host_id,
  version,
  targets,
  align_runtime_stack,
  previous_versions,
  record = true,
}: {
  account_id?: string;
  host_id: string;
  version: string;
  targets?: HostSoftwareUpgradeTarget[];
  align_runtime_stack?: boolean;
  previous_versions?: Record<string, string | undefined>;
  record?: boolean;
}): Promise<{ unconfirmed: HostSoftwareUpgradeTarget[] }> {
  const row = await loadHostRowForRuntimeDeploymentsInternal(host_id);
  const otherTargets = (targets ?? []).filter(
    (target) => target.artifact !== "project-host",
  );
  const unconfirmed: HostSoftwareUpgradeTarget[] = [];
  const directTargets: HostSoftwareUpgradeTarget[] = [];
  for (const target of otherTargets) {
    if (target.artifact === "bootstrap-environment") {
      unconfirmed.push(target);
    } else {
      directTargets.push(target);
    }
  }
  const observed = new Map<string, string | undefined>();
  if (directTargets.length > 0 && row) {
    const status = await getHostRuntimeDeploymentStatusInternal({
      id: host_id,
      row,
      running_statuses: HOST_RUNNING_STATUSES,
      hostControlClient,
    });
    for (const artifact of status.observed_artifacts ?? []) {
      observed.set(artifact.artifact, artifact.current_version);
    }
  }
  const results: NonNullable<HostSoftwareUpgradeResponse["results"]> = [
    { artifact: "project-host", version, status: "updated" },
  ];
  for (const target of directTargets) {
    const wanted = `${target.version ?? ""}`.trim();
    const runtimeTarget = normalizeRuntimeArtifactTarget(target.artifact);
    const before = runtimeTarget
      ? `${previous_versions?.[runtimeTarget] ?? ""}`.trim()
      : "";
    const now = runtimeTarget && `${observed.get(runtimeTarget) ?? ""}`.trim();
    if (wanted && before === wanted && now === wanted) {
      // Current before and after the upgrade: a no-op, recorded by nothing.
      continue;
    }
    if (wanted && before && now === wanted) {
      results.push({
        artifact: target.artifact,
        version: wanted,
        status: "updated",
      });
    } else {
      unconfirmed.push(target);
    }
  }
  const deployments = normalizeRuntimeDeploymentUpserts([
    ...runtimeDeploymentsForUpgradeResults(results, {
      alignRuntimeStack: align_runtime_stack,
      alignedProjectHostVersion: version,
    }),
    ...runtimeDeploymentsForComponentRollout({
      components: rolloutComponentsForUpgradeResultsInternal(results, {
        targets,
        alignRuntimeStack: !!align_runtime_stack,
      }),
      desired_version: version,
      reason: "host_software_upgrade",
    }),
  ]);
  if (record && deployments.length > 0) {
    await setProjectHostRuntimeDeployments({
      scope_type: "host",
      host_id,
      requested_by: requestedByForRuntimeDeployments({ account_id, row }),
      deployments,
      replace: false,
    });
  }
  return { unconfirmed };
}

export async function upgradeHostSoftwareInternal({
  account_id,
  id,
  targets,
  base_url,
  align_runtime_stack,
  record_runtime_deployments,
  onProgress,
}: {
  account_id?: string;
  id: string;
  targets: HostSoftwareUpgradeTarget[];
  base_url?: string;
  align_runtime_stack?: boolean;
  record_runtime_deployments?: boolean;
  onProgress?: (
    update: HostSoftwareRolloutProgressUpdate,
  ) => Promise<void> | void;
}): Promise<HostSoftwareUpgradeResponse> {
  return await upgradeHostSoftwareInternalHelper({
    account_id,
    id,
    targets,
    base_url,
    align_runtime_stack,
    record_runtime_deployments,
    loadHostForStartStop: loadHostForRootfsManagement,
    assertHostRunningForUpgrade,
    computeHostOperationalAvailability,
    resolveHostSoftwareBaseUrl,
    resolveReachableUpgradeBaseUrl,
    logWarn: (message, payload) => logger.warn(message, payload),
    reconcileCloudHostBootstrapOverSsh,
    hostControlClient,
    updateProjectHostSoftwareRecord: async ({ row, results }) => {
      const metadata = row.metadata ?? {};
      const software = { ...(metadata.software ?? {}) } as Record<
        string,
        string
      >;
      for (const result of results) {
        const key = mapUpgradeArtifact(result.artifact);
        if (key) {
          software[key] = result.version;
        }
      }
      const nextMetadata = { ...metadata, software };
      const nextVersion = software.project_host ?? row.version ?? null;
      await pool().query(
        `UPDATE project_hosts SET metadata=$2, version=$3, updated=NOW() WHERE id=$1 AND deleted IS NULL`,
        [row.id, nextMetadata, nextVersion],
      );
    },
    runtimeDeploymentsForUpgradeResults,
    requestedByForRuntimeDeployments,
    setProjectHostRuntimeDeployments,
    onProgress,
  });
}

export async function rolloutHostManagedComponentsInternal({
  account_id,
  id,
  components,
  desired_version,
  base_url,
  reason,
  record_runtime_deployments,
  onProgress,
}: {
  account_id?: string;
  id: string;
  components: HostManagedComponentRolloutRequest["components"];
  desired_version?: string;
  base_url?: string;
  reason?: string;
  record_runtime_deployments?: boolean;
  onProgress?: (
    update: HostSoftwareRolloutProgressUpdate,
  ) => Promise<void> | void;
}): Promise<HostManagedComponentRolloutResponse> {
  return await rolloutHostManagedComponentsInternalHelper({
    account_id,
    id,
    components,
    desired_version,
    reason,
    record_runtime_deployments,
    loadHostForStartStop: loadHostForRootfsManagement,
    assertHostRunningForUpgrade,
    hostControlClient,
    waitForHostHeartbeatAfter,
    installedProjectHostArtifactVersion,
    resolveHostSoftwareBaseUrl,
    resolveReachableUpgradeBaseUrl,
    recordProjectHostLocalRollbackInternal,
    project_host_local_rollback_error_code:
      PROJECT_HOST_LOCAL_ROLLBACK_ERROR_CODE,
    updateProjectHostSoftwareRecord: async ({ row, results }) => {
      const metadata = row.metadata ?? {};
      const software = { ...(metadata.software ?? {}) } as Record<
        string,
        string
      >;
      for (const result of results) {
        const key = mapUpgradeArtifact(result.artifact);
        if (key) {
          software[key] = result.version;
        }
      }
      const nextMetadata = { ...metadata, software };
      const nextVersion = software.project_host ?? row.version ?? null;
      await pool().query(
        `UPDATE project_hosts SET metadata=$2, version=$3, updated=NOW() WHERE id=$1 AND deleted IS NULL`,
        [row.id, nextMetadata, nextVersion],
      );
    },
    setLastKnownGoodArtifactVersionInternal,
    runtimeDeploymentsForComponentRollout,
    requestedByForRuntimeDeployments,
    setProjectHostRuntimeDeployments,
    loadEffectiveRuntimeDeployments: loadTrustedEffectiveRuntimeDeployments,
    base_url,
    onProgress,
  });
}

export async function deleteHost({
  account_id,
  browser_id,
  session_hash,
  internalAuth,
  id,
  skip_backups,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  internalAuth?: typeof HOST_DANGEROUS_INTERNAL_AUTH;
  id: string;
  skip_backups?: boolean;
}): Promise<HostLroResponse> {
  await requireDangerousHostMutationAuth({
    account_id,
    browser_id,
    session_hash,
    internalAuth,
  });
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  const row = await loadHostForDestructiveAction(id, account_id);
  assertHostNotUnderMaintenance(row);
  if (row.deletion_protection === true) {
    throw Object.assign(
      new Error(
        "deletion protection is enabled for this host; disable it in host settings before deleting or deprovisioning",
      ),
      { code: "host_deletion_protection_enabled" },
    );
  }
  // Deprovisioning destroys the provider VM and its persistent disk, retaining
  // only the host configuration. Close the exam run and erase its temporary
  // projects while the disk is mounted and the control endpoint is available.
  await eraseActiveExamRunBeforeHostStopLocal({ host: row });
  const machineCloud = normalizeProviderId(row.metadata?.machine?.cloud);
  const managedCloud =
    machineCloud && machineCloud !== "self-host" && machineCloud !== "local";
  const hasProviderRuntime =
    !!`${row.metadata?.runtime?.instance_id ?? ""}`.trim();
  const kind =
    row.status === "deprovisioned" || (managedCloud && !hasProviderRuntime)
      ? HOST_DELETE_LRO_KIND
      : HOST_DEPROVISION_LRO_KIND;
  await cancelHostOpsPreemptedByDestructiveAction(row.id);
  return await createHostLro({
    kind,
    row,
    account_id,
    input: { id: row.id, account_id, skip_backups: !!skip_backups },
    dedupe_key: `${kind}:${row.id}`,
  });
}

export async function setHostDeletionProtection({
  account_id,
  browser_id,
  session_hash,
  id,
  enabled,
}: {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  id: string;
  enabled: boolean;
}): Promise<Host> {
  // Routed to the host's owning bay (see @cocalc/conat/hub/api/routes).
  await assertHostOwnedHere(id);
  await loadOwnedHost(id, account_id);
  if (!enabled) {
    await requireDangerousHostMutationAuth({
      account_id,
      browser_id,
      session_hash,
    });
  }
  const { rows } = await pool().query(
    `
      UPDATE project_hosts
      SET deletion_protection=$2, updated=NOW()
      WHERE id=$1 AND deleted IS NULL
      RETURNING *
    `,
    [id, !!enabled],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("host not found");
  }
  return parseRow(row);
}

export async function deleteHostInternal({
  account_id,
  id,
  keep_record,
}: {
  account_id?: string;
  id: string;
  keep_record?: boolean;
}): Promise<void> {
  await deleteHostInternalHelper({
    account_id,
    id,
    keep_record,
    // The rule of the order (deleteHost), checked again when it runs.
    loadHostForDestructiveAction,
    normalizeProviderId,
    setHostDesiredStateInternal: async ({ id, desiredState }) =>
      await setHostDesiredState(id, desiredState),
    enqueueCloudVmWork: async (opts) => {
      await enqueueCloudVmWork(opts);
    },
    logStatusUpdate,
    closeHostBillingSession: async (row) => {
      const owner = `${row.metadata?.owner ?? ""}`.trim();
      if (!owner) return;
      await closeDedicatedHostPurchaseSessionForAccount({
        account_id: owner,
        host_id: row.id,
      });
    },
    markHostDeleted: async (id) => {
      await pool().query(
        `UPDATE project_hosts SET deleted=NOW(), updated=NOW() WHERE id=$1 AND deleted IS NULL`,
        [id],
      );
    },
    markHostDeprovisioning: async (id) => {
      await pool().query(
        `UPDATE project_hosts SET status=$2, updated=NOW() WHERE id=$1 AND deleted IS NULL`,
        [id, "deprovisioning"],
      );
    },
    markHostStoppedDeprovisioned: async (id) => {
      await pool().query(
        `UPDATE project_hosts
           SET status=$2,
               metadata=(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{desired_state}', to_jsonb($3::text)) - 'runtime_deployments'),
               ${BUMP_DESIRED_STATE_GENERATION},
               updated=NOW()
         WHERE id=$1 AND deleted IS NULL`,
        [id, "deprovisioned", "stopped"],
      );
    },
    markHostProjectsUnprovisioned,
    clearHostRuntimeDeployments: async ({ host_id }) => {
      await clearProjectHostRuntimeDeployments({
        scope_type: "host",
        host_id,
      });
    },
  });
}
export {
  resolveProjectApiRelayTarget,
  resolveProjectApiRelayHub,
} from "./project-api-relay";

import { updateProjectApiRelayUsage as updateProjectApiRelayUsageImpl } from "./project-api-relay";
import { BUMP_DESIRED_STATE_GENERATION } from "@cocalc/server/hosts/desired-state";
export async function updateProjectApiRelayUsage(
  opts: Parameters<typeof updateProjectApiRelayUsageImpl>[0],
) {
  return await updateProjectApiRelayUsageImpl(opts);
}
