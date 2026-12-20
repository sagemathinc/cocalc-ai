/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { access } from "node:fs/promises";
import { getCloudHomeConfig } from "@cocalc/server/compute/cloud-home/config";
import {
  cloudHomeEnabled,
  cloudHomeInstance,
  sbCloudBinaryPath,
} from "@cocalc/server/compute/cloud-home/lifecycle";
import { assertNewCloudHomeVmAllowed } from "@cocalc/server/compute/cloud-home/health";
import { usableVmHomeRegions } from "@cocalc/server/compute/cloud-home/buckets";
import {
  mapCloudRegionToR2Region,
  parseR2Region,
  R2_REGION_LABELS,
  type R2Region,
} from "@cocalc/util/consts/r2-regions";
import { cloudHomeStatuses } from "@cocalc/server/compute/cloud-home/status";
import {
  CLOUD_HOME_PROVIDERS,
  OLD_LOCATION_CLEANUP_ACTION,
  oldLocationCleanupForMove,
  pendingOldLocationCleanupError,
  stoppedVmMayMoveRegion,
  stoppedVmProviderChangeUpdates,
} from "@cocalc/server/compute/cloud-home/vm-move";
import {
  deleteKeptCloudVolume,
  renewKeptCloudVolume,
  listOwnerCloudVolumes,
  recordVmDeletion,
  type CloudHomeOnVmDelete,
} from "@cocalc/server/compute/cloud-home/deletion";
import {
  clearCloudVolumeRestoreFailure,
  cloudVolumePushAllowed,
  getVmCloudVolume,
  requestCloudHomeDiscard,
  requestCloudHomeSave,
} from "@cocalc/server/compute/cloud-home/volumes";
import {
  assertNebiusSpotOffered,
  NEBIUS_SPOT_UNAVAILABLE_MESSAGE,
} from "@cocalc/util/consts/nebius-spot";
import {
  CLOUD_HOME_DEFAULT_BOOT_DISK_GB,
  effectiveVmCapabilities,
  getManagedComputeProviderCapabilities,
  isComputeVmProviderEnabled,
  isManagedComputeProviderId,
  MANAGED_COMPUTE_PROVIDER_IDS,
  type ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import { computeCallerAccountId } from "@cocalc/util/compute-agent-auth";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import type { ComputeProjectSshRequest } from "@cocalc/conat/inter-bay/api";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { routeVmToHomeVolume } from "@cocalc/server/compute/volume-placement";
import {
  routeCloudVolumeMutation,
  routeComputeOwnerMutation,
  requireComputeOwnerFreshAuth,
} from "@cocalc/server/compute/owner-resource-mutation";
import {
  routeComputeOwnerRead,
  listComputeOwnerCloudVolumes,
  listComputeOwnerResources,
  listComputeProjectResources,
  selectOwnedComputeResource,
  withLocalComputeResource,
} from "@cocalc/server/compute/owner-resource-routing";
import { mapParallelLimit } from "@cocalc/util/async-utils";
import {
  normalizeVmFundingSource,
  requireSponsoredVmAdmission,
  hasCourseVmFunding,
  denyCourseVmMutation,
  reserveCourseVmLaunch,
  requireCourseVmService,
  publicVmFundingStatus,
} from "@cocalc/server/compute/funding/vm-funding";
import {
  commitStoppedVmChange,
  createStopSchedule,
  requestScheduledVmState,
  stopWorkGenerations,
  startStopSchedule,
  stopCleanupPendingError,
  type ComputeQuotaAdmission,
} from "@cocalc/server/compute/scheduled-stop";
import { prepareCourseVmRestart } from "@cocalc/server/compute/funding/vm-restart";
import {
  hasCourseVolumeFunding,
  publicVolumeFundingStatus,
  reserveCourseVolume,
  requireCourseVolumeService,
} from "@cocalc/server/compute/funding/volume-funding";
import { reserveCourseVolumeGrowth } from "@cocalc/server/compute/funding/volume-growth";
import { isValidUUID } from "@cocalc/util/misc";
import type {
  ComputeCatalog,
  ComputeCloudVolume,
  ComputeProviderQuota,
  ComputeVolume,
  ComputeVm,
  ComputeVmCloudHomeStatus,
  ComputeVmSshKey,
  CreateComputeVolumeRequest,
  CreateComputeVmRequest,
} from "@cocalc/conat/hub/api/compute";
import type {
  HostCatalog,
  HostCatalogMachineType,
} from "@cocalc/conat/hub/api/hosts";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getAccountHomeBayId } from "@cocalc/server/inter-bay/accounts";
import isAdmin from "@cocalc/server/accounts/is-admin";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import getPool from "@cocalc/database/pool";
import { isReservedSystemKey } from "@cocalc/server/compute/system-keys";
import { assertComputeProjectAssignedToHost } from "@cocalc/server/compute/host-authorization";
import { requireDangerousSessionAuth } from "./dangerous-session-auth";
import { resolveProjectReferenceAllowRemote } from "@cocalc/server/conat/project-remote-access";
import {
  setComputeVmProvisionFailures,
  addComputeVmSshPublicKey,
  allocateComputeVmPublicHostname,
  appendComputeEvent,
  setComputeVmExpiresAt,
  markComputeVmDeleteRequested,
  computeVmSshPublicKeys,
  enqueueComputeWork,
  insertComputeVm,
  listCurrentComputeInstanceTimings,
  listOwnedComputeVms,
  listProjectComputeVms,
  resolveProjectComputeVm,
  removeComputeVmSshPublicKey,
  resolveOwnedComputeVm,
  updateComputeVm,
} from "@cocalc/server/compute/db";
import type {
  ComputeVmInstanceTimingRow,
  ComputeVmRow,
} from "@cocalc/server/compute/types";
import type { ComputeVolumeRow } from "@cocalc/server/compute/types";
import type { ComputeVmProjectAccessRow } from "@cocalc/server/compute/types";
import {
  normalizeManagedVmSshPublicKey,
  resolveVmCreateSshAuthorization,
} from "@cocalc/server/compute/ssh-authorization";
import {
  ensureProviderComputeSshAccess,
  prepareProviderComputeWindowsRdp,
  deleteOrphanProviderComputeAddress,
  deleteOrphanProviderComputeBootDisk,
  deleteOrphanProviderComputeInstance,
  getProviderComputeRegions,
  requireProviderComputeSubnetwork,
  stopOrphanProviderComputeInstance,
} from "@cocalc/server/compute/provider";
import {
  approveAgentComputeGrant,
  listAgentComputeGrants,
  requireAgentComputeGrant,
  revokeAgentComputeGrant,
  type ComputeAgentAuth,
  type ComputeAgentGrantRequest,
} from "@cocalc/server/compute/turn-grants";
import { DEFAULT_SPOT_RECOVERY_POLICY } from "@cocalc/server/cloud/spot-restore";
import {
  getComputeVmConfig,
  requireComputeVmCreateAllowed,
  requireComputeVmStartAllowed,
} from "@cocalc/server/compute/config";
import {
  appendComputeVolumeEvent,
  insertComputeVolume,
  listOwnedComputeVolumes,
  listProjectComputeVolumes,
  resolveProjectComputeVolume,
  resolveOwnedComputeVolume,
  updateComputeVolume,
  markComputeVolumeDeleteRequested,
} from "@cocalc/server/compute/volume-db";
import {
  effectiveComputeVolumeSizeGb,
  validComputeVolumeSizeIncrement,
} from "@cocalc/server/compute/volume-size";
import { assertDedicatedHostAdmissionForAccount } from "@cocalc/server/project-host/admission";
import type { DedicatedHostFundingMode } from "@cocalc/server/project-host/admission";
import {
  estimateDedicatedHostRate,
  zeroDedicatedHostRate,
} from "@cocalc/server/project-host/spend";
import {
  assertStoppedVmChangeSupported,
  pricingModelChangeSupported,
  resolveNewVmBootDiskGb,
} from "@cocalc/server/compute/provider-change-modes";
import {
  assertNebiusSpotFundingAllowed,
  nebiusSpotRunningRate,
  type NebiusSpotBilling,
} from "@cocalc/server/compute/nebius-spot";
import {
  GCP_WINDOWS_SERVER_LICENSE_USD_PER_VCPU_HOUR,
  getDedicatedHostSurchargeFraction,
  gcpMachineArchitecture,
  gcpMachineGpu,
  gcpMinimumBootDiskGb,
  isSupportedCatalogGcpMachineType,
} from "@cocalc/util/project-host-pricing";
import { getCatalog as getHostCatalog } from "./hosts";
import {
  hyperstackCatalogMachines,
  hyperstackHostCatalog,
  loadHyperstackMachines,
  loadHyperstackPriceIndex,
} from "@cocalc/server/compute/providers/hyperstack-catalog";
import { hyperstackVolumeUsdPerHour } from "@cocalc/server/compute/providers/hyperstack-pricing";
import {
  loadRunpodMachines,
  loadRunpodVolumeUsdPerGbHour,
  runpodCatalogMachines,
  runpodHostCatalog,
} from "@cocalc/server/compute/providers/runpod-catalog";

import { loadNebiusInstanceTypes } from "@cocalc/server/cloud/providers";
import {
  applyNebiusQuotas,
  getNebiusQuotaAllowances,
  nebiusQuotaLockKey,
  nebiusQuotaRefusal,
} from "@cocalc/server/compute/providers/nebius-quota-service";
import { getNebiusMinimumBootDiskGb } from "@cocalc/server/cloud/host-util";
import { getManagedVmProjectSshPublicKey } from "@cocalc/server/projects/managed-vm-ssh-config";
import { publicComputeVmMetadata } from "@cocalc/server/compute/public";
import {
  computeMachineSupportsSpot,
  defaultComputeZone,
  regionFromComputeZone,
  requireComputeZoneInRegions,
  restrictHostCatalogToRegions,
  selectNebiusComputeMachine,
} from "@cocalc/server/compute/placement";
import {
  listComputeOrphans,
  updateComputeOrphan,
} from "@cocalc/server/compute/orphans";
import { deleteHostDns } from "@cocalc/server/cloud/dns";
import centralLog from "@cocalc/database/postgres/central-log";
import type { MoneyValue } from "@cocalc/util/money";
import {
  grantComputeVmProjectAccess,
  listComputeVmProjectAccess,
  refreshComputeVmProjectAccessKey,
  revokeComputeVmProjectAccess,
} from "@cocalc/server/compute/project-access";
import {
  managedComputeVmProviderName,
  managedComputeVolumeProviderName,
} from "@cocalc/server/compute/resource-names";

const MIN_VOLUME_GB = 10;
const HOURS_PER_MONTH = 730;

export function rateWithProviderCost<
  T extends {
    hourly_cost_usd: MoneyValue;
    pricing_snapshot: Record<string, any>;
  },
>(
  provider: ManagedComputeProviderId,
  rate: T,
  settings: Record<string, any>,
): T & { provider_hourly_cost_usd: string } {
  const surcharge = getDedicatedHostSurchargeFraction(provider, settings);
  return {
    ...rate,
    provider_hourly_cost_usd: (
      Number(rate.hourly_cost_usd) /
      (1 + surcharge)
    ).toFixed(9),
  };
}

function requireAccount(accountId?: string) {
  const value = `${accountId ?? ""}`.trim();
  if (!value) throw new Error("must be signed in");
  return value;
}

export {
  previewVolumePersonalFunding,
  proposeVolumePersonalFunding,
  getVolumePersonalFunding,
  switchVolumePersonalFunding,
  clearVolumePersonalFunding,
} from "@cocalc/server/compute/funding/volume-personal";

export {
  previewVmPersonalFunding,
  proposeVmPersonalFunding,
  getVmPersonalFunding,
  clearVmPersonalFunding,
  switchVmPersonalFunding,
} from "@cocalc/server/compute/funding/vm-personal";

function resolveComputeActor(
  opts: {
    account_id?: string;
    project_id?: string;
    agent_auth?: ComputeAgentAuth;
  },
  expectedProjectId?: string,
) {
  const accountId = requireAccount(computeCallerAccountId(opts));
  if (opts.agent_auth) {
    const projectId = expectedProjectId ?? `${opts.project_id ?? ""}`.trim();
    if (!projectId || opts.agent_auth.project_id !== projectId) {
      throw Object.assign(
        new Error("managed-compute capability cannot cross projects"),
        { code: 403 },
      );
    }
  }
  return {
    accountId,
    actorKind: opts.agent_auth ? ("agent" as const) : ("human" as const),
  };
}

async function resolveVmMutationActor(
  opts: {
    account_id?: string;
    project_id?: string;
    agent_auth?: ComputeAgentAuth;
  },
  vm: ComputeVmRow,
) {
  const projectId = opts.agent_auth?.project_id ?? vm.project_id ?? "";
  const actor = resolveComputeActor(opts, projectId || undefined);
  if (opts.agent_auth) {
    const access = await listComputeVmProjectAccess({
      vm_id: vm.id,
      project_id: projectId,
    });
    if (!access.length) {
      throw Object.assign(
        new Error("managed-compute capability cannot access this VM"),
        { code: 403 },
      );
    }
  }
  return { ...actor, projectId };
}

/** Spot pricing whose provider stops the VM when the price rises above a
 * cap (Nebius): that stop gives /home no chance to be saved, and keeps the
 * stopped server's disk billed, so a cloud /home VM can't use it. */
export function assertCloudHomeSpotAllowed(
  provider: Parameters<typeof getManagedComputeProviderCapabilities>[0],
): void {
  const capabilities = getManagedComputeProviderCapabilities(provider);
  if (capabilities.spotPricing === "max-price") {
    throw new Error(
      `Spot pricing isn't available for cloud /home VMs on ${capabilities.label}: its price stop can't save /home first. Use standard pricing.`,
    );
  }
}

async function authorizeComputeMutation(opts: {
  actor: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    agent_auth?: ComputeAgentAuth;
  };
  action: "availability" | "billable" | "destructive";
  project_id: string;
  vm_id?: string;
  request?: ComputeAgentGrantRequest;
  require_fresh_auth: boolean;
}) {
  if (opts.actor.agent_auth) {
    const semanticRequest = { ...(opts.request ?? {}) };
    const requestedOperationId = `${semanticRequest.operation_id ?? ""}`;
    delete semanticRequest.operation_id;
    const operationId = createHash("sha256")
      .update(opts.actor.agent_auth.token_fingerprint)
      .update("\0")
      .update(opts.action)
      .update("\0")
      .update(opts.project_id)
      .update("\0")
      .update(opts.vm_id ?? "")
      .update("\0")
      .update(`${semanticRequest.operation ?? ""}`)
      .update("\0")
      .update(`${semanticRequest.cloud_home ?? ""}`)
      .update("\0")
      .update(requestedOperationId)
      .digest("hex");
    return await requireAgentComputeGrant({
      auth: opts.actor.agent_auth,
      action: opts.action,
      project_id: opts.project_id,
      vm_id: opts.vm_id,
      request: { ...semanticRequest, operation_id: operationId },
    });
  }
  if (opts.require_fresh_auth) {
    await requireComputeOwnerFreshAuth({
      account_id: requireAccount(opts.actor.account_id),
      browser_id: opts.actor.browser_id,
      session_hash: opts.actor.session_hash,
    });
  }
}

async function requireProjectMembership(accountId: string, projectId: string) {
  const project = await resolveProjectReferenceAllowRemote({
    account_id: accountId,
    project_id: projectId,
  });
  if (!project) {
    throw Object.assign(new Error("project not found or access denied"), {
      code: 403,
    });
  }
}

function normalizeName(value: string) {
  const name = `${value ?? ""}`.trim();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
    throw new Error(
      "VM name must start with a letter and contain at most 32 lowercase letters, digits, or hyphens",
    );
  }
  return name;
}

function normalizeZone(value: string) {
  const zone = `${value ?? ""}`.trim().toLowerCase();
  if (!/^[a-z]+-[a-z]+\d-[a-z]$/.test(zone)) {
    throw new Error(`invalid GCP zone '${value}'`);
  }
  return zone;
}

function normalizeIdempotencyKey(value: string) {
  const key = `${value ?? ""}`.trim();
  if (!key || key.length > 200) {
    throw new Error(
      "idempotency_key is required and must be at most 200 bytes",
    );
  }
  if (isReservedSystemKey(key)) {
    throw new Error("idempotency_key uses a prefix reserved for the system");
  }
  return key;
}

function cachedEgressSummary(vm: ComputeVmRow) {
  const egress = vm.metadata?.billing?.egress ?? {};
  const updatedAt = egress.metered_through_at ?? null;
  const stale =
    !updatedAt || Date.now() - new Date(updatedAt).valueOf() > 20 * 60_000;
  const free =
    !getManagedComputeProviderCapabilities(vm.provider).egressBilled ||
    vm.funding_mode === "site-funded";
  return {
    current_month_bytes: Number(
      egress.current_month_bytes ?? egress.total_bytes ?? 0,
    ),
    current_month_cost_usd: `${egress.current_month_cost_usd ?? egress.total_cost_usd ?? "0"}`,
    lifetime_bytes: Number(egress.lifetime_bytes ?? egress.total_bytes ?? 0),
    lifetime_cost_usd: `${egress.lifetime_cost_usd ?? egress.total_cost_usd ?? "0"}`,
    unit_price_per_gb_usd: `${free ? 0 : (egress.unit_cost_usd_per_gb ?? 0.1)}`,
    free,
    updated_at: updatedAt,
    complete_through: updatedAt,
    stale,
    error: egress.error ?? null,
  };
}

async function egressSummary(vm: ComputeVmRow) {
  if (hasCourseVmFunding(vm)) return cachedEgressSummary(vm);
  try {
    const { rows } = await getPool().query(
      `WITH intervals AS (
         SELECT bytes::numeric AS bytes, amount_usd AS amount, ended_at
           FROM compute_egress_meter_intervals WHERE resource_id=$1
         UNION ALL
         SELECT quantity::numeric AS bytes, provider_cost_usd AS amount, ended_at
           FROM compute_site_funded_usage
          WHERE resource_id=$1 AND usage_kind='egress'
       )
       SELECT
         COALESCE(SUM(bytes),0)::text AS lifetime_bytes,
         COALESCE(SUM(amount),0)::text AS lifetime_cost,
         COALESCE(SUM(bytes) FILTER
           (WHERE ended_at >= date_trunc('month',NOW())),0)::text AS month_bytes,
         COALESCE(SUM(amount) FILTER
           (WHERE ended_at >= date_trunc('month',NOW())),0)::text AS month_cost,
         MAX(ended_at) AS complete_through
       FROM intervals`,
      [vm.id],
    );
    const row = rows[0] ?? {};
    const completeThrough = row.complete_through ?? null;
    const free =
      !getManagedComputeProviderCapabilities(vm.provider).egressBilled ||
      vm.funding_mode === "site-funded";
    return {
      current_month_bytes: Number(row.month_bytes ?? 0),
      current_month_cost_usd: free ? "0" : `${row.month_cost ?? "0"}`,
      lifetime_bytes: Number(row.lifetime_bytes ?? 0),
      lifetime_cost_usd: free ? "0" : `${row.lifetime_cost ?? "0"}`,
      unit_price_per_gb_usd: free ? "0" : "0.10",
      free,
      updated_at: completeThrough,
      complete_through: completeThrough,
      stale:
        !completeThrough ||
        Date.now() - new Date(completeThrough).valueOf() > 20 * 60_000,
      error: null,
    };
  } catch (err) {
    return {
      ...cachedEgressSummary(vm),
      stale: true,
      error: `authoritative egress ledger unavailable: ${err}`,
    };
  }
}

function managedVmSshAlias(vm: Pick<ComputeVmRow, "name">): string {
  return vm.name;
}

function publicVmProjectAccess(access: ComputeVmProjectAccessRow) {
  const { ssh_public_key: _sshPublicKey, ...result } = access;
  return result;
}

async function publicVmWithTiming(
  vm: ComputeVmRow,
  currentInstanceTiming?: ComputeVmInstanceTimingRow,
  cloudHomeStatus?: ComputeVmCloudHomeStatus,
): Promise<ComputeVm> {
  const {
    ssh_public_key: _sshPublicKey,
    dns_record_id: _dnsRecordId,
    idempotency_key: _key,
    metadata,
    ...result
  } = vm;
  const publicMetadata = publicComputeVmMetadata(metadata);
  const providerObservation = vm.metadata?.provider_observation ?? {};
  const providerState = [
    "missing",
    "starting",
    "running",
    "stopped",
    "error",
    "unknown",
  ].includes(providerObservation.state)
    ? providerObservation.state
    : undefined;
  return {
    ...result,
    funding_status: publicVmFundingStatus(vm),
    operating_system: vm.operating_system ?? "linux",
    operating_system_version: vm.operating_system_version ?? "ubuntu-24.04",
    os_license_hourly_price: vm.os_license_hourly_price ?? "0.000000",
    private_ip: vm.metadata?.runtime?.private_ip ?? null,
    internal_hostname: vm.metadata?.runtime?.internal_hostname ?? null,
    egress_summary: await egressSummary(vm),
    ssh_alias: managedVmSshAlias(vm),
    provider_state: providerState,
    provider_observed_at: providerObservation.observed_at ?? null,
    provider_checked_at: providerObservation.checked_at ?? null,
    provider_observation_error: providerObservation.error ?? null,
    current_instance_timing: currentInstanceTiming
      ? {
          generation: currentInstanceTiming.generation,
          created_at: currentInstanceTiming.created_at,
          running_at: currentInstanceTiming.running_at ?? null,
          ready_at: currentInstanceTiming.ready_at ?? null,
        }
      : null,
    metadata: publicMetadata,
    ...(cloudHomeStatus ? { cloud_home_status: cloudHomeStatus } : {}),
  };
}

const computeLogger = getLogger("server:conat:api:compute");

/** Cloud /home summaries of the cloud /home VMs among these; a VM listing
 * never fails because of them. */
async function cloudHomeStatusesOf(
  vms: ComputeVmRow[],
): Promise<Map<string, ComputeVmCloudHomeStatus>> {
  const ids = vms.filter((vm) => cloudHomeEnabled(vm)).map(({ id }) => id);
  if (!ids.length) return new Map();
  try {
    return await cloudHomeStatuses(ids);
  } catch (err) {
    computeLogger.warn("cloud /home status unavailable", { err: `${err}` });
    return new Map();
  }
}

async function publicVms(vms: ComputeVmRow[]): Promise<ComputeVm[]> {
  const [timings, cloudHome] = await Promise.all([
    listCurrentComputeInstanceTimings(vms.map(({ id }) => id)),
    cloudHomeStatusesOf(vms),
  ]);
  const timingsByVmId = new Map(
    timings.map((timing) => [timing.vm_id, timing]),
  );
  return await Promise.all(
    vms.map((vm) =>
      publicVmWithTiming(vm, timingsByVmId.get(vm.id), cloudHome.get(vm.id)),
    ),
  );
}

async function publicVm(vm: ComputeVmRow): Promise<ComputeVm> {
  return (await publicVms([vm]))[0]!;
}

function publicVolume(volume: ComputeVolumeRow): ComputeVolume {
  const { idempotency_key: _key, ...result } = volume;
  const status = publicVolumeFundingStatus(volume);
  return {
    ...result,
    metadata: publicComputeVmMetadata(volume.metadata),
    funding_source: status?.source,
    funding_status: status,
  };
}

async function resolveOwned(
  accountId: string,
  idOrName: string,
  includeDeleted = false,
) {
  const vm = await resolveOwnedComputeVm({
    owner_account_id: accountId,
    id_or_name: `${idOrName ?? ""}`.trim(),
    include_deleted: includeDeleted,
  });
  if (!vm) throw new Error(`compute VM '${idOrName}' not found`);
  return vm;
}

async function resolveOwnedVolume(
  accountId: string,
  idOrName: string,
  includeDeleted = false,
) {
  const volume = await resolveOwnedComputeVolume({
    owner_account_id: accountId,
    id_or_name: `${idOrName ?? ""}`.trim(),
    include_deleted: includeDeleted,
  });
  if (!volume) throw new Error(`compute volume '${idOrName}' not found`);
  return volume;
}

function normalizeVolumeName(value: string) {
  const name = `${value ?? ""}`.trim();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
    throw new Error(
      "volume name must start with a letter and contain at most 32 lowercase letters, digits, or hyphens",
    );
  }
  return name;
}

function normalizeFundingMode(value: unknown): DedicatedHostFundingMode {
  if (
    value === "site-funded" ||
    value === "account-prepaid" ||
    value === "account-postpaid"
  ) {
    return value;
  }
  throw new Error(
    "funding_mode must be site-funded, account-prepaid, or account-postpaid",
  );
}

async function requireComputeFunding(opts: {
  account_id: string;
  action: "create" | "start" | "resize";
  funding_mode: unknown;
  provider?: ManagedComputeProviderId;
}) {
  const candidates: readonly DedicatedHostFundingMode[] =
    opts.funding_mode == null
      ? ["account-prepaid", "account-postpaid"]
      : [normalizeFundingMode(opts.funding_mode)];
  let lastError: unknown;
  for (const fundingMode of candidates) {
    try {
      if (fundingMode === "site-funded" && !(await isAdmin(opts.account_id))) {
        throw Object.assign(
          new Error("site-funded managed compute requires a site admin"),
          { code: "site_funded_requires_admin" },
        );
      }
      await assertDedicatedHostAdmissionForAccount({
        account_id: opts.account_id,
        action: opts.action,
        machine_cloud: opts.provider ?? "gcp",
        funding_mode_override: fundingMode,
      });
      return fundingMode;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

function machineEntries(
  catalog: Awaited<ReturnType<typeof getHostCatalog>>,
  zone: string,
) {
  const payload = catalog.entries.find(
    ({ kind, scope }) => kind === "machine_types" && scope === `zone/${zone}`,
  )?.payload;
  return Array.isArray(payload) ? (payload as HostCatalogMachineType[]) : [];
}

type ComputeMachineRequest = {
  account_id: string;
  region: string;
  zone?: string;
  machine_type: string;
  provider_platform?: string;
};

type ComputeMachine = {
  machine_type: string;
  architecture: "x86_64" | "arm64";
  cpu: number;
  ram_gb: number;
  gpu_type: string | null;
  gpu_count: number;
  minimum_boot_disk_gb: number;
  provider_spec: Record<string, any>;
};

/** How each provider's catalog describes and validates machines. A new
 * managed compute provider must add an entry here (enforced by the type). */
const COMPUTE_MACHINE_CATALOGS: Record<
  ManagedComputeProviderId,
  {
    /** The provider catalog, or undefined if this provider is not set up. */
    loadCatalog(
      accountId: string,
      config: Awaited<ReturnType<typeof getComputeVmConfig>>,
    ): Promise<HostCatalog | undefined>;
    /** Default region, zone and machine for a new VM. */
    defaults(catalog: HostCatalog): {
      region: string;
      zone: string;
      machine_type: string;
    };
    resolveMachine(opts: ComputeMachineRequest): Promise<ComputeMachine>;
    /** Machine types offered for managed compute VMs. */
    supportsMachineType(machineType: string): boolean;
    /** Smallest existing boot disk a machine change may keep. */
    minimumBootDiskGbForMachineChange(machine: ComputeMachine): number;
    /** The provider's quota allowances of this site, read now (admins). */
    listQuotas?(): Promise<ComputeProviderQuota[]>;
    /** Why the provider can't run this machine in this region now (e.g. a
     * Nebius quota of ours with no room), checked before a create, start or
     * machine change; undefined when it can, or isn't known. */
    quotaRefusal?(opts: {
      region: string;
      machine: Pick<ComputeMachine, "cpu" | "ram_gb" | "gpu_count"> & {
        provider_spec?: Record<string, any> | null;
      };
      /** the size of the boot disk this start creates, if it creates one */
      new_boot_disk_gb?: number;
      exclude_vm_id?: string;
    }): Promise<string | undefined>;
    /** The lock serializing admissions to quotaRefusal's quota pool in a
     * region, held from the check to the commit of a start or create, so
     * two can't both take its last slot. */
    quotaLockKey?(region: string): string;
  }
> = {
  gcp: {
    loadCatalog: async (accountId, config) => {
      if (!config.gcp_service_account_json || !config.gcp_project_id) {
        return undefined;
      }
      const configuredRegions = await getProviderComputeRegions();
      return restrictHostCatalogToRegions(
        await getHostCatalog({
          account_id: accountId,
          provider: "gcp",
        }),
        configuredRegions,
      );
    },
    defaults: (catalog) => {
      const zone = defaultComputeZone(catalog);
      return {
        region: regionFromComputeZone(zone),
        zone,
        machine_type: "e2-standard-2",
      };
    },
    resolveMachine: async (opts) => {
      if (!opts.zone)
        throw new Error("zone is required for GCP managed compute");
      const catalog = await getHostCatalog({
        account_id: opts.account_id,
        provider: "gcp",
      });
      const machine = machineEntries(catalog, opts.zone).find(
        ({ name, deprecated }) => name === opts.machine_type && !deprecated,
      );
      if (!machine?.name || !machine.guestCpus || !machine.memoryMb) {
        throw new Error(
          `machine '${opts.machine_type}' is not available in ${opts.zone}`,
        );
      }
      const gpu = gcpMachineGpu(machine.name);
      return {
        machine_type: machine.name,
        architecture: gcpMachineArchitecture(machine.name),
        cpu: machine.guestCpus,
        ram_gb: machine.memoryMb / 1024,
        gpu_type: gpu?.type ?? null,
        gpu_count: gpu?.count ?? 0,
        minimum_boot_disk_gb: gcpMinimumBootDiskGb(machine.name),
        provider_spec: {},
      };
    },
    supportsMachineType: (machineType) =>
      isSupportedCatalogGcpMachineType(machineType),
    minimumBootDiskGbForMachineChange: (machine) =>
      gcpMinimumBootDiskGb(machine.machine_type),
  },
  nebius: {
    loadCatalog: async (accountId) => {
      let catalog: HostCatalog;
      try {
        catalog = await getHostCatalog({
          account_id: accountId,
          provider: "nebius",
        });
      } catch {
        // Nebius is omitted until its provider credentials/catalog are configured.
        return undefined;
      }
      // machines a quota of ours leaves no room for are not offered
      return await applyNebiusQuotas(catalog);
    },
    defaults: (catalog) => ({
      ...defaultNebiusCatalogSelection(catalog),
      zone: "",
    }),
    resolveMachine: async (opts) => {
      const machine = selectNebiusComputeMachine(
        await loadNebiusInstanceTypes(),
        {
          region: opts.region,
          machineType: opts.machine_type,
          platform: opts.provider_platform,
        },
      );
      if (!machine?.vcpus || !machine.memory_gib) {
        throw new Error(
          `machine '${opts.machine_type}' is not available in ${opts.region}`,
        );
      }
      const gpuCount = machine.gpus ?? 0;
      return {
        machine_type: machine.name,
        architecture: "x86_64" as const,
        cpu: machine.vcpus,
        ram_gb: machine.memory_gib,
        gpu_type: machine.gpus ? (machine.gpu_label ?? machine.platform) : null,
        gpu_count: gpuCount,
        minimum_boot_disk_gb: await getNebiusMinimumBootDiskGb({
          region: opts.region,
          platform: machine.platform,
          arch: "x86_64",
          wantsGpu: gpuCount > 0,
        }),
        provider_spec: {
          platform: machine.platform,
          platform_label: machine.platform_label,
          allowed_for_preemptibles: machine.allowed_for_preemptibles !== false,
        },
      };
    },
    supportsMachineType: () => true,
    minimumBootDiskGbForMachineChange: () => 10,
    listQuotas: async () =>
      (await getNebiusQuotaAllowances({ fresh: true })).map((allowance) => ({
        provider: "nebius" as const,
        region: allowance.region,
        name: allowance.name,
        limit: allowance.limit,
        usage: allowance.usage,
        ...(allowance.limit == null
          ? {}
          : { available: Math.max(0, allowance.limit - allowance.usage) }),
        state: allowance.state,
        unit: allowance.unit,
        description: allowance.description,
      })),
    quotaLockKey: nebiusQuotaLockKey,
    quotaRefusal: async ({
      region,
      machine,
      new_boot_disk_gb,
      exclude_vm_id,
    }) =>
      await nebiusQuotaRefusal({
        region,
        machine: {
          platform: machine.provider_spec?.platform,
          vcpus: machine.cpu,
          memory_gib: machine.ram_gb,
          gpus: machine.gpu_count,
          boot_disk_gb: new_boot_disk_gb,
        },
        exclude_vm_id,
      }),
  },
  hyperstack: {
    // Empty (undefined) unless the API key is set and Hyperstack VMs are
    // enabled: that gates new VMs, while existing ones stay manageable.
    loadCatalog: async () => {
      const machines = await loadHyperstackMachines();
      if (!machines?.length) return undefined;
      const surcharge = getDedicatedHostSurchargeFraction(
        "hyperstack",
        await getServerSettings(),
      );
      const prices = await loadHyperstackPriceIndex();
      return hyperstackHostCatalog(
        machines,
        surcharge,
        prices ? hyperstackVolumeUsdPerHour(1, prices) : undefined,
      );
    },
    defaults: (catalog) => {
      const machines = hyperstackCatalogMachines(catalog);
      const choice =
        machines.find((m) => m.in_stock && m.gpu_count === 0) ??
        machines.find((m) => m.in_stock) ??
        machines[0];
      return {
        region: choice?.region ?? "",
        zone: "",
        machine_type: choice?.name ?? "",
      };
    },
    resolveMachine: async (opts) => {
      const machine = (await loadHyperstackMachines())?.find(
        (m) => m.name === opts.machine_type && m.region === opts.region,
      );
      if (!machine) {
        throw new Error(
          `machine '${opts.machine_type}' is not available in ${opts.region}`,
        );
      }
      return {
        machine_type: machine.name,
        architecture: "x86_64" as const,
        cpu: machine.cpu,
        ram_gb: machine.ram_gb,
        gpu_type: machine.gpu_type,
        gpu_count: machine.gpu_count,
        // the flavor's root disk (bootDiskFixedByMachine)
        minimum_boot_disk_gb: machine.disk_gb,
        provider_spec: { ephemeral_gb: machine.ephemeral_gb },
      };
    },
    supportsMachineType: () => true,
    minimumBootDiskGbForMachineChange: (machine) =>
      machine.minimum_boot_disk_gb,
  },
  runpod: {
    // Empty (undefined) unless the API key is set and RunPod VMs are
    // enabled: that gates new VMs, while existing ones stay manageable.
    loadCatalog: async () => {
      const machines = await loadRunpodMachines();
      if (!machines?.length) return undefined;
      const surcharge = getDedicatedHostSurchargeFraction(
        "runpod",
        await getServerSettings(),
      );
      return runpodHostCatalog(
        machines,
        surcharge,
        await loadRunpodVolumeUsdPerGbHour().catch(() => undefined),
      );
    },
    defaults: (catalog) => {
      const machines = runpodCatalogMachines(catalog);
      // the cheapest GPU in stock: RunPod is mostly for GPUs
      const choice =
        machines
          .filter((m) => m.in_stock && m.gpu_count === 1)
          .sort((a, b) => a.usd_per_hour - b.usd_per_hour)[0] ??
        machines.find((m) => m.in_stock) ??
        machines[0];
      return {
        region: choice?.region ?? "",
        zone: "",
        machine_type: choice?.name ?? "",
      };
    },
    resolveMachine: async (opts) => {
      const machine = (await loadRunpodMachines())?.find(
        (m) => m.name === opts.machine_type && m.region === opts.region,
      );
      if (!machine) {
        throw new Error(
          `machine '${opts.machine_type}' is not available in ${opts.region}`,
        );
      }
      return {
        machine_type: machine.name,
        architecture: "x86_64" as const,
        cpu: machine.cpu,
        ram_gb: machine.ram_gb,
        gpu_type: machine.gpu_type,
        gpu_count: machine.gpu_count,
        // the container disk (bootDiskFixedByMachine)
        minimum_boot_disk_gb: machine.disk_gb,
        provider_spec: { runpod: machine.runpod },
      };
    },
    supportsMachineType: () => true,
    minimumBootDiskGbForMachineChange: (machine) =>
      machine.minimum_boot_disk_gb,
  },
};

/** Refuses a new VM, machine change, move, volume or start on a provider
 * whose switch is off (its credentials don't matter). Stopping and deleting
 * existing VMs don't come here. */
export async function assertComputeVmProviderEnabled(
  provider: ManagedComputeProviderId,
  settings?: Record<string, unknown>,
): Promise<void> {
  if (
    isComputeVmProviderEnabled(
      provider,
      settings ?? (await getServerSettings()),
    )
  )
    return;
  throw new Error(
    `${getManagedComputeProviderCapabilities(provider).label} VMs are turned off on this site`,
  );
}

async function getComputeMachine(
  opts: ComputeMachineRequest & { provider: ManagedComputeProviderId },
): Promise<ComputeMachine> {
  // (every new VM, machine change and move resolves its machine here)
  await assertComputeVmProviderEnabled(opts.provider);
  return await COMPUTE_MACHINE_CATALOGS[opts.provider].resolveMachine(opts);
}

/** Refuses a machine the provider can't run in this region now (a quota of
 * ours with no room), before anything is created or started. */
async function assertComputeMachineQuota(opts: {
  provider: ManagedComputeProviderId;
  region: string;
  machine: Pick<ComputeMachine, "cpu" | "ram_gb" | "gpu_count"> & {
    provider_spec?: Record<string, any> | null;
  };
  new_boot_disk_gb?: number;
  exclude_vm_id?: string;
}): Promise<void> {
  const refusal = await COMPUTE_MACHINE_CATALOGS[opts.provider].quotaRefusal?.({
    region: opts.region,
    machine: opts.machine,
    new_boot_disk_gb: opts.new_boot_disk_gb,
    exclude_vm_id: opts.exclude_vm_id,
  });
  if (refusal) throw Object.assign(new Error(refusal), { code: 409 });
}

/** The quota check again, at the commit of a create, serialized with the
 * starts and other creates in the same quota pool. */
function createQuotaAdmission(
  opts: Parameters<typeof assertComputeMachineQuota>[0],
): { lock_key: string; check: () => Promise<void> } | undefined {
  const lockKey = COMPUTE_MACHINE_CATALOGS[opts.provider].quotaLockKey?.(
    opts.region,
  );
  if (!lockKey) return undefined;
  return {
    lock_key: lockKey,
    check: async () => await assertComputeMachineQuota(opts),
  };
}

/** The quota check again, at the commit of a start, serialized with the
 * other starts and creates in the same quota pool (undefined: the provider
 * has no such pool). */
function startQuotaAdmission(
  vm: Pick<ComputeVmRow, "provider" | "region">,
): ComputeQuotaAdmission | undefined {
  const lockKey = COMPUTE_MACHINE_CATALOGS[vm.provider].quotaLockKey?.(
    vm.region,
  );
  if (!lockKey) return undefined;
  return {
    lock_key: lockKey,
    check: async (locked) =>
      await assertComputeMachineQuota({
        provider: locked.provider,
        region: locked.region,
        machine: locked,
        ...(effectiveVmCapabilities(locked).stoppedVmKeepsBootDisk
          ? {}
          : { new_boot_disk_gb: locked.boot_disk_gb }),
        exclude_vm_id: locked.id,
      }),
  };
}

function volumeAuthorization(opts: {
  provider: ManagedComputeProviderId;
  size_gb: number;
  max_volume_gb: number;
}) {
  const sizeGb = Number(opts.size_gb);
  if (
    !Number.isInteger(sizeGb) ||
    sizeGb < MIN_VOLUME_GB ||
    sizeGb > opts.max_volume_gb
  ) {
    throw new Error(
      `size_gb must be an integer from ${MIN_VOLUME_GB} to ${opts.max_volume_gb}`,
    );
  }
  if (!validComputeVolumeSizeIncrement(opts.provider, sizeGb)) {
    const { label, volumeSizeIncrementGb } =
      getManagedComputeProviderCapabilities(opts.provider);
    throw new Error(
      `size_gb must be a multiple of ${volumeSizeIncrementGb} for ${label} volumes`,
    );
  }
  return sizeGb;
}

function defaultComputeVolumeDiskType(provider: ManagedComputeProviderId) {
  return getManagedComputeProviderCapabilities(provider).defaultVolumeDiskType;
}

function defaultNebiusCatalogSelection(catalog: HostCatalog): {
  region: string;
  machine_type: string;
} {
  const machines = catalog.entries.find(
    ({ kind, scope }) => kind === "instance_types" && scope === "global",
  )?.payload as
    | Array<{ name?: string; regions?: string[]; deprecated?: unknown }>
    | undefined;
  const machine = machines?.find(({ name, deprecated }) => name && !deprecated);
  const regions = catalog.entries.find(
    ({ kind, scope }) => kind === "regions" && scope === "global",
  )?.payload as Array<{ name?: string }> | undefined;
  return {
    region:
      machine?.regions?.find(Boolean) ??
      regions?.find(({ name }) => name)?.name ??
      "",
    machine_type: machine?.name ?? "",
  };
}

const catalogLogger = getLogger("server:conat:api:compute:catalog");

/** Cloud /home is set up on this site: R2 settings and the sb-cloud binary. */
async function cloudHomeAvailable(): Promise<boolean> {
  try {
    if (!(await getCloudHomeConfig())) return false;
    await access(sbCloudBinaryPath());
    return true;
  } catch {
    return false;
  }
}

/** The R2 regions whose cloud /home bucket this bay has verified. */
async function cloudHomeUsableRegions(): Promise<R2Region[]> {
  try {
    const config = await getCloudHomeConfig();
    return config
      ? await usableVmHomeRegions({
          prefix: config.bucketPrefix,
          accountId: config.r2.account_id,
        })
      : [];
  } catch (err) {
    catalogLogger.warn("cloud /home regions unavailable", { err: `${err}` });
    return [];
  }
}

/** The R2 region of a new cloud /home VM's storage: the one asked for, else
 * the one nearest the VM; either way, one whose bucket is verified. */
async function resolveNewCloudHomeRegion(
  requested: string | undefined,
  vmRegion: string,
): Promise<R2Region> {
  const asked = `${requested ?? ""}`.trim();
  const region = asked
    ? parseR2Region(asked)
    : mapCloudRegionToR2Region(vmRegion);
  if (!region) {
    throw new Error(`unknown cloud /home region '${asked}'`);
  }
  const usable = await cloudHomeUsableRegions();
  if (!usable.includes(region)) {
    throw new Error(
      `cloud /home storage in ${R2_REGION_LABELS[region]} isn't available on this site right now` +
        (usable.length
          ? ` (available: ${usable.map((r) => R2_REGION_LABELS[r]).join(", ")})`
          : ""),
    );
  }
  return region;
}

export async function getCatalog(opts: {
  account_id?: string;
}): Promise<ComputeCatalog> {
  const accountId = requireAccount(opts.account_id);
  const config = await getComputeVmConfig();
  const providerCatalogs: ComputeCatalog["provider_catalogs"] = {};
  const providerErrors: NonNullable<ComputeCatalog["provider_errors"]> = {};
  // One provider failing (a rejected API key, an outage) must not take the
  // others down with it: its machines are left out and the error reported.
  // (a provider whose switch is off isn't loaded, so it isn't offered)
  const settings = await getServerSettings();
  const loaded = await Promise.allSettled(
    MANAGED_COMPUTE_PROVIDER_IDS.map((provider) =>
      isComputeVmProviderEnabled(provider, settings)
        ? COMPUTE_MACHINE_CATALOGS[provider].loadCatalog(accountId, config)
        : undefined,
    ),
  );
  MANAGED_COMPUTE_PROVIDER_IDS.forEach((provider, i) => {
    const result = loaded[i];
    if (result.status === "fulfilled") {
      if (result.value != null) providerCatalogs[provider] = result.value;
    } else {
      const message = `${result.reason?.message ?? result.reason}`;
      providerErrors[provider] = message;
      catalogLogger.warn("a managed compute provider's catalog failed", {
        provider,
        error: message,
      });
    }
  });
  const providers = MANAGED_COMPUTE_PROVIDER_IDS.filter(
    (provider) => providerCatalogs[provider] != null,
  );
  if (!providers.length) {
    const failed = Object.entries(providerErrors);
    if (failed.length) {
      throw Object.assign(
        new Error(
          `no managed compute provider is available: ${failed.map(([provider, error]) => `${provider}: ${error}`).join("; ")}`,
        ),
        { code: 503 },
      );
    }
    throw Object.assign(
      new Error("managed compute providers are not configured"),
      { code: 503 },
    );
  }
  const defaultProvider = providers[0];
  const fundingModes = await Promise.all(
    (["site-funded", "account-prepaid", "account-postpaid"] as const).map(
      async (value) => {
        if (value === "site-funded" && !(await isAdmin(accountId))) {
          return {
            value,
            label: "Site-funded",
            allowed: false,
            reason: "Site-funded VMs are available only to site admins.",
          };
        }
        try {
          await assertDedicatedHostAdmissionForAccount({
            account_id: accountId,
            action: "create",
            machine_cloud: defaultProvider,
            funding_mode_override: value,
          });
          return {
            value,
            label:
              value === "site-funded"
                ? "Site-funded"
                : value === "account-prepaid"
                  ? "Prepaid from this account"
                  : "Postpaid to this account",
            allowed: true,
          };
        } catch (err) {
          return {
            value,
            label:
              value === "site-funded"
                ? "Site-funded"
                : value === "account-prepaid"
                  ? "Prepaid from this account"
                  : "Postpaid to this account",
            allowed: false,
            reason: `${(err as Error)?.message ?? err}`,
          };
        }
      },
    ),
  );
  const allowedFunding = fundingModes.find(({ allowed }) => allowed);
  const defaults = COMPUTE_MACHINE_CATALOGS[defaultProvider].defaults(
    providerCatalogs[defaultProvider]!,
  );
  const windowsProviders = providers.filter(
    (provider) =>
      getManagedComputeProviderCapabilities(provider).windowsSupported,
  );
  let sponsoredHomeVolumes = false;
  try {
    await requireSponsoredVmAdmission();
    sponsoredHomeVolumes = true;
  } catch {
    /* Existing personal compute remains available during funding rollout. */
  }
  const cloudHomeProviders = (await cloudHomeAvailable())
    ? CLOUD_HOME_PROVIDERS.filter((p) => providers.includes(p))
    : [];
  const cloudHomeRegions = cloudHomeProviders.length
    ? await cloudHomeUsableRegions()
    : [];
  return {
    sponsored_home_volumes: sponsoredHomeVolumes,
    providers,
    ...(cloudHomeProviders.length
      ? {
          cloud_home_providers: cloudHomeProviders,
          cloud_home_regions: cloudHomeRegions,
        }
      : {}),
    provider_catalogs: providerCatalogs,
    ...(Object.keys(providerErrors).length
      ? { provider_errors: providerErrors }
      : {}),
    funding_modes: fundingModes,
    default_funding_mode: allowedFunding?.value ?? "account-prepaid",
    operating_systems: [
      {
        value: "linux",
        label: "Linux (Ubuntu 24.04)",
        providers,
        architectures: ["x86_64", "arm64"],
        versions: ["ubuntu-24.04"],
        minimum_boot_disk_gb: 20,
        license_per_vcpu_hourly_usd: "0.000000",
      },
      ...(windowsProviders.length
        ? [
            {
              value: "windows" as const,
              label: "Windows Server 2022",
              providers: windowsProviders,
              architectures: ["x86_64" as const],
              versions: ["windows-server-2022"],
              minimum_boot_disk_gb: 50,
              license_per_vcpu_hourly_usd:
                GCP_WINDOWS_SERVER_LICENSE_USD_PER_VCPU_HOUR.toFixed(6),
            },
          ]
        : []),
    ],
    defaults: {
      provider: defaultProvider,
      operating_system: "linux",
      architecture: "x86_64",
      region: defaults.region,
      zone: defaults.zone,
      machine_type: defaults.machine_type,
      ttl_minutes: null,
      boot_disk_gb:
        getManagedComputeProviderCapabilities(defaultProvider)
          .defaultBootDiskGb,
    },
    limits: {
      max_active_per_account: config.max_active_per_account,
      max_ttl_minutes: config.max_ttl_minutes,
      max_boot_disk_gb: config.max_boot_disk_gb,
      max_volume_gb: config.max_volume_gb,
    },
  };
}

// A stopped VM's own rate: its boot disk, or nothing when its stop deletes
// the boot disk with the instance (its provider's stops do, or it is a
// cloud /home VM; see effectiveVmCapabilities). A /home volume is billed
// separately, as a volume, so it is never counted here.
async function estimateStoppedVmRate(
  input: Parameters<typeof estimateDedicatedHostRate>[0],
  keepsBootDisk: boolean,
) {
  if (!keepsBootDisk) return zeroDedicatedHostRate(input);
  return await estimateDedicatedHostRate(input);
}

export async function createVm(
  opts: CreateComputeVmRequest & { agent_auth?: ComputeAgentAuth },
) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const { accountId, actorKind } = resolveComputeActor(opts, opts.project_id);
  const placed = await routeVmToHomeVolume(opts);
  if (placed !== undefined) return placed;
  const fundingSource = normalizeVmFundingSource(opts.funding_source);
  if (fundingSource) {
    await requireSponsoredVmAdmission();
    if (opts.funding_mode === "site-funded")
      throw new Error("Course-funded VMs require an account funding lane");
    if (opts.allow_on_demand_fallback)
      throw new Error(
        "Course funding does not allow unreserved Standard price fallback",
      );
  }
  const stopSchedule = createStopSchedule(
    opts.stop_after_minutes,
    actorKind === "agent",
  );
  const config = await getComputeVmConfig();
  requireComputeVmCreateAllowed(config, accountId);
  if (opts.project_id) {
    await requireProjectMembership(accountId, opts.project_id);
  } else if (opts.agent_auth) {
    throw Object.assign(
      new Error("agent-created VMs require a project context"),
      { code: 403 },
    );
  }
  const provider = opts.provider;
  if (!isManagedComputeProviderId(provider)) {
    throw new Error(
      `provider must be ${MANAGED_COMPUTE_PROVIDER_IDS.join(" or ")}`,
    );
  }
  // (before any funding check, volume or row)
  await assertComputeVmProviderEnabled(provider);
  const capabilities = getManagedComputeProviderCapabilities(provider);
  const operatingSystem = opts.operating_system ?? "linux";
  if (operatingSystem !== "linux" && operatingSystem !== "windows") {
    throw new Error("operating_system must be linux or windows");
  }
  if (operatingSystem === "windows" && !capabilities.windowsSupported) {
    throw new Error(
      "Windows managed compute is currently available only on GCP",
    );
  }
  const fundingMode = fundingSource
    ? normalizeFundingMode(opts.funding_mode ?? "account-prepaid")
    : await requireComputeFunding({
        account_id: accountId,
        action: "create",
        funding_mode: opts.funding_mode,
        provider,
      });

  const name = normalizeName(opts.name);
  if (capabilities.supportsZones && !opts.zone) {
    throw new Error(
      `zone is required for ${capabilities.label} managed compute`,
    );
  }
  const zone = capabilities.supportsZones
    ? normalizeZone(opts.zone!)
    : opts.zone?.trim() || undefined;
  const region = capabilities.supportsZones
    ? regionFromComputeZone(zone!)
    : `${opts.region ?? ""}`.trim();
  if (!region) throw new Error("region is required");
  if (capabilities.supportsZones) {
    if (opts.region && opts.region !== region) {
      throw new Error(`zone '${zone}' is not in region '${opts.region}'`);
    }
    const configuredRegions = await getProviderComputeRegions();
    requireComputeZoneInRegions(zone!, configuredRegions);
    await requireProviderComputeSubnetwork(zone!);
  }
  let homeVolume = opts.home_volume
    ? await resolveOwnedVolume(accountId, opts.home_volume)
    : undefined;
  if (homeVolume) await requireCourseVolumeService(homeVolume);
  if (
    homeVolume &&
    hasCourseVolumeFunding(homeVolume) &&
    opts.expected_home_volume_funding_version !==
      homeVolume.metadata.billing.course_funding.funding_epoch
  )
    throw new Error(
      "Home volume funding version changed; review its independent storage policy",
    );
  if (opts.cloud_home_region != null && opts.cloud_home !== true) {
    throw new Error("cloud_home_region is only for cloud /home VMs");
  }
  let cloudHomeRegion: R2Region | undefined;
  if (opts.cloud_home === true) {
    if (homeVolume || opts.temporary_home) {
      throw new Error(
        "a VM's /home is either a volume, temporary or in the cloud, not several",
      );
    }
    if (operatingSystem === "windows") {
      throw new Error("cloud /home is for Linux VMs");
    }
    if (
      !CLOUD_HOME_PROVIDERS.includes(provider) ||
      !(await cloudHomeAvailable())
    ) {
      throw new Error(
        `cloud /home isn't available for ${capabilities.label} VMs on this site`,
      );
    }
    // retention ready (or an admin's override): see cloud-home/health.ts
    await assertNewCloudHomeVmAllowed();
    cloudHomeRegion = await resolveNewCloudHomeRegion(
      opts.cloud_home_region,
      region,
    );
    // Account deletion shreds an account's volumes on its home bay only (no
    // inter-bay fan-out yet), so cloud /home volumes are created only there.
    if ((await getAccountHomeBayId(accountId)) !== getConfiguredBayId()) {
      throw new Error(
        "cloud /home VMs can only be created on your account's home bay for now",
      );
    }
  }
  if (
    !homeVolume &&
    operatingSystem !== "windows" &&
    (capabilities.homeVolume === "required" ||
      (capabilities.homeVolume === "recommended" &&
        opts.temporary_home !== true &&
        opts.cloud_home !== true))
  ) {
    throw new Error(
      capabilities.homeVolume === "required"
        ? `${capabilities.label} VMs need a /home volume: stopping deletes the instance and its boot disk, so /home is what persists`
        : `${capabilities.label} VMs need a /home volume, unless created with a temporary /home: stopping deletes the instance and its boot disk, so without a volume /home is erased at every stop`,
    );
  }
  if (homeVolume && opts.temporary_home) {
    throw new Error("a VM's /home is either a volume or temporary, not both");
  }
  if (homeVolume && homeVolume.provider !== provider) {
    throw new Error("home volume and VM must use the same provider");
  }
  if (operatingSystem === "windows" && homeVolume) {
    throw new Error(
      "Windows VMs currently use only their persistent boot disk; home volumes are not supported",
    );
  }
  if (
    homeVolume &&
    (homeVolume.region !== region ||
      (homeVolume.zone ?? null) !== (zone ?? null))
  ) {
    throw new Error(
      `compute volume '${homeVolume.name}' is in a different provider location`,
    );
  }
  const machine = await getComputeMachine({
    account_id: accountId,
    provider,
    region,
    zone,
    machine_type: opts.machine_type,
    provider_platform:
      `${opts.provider_spec?.platform ?? ""}`.trim() || undefined,
  });
  if (opts.architecture && opts.architecture !== machine.architecture) {
    throw new Error(
      `machine '${machine.machine_type}' has architecture ${machine.architecture}, not ${opts.architecture}`,
    );
  }
  if (operatingSystem === "windows" && machine.architecture !== "x86_64") {
    throw new Error("Windows managed compute requires an x86-64 machine");
  }
  const requestedGpuType = `${opts.gpu_type ?? ""}`.trim();
  const normalizedRequestedGpuType =
    requestedGpuType && requestedGpuType !== "none"
      ? requestedGpuType
      : undefined;
  const machineGpuType = `${machine.gpu_type ?? ""}`.trim() || undefined;
  if (operatingSystem === "windows" && machineGpuType) {
    throw new Error("Windows managed compute does not yet support GPUs");
  }
  if (
    normalizedRequestedGpuType != null &&
    normalizedRequestedGpuType !== machineGpuType
  ) {
    throw new Error(
      `machine '${machine.machine_type}' provides GPU '${machine.gpu_type ?? "none"}', not '${normalizedRequestedGpuType}'`,
    );
  }
  if (
    opts.gpu_count != null &&
    Number(opts.gpu_count) !== Number(machine.gpu_count)
  ) {
    throw new Error(
      `machine '${machine.machine_type}' provides ${machine.gpu_count} GPUs, not ${opts.gpu_count}`,
    );
  }
  if (
    !COMPUTE_MACHINE_CATALOGS[provider].supportsMachineType(
      machine.machine_type,
    ) ||
    (machine.ram_gb < 8 && machine.machine_type !== "t2a-standard-1")
  ) {
    throw new Error(
      `machine_type '${machine.machine_type}' is not supported for managed compute VMs`,
    );
  }
  const pricingModel = opts.pricing_model;
  if (pricingModel !== "spot" && pricingModel !== "on_demand") {
    throw new Error("pricing_model must be spot or on_demand");
  }
  if (pricingModel === "spot" && opts.cloud_home === true) {
    assertCloudHomeSpotAllowed(provider);
  }
  const spotSupported = computeMachineSupportsSpot(provider, machine);
  if (pricingModel === "spot" && !spotSupported) {
    throw new Error(
      !capabilities.supportsSpot
        ? NEBIUS_SPOT_UNAVAILABLE_MESSAGE
        : `${capabilities.label} machine '${machine.machine_type}' does not support Spot capacity`,
    );
  }
  const ttlMinutes =
    opts.ttl_minutes == null ? undefined : Number(opts.ttl_minutes);
  if (actorKind === "agent" && ttlMinutes == null) {
    throw Object.assign(
      new Error("agent-created VMs require an explicit deletion deadline"),
      { code: 403 },
    );
  }
  if (
    ttlMinutes != null &&
    (!Number.isInteger(ttlMinutes) ||
      ttlMinutes < 5 ||
      ttlMinutes > config.max_ttl_minutes)
  ) {
    throw new Error(
      `ttl_minutes must be an integer from 5 to ${config.max_ttl_minutes}`,
    );
  }
  // a cloud /home VM's boot disk holds /home and is billed only while it
  // runs: generous by default where its size is a choice
  const cloudHomeBootDiskDefault =
    opts.cloud_home === true &&
    !homeVolume &&
    !capabilities.bootDiskFixedByMachine &&
    operatingSystem !== "windows"
      ? Math.min(
          Math.max(
            CLOUD_HOME_DEFAULT_BOOT_DISK_GB,
            machine.minimum_boot_disk_gb,
          ),
          config.max_boot_disk_gb,
        )
      : undefined;
  const bootDiskGb = resolveNewVmBootDiskGb({
    requested: opts.boot_disk_gb ?? cloudHomeBootDiskDefault,
    operating_system: operatingSystem,
    machine_type: machine.machine_type,
    minimum_boot_disk_gb: machine.minimum_boot_disk_gb,
    max_boot_disk_gb: config.max_boot_disk_gb,
    boot_disk_fixed_by_machine: capabilities.bootDiskFixedByMachine,
  });
  // a new VM starts at once, with a new boot disk
  await assertComputeMachineQuota({
    provider,
    region,
    machine,
    new_boot_disk_gb: bootDiskGb,
  });
  const rateInput = {
    provider,
    region,
    zone,
    machine_type: machine.machine_type,
    provider_platform: machine.provider_spec?.platform,
    gpu_type: machine.gpu_type ?? undefined,
    gpu_count: machine.gpu_count,
    disk_gb: bootDiskGb,
    disk_type: defaultComputeVolumeDiskType(provider),
    operating_system: operatingSystem,
  } as const;
  const [customerSpotRate, customerOnDemandRate, customerStoppedRate] =
    await Promise.all([
      estimateDedicatedHostRate({
        ...rateInput,
        pricing_model: "spot",
        billing_state: "running",
      }),
      estimateDedicatedHostRate({
        ...rateInput,
        pricing_model: "on_demand",
        billing_state: "running",
      }),
      estimateStoppedVmRate(
        {
          ...rateInput,
          pricing_model: pricingModel,
          billing_state: "stopped",
        },
        effectiveVmCapabilities({
          provider,
          home_volume_id: homeVolume?.id ?? null,
          metadata: { cloud_home: opts.cloud_home === true },
        }).stoppedVmKeepsBootDisk,
      ),
    ]);
  if (
    (spotSupported && !customerSpotRate) ||
    !customerOnDemandRate ||
    !customerStoppedRate
  ) {
    throw new Error(
      `pricing is unavailable for ${machine.machine_type} in ${region}`,
    );
  }
  // The fallback changes the pricing model of a running VM's instance.
  const allowOnDemandFallback =
    pricingModel === "spot" &&
    opts.allow_on_demand_fallback === true &&
    pricingModelChangeSupported(provider, capabilities);
  const authorizedFallbackHours = allowOnDemandFallback ? 24 : 0;
  const id = randomUUID();
  const settings = await getServerSettings();
  assertNebiusSpotFundingAllowed({
    provider,
    pricing_model: pricingModel,
    course_funded: fundingSource != null,
  });
  // Nebius Spot is max-price only (#684): its rate comes from a live quote and
  // the VM's cap, never the daily catalog's spot price.
  let nebiusSpot: NebiusSpotBilling | undefined;
  let customerSpot = customerSpotRate;
  if (capabilities.spotPricing === "max-price" && pricingModel === "spot") {
    const priced = await nebiusSpotRunningRate({
      rate_input: rateInput,
      on_demand_rate: customerOnDemandRate,
      settings,
    });
    customerSpot = priced.rate;
    nebiusSpot = priced.spot;
  }
  // The database keeps both rates on every VM. For an on-demand-only Nebius
  // shape, use the on-demand rate as the inert Spot placeholder; admission
  // above still rejects selecting Spot for that machine.
  const spotRate = rateWithProviderCost(
    provider,
    customerSpot ?? customerOnDemandRate,
    settings,
  );
  const onDemandRate = rateWithProviderCost(
    provider,
    customerOnDemandRate,
    settings,
  );
  const stoppedRate = rateWithProviderCost(
    provider,
    customerStoppedRate,
    settings,
  );
  const { rows: activeRows } = await getPool().query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM compute_vms
      WHERE owner_account_id=$1 AND deleted_at IS NULL`,
    [accountId],
  );
  const selectedRate = pricingModel === "spot" ? spotRate : onDemandRate;
  const osLicenseHourlyPrice =
    selectedRate.pricing_snapshot.components.find(
      ({ key }) => key === "windows_license",
    )?.hourly_cost_usd ?? "0.000000";
  await authorizeComputeMutation({
    actor: opts,
    action: "billable",
    project_id: opts.project_id ?? "",
    request: {
      operation: "create-vm",
      operation_id: opts.idempotency_key,
      allow_create: true,
      provider,
      machine_class: machine.machine_type,
      funding_mode: fundingMode,
      active_vms: Number(activeRows[0]?.count ?? 0) + 1,
      hourly_usd: Number(selectedRate.hourly_cost_usd),
      total_authorized_usd:
        Number(selectedRate.hourly_cost_usd) *
        ((ttlMinutes ?? config.max_ttl_minutes) / 60),
      ttl_minutes: ttlMinutes ?? config.max_ttl_minutes,
    },
    require_fresh_auth: true,
  });
  const projectKey =
    opts.project_id &&
    ((fundingSource ? true : opts.configure_project_ssh) === true ||
      opts.ssh_public_key == null)
      ? await getManagedVmProjectSshPublicKey({
          account_id: accountId,
          project_id: opts.project_id,
        })
      : null;
  const {
    ssh_public_key: sshPublicKey,
    configure_project_ssh: configureProjectSsh,
  } = resolveVmCreateSshAuthorization({
    requested_key: opts.ssh_public_key,
    configure_project_ssh: opts.configure_project_ssh,
    project_key: projectKey,
    course_funded: fundingSource != null,
    has_project_context: !!opts.project_id,
  });
  const providerInstanceId = managedComputeVmProviderName(
    id,
    config.environment,
    capabilities.maxResourceNameLength,
    provider,
  );
  let vm = await insertComputeVm(
    {
      id,
      name,
      owner_account_id: accountId,
      owning_bay_id: getConfiguredBayId(),
      project_id: opts.project_id ?? null,
      provider,
      operating_system: operatingSystem,
      operating_system_version:
        operatingSystem === "windows" ? "windows-server-2022" : "ubuntu-24.04",
      os_license_hourly_price: `${osLicenseHourlyPrice}`,
      region,
      zone,
      architecture: machine.architecture,
      machine_type: machine.machine_type,
      cpu: machine.cpu,
      ram_gb: machine.ram_gb,
      gpu_type: machine.gpu_type,
      gpu_count: machine.gpu_count,
      provider_spec: {
        ...machine.provider_spec,
        operating_system: operatingSystem,
        operating_system_version:
          operatingSystem === "windows"
            ? "windows-server-2022"
            : "ubuntu-24.04",
      },
      funding_mode: fundingMode,
      desired_pricing_model: pricingModel,
      effective_pricing_model: pricingModel,
      boot_disk_gb: bootDiskGb,
      boot_disk_id: `${providerInstanceId}-boot`,
      home_volume_id: homeVolume?.id ?? null,
      state: "requested",
      desired_state: "running",
      instance_generation: 1,
      provider_instance_id: providerInstanceId,
      public_address_id: null,
      public_address_state: "pending",
      public_address_updated_at: null,
      public_ip: null,
      public_hostname: await allocateComputeVmPublicHostname(settings.dns),
      dns_record_id: null,
      dns_state: "pending",
      dns_updated_at: null,
      dns_error: null,
      public_ports: [22, 443],
      ssh_user: "user",
      // A project deploy key belongs exclusively to its revocable access
      // grant. Keeping it in the VM's primary key slot would make revocation
      // ineffective.
      ssh_public_key: configureProjectSsh ? "" : sshPublicKey,
      expires_at:
        ttlMinutes == null ? null : new Date(Date.now() + ttlMinutes * 60_000),
      ...stopSchedule,
      allow_on_demand_fallback: allowOnDemandFallback,
      authorized_fallback_hours: authorizedFallbackHours,
      spot_hourly_price: `${spotRate.hourly_cost_usd}`,
      on_demand_hourly_price: `${onDemandRate.hourly_cost_usd}`,
      authorized_cost: "0.000000",
      accrued_cost: "0.000000",
      billing_state: "pending",
      bootstrap_revision: operatingSystem === "windows" ? 1 : 2,
      observed_bootstrap_revision: null,
      public_port_policy_revision: 2,
      spot_recovery_policy: {
        ...DEFAULT_SPOT_RECOVERY_POLICY,
        standard_fallback_enabled: allowOnDemandFallback,
      },
      spot_recovery_state: { phase: "idle" },
      idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
      error: null,
      metadata: {
        machine: { cpu: machine.cpu, ram_gb: machine.ram_gb },
        provider_instance_name: providerInstanceId,
        expected_home_volume_funding_version:
          opts.expected_home_volume_funding_version,
        // the explicit choice of a /home erased at every stop (checked at
        // every start, so a lost volume never silently becomes one)
        ...(!homeVolume && opts.temporary_home === true
          ? { temporary_home: true }
          : {}),
        // cloud /home: no volume (the VM's own disk is a working copy),
        // restored at start, saved every 15 min and before every stop
        // (with the region of its storage, fixed when the volume is made)
        ...(!homeVolume && opts.cloud_home === true
          ? {
              temporary_home: true,
              cloud_home: true,
              cloud_home_region: cloudHomeRegion,
            }
          : {}),
        ssh_public_keys:
          !configureProjectSsh && sshPublicKey ? [sshPublicKey] : [],
        project_ssh_public_keys:
          configureProjectSsh && projectKey ? [projectKey] : [],
        configure_project_ssh: configureProjectSsh,
        provider_context: config.staging_legacy_provider
          ? "project-host-provider-context"
          : "dedicated-compute-provider-context",
        price_snapshot_kind: "dedicated-host-catalog",
        max_ttl_minutes: config.max_ttl_minutes,
        billing: {
          funding_mode: fundingMode,
          ...(fundingSource
            ? {
                course_funding: {
                  source: fundingSource,
                  funding_epoch: randomUUID(),
                },
              }
            : {}),
          spot_supported: spotSupported,
          running_rates: {
            spot: spotRate,
            on_demand: onDemandRate,
          },
          stopped_rate: stoppedRate,
          ...(nebiusSpot ? { nebius_spot: nebiusSpot } : {}),
        },
      },
    },
    {
      max_active_per_account: config.max_active_per_account,
      max_active_total: config.max_active_total,
    },
    createQuotaAdmission({
      provider,
      region,
      machine,
      new_boot_disk_gb: bootDiskGb,
    }),
  );
  if (fundingSource || hasCourseVmFunding(vm)) {
    const existingSource = vm.metadata?.billing?.course_funding?.source;
    if (
      !fundingSource ||
      existingSource?.pool_id !== fundingSource.pool_id ||
      existingSource?.grant_id !== fundingSource.grant_id ||
      existingSource?.payer_account_id !== fundingSource.payer_account_id
    )
      throw new Error("VM create retry selected a different funding source");
    vm = await reserveCourseVmLaunch(vm);
  }
  if (opts.project_id && configureProjectSsh && projectKey) {
    await grantComputeVmProjectAccess({
      owner_account_id: accountId,
      vm_id: vm.id,
      project_id: opts.project_id,
      ssh_public_key: projectKey,
      created_by_account_id: accountId,
    });
  }
  await appendComputeEvent({
    vm,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "create",
    idempotency_key: opts.idempotency_key,
    new_state: vm.state,
    status: "requested",
    details: {
      machine_type: vm.machine_type,
      pricing_model: vm.desired_pricing_model,
      expires_at: vm.expires_at,
      stop_at: vm.stop_at,
      stop_after_minutes: vm.stop_after_minutes,
      funding_mode: fundingMode,
      home_volume_id: vm.home_volume_id,
    },
  });
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "provision",
    idempotency_key: `provision:${vm.id}:1`,
  });
  return publicVm(vm);
}

export async function createVolume(
  opts: CreateComputeVolumeRequest & { agent_auth?: ComputeAgentAuth },
) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const fundingSource = normalizeVmFundingSource(opts.funding_source);
  if (fundingSource) {
    await requireSponsoredVmAdmission();
    if (opts.funding_mode === "site-funded")
      throw new Error("Course volumes require an account funding lane");
    if (opts.accept_course_retention !== true)
      throw new Error(
        "Course volumes require acceptance of their independent funded retention and deletion policy",
      );
  }
  const { accountId, actorKind } = resolveComputeActor(opts, opts.project_id);
  const config = await getComputeVmConfig();
  requireComputeVmCreateAllowed(config, accountId);
  if (opts.project_id) {
    await requireProjectMembership(accountId, opts.project_id);
  } else if (opts.agent_auth) {
    throw Object.assign(
      new Error("agent-created volumes require a project context"),
      { code: 403 },
    );
  }
  const provider = opts.provider;
  if (!isManagedComputeProviderId(provider)) {
    throw new Error(
      `provider must be ${MANAGED_COMPUTE_PROVIDER_IDS.join(" or ")}`,
    );
  }
  await assertComputeVmProviderEnabled(provider);
  const capabilities = getManagedComputeProviderCapabilities(provider);
  const fundingMode = fundingSource
    ? normalizeFundingMode(opts.funding_mode ?? "account-prepaid")
    : await requireComputeFunding({
        account_id: accountId,
        action: "create",
        funding_mode: opts.funding_mode,
        provider,
      });
  const name = normalizeVolumeName(opts.name);
  const zone = capabilities.supportsZones
    ? normalizeZone(
        opts.zone ??
          (() => {
            throw new Error(
              `zone is required for a ${capabilities.label} home volume`,
            );
          })(),
      )
    : opts.zone?.trim() || undefined;
  const region = capabilities.supportsZones
    ? regionFromComputeZone(zone!)
    : `${opts.region ?? ""}`.trim();
  if (!region) throw new Error("region is required");
  if (capabilities.supportsZones) {
    if (opts.region && opts.region !== region) {
      throw new Error(`zone '${zone}' is not in region '${opts.region}'`);
    }
    const configuredRegions = await getProviderComputeRegions();
    requireComputeZoneInRegions(zone!, configuredRegions);
    await requireProviderComputeSubnetwork(zone!);
  }
  const sizeGb = volumeAuthorization({
    provider,
    size_gb: opts.size_gb,
    max_volume_gb: config.max_volume_gb,
  });
  const effectiveSizeGb = effectiveComputeVolumeSizeGb(provider, sizeGb);
  const diskType = defaultComputeVolumeDiskType(provider);
  const customerVolumeRate = await estimateDedicatedHostRate({
    provider,
    region,
    zone,
    machine_type: capabilities.volumePricingMachineType,
    pricing_model: "on_demand",
    disk_gb: effectiveSizeGb,
    disk_type: diskType,
    billing_state: "stopped",
  });
  if (!customerVolumeRate) {
    throw new Error(`storage pricing is unavailable in ${region}`);
  }
  const volumeRate = rateWithProviderCost(
    provider,
    customerVolumeRate,
    await getServerSettings(),
  );
  const monthlyCost = Number(volumeRate.hourly_cost_usd) * HOURS_PER_MONTH;
  await authorizeComputeMutation({
    actor: opts,
    action: "billable",
    project_id: opts.project_id ?? "",
    request: {
      operation: "create-volume",
      operation_id: opts.idempotency_key,
      allow_create: true,
      provider,
      machine_class: "home-volume",
      funding_mode: fundingMode,
      hourly_usd: Number(volumeRate.hourly_cost_usd),
      total_authorized_usd: monthlyCost,
      ttl_minutes: 30 * 24 * 60,
    },
    require_fresh_auth: true,
  });
  const id = randomUUID();
  let volume = await insertComputeVolume(
    {
      id,
      name,
      owner_account_id: accountId,
      owning_bay_id: getConfiguredBayId(),
      project_id: opts.project_id,
      provider,
      region,
      zone,
      role: "home",
      funding_mode: fundingMode,
      provider_spec: {},
      disk_type: diskType,
      filesystem: "ext4",
      size_gb: sizeGb,
      desired_size_gb: sizeGb,
      effective_size_gb: effectiveSizeGb,
      provider_disk_id: managedComputeVolumeProviderName(
        id,
        config.environment,
        getManagedComputeProviderCapabilities(provider).maxResourceNameLength,
        provider,
      ),
      state: "requested",
      desired_state: "ready",
      attached_vm_id: null,
      attachment_generation: 0,
      attachment_state: "detached",
      monthly_price_per_gb: (monthlyCost / effectiveSizeGb).toFixed(6),
      authorized_monthly_cost: monthlyCost.toFixed(6),
      billing_state: "pending",
      idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
      error: null,
      metadata: {
        provider_context: config.staging_legacy_provider
          ? "project-host-provider-context"
          : "dedicated-compute-provider-context",
        price_snapshot_kind: "dedicated-host-catalog",
        billing: {
          funding_mode: fundingMode,
          rate: volumeRate,
          ...(fundingSource
            ? {
                course_funding: {
                  source: fundingSource,
                  funding_epoch: randomUUID(),
                  retention_agreement: {
                    version: 1,
                    accepted_by: accountId,
                    accepted_at: new Date().toISOString(),
                    max_grace_hours: 72,
                    independent_of_vm: true,
                  },
                },
              }
            : {}),
        },
      },
    },
    config.max_volumes_per_account,
  );
  if (fundingSource) {
    const selected = volume.metadata?.billing?.course_funding?.source;
    if (
      selected?.pool_id !== fundingSource.pool_id ||
      selected?.grant_id !== fundingSource.grant_id ||
      selected?.payer_account_id !== fundingSource.payer_account_id
    )
      throw new Error("Volume retry changed its funding source");
    volume = await reserveCourseVolume(volume);
  } else if (hasCourseVolumeFunding(volume))
    throw new Error("Volume retry changed its funding source");
  await appendComputeVolumeEvent({
    volume,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "create",
    idempotency_key: opts.idempotency_key,
    new_state: volume.state,
    status: "requested",
    details: {
      size_gb: volume.size_gb,
      funding_mode: fundingMode,
    },
  });
  await enqueueComputeWork({
    resource_kind: "volume",
    resource_id: volume.id,
    action: "provision_volume",
    idempotency_key: `provision-volume:${volume.id}`,
  });
  return publicVolume(volume);
}

export async function listVolumes(opts: {
  account_id?: string;
  project_id?: string;
  include_deleted?: boolean;
}) {
  const accountId = requireAccount(opts.account_id);
  if (routeComputeOwnerRead())
    return listComputeOwnerResources({
      ...opts,
      account_id: accountId,
      kind: "volume",
    });
  return (
    await listOwnedComputeVolumes({
      owner_account_id: accountId,
      project_id: opts.project_id,
      include_deleted: opts.include_deleted,
    })
  ).map(publicVolume);
}

export async function getVolume(opts: {
  account_id?: string;
  id_or_name: string;
}) {
  const accountId = requireAccount(opts.account_id);
  if (routeComputeOwnerRead())
    return selectOwnedComputeResource(
      await listVolumes({ account_id: accountId, include_deleted: true }),
      opts.id_or_name,
    );
  return publicVolume(
    await resolveOwnedVolume(accountId, opts.id_or_name, true),
  );
}

async function resizeVolumeLocal(opts: {
  expected_funding_version?: string;
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  size_gb: number;
  funding_mode?: "site-funded" | "account-prepaid" | "account-postpaid";
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  const config = await getComputeVmConfig();
  requireComputeVmCreateAllowed(config, accountId);
  const volume = await resolveOwnedVolume(accountId, opts.id_or_name);
  if (
    getManagedComputeProviderCapabilities(volume.provider).volumeResize ===
    "unsupported"
  ) {
    throw new Error(
      `${getManagedComputeProviderCapabilities(volume.provider).label} volumes can't be enlarged; create a new volume and copy your data`,
    );
  }
  const { actorKind } = resolveComputeActor(opts, volume.project_id ?? "");
  if (
    hasCourseVolumeFunding(volume) &&
    opts.funding_mode &&
    opts.funding_mode !== volume.funding_mode
  )
    throw new Error("Volume growth cannot change its payer or funding lane");
  const fundingMode = hasCourseVolumeFunding(volume)
    ? volume.funding_mode
    : await requireComputeFunding({
        account_id: accountId,
        action: "resize",
        funding_mode: opts.funding_mode ?? volume.funding_mode,
        provider: volume.provider,
      });
  const sizeGb = volumeAuthorization({
    provider: volume.provider,
    size_gb: opts.size_gb,
    max_volume_gb: config.max_volume_gb,
  });
  if (sizeGb < volume.size_gb) {
    throw new Error("compute volumes cannot be shrunk");
  }
  const effectiveSizeGb = effectiveComputeVolumeSizeGb(volume.provider, sizeGb);
  const customerVolumeRate = await estimateDedicatedHostRate({
    provider: volume.provider,
    region: volume.region,
    zone: volume.zone,
    machine_type: getManagedComputeProviderCapabilities(volume.provider)
      .volumePricingMachineType,
    pricing_model: "on_demand",
    disk_gb: effectiveSizeGb,
    disk_type: volume.disk_type,
    billing_state: "stopped",
  });
  if (!customerVolumeRate)
    throw new Error(`storage pricing is unavailable in ${volume.region}`);
  const volumeRate = rateWithProviderCost(
    volume.provider,
    customerVolumeRate,
    await getServerSettings(),
  );
  const monthlyCost = Number(volumeRate.hourly_cost_usd) * HOURS_PER_MONTH;
  await authorizeComputeMutation({
    actor: opts,
    action: "billable",
    project_id: volume.project_id!,
    vm_id: volume.id,
    request: {
      operation: "resize-volume",
      operation_id: opts.idempotency_key,
      vm_id: volume.id,
      provider: volume.provider,
      machine_class: "home-volume",
      funding_mode: fundingMode,
      hourly_usd: Number(volumeRate.hourly_cost_usd),
      total_authorized_usd: monthlyCost,
    },
    require_fresh_auth: true,
  });
  const fundingChanging = fundingMode !== volume.funding_mode;
  if (hasCourseVolumeFunding(volume)) {
    const next = await reserveCourseVolumeGrowth(volume, {
      operation_id: normalizeIdempotencyKey(opts.idempotency_key),
      expected_funding_version: opts.expected_funding_version,
      size_gb: sizeGb,
      rate: volumeRate,
    });
    await appendComputeVolumeEvent({
      volume: next,
      actor_account_id: accountId,
      actor_kind: actorKind,
      action: "resize",
      idempotency_key: opts.idempotency_key,
      old_state: volume.state,
      new_state: next.state,
      status: "requested",
      details: { old_size_gb: volume.size_gb, desired_size_gb: sizeGb },
    });
    if (next.desired_size_gb > next.size_gb)
      await enqueueComputeWork({
        resource_kind: "volume",
        resource_id: volume.id,
        action: "resize_volume",
        idempotency_key: opts.idempotency_key,
        payload: {
          funding_epoch: next.metadata.billing.course_funding.funding_epoch,
        },
      });
    return publicVolume(next);
  }
  const pendingFundingMode = volume.metadata?.billing?.pending_funding_mode;
  if (pendingFundingMode && pendingFundingMode !== fundingMode) {
    throw new Error(
      `compute volume funding transition to '${pendingFundingMode}' is already pending`,
    );
  }
  // (fenced: never on a volume deleted or being deleted meanwhile)
  const next = await updateComputeVolume(
    volume.id,
    {
      desired_size_gb: sizeGb,
      monthly_price_per_gb: (monthlyCost / effectiveSizeGb).toFixed(6),
      authorized_monthly_cost: monthlyCost.toFixed(6),
      state: sizeGb === volume.size_gb ? volume.state : "resizing",
      error: null,
      metadata: {
        ...volume.metadata,
        billing: {
          ...volume.metadata?.billing,
          funding_mode: volume.funding_mode,
          pending_funding_mode: fundingChanging ? fundingMode : null,
          rate: volumeRate,
        },
      },
    },
    { fence: "live" },
  );
  if (!next) throw new Error("the volume is deleted or being deleted");
  await appendComputeVolumeEvent({
    volume: next,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "resize",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    old_state: volume.state,
    new_state: next.state,
    status: "requested",
    details: { old_size_gb: volume.size_gb, desired_size_gb: sizeGb },
  });
  if (fundingChanging) {
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: volume.id,
      action: "funding_transition",
      idempotency_key: `${opts.idempotency_key}:funding`,
      payload: { funding_mode: fundingMode },
    });
  }
  if (sizeGb > volume.size_gb) {
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: volume.id,
      action: "resize_volume",
      idempotency_key: opts.idempotency_key,
    });
  }
  return publicVolume(next);
}

async function setVolumeFundingModeLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  funding_mode: "site-funded" | "account-prepaid" | "account-postpaid";
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  const volume = await resolveOwnedVolume(accountId, opts.id_or_name);
  if (hasCourseVolumeFunding(volume))
    throw new Error(
      "Volume funding changes require separately approved personal terms",
    );
  const { actorKind } = resolveComputeActor(opts, volume.project_id ?? "");
  const fundingMode = await requireComputeFunding({
    account_id: accountId,
    action: "resize",
    funding_mode: opts.funding_mode,
    provider: volume.provider,
  });
  const pendingFundingMode = volume.metadata?.billing?.pending_funding_mode;
  if (pendingFundingMode && pendingFundingMode !== fundingMode) {
    throw new Error(
      `compute volume funding transition to '${pendingFundingMode}' is already pending`,
    );
  }
  if (volume.funding_mode === fundingMode && !pendingFundingMode) {
    return publicVolume(volume);
  }
  await authorizeComputeMutation({
    actor: opts,
    action: "billable",
    project_id: volume.project_id ?? "",
    vm_id: volume.id,
    request: {
      operation: "set-volume-funding",
      operation_id: opts.idempotency_key,
      vm_id: volume.id,
      provider: volume.provider,
      machine_class: "home-volume",
      funding_mode: fundingMode,
      hourly_usd: Number(volume.metadata?.billing?.rate?.hourly_cost_usd ?? 0),
      total_authorized_usd: Number(volume.authorized_monthly_cost),
    },
    require_fresh_auth: true,
  });
  const next = (await updateComputeVolume(volume.id, {
    billing_state: "transitioning",
    metadata: {
      ...volume.metadata,
      billing: {
        ...volume.metadata?.billing,
        pending_funding_mode: fundingMode,
      },
    },
  }))!;
  await appendComputeVolumeEvent({
    volume: next,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "funding-mode-change",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    status: "requested",
    details: { from: volume.funding_mode, to: fundingMode },
  });
  await enqueueComputeWork({
    resource_kind: "volume",
    resource_id: volume.id,
    action: "funding_transition",
    idempotency_key: opts.idempotency_key,
    payload: { funding_mode: fundingMode },
  });
  return publicVolume(next);
}

async function deleteVolumeLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  confirm_name: string;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  const volume = await resolveOwnedVolume(accountId, opts.id_or_name);
  const { actorKind } = resolveComputeActor(opts, volume.project_id ?? "");
  await authorizeComputeMutation({
    actor: opts,
    action: "destructive",
    project_id: volume.project_id ?? "",
    vm_id: volume.id,
    request: {
      operation: "delete-volume",
      operation_id: opts.idempotency_key,
      vm_id: volume.id,
    },
    require_fresh_auth: true,
  });
  if (`${opts.confirm_name ?? ""}` !== volume.name) {
    throw new Error(`confirm_name must exactly equal '${volume.name}'`);
  }
  if (volume.attached_vm_id || volume.attachment_state !== "detached") {
    throw new Error("cannot delete an attached or uncertain compute volume");
  }
  // an explicit deletion: the intent and its marker in one statement, so
  // it is never taken for a deletion the system decided before stop-first
  const next = await markComputeVolumeDeleteRequested(volume.id, actorKind);
  if (!next) throw new Error("volume not found");
  await appendComputeVolumeEvent({
    volume: next,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "delete",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    old_state: volume.state,
    new_state: "deleting",
    status: "requested",
  });
  await enqueueComputeWork({
    resource_kind: "volume",
    resource_id: volume.id,
    action: "delete_volume",
    idempotency_key: opts.idempotency_key,
  });
  return publicVolume(next);
}

export async function listVms(opts: {
  account_id?: string;
  project_id?: string;
  include_deleted?: boolean;
}) {
  const accountId = requireAccount(opts.account_id);
  if (routeComputeOwnerRead())
    return listComputeOwnerResources({
      ...opts,
      account_id: accountId,
      kind: "vm",
    });
  const rows = await listOwnedComputeVms({
    owner_account_id: accountId,
    project_id: opts.project_id,
    include_deleted: opts.include_deleted,
  });
  return await publicVms(rows);
}

export async function listVmProjectAccess(opts: {
  account_id?: string;
  id_or_name?: string;
  include_revoked?: boolean;
}) {
  const accountId = requireAccount(opts.account_id);
  if (routeComputeOwnerRead()) {
    const resources = await listComputeOwnerResources({
      account_id: accountId,
      kind: "vm",
      include_deleted: true,
    });
    const selected = opts.id_or_name
      ? [selectOwnedComputeResource(resources, opts.id_or_name)]
      : resources;
    return (
      await mapParallelLimit(
        selected,
        async (vm) => {
          const request = { ...opts, account_id: accountId, id_or_name: vm.id };
          return (
            (await routeComputeOwnerMutation(
              "listVmProjectAccess",
              request,
              vm,
            )) ?? withLocalComputeResource(() => listVmProjectAccess(request))
          );
        },
        4,
      )
    ).flat();
  }
  const vm = opts.id_or_name
    ? await resolveOwned(accountId, opts.id_or_name, true)
    : undefined;
  return (
    await listComputeVmProjectAccess({
      owner_account_id: accountId,
      vm_id: vm?.id,
      include_revoked: opts.include_revoked,
    })
  ).map(publicVmProjectAccess);
}

export async function grantVmProjectAccess(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  project_id: string;
  ssh_public_key?: string;
  idempotency_key: string;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const routed = await routeComputeOwnerMutation("grantVmProjectAccess", opts);
  if (routed !== undefined) return routed;
  const accountId = requireAccount(opts.account_id);
  const projectId = `${opts.project_id ?? ""}`.trim();
  if (!projectId) throw new Error("project_id is required");
  await requireComputeOwnerFreshAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
  });
  await requireProjectMembership(accountId, projectId);
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const projectKey = normalizeManagedVmSshPublicKey(
    opts.ssh_public_key ??
      (await getManagedVmProjectSshPublicKey({
        account_id: accountId,
        project_id: projectId,
      })) ??
      "",
  );
  if (!projectKey) {
    throw new Error(
      "project has no deploy SSH key; create its project SSH keypair first",
    );
  }
  const access = await grantComputeVmProjectAccess({
    owner_account_id: accountId,
    vm_id: vm.id,
    project_id: projectId,
    ssh_public_key: projectKey,
    created_by_account_id: accountId,
  });
  await appendComputeEvent({
    vm,
    actor_account_id: accountId,
    actor_kind: "human",
    action: "grant_project_access",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    old_state: vm.state,
    new_state: vm.state,
    status: "requested",
    details: { project_id: projectId, access_level: access.access_level },
  });
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "reconcile",
    idempotency_key: `project-access-grant:${vm.id}:${projectId}:${opts.idempotency_key}`,
  });
  return publicVmProjectAccess(access);
}

export async function revokeVmProjectAccess(opts: {
  account_id?: string;
  id_or_name: string;
  project_id: string;
  idempotency_key: string;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const routed = await routeComputeOwnerMutation("revokeVmProjectAccess", opts);
  if (routed !== undefined) return routed;
  const accountId = requireAccount(opts.account_id);
  const projectId = `${opts.project_id ?? ""}`.trim();
  if (!projectId) throw new Error("project_id is required");
  const vm = await resolveOwned(accountId, opts.id_or_name, true);
  const access = await revokeComputeVmProjectAccess({
    owner_account_id: accountId,
    vm_id: vm.id,
    project_id: projectId,
  });
  await appendComputeEvent({
    vm,
    actor_account_id: accountId,
    actor_kind: "human",
    action: "revoke_project_access",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    old_state: vm.state,
    new_state: vm.state,
    status: "requested",
    details: { project_id: projectId },
  });
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "reconcile",
    idempotency_key: `project-access-revoke:${vm.id}:${projectId}:${opts.idempotency_key}`,
  });
  return publicVmProjectAccess(access);
}

export async function listProjectVms(opts: {
  account_id?: string;
  host_id?: string;
  project_id?: string;
  include_deleted?: boolean;
  agent_auth?: ComputeAgentAuth;
}) {
  const projectId = await requireComputeProjectReadIdentity(opts);
  await requireAgentComputeGrant({
    auth: opts.agent_auth,
    action: "read",
    project_id: projectId,
  });
  if (routeComputeOwnerRead())
    return listComputeProjectResources({
      project_id: projectId,
      kind: "vm",
      include_deleted: opts.include_deleted,
    });
  return await publicVms(
    await listProjectComputeVms({
      project_id: projectId,
      include_deleted: opts.include_deleted,
    }),
  );
}

export async function getVm(opts: { account_id?: string; id_or_name: string }) {
  const accountId = requireAccount(opts.account_id);
  const result = routeComputeOwnerRead()
    ? selectOwnedComputeResource(
        await listVms({ account_id: accountId, include_deleted: true }),
        opts.id_or_name,
      )
    : await publicVm(await resolveOwned(accountId, opts.id_or_name, true));
  if (result.funding_status && result.owner_account_id === accountId) {
    const { getVmPersonalFunding } =
      await import("@cocalc/server/compute/funding/vm-personal");
    result.funding_status.personal_consent =
      (await getVmPersonalFunding({
        account_id: accountId,
        vm_id: result.id,
      })) ?? undefined;
  }
  return result;
}

export async function getProjectVm(opts: {
  account_id?: string;
  host_id?: string;
  project_id?: string;
  id_or_name: string;
  agent_auth?: ComputeAgentAuth;
}) {
  const projectId = await requireComputeProjectReadIdentity(opts);
  if (routeComputeOwnerRead()) {
    const vm = selectOwnedComputeResource(
      await listProjectVms(opts),
      opts.id_or_name,
    );
    await requireAgentComputeGrant({
      auth: opts.agent_auth,
      action: "read",
      project_id: projectId,
      vm_id: vm.id,
    });
    return vm;
  }
  const vm = await resolveProjectComputeVm({
    project_id: projectId,
    id_or_name: `${opts.id_or_name ?? ""}`.trim(),
  });
  if (!vm) throw new Error(`compute VM '${opts.id_or_name}' not found`);
  await requireAgentComputeGrant({
    auth: opts.agent_auth,
    action: "read",
    project_id: projectId,
    vm_id: vm.id,
  });
  return publicVm(vm);
}

export async function listProjectVolumes(opts: {
  account_id?: string;
  host_id?: string;
  project_id?: string;
  include_deleted?: boolean;
  agent_auth?: ComputeAgentAuth;
}) {
  const projectId = await requireComputeProjectReadIdentity(opts);
  await requireAgentComputeGrant({
    auth: opts.agent_auth,
    action: "read",
    project_id: projectId,
  });
  if (routeComputeOwnerRead())
    return listComputeProjectResources({
      project_id: projectId,
      kind: "volume",
      include_deleted: opts.include_deleted,
    });
  return (
    await listProjectComputeVolumes({
      project_id: projectId,
      include_deleted: opts.include_deleted,
    })
  ).map(publicVolume);
}

export async function getProjectVolume(opts: {
  account_id?: string;
  host_id?: string;
  project_id?: string;
  id_or_name: string;
  agent_auth?: ComputeAgentAuth;
}) {
  const projectId = await requireComputeProjectReadIdentity(opts);
  if (routeComputeOwnerRead())
    return selectOwnedComputeResource(
      await listProjectVolumes({ ...opts, include_deleted: true }),
      opts.id_or_name,
    );
  const volume = await resolveProjectComputeVolume({
    project_id: projectId,
    id_or_name: `${opts.id_or_name ?? ""}`.trim(),
    include_deleted: true,
  });
  if (!volume) throw new Error(`compute volume '${opts.id_or_name}' not found`);
  await requireAgentComputeGrant({
    auth: opts.agent_auth,
    action: "read",
    project_id: projectId,
  });
  return publicVolume(volume);
}

async function requireComputeProjectReadIdentity(opts: {
  account_id?: string;
  host_id?: string;
  project_id?: string;
}): Promise<string> {
  const projectId = `${opts.project_id ?? ""}`.trim();
  if (!projectId) throw new Error("must be a project");
  const accountId = `${opts.account_id ?? ""}`.trim();
  if (accountId) {
    await requireProjectMembership(accountId, projectId);
  }
  const hostId = `${opts.host_id ?? ""}`.trim();
  if (hostId) {
    await assertComputeProjectAssignedToHost({
      project_id: projectId,
      host_id: hostId,
      bay_id: getConfiguredBayId(),
    });
  }
  return projectId;
}

export async function authorizeSshKey(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  ssh_public_key: string;
  idempotency_key: string;
}) {
  const routed = await routeComputeOwnerMutation("authorizeSshKey", opts);
  if (routed !== undefined) return routed;
  const accountId = requireAccount(opts.account_id);
  const key = normalizeManagedVmSshPublicKey(opts.ssh_public_key);
  if (!key) throw new Error("ssh_public_key is required");
  const vm = await resolveOwned(accountId, opts.id_or_name);
  return await authorizeSshKeyForVm({
    vm,
    key,
    idempotency_key: opts.idempotency_key,
    actor_account_id: accountId,
    actor_kind: "human",
    beforeAdd: async () => {
      await requireComputeOwnerFreshAuth({
        account_id: accountId,
        browser_id: opts.browser_id,
        session_hash: opts.session_hash,
      });
    },
  });
}

function publicVmSshKey(sshPublicKey: string): ComputeVmSshKey {
  const [keyType = "unknown", encoded = "", ...commentParts] =
    sshPublicKey.split(/\s+/);
  const digest = createHash("sha256")
    .update(Buffer.from(encoded, "base64"))
    .digest("base64")
    .replace(/=+$/, "");
  const comment = commentParts.join(" ").trim();
  return {
    fingerprint: `SHA256:${digest}`,
    key_type: keyType,
    ...(comment ? { comment } : {}),
    ssh_public_key: sshPublicKey,
  };
}

export async function listVmSshKeys(opts: {
  account_id?: string;
  id_or_name: string;
}) {
  const routed = await routeComputeOwnerMutation("listVmSshKeys", opts);
  if (routed !== undefined) return routed;
  const accountId = requireAccount(opts.account_id);
  const vm = await resolveOwned(accountId, opts.id_or_name);
  return computeVmSshPublicKeys(vm).map(publicVmSshKey);
}

export async function revokeSshKey(opts: {
  account_id?: string;
  id_or_name: string;
  ssh_public_key: string;
  idempotency_key: string;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const routed = await routeComputeOwnerMutation("revokeSshKey", opts);
  if (routed !== undefined) return routed;
  const accountId = requireAccount(opts.account_id);
  const key = normalizeManagedVmSshPublicKey(opts.ssh_public_key);
  if (!key) throw new Error("ssh_public_key is required");
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const result = await removeComputeVmSshPublicKey({
    id: vm.id,
    owner_account_id: accountId,
    ssh_public_key: key,
  });
  if (result.removed) {
    await appendComputeEvent({
      vm: result.vm,
      actor_account_id: accountId,
      actor_kind: "human",
      action: "revoke_ssh_key",
      idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
      old_state: vm.state,
      new_state: result.vm.state,
      status: "requested",
      details: {
        authorized_key_count: computeVmSshPublicKeys(result.vm).length,
        fingerprint: publicVmSshKey(key).fingerprint,
      },
    });
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "reconcile_ssh_access",
      idempotency_key: `revoke-ssh-key:${vm.id}:${opts.idempotency_key}`,
    });
  }
  return computeVmSshPublicKeys(result.vm).map(publicVmSshKey);
}

export async function prepareWindowsRdp(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
}) {
  const routed = await routeComputeOwnerMutation("prepareWindowsRdp", opts);
  if (routed !== undefined) return routed;
  const accountId = requireAccount(opts.account_id);
  await requireComputeOwnerFreshAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
  });
  const vm = await resolveOwned(accountId, opts.id_or_name);
  if ((vm.operating_system ?? "linux") !== "windows") {
    throw new Error(`compute VM '${vm.name}' is not a Windows VM`);
  }
  if (vm.state !== "ready") {
    throw new Error(`compute VM '${vm.name}' is not ready (state=${vm.state})`);
  }
  const hostname = vm.public_hostname || vm.public_ip;
  if (!hostname) throw new Error("Windows VM has no public SSH hostname");
  const password = `${randomBytes(24).toString("base64url")}aA1!`;
  await prepareProviderComputeWindowsRdp(vm, password);
  await appendComputeEvent({
    vm,
    actor_account_id: accountId,
    actor_kind: "account",
    action: "prepare-rdp",
    idempotency_key: randomUUID(),
    old_state: vm.state,
    new_state: vm.state,
    status: "success",
    details: { public_rdp_port_open: false },
  });
  return {
    id: vm.id,
    name: vm.name,
    hostname,
    ssh_user: vm.ssh_user || "user",
    windows_user: "user",
    windows_password: password,
    remote_port: 3389 as const,
  };
}

async function authorizeSshKeyForVm(opts: {
  vm: ComputeVmRow;
  key: string;
  idempotency_key: string;
  actor_account_id?: string;
  actor_kind: "human" | "project";
  beforeAdd?: () => Promise<void>;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const { vm, key } = opts;
  const providerReady = vm.state === "ready" && !!vm.public_ip;
  const existingKeys = Array.from(
    new Set(
      [
        vm.ssh_public_key,
        ...(Array.isArray(vm.metadata?.ssh_public_keys)
          ? vm.metadata.ssh_public_keys
          : []),
      ]
        .map((value) => `${value ?? ""}`.trim())
        .filter(Boolean),
    ),
  );
  let next = vm;
  let added = false;
  if (!existingKeys.includes(key)) {
    await opts.beforeAdd?.();
    const result = await addComputeVmSshPublicKey({
      id: vm.id,
      owner_account_id: vm.owner_account_id,
      ssh_public_key: key,
    });
    next = result.vm;
    added = result.added;
  }
  if (providerReady) {
    await ensureProviderComputeSshAccess(next);
  } else if (added) {
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "reconcile_ssh_access",
      idempotency_key: `authorize-ssh-key:${vm.id}:${opts.idempotency_key}`,
    });
  }
  if (added) {
    const authorizedKeyCount = Array.isArray(next.metadata?.ssh_public_keys)
      ? next.metadata.ssh_public_keys.length
      : 1;
    await appendComputeEvent({
      vm: next,
      actor_account_id: opts.actor_account_id,
      actor_kind: opts.actor_kind,
      action: "authorize_ssh_key",
      idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
      old_state: vm.state,
      new_state: next.state,
      status: providerReady ? "completed" : "requested",
      details: { authorized_key_count: authorizedKeyCount },
    });
  }
  return publicVm(next);
}

async function authorizeVerifiedProjectSshKey(opts: {
  project_id?: string;
  id_or_name: string;
  ssh_public_key: string;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
  key_verified_by_host?: boolean;
}) {
  const projectId = `${opts.project_id ?? ""}`.trim();
  if (!projectId) throw new Error("must be a project");
  const key = normalizeManagedVmSshPublicKey(opts.ssh_public_key);
  if (!key) throw new Error("ssh_public_key is required");
  if (!opts.key_verified_by_host) {
    if (!opts.agent_auth) {
      throw Object.assign(
        new Error(
          "project SSH authorization requires a scoped agent or project-host identity",
        ),
        { code: 403 },
      );
    }
    const projectKey = normalizeManagedVmSshPublicKey(
      (await getManagedVmProjectSshPublicKey({
        account_id: opts.agent_auth.account_id,
        project_id: projectId,
      })) ?? "",
    );
    if (!projectKey || projectKey !== key) {
      throw Object.assign(
        new Error("only the exact project deploy public key may be authorized"),
        { code: 403 },
      );
    }
  }
  const discovered = routeComputeOwnerRead()
    ? selectOwnedComputeResource(
        await listComputeProjectResources({
          project_id: projectId,
          kind: "vm",
        }),
        opts.id_or_name,
      )
    : undefined;
  if (discovered && discovered.owning_bay_id !== getConfiguredBayId()) {
    await requireAgentComputeGrant({
      auth: opts.agent_auth,
      action: "data-plane",
      project_id: projectId,
      vm_id: discovered.id,
    });
    const result = await createInterBayAccountLocalClient({
      client: getInterBayFabricClient(),
      dest_bay: discovered.owning_bay_id,
      timeout: 15_000,
    }).computeProjectAuthorizeSsh({
      project_id: projectId,
      vm_id: discovered.id,
      ssh_public_key: key,
      idempotency_key: opts.idempotency_key,
      agent_auth: opts.agent_auth,
    });
    if (
      result.id !== discovered.id ||
      result.owning_bay_id !== discovered.owning_bay_id
    )
      throw Error("Compute resource authority changed; refresh and retry.");
    return result;
  }
  const vm = await resolveProjectComputeVm({
    project_id: projectId,
    id_or_name: discovered?.id ?? `${opts.id_or_name ?? ""}`.trim(),
  });
  if (!vm) throw new Error(`compute VM '${opts.id_or_name}' not found`);
  await requireAgentComputeGrant({
    auth: opts.agent_auth,
    action: "data-plane",
    project_id: projectId,
    vm_id: vm.id,
  });
  let access = await refreshComputeVmProjectAccessKey({
    vm_id: vm.id,
    project_id: projectId,
    ssh_public_key: key,
  });
  if (!access && vm.project_id === projectId) {
    access = await grantComputeVmProjectAccess({
      owner_account_id: vm.owner_account_id,
      vm_id: vm.id,
      project_id: projectId,
      ssh_public_key: key,
      created_by_account_id: vm.owner_account_id,
    });
  }
  if (!access) {
    throw Object.assign(new Error("project does not have access to this VM"), {
      code: 403,
    });
  }
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "reconcile",
    idempotency_key: `project-ssh-config:${opts.idempotency_key}`,
  });
  return await publicVm(vm);
}

/** Private fabric entry: the origin verified the exact deploy key using the
 * project host or scoped agent. Recheck live project access on the resource bay. */
export async function authorizeProjectSshKeyOnBay(
  opts: ComputeProjectSshRequest,
) {
  const { rows } = await getPool().query(
    "SELECT id FROM compute_vms WHERE id=$1 AND owning_bay_id=$2 AND deleted_at IS NULL",
    [opts.vm_id, getConfiguredBayId()],
  );
  if (rows.length !== 1) throw Error("Compute VM not found on this bay.");
  return withLocalComputeResource(() =>
    authorizeVerifiedProjectSshKey({
      project_id: opts.project_id,
      id_or_name: opts.vm_id,
      ssh_public_key: opts.ssh_public_key,
      idempotency_key: opts.idempotency_key,
      agent_auth: opts.agent_auth,
      key_verified_by_host: true,
    }),
  );
}

export async function authorizeProjectSshKey(opts: {
  project_id?: string;
  id_or_name: string;
  ssh_public_key: string;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  return await authorizeVerifiedProjectSshKey({
    project_id: opts.project_id,
    id_or_name: opts.id_or_name,
    ssh_public_key: opts.ssh_public_key,
    idempotency_key: opts.idempotency_key,
    agent_auth: opts.agent_auth,
  });
}

export async function authorizeProjectSshKeyFromHost(opts: {
  host_id?: string;
  project_id: string;
  id_or_name: string;
  ssh_public_key: string;
  idempotency_key: string;
}) {
  const hostId = `${opts.host_id ?? ""}`.trim();
  const projectId = `${opts.project_id ?? ""}`.trim();
  if (!hostId) throw new Error("must be a host");
  if (!projectId) throw new Error("project_id is required");
  await assertComputeProjectAssignedToHost({
    project_id: projectId,
    host_id: hostId,
    bay_id: getConfiguredBayId(),
  });
  return await authorizeVerifiedProjectSshKey({
    project_id: projectId,
    id_or_name: opts.id_or_name,
    ssh_public_key: opts.ssh_public_key,
    idempotency_key: opts.idempotency_key,
    key_verified_by_host: true,
  });
}

async function requestState(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  idempotency_key: string;
  desired_state: "running" | "stopped";
  stop_after_minutes?: number | null;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  if (opts.desired_state === "running") {
    requireComputeVmStartAllowed(await getComputeVmConfig(), accountId);
  }
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const { actorKind, projectId } = await resolveVmMutationActor(opts, vm);
  if (opts.desired_state === "running") {
    // a VM whose provider was turned off can be stopped, not started
    if (isManagedComputeProviderId(vm.provider))
      await assertComputeVmProviderEnabled(vm.provider);
    // a VM created earlier may still be Nebius Spot
    assertNebiusSpotOffered(vm.provider, vm.desired_pricing_model);
    // a start of a machine the provider can't run now (a quota of ours with
    // no room, counting other VMs being started) is refused up front, not
    // tried and failed; a VM already asked to run is left as is
    if (vm.desired_state !== "running") {
      await assertComputeMachineQuota({
        provider: vm.provider,
        region: vm.region,
        machine: vm,
        // a VM whose stop keeps no boot disk gets a new one at each start
        ...(effectiveVmCapabilities(vm).stoppedVmKeepsBootDisk
          ? {}
          : { new_boot_disk_gb: vm.boot_disk_gb }),
        exclude_vm_id: vm.id,
      });
    }
    if (hasCourseVmFunding(vm)) {
      if (!vm.stopped_at) await requireCourseVmService(vm);
    } else
      await requireComputeFunding({
        account_id: accountId,
        action: "start",
        funding_mode: vm.funding_mode,
        provider: vm.provider,
      });
  }
  if (vm.expires_at && vm.expires_at.valueOf() <= Date.now()) {
    throw new Error(
      "this VM's deletion deadline has passed, so it was stopped (and kept); extend or remove the deadline, then start it",
    );
  }
  const selectedRate =
    vm.desired_pricing_model === "spot"
      ? vm.spot_hourly_price
      : vm.on_demand_hourly_price;
  const remainingTtlMinutes = vm.expires_at
    ? Math.max(0, Math.ceil((vm.expires_at.valueOf() - Date.now()) / 60_000))
    : 0;
  const activeVms =
    opts.desired_state === "running"
      ? Number(
          (
            await getPool().query<{ count: string }>(
              `SELECT COUNT(*)::text AS count FROM compute_vms
                WHERE owner_account_id=$1 AND deleted_at IS NULL
                  AND desired_state='running'`,
              [accountId],
            )
          ).rows[0]?.count ?? 0,
        ) + (vm.desired_state === "running" ? 0 : 1)
      : undefined;
  const authorization = await authorizeComputeMutation({
    actor: opts,
    action: "availability",
    project_id: projectId,
    vm_id: vm.id,
    request: {
      operation: opts.desired_state === "running" ? "start-vm" : "stop-vm",
      operation_id: opts.idempotency_key,
      vm_id: vm.id,
      provider: vm.provider,
      machine_class: vm.machine_type,
      funding_mode: vm.funding_mode,
      active_vms: activeVms,
      hourly_usd: Number(selectedRate),
      total_authorized_usd:
        opts.desired_state === "running"
          ? (Number(selectedRate) * remainingTtlMinutes) / 60
          : 0,
      ttl_minutes: remainingTtlMinutes,
    },
    require_fresh_auth: opts.desired_state === "running",
  });
  if (
    actorKind === "agent" &&
    opts.desired_state === "running" &&
    !vm.expires_at &&
    authorization?.project_vm_availability_scope !== true
  ) {
    throw Object.assign(
      new Error(
        "agent-started VMs without a deletion deadline require approved project VM start/stop access",
      ),
      { code: 403 },
    );
  }
  const preparedFunding =
    opts.desired_state === "running" && hasCourseVmFunding(vm) && vm.stopped_at
      ? await prepareCourseVmRestart(
          vm,
          normalizeIdempotencyKey(opts.idempotency_key),
          startStopSchedule(vm, opts.stop_after_minutes, actorKind === "agent")
            .stop_at,
        )
      : undefined;
  const next = await requestScheduledVmState({
    vm,
    desired_state: opts.desired_state,
    stop_after_minutes: opts.stop_after_minutes,
    actor_kind: actorKind,
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    prepared_funding: preparedFunding,
    // checked again at the commit, against the committed machine, and
    // serialized with the region's other starts
    quota_admission:
      opts.desired_state === "running" ? startQuotaAdmission(vm) : undefined,
  });
  return publicVm(next);
}

async function startVmLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  stop_after_minutes?: number | null;
  boot_disk_gb?: number;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  if (opts.boot_disk_gb != null) {
    // A VM that gets a new boot disk at every start (a cloud /home VM on
    // Nebius) may choose its size at each start: changed (and repriced, as
    // its running rate includes the disk) by the machine change, on the
    // same machine, while the VM is still stopped.
    const accountId = requireAccount(computeCallerAccountId(opts));
    const vm = await resolveOwned(accountId, opts.id_or_name);
    if (Number(opts.boot_disk_gb) !== vm.boot_disk_gb) {
      await setVmMachineTypeLocal({
        account_id: opts.account_id,
        browser_id: opts.browser_id,
        session_hash: opts.session_hash,
        agent_auth: opts.agent_auth,
        id_or_name: vm.id,
        machine_type: vm.machine_type,
        boot_disk_gb: opts.boot_disk_gb,
        idempotency_key: `${normalizeIdempotencyKey(opts.idempotency_key)}:boot-disk`,
      });
    }
  }
  const { boot_disk_gb: _bootDiskGb, ...stateOpts } = opts;
  const result = await requestState({
    ...stateOpts,
    desired_state: "running",
  });
  // an explicit start gets a fresh set of provisioning attempts, and
  // retries a restore of /home that failed (the VM was stopped for it)
  if (result?.id) {
    await setComputeVmProvisionFailures(result.id, null);
    await clearCloudVolumeRestoreFailure(result.id);
    // (why CoCalc ended it was forgotten by the start itself:
    //  requestScheduledVmState)
  }
  return result;
}

async function stopVmLocal(opts: {
  account_id?: string;
  id_or_name: string;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  return await requestState({ ...opts, desired_state: "stopped" });
}

/** "Save /home now" is refused this soon after the last save attempt
 * (successful or not): a save may mint an R2 credential with the site's
 * token (see run.ts) and scans /home. */
export const CLOUD_HOME_SAVE_COOLDOWN_MS = 60_000;

/** Save a running cloud /home VM's /home now: queues a save work item
 * (never deferred for a checkpoint being written). A save already QUEUED is
 * not repeated; one requested while a save runs is queued and runs after
 * it (the running one may have read /home before the request). Refused
 * within CLOUD_HOME_SAVE_COOLDOWN_MS of the last save attempt. Only for a
 * VM whose current instance completed its restore of /home (else it must
 * not save). Returns the VM with the request's number
 * (cloud_home_save_seq): it is done when cloud_home_status.save_done_seq
 * reaches it. Agents can't call it (the hub API requires an account). */
async function saveCloudHomeLocal(opts: {
  account_id?: string;
  id_or_name: string;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  const vm = await resolveOwned(accountId, opts.id_or_name);
  await resolveVmMutationActor(opts, vm);
  const idempotencyKey = normalizeIdempotencyKey(opts.idempotency_key);
  if (!cloudHomeEnabled(vm)) {
    throw new Error(
      `compute VM '${vm.name}' does not keep /home in cloud storage`,
    );
  }
  if (vm.state !== "ready" || vm.desired_state !== "running") {
    throw new Error(
      `compute VM '${vm.name}' is not running; /home can be saved only while it runs (a stop saves it)`,
    );
  }
  const home = await getVmCloudVolume(vm.id, "home");
  if (!home || !cloudVolumePushAllowed(home, cloudHomeInstance(vm))) {
    throw new Error(
      `/home of compute VM '${vm.name}' hasn't been restored on its current server yet, so it can't be saved`,
    );
  }
  const lastAttempt = Math.max(
    home.last_push_at?.valueOf() ?? 0,
    home.last_push_error_at?.valueOf() ?? 0,
  );
  if (lastAttempt && Date.now() - lastAttempt < CLOUD_HOME_SAVE_COOLDOWN_MS) {
    const seconds = Math.ceil(
      (CLOUD_HOME_SAVE_COOLDOWN_MS - (Date.now() - lastAttempt)) / 1000,
    );
    throw new Error(
      `/home of compute VM '${vm.name}' was saved (or a save was tried) less than a minute ago; try again in ${seconds} s`,
    );
  }
  const seq = await requestCloudHomeSave(vm.id, cloudHomeInstance(vm));
  if (seq == null) {
    throw new Error(
      `/home of compute VM '${vm.name}' hasn't been restored on its current server yet, so it can't be saved`,
    );
  }
  // only a QUEUED save is not repeated (enqueue skips it): a queued
  // periodic save then takes the request (and becomes the owner's)
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "cloud_home_save",
    idempotency_key: `cloud-home-save-now:${vm.id}:${idempotencyKey}`,
    payload: { trigger: "user" },
    dedupe: "queued",
  });
  return { ...(await publicVm(vm)), cloud_home_save_seq: seq };
}

/** "Stop and discard unsaved changes": the owner's explicit choice for a
 * cloud /home VM whose stop waits for them (its final save failed for 30
 * minutes, found someone else's save, or needs an operator). The server is
 * deleted without saving: changes to /home since the last save are lost.
 * Owner only (never an agent), behind fresh auth, recorded as an audit
 * event; refused unless the stop is waiting for the owner. */
async function stopVmDiscardUnsavedLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  if (opts.agent_auth) {
    throw Object.assign(
      new Error("only the VM's owner can discard unsaved /home changes"),
      { code: 403 },
    );
  }
  const accountId = requireAccount(computeCallerAccountId(opts));
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const idempotencyKey = normalizeIdempotencyKey(opts.idempotency_key);
  if (!cloudHomeEnabled(vm)) {
    throw new Error(
      `compute VM '${vm.name}' does not keep /home in cloud storage`,
    );
  }
  await requireComputeOwnerFreshAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
  });
  // the request, its audit event and the stop that acts on it, together;
  // the stop runs now (a queued slow retry is moved up)
  const stopping = vm.desired_state !== "running";
  const recorded = await requestCloudHomeDiscard({
    vm_id: vm.id,
    instance: cloudHomeInstance(vm),
    account_id: accountId,
    audit: {
      owner_account_id: vm.owner_account_id,
      project_id: vm.project_id ?? null,
      idempotency_key: idempotencyKey,
      state: vm.state,
      details: {
        instance_generation: vm.instance_generation,
        error: `${vm.error ?? ""}`.slice(0, 1000),
      },
    },
    stop_work: stopping
      ? {
          idempotency_key: `cloud-home-discard:${vm.id}:${idempotencyKey}`,
          payload: stopWorkGenerations(vm),
        }
      : undefined,
  });
  if (!recorded) {
    throw new Error(
      `compute VM '${vm.name}' has no stop waiting for a decision about unsaved /home changes`,
    );
  }
  // started again meanwhile: stopped now (its reconcile runs the stop)
  const next = stopping
    ? vm
    : await requestScheduledVmState({
        vm,
        desired_state: "stopped",
        actor_kind: "account",
        idempotency_key: idempotencyKey,
      });
  return publicVm(next);
}

/** The owner's cloud /home volumes without a live VM: kept when their VM
 * was deleted, or being deleted (until their stored bytes are removed).
 * Volumes live on the bay that owned their VM: in a multibay cluster this
 * lists every bay's (each bay reports the volumes it owns). */
export async function listCloudVolumes(opts: {
  account_id?: string;
  id?: string;
  after?: string;
  limit?: number;
}): Promise<ComputeCloudVolume[]> {
  const accountId = requireAccount(opts.account_id);
  if (opts.id != null && !isValidUUID(opts.id))
    throw new Error("invalid cloud volume id");
  const page = { id: opts.id, after: opts.after, limit: opts.limit };
  if (routeComputeOwnerRead()) {
    return (await listComputeOwnerCloudVolumes(accountId, page)).map(
      ({ owner_account_id: _owner, ...v }) => v,
    );
  }
  return (await listOwnerCloudVolumes(accountId, page)).map((v) => ({
    id: v.id,
    role: v.role,
    state: v.state,
    owning_bay_id: v.owning_bay_id,
    vm_id: v.vm_id,
    vm_name: v.vm_name,
    detached_at: v.detached_at,
    last_save_at: v.last_save_at,
    created_at: v.created_at,
    delete_requested_at: v.delete_requested_at,
    cleanup_waiting: v.state === "deleting" && !!v.cleanup_error,
    expires_at: v.expires_at,
    renew_days: v.renew_days,
    cursor: v.cursor,
  }));
}

/** Delete a kept cloud /home volume: owner only, fresh auth. It is
 * crypto-shredded at once (the hub's copy of its key deleted); its stored bytes are
 * removed within 7 days (the storage lock). Runs at the volume's owning
 * bay. */
export async function deleteCloudVolume(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  idempotency_key: string;
}): Promise<ComputeCloudVolume[]> {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(opts.account_id);
  if (!isValidUUID(opts.id)) throw new Error("invalid cloud volume id");
  if (
    await routeCloudVolumeMutation("deleteCloudVolume", {
      ...opts,
      account_id: accountId,
    })
  ) {
    // (validated before anything changes: e.g. a key reserved for the system)
    normalizeIdempotencyKey(opts.idempotency_key);
    return await listCloudVolumes({ account_id: accountId });
  }
  await requireComputeOwnerFreshAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
  });
  const result = await deleteKeptCloudVolume({
    id: opts.id,
    owner_account_id: accountId,
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
  });
  if (!result.found) {
    throw Object.assign(new Error("cloud volume not found or access denied"), {
      code: 404,
    });
  }
  return await listCloudVolumes({ account_id: accountId });
}

/** Legacy: "renew" a kept cloud /home volume (owner only, fresh auth).
 * Kept volumes no longer expire (see docs: Deletion); this only clears an
 * expiry set before that. Audited. Runs at the volume's owning bay. */
export async function renewCloudVolume(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id: string;
  idempotency_key: string;
}): Promise<ComputeCloudVolume[]> {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(opts.account_id);
  if (!isValidUUID(opts.id)) throw new Error("invalid cloud volume id");
  if (
    await routeCloudVolumeMutation("renewCloudVolume", {
      ...opts,
      account_id: accountId,
    })
  ) {
    // (validated before anything changes: e.g. a key reserved for the system)
    normalizeIdempotencyKey(opts.idempotency_key);
    return await listCloudVolumes({ account_id: accountId });
  }
  await requireComputeOwnerFreshAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
  });
  const result = await renewKeptCloudVolume({
    id: opts.id,
    owner_account_id: accountId,
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
  });
  if (!result.found) {
    throw Object.assign(new Error("cloud volume not found or access denied"), {
      code: 404,
    });
  }
  return await listCloudVolumes({ account_id: accountId });
}

async function setVmTtlLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  ttl_minutes?: number | null;
  extend_minutes?: number;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  const config = await getComputeVmConfig();
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const { actorKind, projectId } = await resolveVmMutationActor(opts, vm);
  denyCourseVmMutation(vm, "Deletion deadline change");
  if (vm.desired_state === "deleted" || vm.state === "deleting") {
    throw new Error("cannot change the TTL of a deleting VM");
  }
  // (an expired VM was stopped and kept, never deleted: its owner may extend
  //  or clear the deadline, then start it again)
  const hasTtl = Object.prototype.hasOwnProperty.call(opts, "ttl_minutes");
  const hasExtension = opts.extend_minutes != null;
  if (hasTtl === hasExtension) {
    throw new Error("specify exactly one of ttl_minutes or extend_minutes");
  }

  let expiresAt: Date | null;
  if (hasExtension) {
    const minutes = Number(opts.extend_minutes);
    if (!Number.isInteger(minutes) || minutes < 1) {
      throw new Error("extend_minutes must be a positive integer");
    }
    if (!vm.expires_at) {
      throw new Error("this VM has no TTL; use ttl_minutes to set one");
    }
    // (from now when the deadline already passed: an extension always
    //  gives that many minutes)
    expiresAt = new Date(
      Math.max(vm.expires_at.valueOf(), Date.now()) + minutes * 60_000,
    );
  } else if (opts.ttl_minutes == null) {
    expiresAt = null;
  } else {
    const minutes = Number(opts.ttl_minutes);
    if (!Number.isInteger(minutes) || minutes < 5) {
      throw new Error("ttl_minutes must be null or an integer of at least 5");
    }
    expiresAt = new Date(Date.now() + minutes * 60_000);
  }
  if (
    expiresAt &&
    expiresAt.valueOf() > Date.now() + config.max_ttl_minutes * 60_000
  ) {
    throw new Error(
      `the resulting TTL must be at most ${config.max_ttl_minutes} minutes from now`,
    );
  }
  if (actorKind === "agent" && expiresAt == null) {
    throw Object.assign(
      new Error("an agent cannot remove a managed VM deletion deadline"),
      { code: 403 },
    );
  }

  const increasesExposure =
    expiresAt == null ||
    vm.expires_at == null ||
    expiresAt.valueOf() > vm.expires_at.valueOf();
  if (increasesExposure) {
    await requireComputeFunding({
      account_id: accountId,
      action: "start",
      funding_mode: vm.metadata?.billing?.funding_mode,
      provider: vm.provider,
    });
  }

  await authorizeComputeMutation({
    actor: opts,
    action: "billable",
    project_id: projectId,
    vm_id: vm.id,
    request: {
      operation: "set-vm-ttl",
      operation_id: opts.idempotency_key,
      vm_id: vm.id,
      provider: vm.provider,
      machine_class: vm.machine_type,
      funding_mode: vm.funding_mode,
      hourly_usd: Number(
        vm.desired_pricing_model === "spot"
          ? vm.spot_hourly_price
          : vm.on_demand_hourly_price,
      ),
      total_authorized_usd:
        Number(
          vm.desired_pricing_model === "spot"
            ? vm.spot_hourly_price
            : vm.on_demand_hourly_price,
        ) *
        ((expiresAt
          ? Math.max(0, Math.ceil((expiresAt.valueOf() - Date.now()) / 60_000))
          : config.max_ttl_minutes) /
          60),
      ttl_minutes: expiresAt
        ? Math.max(0, Math.ceil((expiresAt.valueOf() - Date.now()) / 60_000))
        : config.max_ttl_minutes,
    },
    require_fresh_auth: true,
  });

  // the deadline, and (for one in the future, or none) forgetting why
  // CoCalc ended the VM, in one statement
  const next = (await setComputeVmExpiresAt(vm.id, expiresAt))!;
  await appendComputeEvent({
    vm: next,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "set_ttl",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    old_state: vm.state,
    new_state: next.state,
    status: "completed",
    details: {
      previous_expires_at: vm.expires_at ?? null,
      expires_at: expiresAt,
      extend_minutes: opts.extend_minutes ?? null,
    },
  });
  return publicVm(next);
}

async function setVmFundingModeLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  funding_mode: "site-funded" | "account-prepaid" | "account-postpaid";
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const { actorKind, projectId } = await resolveVmMutationActor(opts, vm);
  denyCourseVmMutation(vm, "Funding source change");
  if (actorKind === "agent" && !vm.expires_at) {
    throw Object.assign(
      new Error(
        "an agent cannot change funding for a VM without a deletion deadline",
      ),
      { code: 403 },
    );
  }
  const fundingMode = await requireComputeFunding({
    account_id: accountId,
    action: vm.desired_state === "running" ? "start" : "create",
    funding_mode: opts.funding_mode,
    provider: vm.provider,
  });
  const pendingFundingMode = vm.metadata?.billing?.pending_funding_mode;
  if (pendingFundingMode && pendingFundingMode !== fundingMode) {
    throw new Error(
      `compute VM funding transition to '${pendingFundingMode}' is already pending`,
    );
  }
  if (vm.funding_mode === fundingMode && !pendingFundingMode) {
    return publicVm(vm);
  }
  const selectedRate =
    vm.desired_pricing_model === "spot"
      ? vm.spot_hourly_price
      : vm.on_demand_hourly_price;
  await authorizeComputeMutation({
    actor: opts,
    action: "billable",
    project_id: projectId,
    vm_id: vm.id,
    request: {
      operation: "set-vm-funding",
      operation_id: opts.idempotency_key,
      vm_id: vm.id,
      provider: vm.provider,
      machine_class: vm.machine_type,
      funding_mode: fundingMode,
      hourly_usd: Number(selectedRate),
      total_authorized_usd:
        Number(selectedRate) *
        ((vm.expires_at
          ? Math.max(
              0,
              Math.ceil((vm.expires_at.valueOf() - Date.now()) / 60_000),
            )
          : 0) /
          60),
      ttl_minutes: vm.expires_at
        ? Math.max(
            0,
            Math.ceil((vm.expires_at.valueOf() - Date.now()) / 60_000),
          )
        : 0,
    },
    require_fresh_auth: true,
  });
  const next = (await updateComputeVm(vm.id, {
    billing_state: "transitioning",
    metadata: {
      ...vm.metadata,
      billing: {
        ...vm.metadata?.billing,
        pending_funding_mode: fundingMode,
      },
    },
  }))!;
  await appendComputeEvent({
    vm: next,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "funding-mode-change",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    old_state: vm.billing_state,
    new_state: "transitioning",
    status: "requested",
    details: { from: vm.funding_mode, to: fundingMode },
  });
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "funding_transition",
    idempotency_key: opts.idempotency_key,
    payload: { funding_mode: fundingMode },
  });
  return publicVm(next);
}

/** Such a VM may also move to another provider that offers cloud /home on
 * this site (owner decision, Dec 16 2026: any machine on any provider). */
async function assertStoppedVmMayMoveProvider(
  vm: Pick<ComputeVmRow, "provider" | "home_volume_id" | "metadata">,
  provider: ManagedComputeProviderId,
): Promise<void> {
  if (!stoppedVmMayMoveRegion(vm)) {
    throw new Error(
      "only a VM whose /home is in cloud storage can move to another provider",
    );
  }
  const capabilities = getManagedComputeProviderCapabilities(provider);
  // there, too, the VM's stop keeps nothing (effectiveVmCapabilities)
  if (
    !CLOUD_HOME_PROVIDERS.includes(provider) ||
    effectiveVmCapabilities({ ...vm, provider }).stoppedVmKeepsBootDisk
  ) {
    throw new Error(
      `cloud /home isn't available for ${capabilities.label} VMs, so this VM can't move there`,
    );
  }
  if (!(await cloudHomeAvailable())) {
    throw new Error("cloud /home isn't available on this site");
  }
}

async function setVmMachineTypeLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  machine_type: string;
  region?: string;
  provider?: ManagedComputeProviderId;
  provider_platform?: string;
  boot_disk_gb?: number;
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const { actorKind, projectId } = await resolveVmMutationActor(opts, vm);
  denyCourseVmMutation(vm, "Machine or pricing change");
  const stopCleanup = stopCleanupPendingError(vm);
  if (stopCleanup) throw new Error(stopCleanup);
  if (vm.state !== "stopped" || vm.desired_state !== "stopped") {
    throw new Error("stop the VM before changing its machine type");
  }
  const requestedProvider = `${opts.provider ?? ""}`.trim();
  if (requestedProvider && !isManagedComputeProviderId(requestedProvider)) {
    throw new Error(`unknown managed compute provider '${requestedProvider}'`);
  }
  const provider: ManagedComputeProviderId =
    (requestedProvider as ManagedComputeProviderId) || vm.provider;
  const switching = provider !== vm.provider;
  if (switching) {
    await assertStoppedVmMayMoveProvider(vm, provider);
  }
  const region = `${opts.region ?? ""}`.trim() || vm.region;
  const moving = switching || region !== vm.region;
  if (moving && !stoppedVmMayMoveRegion(vm)) {
    throw new Error(
      "only a VM whose /home is in cloud storage can move to another region",
    );
  }
  const pendingCleanup = moving
    ? pendingOldLocationCleanupError(vm)
    : undefined;
  if (pendingCleanup) {
    // (queued again in case its work was lost; a queued one is kept)
    await enqueueComputeWork({
      resource_id: vm.id,
      action: OLD_LOCATION_CLEANUP_ACTION,
      idempotency_key: `cleanup-old-location:${vm.id}:${Date.now()}`,
    });
    throw new Error(pendingCleanup);
  }
  // the VM's own platform, where its provider has them (Nebius)
  const vmPlatform = `${vm.provider_spec?.platform ?? ""}`.trim();
  const requestedPlatformIn = `${opts.provider_platform ?? ""}`.trim();
  const bootDiskRequested = opts.boot_disk_gb != null;
  if (
    vm.machine_type === opts.machine_type &&
    !moving &&
    (!requestedPlatformIn || requestedPlatformIn === vmPlatform) &&
    (!bootDiskRequested || Number(opts.boot_disk_gb) === vm.boot_disk_gb)
  ) {
    return await publicVm(vm);
  }
  assertStoppedVmChangeSupported(vm.provider, "machine type");
  if (switching) assertStoppedVmChangeSupported(provider, "machine type");
  // what holds for this VM on the chosen provider (a cloud /home VM keeps
  // nothing when stopped, so it may take any machine there)
  const vmCapabilities = effectiveVmCapabilities({ ...vm, provider });
  const anyMachine = vmCapabilities.stoppedMachineChange !== "same-gpu";
  const requestedPlatform = requestedPlatformIn;
  if (requestedPlatform && !anyMachine) {
    throw new Error(
      "only a VM that may take any machine can choose its provider platform",
    );
  }
  const machineRequest = {
    account_id: accountId,
    provider,
    region,
    zone: moving ? undefined : (vm.zone ?? undefined),
    machine_type: opts.machine_type,
  };
  // Nebius reuses preset names across GPU platforms. A VM that keeps its
  // GPU configuration stays on its existing platform (enforced below). One
  // that may take any machine names the platform it chose; without one, it
  // stays on its platform if the machine is offered there, else the machine
  // must be unambiguous.
  const pinnedPlatform =
    requestedPlatform || (switching ? undefined : vmPlatform || undefined);
  let machine: ComputeMachine;
  try {
    machine = await getComputeMachine({
      ...machineRequest,
      provider_platform: pinnedPlatform,
    });
  } catch (err) {
    if (!anyMachine || requestedPlatform || !pinnedPlatform) throw err;
    machine = await getComputeMachine(machineRequest);
  }
  if (machine.architecture !== vm.architecture) {
    throw new Error(
      `machine '${machine.machine_type}' has architecture ${machine.architecture}, not ${vm.architecture}`,
    );
  }
  const capabilities = getManagedComputeProviderCapabilities(provider);
  // A VM that has nothing of its instance when stopped can take any machine
  // in the VM's region; others keep the GPU configuration.
  if (
    !anyMachine &&
    ((machine.gpu_type ?? null) !== (vm.gpu_type ?? null) ||
      Number(machine.gpu_count) !== Number(vm.gpu_count))
  ) {
    throw new Error(
      "changing GPU type or count is not supported; select a machine with the same GPU configuration",
    );
  }
  if (
    !COMPUTE_MACHINE_CATALOGS[provider].supportsMachineType(
      machine.machine_type,
    ) ||
    (machine.ram_gb < 8 && machine.machine_type !== "t2a-standard-1")
  ) {
    throw new Error(
      `machine_type '${machine.machine_type}' is not supported for managed compute VMs`,
    );
  }
  // A machine-fixed boot disk follows the machine. A VM whose stop keeps
  // no boot disk gets a new one at every start, so its size is a choice
  // (also at each start) and at least what a new disk needs; one too small
  // for the new machine simply grows, and one coming from a provider whose
  // machine fixed it gets the cloud /home default. A kept disk can't change.
  const freshBootDisk =
    !capabilities.bootDiskFixedByMachine &&
    !vmCapabilities.stoppedVmKeepsBootDisk;
  const minimumBootDiskGb =
    vm.operating_system === "windows"
      ? 50
      : Math.max(
          COMPUTE_MACHINE_CATALOGS[provider].minimumBootDiskGbForMachineChange(
            machine,
          ),
          freshBootDisk ? machine.minimum_boot_disk_gb : 0,
        );
  if (bootDiskRequested && !freshBootDisk) {
    throw new Error(
      "this VM's boot disk size can't be changed: only a VM that gets a new boot disk at every start, of a size it chooses, can",
    );
  }
  const config = await getComputeVmConfig();
  const bootDiskGb = capabilities.bootDiskFixedByMachine
    ? machine.minimum_boot_disk_gb
    : !freshBootDisk
      ? vm.boot_disk_gb
      : bootDiskRequested
        ? Number(opts.boot_disk_gb)
        : Math.max(
            switching &&
              getManagedComputeProviderCapabilities(vm.provider)
                .bootDiskFixedByMachine
              ? Math.min(
                  CLOUD_HOME_DEFAULT_BOOT_DISK_GB,
                  config.max_boot_disk_gb,
                )
              : vm.boot_disk_gb,
            minimumBootDiskGb,
          );
  if (
    bootDiskRequested &&
    (!Number.isInteger(bootDiskGb) ||
      bootDiskGb < minimumBootDiskGb ||
      bootDiskGb > config.max_boot_disk_gb)
  ) {
    throw new Error(
      `boot_disk_gb must be an integer from ${minimumBootDiskGb} to ${config.max_boot_disk_gb} for ${machine.machine_type}`,
    );
  }
  if (!capabilities.bootDiskFixedByMachine && bootDiskGb < minimumBootDiskGb) {
    throw new Error(
      `the existing ${vm.boot_disk_gb} GB boot disk is too small for ${machine.machine_type}; ${minimumBootDiskGb} GB is required`,
    );
  }
  if (vm.desired_pricing_model === "spot" && cloudHomeEnabled(vm)) {
    assertCloudHomeSpotAllowed(provider);
  }
  const spotSupported = computeMachineSupportsSpot(provider, machine);
  if (vm.desired_pricing_model === "spot" && !spotSupported) {
    throw new Error(
      !getManagedComputeProviderCapabilities(provider).supportsSpot
        ? NEBIUS_SPOT_UNAVAILABLE_MESSAGE
        : `${getManagedComputeProviderCapabilities(provider).label} machine '${machine.machine_type}' does not support Spot capacity`,
    );
  }
  // a change to a machine the provider can't run now is refused (keeping
  // the machine, e.g. only resizing the boot disk, is checked at its start)
  if (
    moving ||
    machine.machine_type !== vm.machine_type ||
    `${machine.provider_spec?.platform ?? ""}` !== vmPlatform
  ) {
    await assertComputeMachineQuota({
      provider,
      region,
      machine,
      // its next start creates a boot disk unless the VM keeps its own
      ...(effectiveVmCapabilities({ ...vm, provider }).stoppedVmKeepsBootDisk
        ? {}
        : { new_boot_disk_gb: bootDiskGb }),
      exclude_vm_id: vm.id,
    });
  }
  const rateInput = {
    provider,
    region,
    zone: moving ? null : vm.zone,
    machine_type: machine.machine_type,
    provider_platform: machine.provider_spec?.platform,
    gpu_type: machine.gpu_type ?? undefined,
    gpu_count: machine.gpu_count,
    disk_gb: bootDiskGb,
    disk_type: defaultComputeVolumeDiskType(provider),
    operating_system: vm.operating_system,
  } as const;
  const [customerSpotRate, customerOnDemandRate, customerStoppedRate] =
    await Promise.all([
      estimateDedicatedHostRate({
        ...rateInput,
        pricing_model: "spot",
        billing_state: "running",
      }),
      estimateDedicatedHostRate({
        ...rateInput,
        pricing_model: "on_demand",
        billing_state: "running",
      }),
      estimateStoppedVmRate(
        {
          ...rateInput,
          pricing_model: vm.desired_pricing_model,
          billing_state: "stopped",
        },
        effectiveVmCapabilities({ ...vm, provider }).stoppedVmKeepsBootDisk,
      ),
    ]);
  if (
    (spotSupported && !customerSpotRate) ||
    !customerOnDemandRate ||
    !customerStoppedRate
  ) {
    throw new Error(
      `pricing is unavailable for ${machine.machine_type} in ${region}`,
    );
  }
  const settings = await getServerSettings();
  // a Nebius Spot VM gets a new cap for its new machine (#684)
  let nebiusSpot: NebiusSpotBilling | undefined;
  let customerSpot = customerSpotRate;
  if (
    getManagedComputeProviderCapabilities(provider).spotPricing ===
      "max-price" &&
    vm.desired_pricing_model === "spot"
  ) {
    const priced = await nebiusSpotRunningRate({
      rate_input: rateInput,
      on_demand_rate: customerOnDemandRate,
      settings,
    });
    customerSpot = priced.rate;
    nebiusSpot = priced.spot;
  }
  const spotRate = rateWithProviderCost(
    provider,
    customerSpot ?? customerOnDemandRate,
    settings,
  );
  const onDemandRate = rateWithProviderCost(
    provider,
    customerOnDemandRate,
    settings,
  );
  const stoppedRate = rateWithProviderCost(
    provider,
    customerStoppedRate,
    settings,
  );
  const selectedRate =
    vm.desired_pricing_model === "spot" ? spotRate : onDemandRate;
  const osLicenseHourlyPrice =
    selectedRate.pricing_snapshot.components.find(
      ({ key }) => key === "windows_license",
    )?.hourly_cost_usd ?? "0.000000";
  const remainingTtlMinutes = vm.expires_at
    ? Math.max(0, Math.ceil((vm.expires_at.valueOf() - Date.now()) / 60_000))
    : 0;
  if (switching) {
    // admission is per provider: the account must be allowed to run VMs
    // on the new one (a start checks this again)
    await requireComputeFunding({
      account_id: accountId,
      action: "start",
      funding_mode: vm.funding_mode,
      provider,
    });
  }
  await authorizeComputeMutation({
    actor: opts,
    action: "billable",
    project_id: projectId,
    vm_id: vm.id,
    request: {
      operation: "set-vm-machine-type",
      operation_id: opts.idempotency_key,
      vm_id: vm.id,
      provider,
      machine_class: machine.machine_type,
      funding_mode: vm.funding_mode,
      hourly_usd: Number(selectedRate.hourly_cost_usd),
      total_authorized_usd:
        (Number(selectedRate.hourly_cost_usd) * remainingTtlMinutes) / 60,
      ttl_minutes: remainingTtlMinutes,
    },
    require_fresh_auth: true,
  });
  const providerReset = switching
    ? stoppedVmProviderChangeUpdates(vm, provider, config.environment)
    : undefined;
  // anything of the VM left where it was is deleted by work the move does
  // not wait for; the boot disk id recorded there means nothing elsewhere
  const oldLocationCleanup = oldLocationCleanupForMove(vm, {
    provider,
    region,
  });
  const baseMetadata = providerReset?.metadata ?? vm.metadata;
  const movedMetadata = oldLocationCleanup
    ? {
        ...baseMetadata,
        ...(baseMetadata?.runtime
          ? { runtime: withoutBootDiskId(baseMetadata.runtime) }
          : {}),
        old_location_cleanup: oldLocationCleanup,
      }
    : baseMetadata;
  // committed only if no start (or other change) committed since `vm` was
  // read, with the work deleting what is left where it was
  const next = await commitStoppedVmChange({
    vm,
    work: oldLocationCleanup
      ? {
          action: OLD_LOCATION_CLEANUP_ACTION,
          idempotency_key: `cleanup-old-location:${vm.id}:${normalizeIdempotencyKey(opts.idempotency_key)}`,
        }
      : undefined,
    updates: {
      ...providerReset,
      ...(moving ? { region, zone: null } : {}),
      machine_type: machine.machine_type,
      boot_disk_gb: bootDiskGb,
      cpu: machine.cpu,
      ram_gb: machine.ram_gb,
      gpu_type: machine.gpu_type,
      gpu_count: machine.gpu_count,
      provider_spec: {
        ...machine.provider_spec,
        operating_system: vm.operating_system,
        operating_system_version: vm.operating_system_version,
      },
      os_license_hourly_price: `${osLicenseHourlyPrice}`,
      spot_hourly_price: `${spotRate.hourly_cost_usd}`,
      on_demand_hourly_price: `${onDemandRate.hourly_cost_usd}`,
      metadata: {
        ...movedMetadata,
        machine: { cpu: machine.cpu, ram_gb: machine.ram_gb },
        billing: {
          ...vm.metadata?.billing,
          spot_supported: spotSupported,
          running_rates: {
            spot: spotRate,
            on_demand: onDemandRate,
          },
          stopped_rate: stoppedRate,
          // a cap from the previous machine no longer matches the Spot rate
          nebius_spot: nebiusSpot,
        },
      },
    },
  });
  await appendComputeEvent({
    vm: next,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "machine-type-change",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    old_state: vm.state,
    new_state: next.state,
    status: "completed",
    details: {
      from: vm.machine_type,
      to: machine.machine_type,
      ...(moving ? { from_region: vm.region, to_region: region } : {}),
      ...(switching
        ? { from_provider: vm.provider, to_provider: provider }
        : {}),
      hourly_cost_usd: selectedRate.hourly_cost_usd,
    },
  });
  return await publicVm(next);
}

function withoutBootDiskId(runtime: Record<string, any>): Record<string, any> {
  const { boot: _boot, ...diskIds } = runtime.diskIds ?? {};
  return { ...runtime, diskIds };
}

async function setVmPricingModelLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  pricing_model: "spot" | "on_demand";
  idempotency_key: string;
  agent_auth?: ComputeAgentAuth;
}) {
  // (validated before anything changes: e.g. a key reserved for the system)
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(computeCallerAccountId(opts));
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const { actorKind, projectId } = await resolveVmMutationActor(opts, vm);
  if (vm.state !== "stopped" || vm.desired_state !== "stopped") {
    throw new Error("stop the VM before changing its pricing model");
  }
  denyCourseVmMutation(vm, "Pricing change");
  if (opts.pricing_model !== "spot" && opts.pricing_model !== "on_demand") {
    throw new Error("pricing_model must be spot or on_demand");
  }
  if (vm.desired_pricing_model === opts.pricing_model) {
    return await publicVm(vm);
  }
  assertStoppedVmChangeSupported(vm.provider, "pricing model");
  if (opts.pricing_model === "spot" && cloudHomeEnabled(vm)) {
    assertCloudHomeSpotAllowed(vm.provider);
  }
  if (
    opts.pricing_model === "spot" &&
    !getManagedComputeProviderCapabilities(vm.provider).supportsSpot
  ) {
    // a VM created earlier may still record spot_supported: true
    throw new Error(NEBIUS_SPOT_UNAVAILABLE_MESSAGE);
  }
  if (
    opts.pricing_model === "spot" &&
    vm.metadata?.billing?.spot_supported === false
  ) {
    throw new Error(`machine '${vm.machine_type}' does not support Spot`);
  }
  // Switching a stopped Nebius VM to Spot sets a new cap and Spot rate from a
  // live quote (#684); the stored Spot rate may be the daily catalog's.
  let nebiusSpotUpdate:
    | { spot_hourly_price: string; metadata: ComputeVmRow["metadata"] }
    | undefined;
  if (
    opts.pricing_model === "spot" &&
    getManagedComputeProviderCapabilities(vm.provider).spotPricing ===
      "max-price"
  ) {
    const onDemand = vm.metadata?.billing?.running_rates?.on_demand;
    if (!onDemand) {
      throw new Error(`pricing is unavailable for '${vm.machine_type}'`);
    }
    const settings = await getServerSettings();
    const priced = await nebiusSpotRunningRate({
      rate_input: {
        provider: vm.provider,
        region: vm.region,
        zone: vm.zone,
        machine_type: vm.machine_type,
        provider_platform: vm.provider_spec?.platform,
        gpu_type: vm.gpu_type ?? undefined,
        gpu_count: vm.gpu_count,
        disk_gb: vm.boot_disk_gb,
        disk_type: defaultComputeVolumeDiskType(vm.provider),
        operating_system: vm.operating_system,
      },
      on_demand_rate: onDemand,
      settings,
    });
    const spotRate = rateWithProviderCost(vm.provider, priced.rate, settings);
    nebiusSpotUpdate = {
      spot_hourly_price: `${spotRate.hourly_cost_usd}`,
      metadata: {
        ...vm.metadata,
        billing: {
          ...vm.metadata?.billing,
          running_rates: {
            ...vm.metadata?.billing?.running_rates,
            spot: spotRate,
          },
          nebius_spot: priced.spot,
        },
      },
    };
  }
  const hourlyRate = Number(
    opts.pricing_model === "spot"
      ? (nebiusSpotUpdate?.spot_hourly_price ?? vm.spot_hourly_price)
      : vm.on_demand_hourly_price,
  );
  if (!Number.isFinite(hourlyRate) || hourlyRate < 0) {
    throw new Error(`pricing is unavailable for '${vm.machine_type}'`);
  }
  await authorizeComputeMutation({
    actor: opts,
    action: "billable",
    project_id: projectId,
    vm_id: vm.id,
    request: {
      operation: "change-vm-pricing",
      operation_id: opts.idempotency_key,
      provider: vm.provider,
      machine_class: vm.machine_type,
      funding_mode: vm.funding_mode,
      hourly_usd: hourlyRate,
      total_authorized_usd: hourlyRate * 24,
    },
    require_fresh_auth: true,
  });
  const next = (await updateComputeVm(vm.id, {
    ...(nebiusSpotUpdate ?? {}),
    desired_pricing_model: opts.pricing_model,
    effective_pricing_model: opts.pricing_model,
    spot_recovery_state: { phase: "idle" },
    error: null,
  }))!;
  await appendComputeEvent({
    vm: next,
    actor_account_id: accountId,
    actor_kind: actorKind,
    action: "pricing-model-change",
    idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    old_state: vm.desired_pricing_model,
    new_state: opts.pricing_model,
    status: "success",
    details: { from: vm.desired_pricing_model, to: opts.pricing_model },
  });
  return publicVm(next);
}

/** A request to keep a cloud drive when its VM is deleted (an old client,
 * CLI or approval): refused before anything changes. */
export const CLOUD_HOME_KEEP_REMOVED =
  "Keep /home was removed: deleting a VM with a cloud drive deletes the drive. To keep /home, stop the VM instead (a stopped VM keeps its drive). Nothing was changed.";

async function deleteVmLocal(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  id_or_name: string;
  idempotency_key: string;
  /** a cloud-drive VM's /home: "delete", required (deleting the VM always
   * deletes its drive; "keep" was removed, William Dec 18 2026) */
  cloud_home?: CloudHomeOnVmDelete;
  agent_auth?: ComputeAgentAuth;
}) {
  // (checked before anything changes: also refuses a reserved system key)
  normalizeIdempotencyKey(opts.idempotency_key);
  if (opts.cloud_home === "keep") {
    // (an old client, CLI or approval: never reinterpreted as a delete)
    throw Object.assign(new Error(CLOUD_HOME_KEEP_REMOVED), { code: 400 });
  }
  if (opts.cloud_home != null && opts.cloud_home !== "delete") {
    throw new Error("cloud_home must be 'delete'");
  }
  const accountId = requireAccount(computeCallerAccountId(opts));
  const vm = await resolveOwned(accountId, opts.id_or_name);
  const { actorKind, projectId } = await resolveVmMutationActor(opts, vm);
  // deleting a cloud-drive VM deletes its drive: never assumed, from the
  // owner or an agent alike; the request must say cloud_home: "delete"
  // (and an agent's approval names it), before anything changes
  const cloudHome: CloudHomeOnVmDelete | undefined = cloudHomeEnabled(vm)
    ? opts.cloud_home
    : undefined;
  if (cloudHomeEnabled(vm) && cloudHome !== "delete") {
    throw new Error(
      `compute VM '${vm.name}' has a cloud drive (/home): deleting the VM deletes the drive, permanently. To confirm, say cloud_home: 'delete'. To keep /home, stop the VM instead.`,
    );
  }
  await authorizeComputeMutation({
    actor: opts,
    action: "destructive",
    project_id: projectId,
    vm_id: vm.id,
    request: {
      operation: "delete-vm",
      operation_id: opts.idempotency_key,
      vm_id: vm.id,
      ...(cloudHome ? { cloud_home: cloudHome } : {}),
    },
    require_fresh_auth: true,
  });
  // A cloud /home VM: the decision (made once) and the crypto-shred of its
  // /home (or the record that the owner keeps it) commit together.
  let replay = false;
  let next: ComputeVmRow;
  if (cloudHome) {
    const recorded = await recordVmDeletion({
      vm_id: vm.id,
      cloud_home: cloudHome,
      actor_account_id: accountId,
      actor_kind: actorKind,
      idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
    });
    next = recorded.vm;
    replay = recorded.replay;
  } else {
    // an explicit deletion: never turned back into a stop
    const marked = await markComputeVmDeleteRequested(vm.id, actorKind);
    if (!marked) throw new Error("VM not found");
    next = marked;
  }
  if (!replay) {
    await appendComputeEvent({
      vm: next,
      actor_account_id: accountId,
      actor_kind: actorKind,
      action: "delete",
      idempotency_key: normalizeIdempotencyKey(opts.idempotency_key),
      old_state: vm.state,
      new_state: "deleting",
      status: "requested",
      ...(cloudHome ? { details: { cloud_home: cloudHome } } : {}),
    });
  }
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "delete",
    idempotency_key: opts.idempotency_key,
  });
  return publicVm(next);
}

export async function startVm(opts: Parameters<typeof startVmLocal>[0]) {
  return (
    (await routeComputeOwnerMutation("startVm", opts)) ?? startVmLocal(opts)
  );
}
export async function stopVm(opts: Parameters<typeof stopVmLocal>[0]) {
  return (await routeComputeOwnerMutation("stopVm", opts)) ?? stopVmLocal(opts);
}
export async function saveCloudHome(
  opts: Parameters<typeof saveCloudHomeLocal>[0],
) {
  return (
    (await routeComputeOwnerMutation("saveCloudHome", opts)) ??
    saveCloudHomeLocal(opts)
  );
}
export async function stopVmDiscardUnsaved(
  opts: Parameters<typeof stopVmDiscardUnsavedLocal>[0],
) {
  return (
    (await routeComputeOwnerMutation("stopVmDiscardUnsaved", opts)) ??
    stopVmDiscardUnsavedLocal(opts)
  );
}
export async function deleteVm(opts: Parameters<typeof deleteVmLocal>[0]) {
  return (
    (await routeComputeOwnerMutation("deleteVm", opts)) ?? deleteVmLocal(opts)
  );
}
/** A course VM whose deletion deadline passed (CoCalc stopped and kept
 * it): its course payer, or an admin, gives it a new deadline within the
 * course funding. On the VM's owning bay only (cross-bay routing is a
 * follow-up); agents are refused. Returns only the VM id and its new
 * deadline (the caller isn't the VM's owner). */
export async function recoverCourseVmDeadline(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  agent_auth?: ComputeAgentAuth;
  id: string;
  /** ISO time; omitted or null: the course funding's end */
  until?: string | null;
  idempotency_key: string;
}): Promise<{ id: string; expires_at: string | null }> {
  // (refused before anything is read or changed)
  if (opts.agent_auth) {
    throw Object.assign(
      new Error("an agent cannot change a course VM's deletion deadline"),
      { code: 403 },
    );
  }
  normalizeIdempotencyKey(opts.idempotency_key);
  const accountId = requireAccount(opts.account_id);
  if (!isValidUUID(opts.id)) throw new Error("invalid VM id");
  const until = opts.until == null ? null : new Date(`${opts.until}`);
  if (until && !Number.isFinite(until.valueOf())) {
    throw new Error("until must be a time");
  }
  await requireComputeOwnerFreshAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
  });
  const { recoverCourseVmDeadline: recover } =
    await import("@cocalc/server/compute/funding/course-vm-recovery");
  const vm = await recover({
    account_id: accountId,
    vm_id: opts.id,
    until,
    idempotency_key: opts.idempotency_key,
  });
  return {
    id: vm.id,
    expires_at: vm.expires_at ? new Date(vm.expires_at).toISOString() : null,
  };
}

export async function setVmTtl(opts: Parameters<typeof setVmTtlLocal>[0]) {
  return (
    (await routeComputeOwnerMutation("setVmTtl", opts)) ?? setVmTtlLocal(opts)
  );
}
export async function setVmFundingMode(
  opts: Parameters<typeof setVmFundingModeLocal>[0],
) {
  return (
    (await routeComputeOwnerMutation("setVmFundingMode", opts)) ??
    setVmFundingModeLocal(opts)
  );
}
export async function setVmMachineType(
  opts: Parameters<typeof setVmMachineTypeLocal>[0],
) {
  return (
    (await routeComputeOwnerMutation("setVmMachineType", opts)) ??
    setVmMachineTypeLocal(opts)
  );
}
export async function setVmPricingModel(
  opts: Parameters<typeof setVmPricingModelLocal>[0],
) {
  return (
    (await routeComputeOwnerMutation("setVmPricingModel", opts)) ??
    setVmPricingModelLocal(opts)
  );
}
export async function resizeVolume(
  opts: Parameters<typeof resizeVolumeLocal>[0],
) {
  return (
    (await routeComputeOwnerMutation("resizeVolume", opts)) ??
    resizeVolumeLocal(opts)
  );
}
export async function setVolumeFundingMode(
  opts: Parameters<typeof setVolumeFundingModeLocal>[0],
) {
  return (
    (await routeComputeOwnerMutation("setVolumeFundingMode", opts)) ??
    setVolumeFundingModeLocal(opts)
  );
}
export async function deleteVolume(
  opts: Parameters<typeof deleteVolumeLocal>[0],
) {
  return (
    (await routeComputeOwnerMutation("deleteVolume", opts)) ??
    deleteVolumeLocal(opts)
  );
}

export async function listOrphans(opts: {
  account_id?: string;
  include_resolved?: boolean;
}) {
  const accountId = requireAccount(opts.account_id);
  if (!(await isAdmin(accountId))) throw new Error("not authorized");
  return await listComputeOrphans({
    include_resolved: opts.include_resolved === true,
  });
}

export async function listProviderQuotas(opts: {
  account_id?: string;
  provider: ManagedComputeProviderId;
}): Promise<ComputeProviderQuota[]> {
  const accountId = requireAccount(opts.account_id);
  if (!(await isAdmin(accountId))) throw new Error("not authorized");
  const list = MANAGED_COMPUTE_PROVIDER_IDS.includes(opts.provider)
    ? COMPUTE_MACHINE_CATALOGS[opts.provider].listQuotas
    : undefined;
  if (!list) {
    throw new Error(`quotas can't be listed for provider '${opts.provider}'`);
  }
  return (await list()).sort(
    (a, b) => a.region.localeCompare(b.region) || a.name.localeCompare(b.name),
  );
}

export async function listAgentGrants(opts: {
  account_id?: string;
  project_id: string;
  include_expired?: boolean;
}) {
  const accountId = requireAccount(opts.account_id);
  await requireProjectMembership(accountId, opts.project_id);
  return await listAgentComputeGrants({
    account_id: accountId,
    project_id: opts.project_id,
    include_expired: opts.include_expired,
  });
}

export async function approveAgentGrant(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  grant_id: string;
  operation_id: string;
  request_revision: string;
}) {
  const accountId = requireAccount(opts.account_id);
  await requireDangerousSessionAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
    require_second_factor: "if_enabled",
  });
  const grant = await approveAgentComputeGrant({
    account_id: accountId,
    grant_id: opts.grant_id,
    operation_id: opts.operation_id,
    request_revision: opts.request_revision,
  });
  await centralLog({
    event: "managed_compute_agent_grant_approved",
    value: {
      account_id: accountId,
      grant_id: grant.grant_id,
      project_id: grant.project_id,
      allowed_actions: grant.allowed_actions,
      allowed_vm_ids: grant.allowed_vm_ids,
      expires_at: grant.expires_at,
    },
  });
  return grant;
}

export async function revokeAgentGrant(opts: {
  account_id?: string;
  grant_id: string;
}) {
  const accountId = requireAccount(opts.account_id);
  await revokeAgentComputeGrant({
    account_id: accountId,
    grant_id: opts.grant_id,
  });
}

export async function resolveOrphan(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  orphan_id: string;
  action: "stop" | "delete" | "ignore";
}) {
  const accountId = requireAccount(opts.account_id);
  if (!(await isAdmin(accountId))) throw new Error("not authorized");
  await requireDangerousSessionAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
    require_second_factor: "if_enabled",
  });
  const orphan = (await listComputeOrphans({ include_resolved: true })).find(
    ({ id }) => id === opts.orphan_id,
  );
  if (!orphan) throw new Error("managed compute orphan not found");
  if (!["stop", "delete", "ignore"].includes(opts.action)) {
    throw new Error("invalid managed compute orphan resolution action");
  }
  await centralLog({
    event: "managed_compute_orphan_resolution",
    value: {
      account_id: accountId,
      orphan_id: orphan.id,
      provider: orphan.provider,
      resource_type: orphan.resource_type,
      resource_id: orphan.resource_id,
      action: opts.action,
      status: "requested",
    },
  });
  const resource = {
    provider: orphan.provider as ManagedComputeProviderId,
    resource_id: orphan.resource_id,
    resource_name: orphan.resource_name,
    region: orphan.region,
    zone: orphan.zone,
  };
  if (opts.action === "ignore") {
    await updateComputeOrphan(orphan.id, {
      state: "ignored",
      resolved_at: new Date(),
      last_error: null,
    });
  } else if (opts.action === "stop") {
    if (
      orphan.resource_type !== "instance" ||
      orphan.provider === "cloudflare"
    ) {
      throw new Error("only orphan instances can be stopped");
    }
    await stopOrphanProviderComputeInstance(resource);
    await updateComputeOrphan(orphan.id, {
      state: "stopped",
      stopped_at: new Date(),
      last_error: null,
    });
  } else if (orphan.resource_type === "instance") {
    if (orphan.provider === "cloudflare") throw new Error("invalid provider");
    await deleteOrphanProviderComputeInstance(resource);
    await updateComputeOrphan(orphan.id, {
      state: "deleted",
      resolved_at: new Date(),
      last_error: null,
    });
  } else if (orphan.resource_type === "boot_disk") {
    if (orphan.provider === "cloudflare") throw new Error("invalid provider");
    await deleteOrphanProviderComputeBootDisk(resource);
    await updateComputeOrphan(orphan.id, {
      state: "deleted",
      resolved_at: new Date(),
      last_error: null,
    });
  } else if (orphan.resource_type === "address") {
    if (orphan.provider === "cloudflare") throw new Error("invalid provider");
    await deleteOrphanProviderComputeAddress(resource);
    await updateComputeOrphan(orphan.id, {
      state: "deleted",
      resolved_at: new Date(),
      last_error: null,
    });
  } else {
    await deleteHostDns({
      record_id: orphan.resource_id,
      name: orphan.resource_name,
    });
    await updateComputeOrphan(orphan.id, {
      state: "deleted",
      resolved_at: new Date(),
      last_error: null,
    });
  }
  await centralLog({
    event: "managed_compute_orphan_resolution",
    value: {
      account_id: accountId,
      orphan_id: orphan.id,
      action: opts.action,
      status: "completed",
    },
  });
  const resolved = (await listComputeOrphans({ include_resolved: true })).find(
    ({ id }) => id === orphan.id,
  );
  if (!resolved) throw new Error("managed compute orphan audit row vanished");
  return resolved;
}

/** Site admins: settle a volume that never became ready and failed, after
 * checking the provider's console that no disk was made for it (see
 * settleNeverCreatedComputeVolume). On the bay that owns it; audited. */
export async function settleNeverCreatedCloudVolume(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  bay_id: string;
  volume_id: string;
  evidence: {
    provider: string;
    region: string;
    searched: string;
    checked_at: string;
    note?: string;
  };
}): Promise<{ volume_id: string; state: string; billing_closed: boolean }> {
  const accountId = requireAccount(opts.account_id);
  if (!(await isAdmin(accountId))) throw new Error("not authorized");
  const { cloudVolumeRouteAddress } =
    await import("@cocalc/conat/hub/api/routes");
  const address = cloudVolumeRouteAddress([opts]);
  if (!address || address.bay_id !== getConfiguredBayId()) {
    throw new Error(
      "a volume is settled on the bay that owns it, addressed by that bay and the volume's id",
    );
  }
  await requireDangerousSessionAuth({
    account_id: accountId,
    browser_id: opts.browser_id,
    session_hash: opts.session_hash,
    require_second_factor: "if_enabled",
  });
  const log = async (value: Record<string, unknown>) =>
    await centralLog({
      event: "managed_compute_volume_settle_never_created",
      value: { account_id: accountId, volume_id: opts.volume_id, ...value },
    });
  await log({ status: "requested", evidence: opts.evidence ?? null });
  const { settleNeverCreatedComputeVolume, SettleNeverCreatedRefused } =
    await import("@cocalc/server/compute/worker");
  try {
    const { volume, billing_closed } = await settleNeverCreatedComputeVolume({
      volume_id: opts.volume_id,
      actor_account_id: accountId,
      evidence: opts.evidence,
    });
    await log({ status: "completed", billing_closed });
    return { volume_id: volume.id, state: volume.state, billing_closed };
  } catch (err) {
    // (a refusal changed nothing; any other failure is logged as such: the
    //  deletion and its audit event commit together or not at all)
    await log({
      status: err instanceof SettleNeverCreatedRefused ? "refused" : "failed",
      error: `${err}`.slice(0, 1000),
    });
    throw err;
  }
}

/** Site admins: a dry run of the repair of a cloud /home volume's saved
 * copy, on the bay that owns it (compute/cloud-home/repair-rpc.ts). */
export async function planCloudVolumeRepair(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  bay_id: string;
  volume_id: string;
}) {
  const { planCloudVolumeRepair } =
    await import("@cocalc/server/compute/cloud-home/repair-rpc");
  return await planCloudVolumeRepair(opts);
}

/** Site admins: a repair plan, for the admin who asked for it. */
export async function getCloudVolumeRepairPlan(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  bay_id: string;
  volume_id: string;
  plan_id: string;
}) {
  const { getCloudVolumeRepairPlanRpc } =
    await import("@cocalc/server/compute/cloud-home/repair-rpc");
  return await getCloudVolumeRepairPlanRpc(opts);
}

/** Applying a repair plan: refused ("apply-unavailable") in this version. */
export async function applyCloudVolumeRepairPlan(opts: {
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  bay_id: string;
  volume_id: string;
  plan_id: string;
}): Promise<never> {
  const { applyCloudVolumeRepairPlan } =
    await import("@cocalc/server/compute/cloud-home/repair-rpc");
  return await applyCloudVolumeRepairPlan(opts);
}
