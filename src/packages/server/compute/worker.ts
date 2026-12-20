/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  boundedPendingRetry,
  pendingSince,
  PROVIDER_PENDING_KEY,
  ProviderVolumeObservedError,
  RetryableComputeWorkError,
  UNKNOWN_CREATE_OUTCOME_STATE,
  ProviderSightingUnrecordedError,
  PROVIDER_SEEN_UNRECORDED_KEY,
  PENDING_RETRY_FIRST_MS,
  PENDING_RETRY_MAX_MS,
} from "./retryable-error";

// (after this many failed attempts to record a sighting, an operator is told)
const SIGHTING_RECORD_ALERT_ATTEMPTS = 3;
import {
  effectiveVmCapabilities,
  getManagedComputeProviderCapabilities,
  isComputeVmProviderEnabled,
  isManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { nebiusSpotPriceStopMessage } from "@cocalc/util/nebius-spot-pricing";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import getLogger from "@cocalc/backend/logger";
import getPool, { withSessionAdvisoryLock } from "@cocalc/database/pool";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { nextCalendarMonthStartAfter } from "@cocalc/server/purchases/billing-period";
import type { HostRuntime, RemoteInstance } from "@cocalc/cloud";
import {
  computeSpotRetryDelayMs,
  DEFAULT_SPOT_RECOVERY_POLICY,
  normalizeSpotRecoveryPolicy,
  normalizeSpotRecoveryState,
  recordProviderSpotPreemption,
  spotProbeIntervalMs,
  spotStandardHoldIsActive,
} from "@cocalc/server/cloud/spot-restore";
import {
  appendComputeEvent,
  claimComputeWork,
  enqueueComputeReconciliation,
  enqueueComputeEmergencyStops,
  enqueueComputeWork,
  insertProviderSightingWork,
  RECORD_PROVIDER_SIGHTING_ACTION,
  requeueComputeWorkWithPayload,
  BILLING_STOP_KEY,
  enqueueExpiredComputeVms,
  listExpiredStopsGivenUp,
  markExpiredStopGivenUp,
  LEASE_EXPIRED_STOP_RETRY_LIMIT,
  revertLegacySystemDeletions,
  revertLegacySystemVolumeDeletions,
  decideVmDeletion,
  decideVolumeDeletion,
  finishComputeWork,
  heartbeatComputeWork,
  renewCurrentComputeWorkLease,
  getComputeVmById,
  computeInstanceGenerationEnded,
  insertComputeInstance,
  listComputeVmsForBillingEnforcement,
  listComputeVmsForEgressMetering,
  listComputeVmsForInventory,
  updateComputeInstance,
  updateComputeVmProviderObservation,
  setComputeVmProvisionFailures,
  clearComputeVmBootDiskId,
  clearComputeVmOldLocationCleanup,
  markComputeVmStopCleanupPending,
  stopCleanupPending,
  type ComputeVmStopCleanupPending,
  updateComputeVmEgressMetadata,
  updateComputeVm,
  updateComputeVmIf,
} from "./db";
import {
  ComputeWorkLeaseLostError,
  markCurrentComputeWorkLeaseCompleted,
  markCurrentComputeWorkLeaseLost,
  runWithComputeWorkLease,
} from "./work-lease";
import { getComputeVmConfig } from "./config";
import { processVmPersonalFundingHandoffs } from "./funding/vm-personal";
import { recoverTerminalCourseVmFunding } from "./funding/vm-worker-recovery";
import {
  computeResourceIsOwned,
  computeVmDnsLabelIsOwned,
} from "./resource-names";
import { finalizeSettledCourseFundingPools } from "./funding/pool-lifecycle-worker";
import {
  deliverComputeResourceNotices,
  notifyComputeVmOwner,
} from "./funding/resource-notices";
import {
  hasCourseVmFunding,
  denyCourseVmMutation,
  meterCourseVm,
  meterCourseVmEgress,
  observeCourseVmLiveEgress,
  enforceCourseVmFunding,
  refreshCourseVmForProvider,
  reserveCourseVmLaunch,
  queueCourseVmEnforcement,
  enqueueCourseFundingDeadlines,
} from "./funding/vm-funding";
import {
  createProviderComputeVm,
  deleteOrphanProviderComputeAddress,
  deleteOrphanProviderComputeBootDisk,
  deleteOrphanProviderComputeInstance,
  attachProviderComputeHomeVolume,
  deleteProviderComputeVolume,
  mountProviderComputeHomeVolume,
  providerComputeSshHost,
  providerComputeSshPort,
  managedVmHostIdentityIsEphemeral,
  sshPortArgs,
  deleteProviderComputeBootDisk,
  deleteProviderComputeVm,
  detachNebiusComputeVmForIntentionalStop,
  ensureProviderComputeVolume,
  ensureProviderComputePublicAddress,
  ensureProviderComputePublicAddressAttached,
  ensureProviderComputeSshAccess,
  inspectProviderComputeVm,
  inspectProviderComputeVolume,
  providerComputeVolumeSettlementAbsent,
  getProviderComputePublicEgressBytes,
  listProviderComputeInventory,
  nebiusComputeInstanceReplacementReason,
  nebiusComputeSpotPriceStopCap,
  probeProviderComputeSpot,
  isProviderTurnedOffError,
  releaseProviderComputePublicAddress,
  replaceProviderComputeInstance,
  resizeProviderComputeVolume,
  setProviderComputeMachineType,
  setProviderComputePricing,
  startProviderComputeVm,
  stopDeletesKeptBootDisk,
  stopProviderComputeVm,
  stopOrphanProviderComputeInstance,
  providerComputeInstancesLeft,
  deleteProviderComputeInstanceLeft,
} from "./provider";
import { isComputeVmV2, isComputeVolumeV2 } from "./contract";
import {
  OLD_LOCATION_CLEANUP_ACTION,
  type OldLocationCleanup,
} from "./cloud-home/vm-move";
import { getComputeProviderAdapter } from "./providers";
import {
  isComputeCapacityError,
  isComputeQuotaError,
  noCapacityText,
  type ComputeCapacityError,
} from "./providers/types";
import { capacitySuggestionFor } from "./capacity";
import {
  assertStoppedVmChangeSupported,
  INCOMPLETE_STOP_ERROR,
  INCOMPLETE_STOP_RETRY_LIMIT,
  incompleteStopAttempts,
  incompleteStopDecision,
  providerStopIncomplete,
} from "./provider-change-modes";
import {
  hasCourseVolumeFunding,
  reserveCourseVolume,
  refreshCourseVolumeForProvider,
  meterCourseVolume,
  enforceCourseVolumeFunding,
  endCourseVolumeService,
  enqueueCourseVolumeDeadlines,
  requireCourseVolumeService,
} from "./funding/volume-funding";
import { recordCourseVolumeGrowth } from "./funding/volume-growth";
import {
  recoverCourseVolumeFunding,
  recoverTerminalCourseVolumeFunding,
} from "./funding/volume-recovery";
import { detachProviderComputeHomeVolume } from "./provider";
import {
  deleteHostDns,
  ensureUnproxiedAddressDns,
  listManagedVmDnsRecords,
} from "@cocalc/server/cloud/dns";
import {
  deleteComputeVmSshIdentity,
  deleteSshIdentitiesOfDeletedComputeVms,
  sweepComputeVmSshIdentityTempDirs,
  withComputeVmControllerIdentity,
} from "./vm-ssh-identity";
import {
  cloudHomeEnabled,
  cloudHomeFinalSaveStartedAt,
  cloudHomeInstanceGone,
  cloudHomeStopCancelled,
  cloudHomeStopWaitsForOwner,
  cloudHomeVmsDueForSave,
  flagOverdueCloudHomeSaves,
  CloudHomeRestoreError,
  CloudHomeStopError,
  recordCloudHomeSaveError,
  saveCloudHomeBeforeStop,
  saveCloudHomeNow,
  startCloudHome,
  type CloudHomeFinalSaveResult,
} from "./cloud-home/lifecycle";
import {
  CLOUD_HOME_ON_DELETE_KEY,
  cleanupDeletedCloudVolumes,
  detachCloudVolumesOfDeletedVm,
} from "./cloud-home/deletion";
import { maintainKeptCloudVolumes } from "./cloud-home/expiry";
import { sweepDeletedAccountCompute } from "./cloud-home/account-sweep";
import { runCloudVolumeRetention } from "./cloud-home/retention";
import { sweepCloudVolumeRepairAlerts } from "./cloud-home/repair-alerts";
import { flushRepairRefusalSummaries } from "./cloud-home/repair-refusals";
import {
  REPAIR_APPLY_ACTION,
  REPAIR_PLAN_ACTION,
  runCloudVolumeRepairWork,
} from "./cloud-home/repair-plan";
import {
  refreshVmHomeBuckets,
  VMHOME_BUCKET_CHECK_INTERVAL_MS,
} from "./cloud-home/buckets";
import { cloudHomeHubStartup } from "./cloud-home/health";
import {
  STOP_PUSH_RETRY_MS,
  STOP_PUSH_SLOW_RETRY_MS,
  stopDecision,
} from "./cloud-home/policy";
import { syncManagedVmProjectSshConfig } from "@cocalc/server/projects/managed-vm-ssh-config";
import type { ComputeVmRow, ComputeVolumeRow, ComputeWorkRow } from "./types";
import type { ComputeVmProjectAccessRow } from "./types";
import {
  listComputeVmProjectAccess,
  updateComputeVmProjectAccessState,
} from "./project-access";
import { effectiveComputeVolumeSizeGb } from "./volume-size";
import {
  ensureComputeWorkQueueSchema,
  ensureComputeScheduledStopSchema,
} from "./schema";
import {
  enqueueScheduledComputeStops,
  lockedStopIntent,
  stopIntentHolds,
  stopWorkGenerations,
  stopWorkGenerationsFromPayload,
  type StopWorkGenerations,
} from "./scheduled-stop";
import {
  closeDedicatedHostPurchaseSessionForAccount,
  recordDedicatedHostMeteredUsageForAccount,
  reconcileDedicatedHostPurchaseSessionForAccount,
} from "@cocalc/server/project-host/spend";
import {
  applyDedicatedHostFundingModeOverride,
  getDedicatedHostPolicySnapshotForAccount,
  selectDedicatedHostFundingLane,
} from "@cocalc/server/project-host/admission";
import { evaluateDedicatedHostBillingEnforcement } from "@cocalc/server/project-host/spend-enforcement";
import {
  appendComputeVolumeEvent,
  detachComputeVolumeFromVm,
  enqueueComputeVolumeReconciliation,
  getComputeVolumeById,
  listComputeVolumesForInventory,
  setComputeVolumeBillingEnforcement,
  setComputeVolumeProviderPending,
  recordComputeVolumeProviderSeen,
  updateComputeVolume,
} from "./volume-db";
import {
  computeOrphanId,
  observeComputeOrphan,
  resolveAbsentComputeOrphans,
  updateComputeOrphan,
  type ComputeOrphanObservation,
  type ComputeOrphanRow,
} from "./orphans";

const logger = getLogger("server:compute:worker");
const COMPUTE_PUBLIC_EGRESS_USD_PER_GB = 0.1;
const COMPUTE_EGRESS_FINALIZATION_DELAY_MS = 5 * 60_000;
const COMPUTE_EGRESS_METER_LOCK_KEY = "managed-compute-egress-meter";
const COMPUTE_LIVE_EGRESS_LOCK_KEY = "managed-compute-live-egress";
const COMPUTE_LIVE_EGRESS_INTERVAL_MS = Math.min(
  5 * 60_000,
  Math.max(
    60_000,
    Number(process.env.COCALC_COMPUTE_LIVE_EGRESS_INTERVAL_MS ?? 60_000) ||
      60_000,
  ),
);
const COMPUTE_LIVE_EGRESS_CONCURRENCY = 8;
const COMPUTE_PROVIDER_OBSERVATION_LOCK_KEY =
  "managed-compute-provider-observation";
const COMPUTE_PROVIDER_OBSERVATION_INTERVAL_MS = 30_000;
const COMPUTE_PROVIDER_OBSERVATION_BATCH_SIZE = 100;
const COMPUTE_PROVIDER_OBSERVATION_CONCURRENCY = 8;
const COMPUTE_ORPHAN_GRACE_MS = 24 * 60 * 60_000;
const COMPUTE_ORPHAN_BOOT_DISK_GRACE_MS = 7 * COMPUTE_ORPHAN_GRACE_MS;
const execFileAsync = promisify(execFile);
const pool = () => getPool();

async function observeVmPhase<T>(
  vm: ComputeVmRow,
  phase: string,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  let result: T;
  try {
    result = await fn();
    await renewCurrentComputeWorkLease();
    logger.info("managed compute phase completed", {
      vm_id: vm.id,
      project_id: vm.project_id,
      provider: vm.provider,
      phase,
      outcome: "success",
      duration_ms: Date.now() - startedAt,
    });
  } catch (err) {
    await renewCurrentComputeWorkLease();
    logger.warn("managed compute phase failed", {
      vm_id: vm.id,
      project_id: vm.project_id,
      provider: vm.provider,
      phase,
      outcome: "failure",
      duration_ms: Date.now() - startedAt,
      err,
    });
    throw err;
  }
  return result;
}

async function recordSiteFundedUsage(opts: {
  resource: ComputeVmRow | ComputeVolumeRow;
  resource_kind: "vm" | "volume";
  usage_kind: "running" | "stopped" | "storage" | "egress";
  started_at: Date;
  ended_at: Date;
  quantity: number;
  unit: "seconds" | "bytes";
  provider_cost_usd: number;
  metadata?: Record<string, any>;
}) {
  if (opts.ended_at <= opts.started_at) return;
  await pool().query(
    `INSERT INTO compute_site_funded_usage (
       id, resource_kind, resource_id, owner_account_id, project_id,
       provider, region, usage_kind, quantity, unit, provider_cost_usd,
       started_at, ended_at, metadata, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
     ON CONFLICT (resource_kind,resource_id,usage_kind,started_at,ended_at)
     DO NOTHING`,
    [
      randomUUID(),
      opts.resource_kind,
      opts.resource.id,
      opts.resource.owner_account_id,
      opts.resource.project_id ?? null,
      opts.resource.provider,
      opts.resource.region,
      opts.usage_kind,
      opts.quantity,
      opts.unit,
      opts.provider_cost_usd.toFixed(9),
      opts.started_at,
      opts.ended_at,
      opts.metadata ?? {},
    ],
  );
}

function fundingLane(
  resource: ComputeVmRow | ComputeVolumeRow,
): "prepaid" | "credit" {
  switch (resource.funding_mode) {
    case "account-prepaid":
      return "prepaid" as const;
    case "account-postpaid":
      return "credit" as const;
    case "site-funded":
      throw new Error(
        `site-funded compute resource '${resource.id}' has no customer funding lane`,
      );
    default:
      throw new Error(
        `compute resource '${resource.id}' has no billable funding lane`,
      );
  }
}

function previousSiteFundedVmUsageKind(
  vm: ComputeVmRow,
  fallback: "running" | "stopped",
): "running" | "stopped" {
  if (vm.billing_state === "site-funded-running") return "running";
  if (vm.billing_state === "site-funded-stopped") return "stopped";
  return fallback;
}

async function recordSiteFundedVmInterval(
  vm: ComputeVmRow,
  fallback: "running" | "stopped",
): Promise<Date> {
  const endedAt = new Date();
  const intervalStart = vm.billing_updated_at ?? endedAt;
  const usageKind = previousSiteFundedVmUsageKind(vm, fallback);
  const rate =
    usageKind === "stopped"
      ? vm.metadata?.billing?.stopped_rate
      : vm.metadata?.billing?.running_rates?.[vm.effective_pricing_model];
  const seconds = Math.max(
    0,
    (endedAt.valueOf() - intervalStart.valueOf()) / 1000,
  );
  await recordSiteFundedUsage({
    resource: vm,
    resource_kind: "vm",
    usage_kind: usageKind,
    started_at: intervalStart,
    ended_at: endedAt,
    quantity: seconds,
    unit: "seconds",
    provider_cost_usd:
      (seconds / 3600) *
      Number(rate?.provider_hourly_cost_usd ?? rate?.hourly_cost_usd ?? 0),
    metadata: { pricing_snapshot: rate?.pricing_snapshot },
  });
  return endedAt;
}

async function reconcileVmBilling(
  vm: ComputeVmRow,
  billingState: "running" | "stopped",
  startedAt = new Date(),
) {
  if (hasCourseVmFunding(vm)) {
    await meterCourseVm(vm);
    return;
  }
  if (vm.funding_mode === "site-funded") {
    await closeDedicatedHostPurchaseSessionForAccount({
      account_id: vm.owner_account_id,
      host_id: vm.id,
    });
    const endedAt = await recordSiteFundedVmInterval(vm, billingState);
    await updateComputeVm(vm.id, {
      billing_state: `site-funded-${billingState}`,
      billing_updated_at: endedAt,
    });
    return;
  }
  const billing = vm.metadata?.billing;
  const rate =
    billingState === "stopped"
      ? billing?.stopped_rate
      : billing?.running_rates?.[vm.effective_pricing_model];
  if (!rate?.hourly_cost_usd || !rate?.pricing_snapshot) {
    throw new Error(
      `compute VM '${vm.id}' has no ${billingState} pricing snapshot`,
    );
  }
  await reconcileDedicatedHostPurchaseSessionForAccount({
    account_id: vm.owner_account_id,
    host_id: vm.id,
    resource_kind: "compute-vm",
    host_name: `VM: ${vm.name}`,
    host_bay_id: vm.owning_bay_id,
    provider: vm.provider,
    region: vm.region,
    billing_state: billingState,
    machine_type: billingState === "running" ? vm.machine_type : null,
    pricing_model:
      billingState === "running" ? vm.effective_pricing_model : null,
    funding_lane: fundingLane(vm),
    hourly_cost_usd: rate.hourly_cost_usd,
    pricing_snapshot: rate.pricing_snapshot,
    started_at: startedAt,
  });
  await updateComputeVm(vm.id, {
    billing_state: billingState,
    billing_updated_at: new Date(),
  });
}

async function closeVmBilling(vm: ComputeVmRow) {
  if (hasCourseVmFunding(vm)) {
    await meterCourseVm(vm, true);
    return;
  }
  if (vm.funding_mode === "site-funded") {
    const billingState =
      vm.state === "stopped" || vm.desired_state === "stopped"
        ? "stopped"
        : "running";
    const endedAt = await recordSiteFundedVmInterval(vm, billingState);
    await updateComputeVm(vm.id, {
      billing_state: "closed",
      billing_updated_at: endedAt,
    });
    return;
  }
  await closeDedicatedHostPurchaseSessionForAccount({
    account_id: vm.owner_account_id,
    host_id: vm.id,
  });
  await updateComputeVm(vm.id, {
    billing_state: "closed",
    billing_updated_at: new Date(),
  });
}

async function reconcileVolumeBilling(volume: ComputeVolumeRow) {
  if (hasCourseVolumeFunding(volume)) return await meterCourseVolume(volume);
  // Billing is only for a volume that exists: ready (ready_at set) and not
  // deleted. A deleted volume only has its billing closed. One never ready
  // has no disk to bill for: a session already open for it (e.g. from a
  // funding mode switch before it was created) is closed, and none is opened.
  // Its billing opens on its first ready write.
  if (!volume.ready_at) {
    // (never ready, deleted or not: nothing was used, so no interval is
    //  recorded either)
    await closeDedicatedHostPurchaseSessionForAccount({
      account_id: volume.owner_account_id,
      host_id: volume.id,
    });
    return;
  }
  if (volume.deleted_at) return await closeVolumeBilling(volume);
  if (volume.funding_mode === "site-funded") {
    await closeDedicatedHostPurchaseSessionForAccount({
      account_id: volume.owner_account_id,
      host_id: volume.id,
    });
    const endedAt = await recordSiteFundedVolumeInterval(volume);
    await updateComputeVolume(volume.id, {
      billing_state: "site-funded-storage",
      billing_updated_at: endedAt,
    });
    return;
  }
  const rate = volume.metadata?.billing?.rate;
  if (!rate?.hourly_cost_usd || !rate?.pricing_snapshot) {
    throw new Error(`compute volume '${volume.id}' has no pricing snapshot`);
  }
  await reconcileDedicatedHostPurchaseSessionForAccount({
    account_id: volume.owner_account_id,
    host_id: volume.id,
    resource_kind: "compute-volume",
    host_name: `VM volume: ${volume.name}`,
    host_bay_id: volume.owning_bay_id,
    provider: volume.provider,
    region: volume.region,
    billing_state: "stopped",
    machine_type: null,
    pricing_model: null,
    funding_lane: fundingLane(volume),
    hourly_cost_usd: rate.hourly_cost_usd,
    pricing_snapshot: rate.pricing_snapshot,
    started_at: volume.ready_at ?? new Date(),
  });
  await updateComputeVolume(volume.id, {
    billing_state: "storage",
    billing_updated_at: new Date(),
  });
}

async function closeVolumeBilling(volume: ComputeVolumeRow) {
  if (hasCourseVolumeFunding(volume)) return await meterCourseVolume(volume);
  if (volume.funding_mode === "site-funded") {
    await closeDedicatedHostPurchaseSessionForAccount({
      account_id: volume.owner_account_id,
      host_id: volume.id,
    });
    const endedAt = await recordSiteFundedVolumeInterval(volume);
    await updateComputeVolume(volume.id, {
      billing_state: "closed",
      billing_updated_at: endedAt,
    });
    return;
  }
  await closeDedicatedHostPurchaseSessionForAccount({
    account_id: volume.owner_account_id,
    host_id: volume.id,
  });
  await updateComputeVolume(volume.id, {
    billing_state: "closed",
    billing_updated_at: new Date(),
  });
}

async function recordSiteFundedVolumeInterval(
  volume: ComputeVolumeRow,
): Promise<Date> {
  const now = new Date();
  // Site usage is only for a volume that existed: from when it became ready
  // (never before, e.g. from a funding switch before it was created) to its
  // deletion. A volume never ready records nothing.
  if (!volume.ready_at) return now;
  const readyAt = new Date(volume.ready_at);
  const endedAt =
    volume.deleted_at && new Date(volume.deleted_at) < now
      ? new Date(volume.deleted_at)
      : now;
  const from = volume.billing_updated_at ?? endedAt;
  const startedAt = new Date(
    Math.min(endedAt.valueOf(), Math.max(from.valueOf(), readyAt.valueOf())),
  );
  const rate = volume.metadata?.billing?.rate;
  const seconds = Math.max(0, (endedAt.valueOf() - startedAt.valueOf()) / 1000);
  await recordSiteFundedUsage({
    resource: volume,
    resource_kind: "volume",
    usage_kind: "storage",
    started_at: startedAt,
    ended_at: endedAt,
    quantity: seconds,
    unit: "seconds",
    provider_cost_usd:
      (seconds / 3600) *
      Number(rate?.provider_hourly_cost_usd ?? rate?.hourly_cost_usd ?? 0),
    metadata: { pricing_snapshot: rate?.pricing_snapshot },
  });
  return endedAt;
}

function requireFundingTransitionTarget(
  value: unknown,
): ComputeVmRow["funding_mode"] {
  if (
    value !== "site-funded" &&
    value !== "account-prepaid" &&
    value !== "account-postpaid"
  ) {
    throw new Error("invalid managed compute funding transition target");
  }
  return value;
}

async function transitionVmFunding(
  vm: ComputeVmRow,
  targetValue: unknown,
): Promise<void> {
  denyCourseVmMutation(vm, "Funding transition");
  const target = requireFundingTransitionTarget(targetValue);
  if (vm.funding_mode !== target) {
    if (vm.funding_mode === "site-funded") {
      await reconcileVmBilling(
        vm,
        vm.desired_state === "running" ? "running" : "stopped",
      );
    } else {
      await closeVmBilling(vm);
    }
    vm = (await updateComputeVm(vm.id, {
      funding_mode: target,
      billing_state: "transitioning",
      billing_updated_at: new Date(),
      metadata: {
        ...vm.metadata,
        billing: {
          ...vm.metadata?.billing,
          funding_mode: target,
          pending_funding_mode: null,
        },
      },
    }))!;
  }
  await reconcileVmBilling(
    vm,
    vm.desired_state === "running" ? "running" : "stopped",
  );
}

async function transitionVolumeFunding(
  volume: ComputeVolumeRow,
  targetValue: unknown,
): Promise<void> {
  // (a deleted volume's funding isn't switched: its billing is closed)
  if (volume.deleted_at) return;
  if (hasCourseVolumeFunding(volume))
    throw new Error(
      "Volume payer changes require separately approved funding terms",
    );
  const target = requireFundingTransitionTarget(targetValue);
  if (volume.funding_mode !== target) {
    if (volume.funding_mode === "site-funded") {
      await reconcileVolumeBilling(volume);
    } else {
      await closeVolumeBilling(volume);
    }
    volume = (await updateComputeVolume(volume.id, {
      funding_mode: target,
      billing_state: "transitioning",
      billing_updated_at: new Date(),
      metadata: {
        ...volume.metadata,
        billing: {
          ...volume.metadata?.billing,
          funding_mode: target,
          pending_funding_mode: null,
        },
      },
    }))!;
  }
  await reconcileVolumeBilling(volume);
}

function vmHourlyRate(vm: ComputeVmRow): string {
  const billing = vm.metadata?.billing;
  const rate =
    vm.state === "stopped" || vm.desired_state === "stopped"
      ? billing?.stopped_rate
      : billing?.running_rates?.[vm.effective_pricing_model];
  if (!rate?.hourly_cost_usd) {
    throw new Error(`compute VM '${vm.id}' has no enforceable rate`);
  }
  return rate.hourly_cost_usd;
}

export async function enforceComputeVmFunding() {
  const rows = await listComputeVmsForBillingEnforcement();
  const snapshots = new Map<
    string,
    Awaited<ReturnType<typeof getDedicatedHostPolicySnapshotForAccount>>
  >();
  for (const vm of rows) {
    if (hasCourseVmFunding(vm)) {
      if (!vm.metadata?.billing?.course_funding?.binding) continue;
      try {
        const action = await enforceCourseVmFunding(vm);
        if (action) await queueCourseVmEnforcement(vm, action);
      } catch (err) {
        logger.warn("sponsored VM funding enforcement needs reconciliation", {
          vm_id: vm.id,
          err,
        });
        if (vm.desired_state === "running")
          await queueCourseVmEnforcement(vm, "stop");
      }
      // Admission can precede dispatch. A reservation alone is not runtime,
      // and a settlement retry must not cancel otherwise authorized service.
      if (vm.ready_at || vm.stopped_at) {
        try {
          await meterCourseVm(vm);
        } catch (err) {
          logger.warn("sponsored VM metering needs reconciliation", {
            vm_id: vm.id,
            err,
          });
        }
      }
      continue;
    }
    const fundingMode = vm.funding_mode;
    if (fundingMode === "site-funded") {
      if (
        !vm.billing_updated_at ||
        Date.now() - vm.billing_updated_at.valueOf() >= 5 * 60_000
      ) {
        await reconcileVmBilling(
          vm,
          vm.state === "stopped" ? "stopped" : "running",
        );
      }
      continue;
    }
    if (
      fundingMode !== "account-prepaid" &&
      fundingMode !== "account-postpaid"
    ) {
      logger.error("compute VM has invalid funding mode", { vm_id: vm.id });
      continue;
    }
    const snapshotKey = `${vm.owner_account_id}:${fundingMode}`;
    let snapshot = snapshots.get(snapshotKey);
    if (!snapshot) {
      snapshot = await getDedicatedHostPolicySnapshotForAccount({
        account_id: vm.owner_account_id,
        funding_mode_override: fundingMode,
      });
      snapshots.set(snapshotKey, snapshot);
    }
    const effectiveSnapshot = applyDedicatedHostFundingModeOverride(
      snapshot,
      fundingMode,
    );
    const lane = fundingLane(vm)!;
    const decision = evaluateDedicatedHostBillingEnforcement({
      snapshot: effectiveSnapshot,
      funding_lane: lane,
      hourly_cost_usd: vmHourlyRate(vm),
      lane_allowed: selectDedicatedHostFundingLane(effectiveSnapshot) === lane,
    });
    const previous = vm.metadata?.billing?.enforcement;
    const now = new Date();
    if (decision.action === "none") {
      if (previous?.state && previous.state !== "ok") {
        await updateComputeVm(vm.id, {
          metadata: {
            ...vm.metadata,
            billing: {
              ...vm.metadata.billing,
              enforcement: { state: "ok", recovered_at: now.toISOString() },
            },
          },
        });
      }
      continue;
    }
    if (decision.action === "mark_at_risk") {
      await updateComputeVm(vm.id, {
        metadata: {
          ...vm.metadata,
          billing: {
            ...vm.metadata.billing,
            enforcement: {
              ...decision,
              first_detected_at:
                previous?.first_detected_at ?? now.toISOString(),
            },
          },
        },
      });
      continue;
    }
    // Stop first, never delete first (William, Dec 18 2026): an unpaid VM
    // is stopped with a final save and kept, its disk or drive billed; it is
    // never deprovisioned here (Phase 1 deletes nothing automatically; the
    // cushion rule in Phase 2 decides deletion at $0).
    const firstDetectedAt = previous?.first_detected_at ?? now.toISOString();
    await updateComputeVm(vm.id, {
      desired_state: "stopped",
      state: vm.state === "stopped" ? "stopped" : "stopping",
      metadata: {
        ...vm.metadata,
        billing: {
          ...vm.metadata.billing,
          enforcement: {
            ...decision,
            state: "stopped_billing_blocked",
            first_detected_at: firstDetectedAt,
            stopped_at:
              vm.state === "stopped"
                ? (previous?.stopped_at ?? now.toISOString())
                : previous?.stopped_at,
          },
        },
      },
    });
    if (vm.state !== "stopped" && vm.state !== "stopping") {
      await enqueueComputeWork({
        resource_id: vm.id,
        action: "stop",
        idempotency_key: `${BILLING_STOP_KEY}${vm.id}:${firstDetectedAt}`,
        payload: stopWorkGenerations(vm),
      });
    }
  }
}

export async function enforceComputeVolumeFunding() {
  const [volumes, config] = await Promise.all([
    listComputeVolumesForInventory(),
    getComputeVmConfig(),
  ]);
  const snapshots = new Map<
    string,
    Awaited<ReturnType<typeof getDedicatedHostPolicySnapshotForAccount>>
  >();
  for (const volume of volumes) {
    if (!isComputeVolumeV2(volume)) continue;
    const fundingMode = volume.funding_mode;
    if (hasCourseVolumeFunding(volume)) {
      try {
        await enforceCourseVolumeFunding(volume);
      } catch (err) {
        logger.warn("sponsored volume funding remains pending", {
          volume_id: volume.id,
          err,
        });
      }
      continue;
    }
    if (fundingMode === "site-funded") {
      if (
        volume.ready_at &&
        (!volume.billing_updated_at ||
          Date.now() - volume.billing_updated_at.valueOf() >= 5 * 60_000)
      ) {
        await reconcileVolumeBilling(volume);
      }
      continue;
    }
    if (
      fundingMode !== "account-prepaid" &&
      fundingMode !== "account-postpaid"
    ) {
      logger.error("compute volume has invalid funding mode", {
        volume_id: volume.id,
      });
      continue;
    }
    const snapshotKey = `${volume.owner_account_id}:${fundingMode}`;
    let snapshot = snapshots.get(snapshotKey);
    if (!snapshot) {
      snapshot = await getDedicatedHostPolicySnapshotForAccount({
        account_id: volume.owner_account_id,
        funding_mode_override: fundingMode,
      });
      snapshots.set(snapshotKey, snapshot);
    }
    const effectiveSnapshot = applyDedicatedHostFundingModeOverride(
      snapshot,
      fundingMode,
    );
    const lane = fundingLane(volume)!;
    const laneAllowed =
      selectDedicatedHostFundingLane(effectiveSnapshot) === lane;
    const previous = volume.metadata?.billing?.enforcement;
    if (laneAllowed) {
      if (previous?.state === "unfunded") {
        // (only the enforcement state, on the current row: an older
        //  snapshot of the rest is never written back)
        await setComputeVolumeBillingEnforcement(volume.id, {
          state: "ok",
          recovered_at: new Date().toISOString(),
        });
      }
      continue;
    }
    const now = new Date();
    const firstDetected = new Date(
      previous?.first_detected_at ?? now.toISOString(),
    );
    const deleteAfter = new Date(
      previous?.delete_after ??
        firstDetected.getTime() +
          config.unfunded_volume_delete_days * 24 * 60 * 60_000,
    );
    const hourlyCost = Number(
      volume.metadata?.billing?.rate?.hourly_cost_usd ?? 0,
    );
    const exposureUsd =
      (hourlyCost * Math.max(0, now.getTime() - firstDetected.getTime())) /
      3_600_000;
    const shouldDelete =
      now >= deleteAfter ||
      exposureUsd >= config.unfunded_volume_max_exposure_usd;
    const enforcement = {
      state: "unfunded",
      first_detected_at: firstDetected.toISOString(),
      delete_after: deleteAfter.toISOString(),
      estimated_exposure_usd: exposureUsd.toFixed(6),
    };
    await setComputeVolumeBillingEnforcement(volume.id, enforcement);
    void adminAlert({
      subject: `Managed compute volume is unfunded: ${volume.name}`,
      body: `Volume ${volume.id} (${volume.size_gb} GB, account ${volume.owner_account_id}, project ${volume.project_id}) is unfunded. Estimated storage is $${(hourlyCost * 730).toFixed(2)}/month; current unfunded exposure is $${exposureUsd.toFixed(2)}${shouldDelete ? " (past the old automatic-deletion threshold)" : ""}. It is kept: CoCalc no longer deletes unfunded volumes automatically (stop first, never delete first); deletion follows the cushion rule once built. Attachment state: ${volume.attachment_state}.`,
      dedupMinutes: 4 * 60,
      dedupBySubject: true,
    });
    // (kept: no automatic deletion of an unfunded volume; stop first,
    //  never delete first, William Dec 18 2026. Phase 2's cushion rule
    //  decides deletion.)
  }
}

/** Deletions the system decided before stop-first become stops (VMs) or
 * are cancelled (volumes) before any work is claimed; each gets a
 * reconcile. (remove() and deleteVolume() check again, for one claimed
 * before this pass.) */
async function revertLegacySystemDeletionsBeforeWork() {
  for (const id of await revertLegacySystemDeletions()) {
    logger.info("legacy system deletion turned into a stop", { vm_id: id });
    await enqueueComputeWork({
      resource_id: id,
      action: "reconcile",
      idempotency_key: `legacy-revert:${id}`,
    });
  }
  for (const id of await revertLegacySystemVolumeDeletions()) {
    logger.info("legacy system volume deletion reverted: kept", {
      volume_id: id,
    });
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: id,
      action: "reconcile_volume",
      idempotency_key: `legacy-revert-volume:${id}`,
    });
  }
}

/** An expired VM whose stop was retried to the limit and still isn't
 * stopped (e.g. a final save of its cloud drive that keeps failing): it is
 * left running (stop first, never delete), and the admins are told once. */
async function alertExpiredStopsGivenUp() {
  for (const vm of await listExpiredStopsGivenUp()) {
    logger.warn("expired VM not stopped after retries", { vm_id: vm.id });
    try {
      // (marked only once the alert was sent: a failure is retried on the
      //  next pass)
      const sent = await adminAlert({
        subject: `Managed VM past its deletion deadline could not be stopped: ${vm.name}`,
        body: `VM ${vm.id} (account ${vm.owner_account_id}) passed its deletion deadline, but ${LEASE_EXPIRED_STOP_RETRY_LIMIT} stops in a row did not stop it (state: ${vm.state}). CoCalc no longer retries; it is not deleted. Check why the stop fails (e.g. a blocked final save of its cloud drive, or the provider), then stop it.`,
        errorOnFail: true,
      });
      if (sent == null) {
        // (a site without admins resolves without sending: logged here,
        //  the owner is still told)
        logger.warn("give-up alert: no admin to send it to", {
          vm_id: vm.id,
        });
      }
      // and its owner: their last notice said CoCalc is stopping it
      // (one per expiry: its system_end.at)
      // (and a course VM's payer, with the payer's own text)
      await notifyComputeVmOwner(vm, "lease_expired_stop_failed", {
        edge: vm.expiry_at,
        throwOnFail: true,
        payer: vm.course_payer,
      });
      await markExpiredStopGivenUp(vm.id, vm.expiry_at);
    } catch (err) {
      logger.warn("give-up alert not sent (retried next pass)", {
        vm_id: vm.id,
        err: `${err}`.slice(0, 200),
      });
    }
  }
}

async function meterComputeVmPublicEgress() {
  const watermark = new Date(Date.now() - COMPUTE_EGRESS_FINALIZATION_DELAY_MS);
  const rows = await listComputeVmsForEgressMetering();
  for (const vm of rows) {
    if (
      hasCourseVmFunding(vm) &&
      (!vm.metadata?.billing?.course_funding?.binding ||
        (!vm.ready_at && !vm.stopped_at && !vm.deleted_at))
    )
      continue;
    const rawStart =
      vm.metadata?.billing?.egress?.metered_through_at ?? vm.created_at;
    const start = new Date(rawStart);
    const resourceEnd =
      vm.deleted_at && vm.deleted_at < watermark ? vm.deleted_at : watermark;
    const periodEnd = nextCalendarMonthStartAfter(start);
    const end = resourceEnd < periodEnd ? resourceEnd : periodEnd;
    const finalize =
      !!vm.deleted_at &&
      vm.deleted_at <= watermark &&
      end.valueOf() === vm.deleted_at.valueOf();
    if (
      !Number.isFinite(start.getTime()) ||
      start > end ||
      (start.valueOf() === end.valueOf() &&
        (!finalize || vm.metadata?.billing?.egress?.finalized))
    ) {
      continue;
    }
    try {
      const bytes =
        end > start
          ? await getProviderComputePublicEgressBytes({ vm, start, end })
          : 0;
      const unitCostUsd = getManagedComputeProviderCapabilities(vm.provider)
        .egressBilled
        ? COMPUTE_PUBLIC_EGRESS_USD_PER_GB
        : 0;
      const costUsd = (bytes / 1_000_000_000) * unitCostUsd;
      if (hasCourseVmFunding(vm)) {
        await meterCourseVmEgress(vm, { bytes, start, end, finalize });
        continue;
      }
      const current = await getComputeVmById(vm.id);
      if (!current) continue;
      const previous = current.metadata?.billing?.egress ?? {};
      const metered =
        vm.funding_mode === "site-funded"
          ? {
              metered_through_at: end.toISOString(),
              total_bytes: Number(previous.total_bytes ?? 0) + bytes,
              total_cost_usd: (
                Number(previous.total_cost_usd ?? 0) + costUsd
              ).toFixed(9),
              finalized: finalize,
            }
          : await recordDedicatedHostMeteredUsageForAccount({
              account_id: vm.owner_account_id,
              resource_id: vm.id,
              product_kind: "virtual-machine",
              resource_name: `VM egress: ${vm.name}`,
              resource_bay_id: vm.owning_bay_id,
              project_id: vm.project_id,
              provider: vm.provider,
              region: vm.region,
              funding_lane: fundingLane(vm)!,
              bytes,
              cost_usd: costUsd.toFixed(9),
              unit_cost_usd_per_gb: unitCostUsd.toFixed(2),
              interval_start: start,
              interval_end: end,
              finalize,
            });
      if (vm.funding_mode === "site-funded") {
        await recordSiteFundedUsage({
          resource: vm,
          resource_kind: "vm",
          usage_kind: "egress",
          started_at: start,
          ended_at: end,
          quantity: bytes,
          unit: "bytes",
          provider_cost_usd: costUsd,
          metadata: { unit_cost_usd_per_gb: unitCostUsd },
        });
      }
      await updateComputeVmEgressMetadata(vm.id, {
        ...previous,
        metered_through_at: metered.metered_through_at,
        total_bytes: metered.total_bytes,
        total_cost_usd: metered.total_cost_usd,
        unit_cost_usd_per_gb: unitCostUsd,
        finalized: metered.finalized,
        error: null,
      });
    } catch (err) {
      const current = await getComputeVmById(vm.id);
      await updateComputeVmEgressMetadata(vm.id, {
        ...current?.metadata?.billing?.egress,
        error: `${err}`.slice(0, 1000),
      });
      logger.error("failed to meter compute VM public egress", {
        vm_id: vm.id,
        start,
        end,
        err,
      });
    }
  }
}

/** Best-effort near-live enforcement.  This intentionally rereads from the
 * delayed billing watermark and never advances it: late Monitoring samples
 * are therefore picked up by a later live pass and by finalized billing.
 */
async function enforceCourseVmLiveEgress() {
  const candidates = (await listComputeVmsForEgressMetering()).filter(
    (vm) =>
      getManagedComputeProviderCapabilities(vm.provider).egressBilled &&
      vm.desired_state === "running" &&
      !vm.deleted_at &&
      hasCourseVmFunding(vm) &&
      !!vm.metadata?.billing?.course_funding?.binding,
  );
  let cursor = 0;
  const observeNext = async () => {
    while (cursor < candidates.length) {
      const vm = candidates[cursor++];
      const start = new Date(
        vm.metadata?.billing?.egress?.metered_through_at ?? vm.created_at,
      );
      const end = new Date();
      if (!Number.isFinite(start.valueOf()) || start >= end) continue;
      try {
        const bytes = await getProviderComputePublicEgressBytes({
          vm,
          start,
          end,
        });
        const observed = await observeCourseVmLiveEgress(vm, {
          bytes,
          start,
          end,
        });
        if (observed?.threshold_reached) {
          logger.warn("course VM reached its live GCP egress stop threshold", {
            vm_id: vm.id,
            total_bytes: observed.total_bytes,
          });
          await queueCourseVmEnforcement(vm, "stop");
        }
      } catch (err) {
        // The finalized pass records durable errors. Its 15-minute stale-data
        // guard stops sponsored service if provider telemetry stays unavailable.
        logger.warn("failed to observe live course VM egress", {
          vm_id: vm.id,
          start,
          end,
          err,
        });
      }
    }
  };
  await Promise.all(
    Array.from(
      {
        length: Math.min(COMPUTE_LIVE_EGRESS_CONCURRENCY, candidates.length),
      },
      () => observeNext(),
    ),
  );
}

/** A sighting kept outside any work item (the inventory): recorded on the
 * volume, or else carried by work that always gets written (never dropped as
 * a duplicate) and that a settlement waits for. Never throws, so the pass
 * goes on; if nothing durable could be written, an operator is alerted. */
async function keepVolumeSighting(
  volumeId: string,
  sighting: { state: string; id?: string; name?: string; at: string },
  // (false: its record already failed; only the carrier is written)
  { recordFirst = true }: { recordFirst?: boolean } = {},
) {
  if (recordFirst) {
    try {
      await recordComputeVolumeProviderSeen(volumeId, sighting);
      return;
    } catch (err) {
      logger.warn("couldn't record a provider sighting; carried by work", {
        volume_id: volumeId,
        err: `${err}`,
      });
    }
  }
  let written = false;
  let failure: unknown;
  try {
    written = await insertProviderSightingWork(volumeId, {
      [PROVIDER_SEEN_UNRECORDED_KEY]: sighting,
    });
  } catch (err) {
    failure = err;
  }
  if (!written) {
    void adminAlert({
      subject: `A provider's sighting of compute volume ${volumeId} couldn't be kept`,
      body: `The provider lists the disk of volume ${volumeId}, which never became ready, but neither recording that nor writing work that carries it worked${failure ? `: ${failure}` : ""}. Don't settle this volume as never created; check the database.`,
      dedupMinutes: 60,
    });
  }
}

export async function reconcileComputeProviderInventory() {
  const inventoryConfig = await getComputeVmConfig();
  const [vms, volumes] = await Promise.all([
    listComputeVmsForInventory(),
    listComputeVolumesForInventory(),
  ]);
  const providerKey = (provider: string, id: string) => `${provider}:${id}`;
  // (volumes never ready, by their disk's name: a disk listed under one is a
  //  sighting, kept as its page arrives)
  const neverReady = new Map(
    volumes
      .filter((v) => !v.ready_at && !v.deleted_at && v.provider_disk_id)
      .map((v) => [providerKey(v.provider, v.provider_disk_id), v]),
  );
  const providerInventory = await listProviderComputeInventory({
    vms,
    volumes,
    onDiskSeen: async (disk) => {
      const volume = neverReady.get(providerKey(disk.provider, disk.name));
      if (!volume) return;
      await keepVolumeSighting(volume.id, {
        state: `${disk.status ?? "listed in the provider's inventory"}`,
        ...(disk.id ? { id: disk.id } : {}),
        name: disk.name,
        at: new Date().toISOString(),
      });
    },
  });
  const providerInstances = new Set(
    providerInventory.instances.map(({ provider, instance_id }) =>
      providerKey(provider, instance_id),
    ),
  );
  const providerDisks = new Set(
    providerInventory.disks.map(({ provider, name }) =>
      providerKey(provider, name),
    ),
  );
  const providerAddresses = new Set(
    providerInventory.addresses.map(({ provider, id }) =>
      providerKey(provider, id),
    ),
  );
  const expectedInstances = new Set(
    vms.map(({ provider, provider_instance_id }) =>
      providerKey(provider, provider_instance_id),
    ),
  );
  const expectedDisks = new Set([
    // a stopped VM whose stop deletes the boot disk its provider would keep
    // (a cloud /home VM on Nebius) has none: one there is a leak
    ...vms
      .filter((vm) => !stoppedVmHasNoBootDisk(vm))
      .map(({ provider, boot_disk_id }) => providerKey(provider, boot_disk_id)),
    ...volumes.map(({ provider, provider_disk_id }) =>
      providerKey(provider, provider_disk_id),
    ),
  ]);
  const expectedAddresses = new Set(
    vms
      .filter(({ public_address_id }) => !!public_address_id)
      .map(({ provider, public_address_id }) =>
        providerKey(provider, public_address_id!),
      ),
  );
  for (const vm of vms) {
    if (!isComputeVmV2(vm)) continue;
    const providerInstance = providerInventory.instances.find((instance) =>
      providerComputeInstanceIsExpected(instance, [vm]),
    );
    const instanceMissing =
      vm.desired_state === "running" && !providerInstance && !!vm.ready_at;
    const stoppedInstanceDrift =
      vm.desired_state === "stopped" &&
      !!providerInstance &&
      stoppedVmProviderInstanceNeedsReconciliation(providerInstance.status);
    const addressMissing =
      vm.desired_state === "running" &&
      !!vm.public_address_id &&
      providerInventory.addresses_observed &&
      !providerAddresses.has(providerKey(vm.provider, vm.public_address_id));
    if (instanceMissing || stoppedInstanceDrift || addressMissing) {
      await enqueueComputeWork({
        resource_id: vm.id,
        action: "reconcile",
        idempotency_key: `inventory-reconcile:${vm.id}:${Date.now()}`,
      });
    }
  }
  for (const volume of volumes) {
    if (!isComputeVolumeV2(volume)) continue;
    // (the provider lists a disk of the name of a volume never ready: a
    //  positive sighting, kept so it is never settled as never created)
    if (
      !volume.ready_at &&
      !volume.deleted_at &&
      volume.provider_disk_id &&
      providerDisks.has(providerKey(volume.provider, volume.provider_disk_id))
    ) {
      await keepVolumeSighting(volume.id, {
        state: "listed in the provider's inventory",
        name: volume.provider_disk_id,
        at: new Date().toISOString(),
      });
    }
    if (
      providerInventory.disks_observed &&
      !providerDisks.has(
        providerKey(volume.provider, volume.provider_disk_id),
      ) &&
      volume.ready_at
    ) {
      await enqueueComputeWork({
        resource_kind: "volume",
        resource_id: volume.id,
        action: "reconcile_volume",
        idempotency_key: `inventory-reconcile-volume:${volume.id}:${Date.now()}`,
      });
    }
  }
  const orphanInstances = providerInventory.instances.filter(
    (instance) =>
      computeResourceIsOwned(instance.name, inventoryConfig.environment) &&
      !providerComputeInstanceIsExpected(instance, vms),
  );
  const orphanDisks = providerInventory.disks_observed
    ? providerInventory.disks.filter(({ provider, name }) =>
        computeResourceIsOwned(name, inventoryConfig.environment)
          ? !expectedDisks.has(providerKey(provider, name))
          : false,
      )
    : [];
  const orphanAddresses = providerInventory.addresses_observed
    ? providerInventory.addresses.filter(
        ({ provider, id, name }) =>
          computeResourceIsOwned(name, inventoryConfig.environment) &&
          !expectedAddresses.has(providerKey(provider, id)),
      )
    : [];
  // servers of known VMs that should not be there: left by a stop, or
  // failed (ERROR); reported (vm orphans), never mutated here: the VM's
  // own reconcile (enqueued above for a stopped VM) deletes them
  const lingeringInstances = providerInventory.instances.flatMap((instance) => {
    const vm = vms.find((vm) =>
      providerComputeInstanceIsExpected(instance, [vm]),
    );
    const reason = vm ? lingeringProviderInstance(vm, instance) : undefined;
    return vm && reason ? [{ instance, vm, reason }] : [];
  });
  const observedOrphanIds: string[] = [];
  const reconcileOrphan = async (
    observation: ComputeOrphanObservation,
    graceMs: number,
    mutate: (row: ComputeOrphanRow) => Promise<void>,
  ) => {
    const id = computeOrphanId(observation);
    observedOrphanIds.push(id);
    const row = await observeComputeOrphan(observation, graceMs);
    try {
      await mutate(row);
    } catch (err) {
      await updateComputeOrphan(row.id, {
        state: "error",
        last_error: `${err}`.slice(0, 4000),
      });
      logger.error("managed compute orphan remediation failed", {
        orphan_id: row.id,
        provider: row.provider,
        resource_type: row.resource_type,
        resource_id: row.resource_id,
        err,
      });
    }
  };
  for (const instance of orphanInstances) {
    await reconcileOrphan(
      {
        provider: instance.provider,
        resource_type: "instance",
        resource_id: instance.instance_id,
        resource_name: instance.name,
        region: instance.region,
        zone: instance.zone,
        metadata: { status: instance.status },
      },
      COMPUTE_ORPHAN_GRACE_MS,
      async (row) => {
        if (!row.stopped_at) {
          await stopOrphanProviderComputeInstance({
            provider: instance.provider,
            resource_id: instance.instance_id,
            resource_name: instance.name,
            region: instance.region,
            zone: instance.zone,
          });
          await updateComputeOrphan(row.id, {
            state: "stopped",
            stopped_at: new Date(),
            last_error: null,
          });
          return;
        }
        if (
          row.observation_count >= 2 &&
          row.eligible_delete_at &&
          row.eligible_delete_at <= new Date()
        ) {
          await deleteOrphanProviderComputeInstance({
            provider: instance.provider,
            resource_id: instance.instance_id,
            resource_name: instance.name,
            region: instance.region,
            zone: instance.zone,
          });
          await updateComputeOrphan(row.id, {
            state: "deleted",
            resolved_at: new Date(),
            last_error: null,
          });
        }
      },
    );
  }
  for (const { instance, vm, reason } of lingeringInstances) {
    await reconcileOrphan(
      {
        provider: instance.provider,
        resource_type: "instance",
        resource_id: instance.instance_id,
        resource_name: instance.name,
        region: instance.region,
        zone: instance.zone,
        metadata: { status: instance.status, reason, vm_id: vm.id },
      },
      COMPUTE_ORPHAN_GRACE_MS,
      async (row) => {
        if (row.state === "observed") {
          await updateComputeOrphan(row.id, { state: "lingering" });
        }
      },
    );
  }
  for (const disk of orphanDisks) {
    await reconcileOrphan(
      {
        provider: disk.provider,
        resource_type: "boot_disk",
        resource_id: disk.id ?? disk.name,
        resource_name: disk.name,
        region: disk.region,
        zone: disk.zone,
      },
      COMPUTE_ORPHAN_BOOT_DISK_GRACE_MS,
      async (row) => {
        if (
          row.observation_count >= 2 &&
          row.eligible_delete_at &&
          row.eligible_delete_at <= new Date()
        ) {
          await deleteOrphanProviderComputeBootDisk({
            provider: disk.provider,
            resource_id: disk.id ?? disk.name,
            resource_name: disk.name,
            region: disk.region,
            zone: disk.zone,
          });
          await updateComputeOrphan(row.id, {
            state: "deleted",
            resolved_at: new Date(),
            last_error: null,
          });
        }
      },
    );
  }
  for (const address of orphanAddresses) {
    await reconcileOrphan(
      {
        provider: address.provider,
        resource_type: "address",
        resource_id: address.id,
        resource_name: address.name,
        region: address.region,
        metadata: { ip: address.ip },
      },
      COMPUTE_ORPHAN_GRACE_MS,
      async (row) => {
        if (
          row.observation_count >= 2 &&
          row.eligible_delete_at &&
          row.eligible_delete_at <= new Date()
        ) {
          await deleteOrphanProviderComputeAddress({
            provider: address.provider,
            resource_id: address.id,
            resource_name: address.name,
            region: address.region,
          });
          await updateComputeOrphan(row.id, {
            state: "deleted",
            resolved_at: new Date(),
            last_error: null,
          });
        }
      },
    );
  }
  await resolveAbsentComputeOrphans(observedOrphanIds, [
    "instance",
    "boot_disk",
    "address",
  ]);
  let orphanDnsRecordCount: number | undefined;
  try {
    const managedDnsRecords = await listManagedVmDnsRecords();
    const expectedHostnames = new Set(
      vms.filter(isComputeVmV2).map(({ public_hostname }) => public_hostname),
    );
    const orphanDnsRecords = managedDnsRecords.filter(
      ({ name }) =>
        computeVmDnsLabelIsOwned(name.split(".")[0]) &&
        !expectedHostnames.has(name),
    );
    orphanDnsRecordCount = orphanDnsRecords.length;
    const observedDnsOrphanIds: string[] = [];
    for (const record of orphanDnsRecords) {
      const observation: ComputeOrphanObservation = {
        provider: "cloudflare",
        resource_type: "dns_record",
        resource_id: record.record_id,
        resource_name: record.name,
        metadata: { content: record.content, proxied: record.proxied },
      };
      const id = computeOrphanId(observation);
      observedDnsOrphanIds.push(id);
      const row = await observeComputeOrphan(
        observation,
        COMPUTE_ORPHAN_GRACE_MS,
      );
      if (
        row.observation_count >= 2 &&
        row.eligible_delete_at &&
        row.eligible_delete_at <= new Date()
      ) {
        try {
          await deleteHostDns({
            record_id: record.record_id,
            name: record.name,
          });
          await updateComputeOrphan(row.id, {
            state: "deleted",
            resolved_at: new Date(),
            last_error: null,
          });
        } catch (err) {
          await updateComputeOrphan(row.id, {
            state: "error",
            last_error: `${err}`.slice(0, 4000),
          });
        }
      }
    }
    await resolveAbsentComputeOrphans(observedDnsOrphanIds, ["dns_record"]);
  } catch (err) {
    logger.warn(
      "managed compute DNS orphan inventory failed independently of provider reconciliation",
      { err },
    );
  }
  if (lingeringInstances.length) {
    logger.warn("managed compute provider has servers of VMs left behind", {
      instances: lingeringInstances.map(
        ({ instance, reason }) =>
          `${providerKey(instance.provider, instance.instance_id)} ${instance.status ?? ""} (${reason})`,
      ),
    });
  }
  if (orphanInstances.length || orphanDisks.length || orphanAddresses.length) {
    logger.error("managed compute provider inventory has orphan resources", {
      orphan_instances: orphanInstances.map(({ provider, instance_id }) =>
        providerKey(provider, instance_id),
      ),
      orphan_disks: orphanDisks.map(({ provider, name }) =>
        providerKey(provider, name),
      ),
      orphan_addresses: orphanAddresses.map(({ provider, id }) =>
        providerKey(provider, id),
      ),
    });
  }
  logger.info("managed compute provider inventory reconciled", {
    database_instances: expectedInstances.size,
    provider_instances: providerInstances.size,
    database_disks: expectedDisks.size,
    provider_disks: providerDisks.size,
    provider_disks_observed: providerInventory.disks_observed,
    orphan_instances: orphanInstances.length,
    orphan_disks: orphanDisks.length,
    provider_addresses: providerAddresses.size,
    orphan_addresses: orphanAddresses.length,
    orphan_dns_records: orphanDnsRecordCount,
  });
}

export function providerComputeInstanceIsExpected(
  instance: {
    provider: ComputeVmRow["provider"];
    instance_id: string;
    name?: string;
  },
  vms: ComputeVmRow[],
): boolean {
  return vms.some(
    (vm) =>
      vm.provider === instance.provider &&
      (vm.provider_instance_id === instance.instance_id ||
        (!!instance.name &&
          `${vm.metadata?.provider_instance_name ?? vm.provider_instance_id}` ===
            instance.name)),
  );
}

/** Why a known VM's server at the provider should not be there, or
 * undefined: "error_instance" for a server that failed (e.g. Hyperstack
 * ERROR) of a VM that is not ready; "stopped_vm_instance" for a server of a
 * stopped VM whose stops delete the server (left by a stop, or deleted but
 * still listed). Pure. */
export function lingeringProviderInstance(
  vm: Pick<ComputeVmRow, "provider" | "state" | "desired_state">,
  instance: { status?: string },
): "error_instance" | "stopped_vm_instance" | undefined {
  const status = `${instance.status ?? ""}`.toUpperCase();
  if (/^(TERMINATED|DELETED)$/.test(status)) return undefined;
  if (/^(ERROR|FAILED)$/.test(status) && vm.state !== "ready") {
    return "error_instance";
  }
  if (
    vm.state === "stopped" &&
    vm.desired_state === "stopped" &&
    !getManagedComputeProviderCapabilities(vm.provider).stopKeepsInstance
  ) {
    return "stopped_vm_instance";
  }
  return undefined;
}

/** A VM that is stopped (and meant to be) whose stop deleted the boot disk
 * its provider's stops keep (stopDeletesKeptBootDisk). */
export function stoppedVmHasNoBootDisk(
  vm: Pick<
    ComputeVmRow,
    "provider" | "home_volume_id" | "metadata" | "state" | "desired_state"
  >,
): boolean {
  return (
    vm.state === "stopped" &&
    vm.desired_state === "stopped" &&
    stopDeletesKeptBootDisk(vm)
  );
}

export { RetryableComputeWorkError };

export function computeWorkFailureState(err: unknown) {
  return err instanceof RetryableComputeWorkError ? err.failureState : "failed";
}

export function isSpotCapacityError(err: unknown): boolean {
  const message = `${err ?? ""}`.toUpperCase();
  return [
    "ZONE_RESOURCE_POOL_EXHAUSTED",
    "RESOURCE_POOL_EXHAUSTED",
    "RESOURCE_NOT_READY",
    "INSUFFICIENT CAPACITY",
    "STOCKOUT",
  ].some((pattern) => message.includes(pattern));
}

export function shouldRecoverSpotCapacityFailure(
  vm: Pick<ComputeVmRow, "desired_pricing_model" | "effective_pricing_model">,
  err: unknown,
): boolean {
  return (
    vm.desired_pricing_model === "spot" &&
    vm.effective_pricing_model === "spot" &&
    isSpotCapacityError(err)
  );
}

export function shouldReplaceNebiusSpotInterruption(
  vm: Pick<
    ComputeVmRow,
    | "provider"
    | "desired_pricing_model"
    | "effective_pricing_model"
    | "state"
    | "spot_recovery_state"
  >,
): boolean {
  const capabilities = getManagedComputeProviderCapabilities(vm.provider);
  return (
    capabilities.supportsSpot &&
    !capabilities.stopKeepsInstance &&
    vm.desired_pricing_model === "spot" &&
    vm.effective_pricing_model === "spot" &&
    vm.state === "recovering" &&
    vm.spot_recovery_state?.phase === "retrying_spot" &&
    !!vm.spot_recovery_state?.last_preempted_at
  );
}

export function providerRuntimePublicAddressStatus(opts: {
  provider: ComputeVmRow["provider"];
  expected: string | null | undefined;
  observed: string | undefined;
}): "ready" | "pending" | "mismatch" {
  const addressInSpec =
    getManagedComputeProviderCapabilities(opts.provider).publicAddressModel ===
    "instance-spec";
  if (addressInSpec && !opts.observed) return "pending";
  if (addressInSpec && !opts.expected && opts.observed) {
    return "ready";
  }
  if (opts.observed === opts.expected) return "ready";
  return "mismatch";
}

export function providerStartDisposition(
  status: "missing" | "starting" | "running" | "stopping" | "stopped" | "error",
): "provision" | "wait" | "ready" | "start" {
  if (status === "missing") return "provision";
  if (status === "starting" || status === "stopping") return "wait";
  if (status === "running") return "ready";
  return "start";
}

export function runningVmWorkAlreadySatisfied(
  vm: Pick<ComputeVmRow, "state" | "desired_state">,
  opts?: { providerConfirmedMissing?: boolean },
): boolean {
  return (
    !opts?.providerConfirmedMissing &&
    vm.state === "ready" &&
    vm.desired_state === "running"
  );
}

/** A previously ready VM whose managed SSH authorization was lost after a
 * restart: the instance alone is replaced (disks and address kept) and
 * provisioned again. Never on a provider switched off: then the readiness
 * failure is shown and the instance is kept. */
export async function repairLostSshAccess(current: ComputeVmRow, err: unknown) {
  // (the repair deletes the instance and provisions a new one: never on a
  //  provider switched off)
  if (await providerSwitchedOff(current.provider)) {
    return await keepRunningInstanceForProviderTurnedOff(current, err);
  }
  const message =
    "Nebius VM lost its managed SSH authorization after restart; replacing only the instance while preserving its disks and address";
  const repairing = (await updateComputeVm(current.id, {
    state: "recovering",
    error: message,
  }))!;
  await appendComputeEvent({
    vm: repairing,
    actor_kind: "worker",
    action: "repair_ssh_access",
    idempotency_key: `repair-ssh:${repairing.id}:${repairing.instance_generation}`,
    old_state: current.state,
    new_state: "recovering",
    status: "started",
    details: { provider: repairing.provider },
  });
  try {
    await observeVmPhase(repairing, "provider_replace_lost_ssh", async () =>
      replaceProviderComputeInstance(repairing),
    );
  } catch (replaceErr) {
    // (switched off after the check above: the provider layer refused the
    //  replacement before doing anything, so the instance is still there)
    if (isProviderTurnedOffError(replaceErr)) {
      return await keepRunningInstanceForProviderTurnedOff(current, err);
    }
    throw replaceErr;
  }
  await updateComputeInstance(repairing, {
    deleted: true,
    terminal_reason: "lost_managed_ssh_authorization",
  });
  return await provision(repairing);
}

/** A running instance that failed its readiness check, on a provider
 * switched off: kept as it is, with its running intent. The readiness
 * failure is shown on the VM; nothing is replaced, stopped or provisioned,
 * and it isn't counted as a start failure (the work ends). A later reconcile
 * checks readiness again, and repairs once the provider is back on. */
async function keepRunningInstanceForProviderTurnedOff(
  current: ComputeVmRow,
  err: unknown,
): Promise<void> {
  const error = `${err instanceof Error ? err.message : err} (the instance is kept: its provider is turned off on this site, so it isn't replaced)`;
  logger.warn("readiness failed on a provider switched off: instance kept", {
    vm_id: current.id,
    provider: current.provider,
    err: `${err}`,
  });
  await updateComputeVm(current.id, { state: current.state, error });
}

export function vmReadinessIntentIsRunning(
  vm: Pick<ComputeVmRow, "desired_state"> | undefined,
): boolean {
  return vm?.desired_state === "running";
}

export function shouldRepairNebiusSshAfterRestart(
  vm: Pick<
    ComputeVmRow,
    "provider" | "ready_at" | "metadata" | "desired_state"
  >,
  err: unknown,
): boolean {
  return (
    getManagedComputeProviderCapabilities(vm.provider).sshKeySync === "ssh" &&
    vm.desired_state === "running" &&
    !!vm.ready_at &&
    vm.metadata?.provider_generation_provisioning !== true &&
    /permission denied \(publickey\)/i.test(`${err}`)
  );
}

function spotState(vm: ComputeVmRow) {
  return (
    normalizeSpotRecoveryState(vm.spot_recovery_state) ?? { phase: "idle" }
  );
}

export function spotCapacityRecoveryDecision(
  vm: Pick<
    ComputeVmRow,
    "allow_on_demand_fallback" | "spot_recovery_policy" | "spot_recovery_state"
  >,
  now = Date.now(),
) {
  const policy =
    normalizeSpotRecoveryPolicy(vm.spot_recovery_policy) ??
    DEFAULT_SPOT_RECOVERY_POLICY;
  const attempt = Number(vm.spot_recovery_state?.attempt ?? 0) + 1;
  return {
    attempt,
    fallback:
      vm.allow_on_demand_fallback &&
      attempt >= policy.max_restore_attempts_before_fallback,
    retryAt: new Date(
      now +
        computeSpotRetryDelayMs({
          attempt,
          policy,
        }),
    ),
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function managedVmReadinessCommand(
  vm: ComputeVmRow,
  expectedHomeDevice?: string,
  /** /home is a provider-mounted filesystem ("provider-mount") */
  homeProviderMounted = false,
): string {
  if ((vm.operating_system ?? "linux") === "windows") {
    const script = [
      '$ErrorActionPreference="Stop"',
      'if ($env:USERNAME -ne "user") { exit 10 }',
      'if ((Get-Service sshd).Status -ne "Running") { exit 11 }',
      `$revision=(Get-Content -Raw "C:\\ProgramData\\CoCalc\\bootstrap-ready.txt").Trim(); if ($revision -ne "${vm.bootstrap_revision}") { exit 12 }`,
      'Write-Output "ready"',
    ].join("; ");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
  }
  // Older verified VMs wrote only to /run, which is erased on reboot. Their
  // durable boot disk may be trusted after the remaining invariants pass.
  const bootstrapCheck =
    vm.observed_bootstrap_revision === vm.bootstrap_revision
      ? `(test ! -e /var/lib/cocalc-managed-vm/bootstrap-ready || test "$(cat /var/lib/cocalc-managed-vm/bootstrap-ready)" = ${vm.bootstrap_revision})`
      : `(test "$(cat /var/lib/cocalc-managed-vm/bootstrap-ready 2>/dev/null || cat /run/cocalc-managed-vm/bootstrap-ready)" = ${vm.bootstrap_revision})`;
  const checks = [
    'test "$(id -un)" = user',
    'test "$(id -u)" = 1001',
    'test "$(id -gn)" = user',
    'test "$HOME" = /home/user',
    "! id ubuntu >/dev/null 2>&1",
    bootstrapCheck,
    ...(expectedHomeDevice
      ? [
          `test "$(readlink -f "$(findmnt -n -o SOURCE /home/user)")" = "$(readlink -f ${expectedHomeDevice})"`,
        ]
      : []),
    ...(homeProviderMounted ? ["mountpoint -q /home"] : []),
  ].join(" && ");
  return `bash -lc ${shellQuote(checks)}`;
}

async function inspectAndRecordProviderComputeVm(vm: ComputeVmRow) {
  const checkedAt = new Date().toISOString();
  try {
    const observed = await inspectProviderComputeVm(vm);
    const updated = await updateComputeVmProviderObservation(vm.id, {
      state: observed.status,
      checked_at: checkedAt,
      observed_at: checkedAt,
      error: null,
      instance_id: observed.instance?.instance_id ?? null,
      public_ip: observed.instance?.public_ip ?? null,
      pricing_model: observed.instance?.metadata?.pricing_model ?? null,
      provider_state:
        observed.instance?.metadata?.provider_state ??
        observed.instance?.status ??
        null,
      reconciling: observed.instance?.metadata?.reconciling ?? null,
      maintenance_event_id:
        observed.instance?.metadata?.maintenance_event_id ?? null,
      reservation_id: observed.instance?.metadata?.reservation_id ?? null,
      disk_attachments: observed.instance?.metadata?.disk_attachments ?? null,
    });
    if (updated) vm.metadata = updated.metadata;
    return observed;
  } catch (err) {
    const updated = await updateComputeVmProviderObservation(vm.id, {
      checked_at: checkedAt,
      error: `${err}`.slice(0, 4000),
    });
    if (updated) vm.metadata = updated.metadata;
    throw err;
  }
}

export function computeVmProviderObservationAge(
  vm: Pick<ComputeVmRow, "metadata">,
  now = Date.now(),
): number {
  const checkedAt = Date.parse(
    `${vm.metadata?.provider_observation?.checked_at ?? ""}`,
  );
  return Number.isFinite(checkedAt) ? Math.max(0, now - checkedAt) : Infinity;
}

export function computeVmNeedsProviderObservation(
  vm: Pick<ComputeVmRow, "provider" | "desired_state" | "state">,
): boolean {
  // Nebius implements an intentional stop by deleting the instance while
  // retaining its disks. Provider inventory independently detects cloud drift.
  return !(
    !getManagedComputeProviderCapabilities(vm.provider).stopKeepsInstance &&
    vm.desired_state === "stopped" &&
    vm.state === "stopped"
  );
}

export function stoppedVmProviderInstanceNeedsReconciliation(
  status: string | undefined,
): boolean {
  if (!status) return true;
  return !["STOPPED", "STOPPING", "TERMINATED"].includes(status.toUpperCase());
}

async function refreshComputeProviderObservations() {
  const candidates = (await listComputeVmsForInventory())
    .filter(isComputeVmV2)
    .filter(computeVmNeedsProviderObservation)
    .sort(
      (left, right) =>
        computeVmProviderObservationAge(right) -
        computeVmProviderObservationAge(left),
    )
    .slice(0, COMPUTE_PROVIDER_OBSERVATION_BATCH_SIZE);
  let cursor = 0;
  const observeNext = async () => {
    while (cursor < candidates.length) {
      const vm = candidates[cursor++];
      try {
        await inspectAndRecordProviderComputeVm(vm);
      } catch (err) {
        logger.warn("managed compute provider observation failed", {
          vm_id: vm.id,
          provider: vm.provider,
          err,
        });
      }
    }
  };
  await Promise.all(
    Array.from(
      {
        length: Math.min(
          COMPUTE_PROVIDER_OBSERVATION_CONCURRENCY,
          candidates.length,
        ),
      },
      () => observeNext(),
    ),
  );
  return candidates.length;
}

async function waitForSsh(
  vm: ComputeVmRow,
  host: string,
  opts: { timeoutMs?: number; checkHome?: boolean; port?: number } = {},
) {
  const port = opts.port ?? providerComputeSshPort(vm);
  const timeoutMs =
    opts.timeoutMs ??
    ((vm.operating_system ?? "linux") === "windows" ? 12 * 60_000 : 180_000);
  const deadline = Date.now() + timeoutMs;
  let lastError = "SSH is not ready";
  const homeVolume =
    vm.home_volume_id && opts.checkHome !== false
      ? await getComputeVolumeById(vm.home_volume_id)
      : undefined;
  if (vm.home_volume_id && opts.checkHome !== false && !homeVolume) {
    throw new Error("managed VM home volume row is missing");
  }
  const homeProviderMounted =
    !!homeVolume &&
    getManagedComputeProviderCapabilities(vm.provider).homeVolumeAttach ===
      "provider-mount";
  const expectedHomeDevice =
    homeVolume && !homeProviderMounted
      ? getComputeProviderAdapter(vm.provider).homeVolumeDevicePath(homeVolume)
      : undefined;
  const command = managedVmReadinessCommand(
    vm,
    expectedHomeDevice,
    homeProviderMounted,
  );
  await withComputeVmControllerIdentity(vm, async (identity) => {
    while (Date.now() < deadline) {
      if (!vmReadinessIntentIsRunning(await getComputeVmById(vm.id))) return;
      try {
        await new Promise<void>((resolve, reject) => {
          const socket = net.createConnection({ host, port });
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(`TCP ${port} timeout`));
          }, 3000);
          socket.once("connect", () => {
            clearTimeout(timer);
            socket.destroy();
            resolve();
          });
          socket.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
        await execFileAsync(
          "ssh",
          managedVmReadinessSshArgs({
            privateKeyPath: identity.privateKeyPath,
            destination: `${vm.ssh_user || "user"}@${host}`,
            command,
            port,
          }),
          { timeout: 15_000 },
        );
        return;
      } catch (err) {
        lastError = `${err}`;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    const diagnostics = await bootDiagnostics(vm, host, identity, port);
    throw new Error(
      `SSH readiness timed out: ${lastError}${
        diagnostics ? `\nBoot diagnostics:\n${diagnostics}` : ""
      }`,
    );
  });
}

/** What a Linux VM's boot reports, for a readiness failure's error: the
 * cloud-init status and the end of its output (the bootstrap's own output
 * is there). Best effort and bounded. */
async function bootDiagnostics(
  vm: ComputeVmRow,
  host: string,
  identity: { privateKeyPath: string },
  port?: number,
): Promise<string | undefined> {
  if ((vm.operating_system ?? "linux") === "windows") return undefined;
  try {
    const { stdout } = await execFileAsync(
      "ssh",
      managedVmReadinessSshArgs({
        privateKeyPath: identity.privateKeyPath,
        destination: `${vm.ssh_user || "user"}@${host}`,
        command: getManagedComputeProviderCapabilities(vm.provider)
          .containerInstance
          ? MANAGED_CONTAINER_BOOT_DIAGNOSTICS_COMMAND
          : MANAGED_VM_BOOT_DIAGNOSTICS_COMMAND,
        port,
      }),
      { timeout: 15_000 },
    );
    return `${stdout}`.trim().slice(-3000) || undefined;
  } catch (err) {
    return `(unavailable: ${`${err}`.slice(0, 300)})`;
  }
}

export const MANAGED_VM_BOOT_DIAGNOSTICS_COMMAND = `bash -lc ${shellQuote(
  "sudo -n cloud-init status --long 2>&1 | head -n 15; echo '--- cloud-init output'; sudo -n tail -n 25 /var/log/cloud-init-output.log 2>&1",
)}`;

/** A container VM has no cloud-init: its bootstrap logs to a file. */
export const MANAGED_CONTAINER_BOOT_DIAGNOSTICS_COMMAND = `bash -lc ${shellQuote(
  "sudo -n tail -n 30 /var/log/cocalc-managed-vm/bootstrap.log 2>&1",
)}`;

export function managedVmReadinessSshArgs(opts: {
  privateKeyPath: string;
  destination: string;
  command: string;
  /** the VM's SSH port, if not 22 */
  port?: number;
}): string[] {
  return [
    "-i",
    opts.privateKeyPath,
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "ConnectTimeout=5",
    ...sshPortArgs(opts.port),
    // "--" ends the options: the destination can never be read as one.
    "--",
    opts.destination,
    opts.command,
  ];
}

export function volumeAttachedToVm(users: string[], vm: ComputeVmRow) {
  const providerInstanceId = vm.provider_instance_id;
  const expectedPath = `/instances/${providerInstanceId}`;
  return users.some(
    (user) => user === providerInstanceId || user.endsWith(expectedPath),
  );
}

// "after-create" providers: the volume is attached once the instance runs,
// the provider reports its exact device path (recorded on the volume, and
// stable across attaches), and /home is mounted over SSH with that path.
async function attachAndMountHomeVolume(
  vm: ComputeVmRow,
  volume: ComputeVolumeRow,
  runtime: { public_ip?: string },
) {
  const device = await observeVmPhase(vm, "provider_attach_home", async () =>
    attachProviderComputeHomeVolume(vm, volume),
  );
  await updateComputeVolume(
    volume.id,
    {
      attachment_state: "attached",
      error: null,
      metadata: { ...(volume.metadata ?? {}), attached_device: device },
    },
    { fence: "live" },
  );
  const host = runtime.public_ip ?? providerComputeSshHost(vm);
  if (!host) {
    throw new RetryableComputeWorkError(
      "waiting for the VM's public address to mount /home",
      new Date(Date.now() + 5_000),
      "provisioning",
    );
  }
  // the worker's heartbeat keeps the lease during the (bounded) mount wait;
  // renewing here fails fast if it was lost meanwhile
  await observeVmPhase(vm, "mount_home", async () =>
    mountProviderComputeHomeVolume(vm, host, device),
  );
  await renewCurrentComputeWorkLease();
}

async function waitForVolumeAttachment(
  volume: ComputeVolumeRow,
  vm: ComputeVmRow,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const observed = await inspectProviderComputeVolume(volume);
    if (observed && volumeAttachedToVm(observed.users, vm)) return observed;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(
    `persistent volume '${volume.name}' was not attached to the expected VM`,
  );
}

type ObservedRuntime = Pick<
  HostRuntime | RemoteInstance,
  | "public_ip"
  | "public_ssh_port"
  | "private_ip"
  | "internal_hostname"
  | "metadata"
> & { instance_id?: string };

export function computeRuntimeMetadata(
  current: Record<string, any> | undefined,
  runtime: ObservedRuntime,
) {
  return {
    ...(current ?? {}),
    ...(runtime.metadata ?? {}),
    private_ip: runtime.private_ip ?? current?.private_ip,
    internal_hostname: runtime.internal_hostname ?? current?.internal_hostname,
  };
}

export function runtimeIdentityChanged(
  current: Record<string, any>,
  observed: ObservedRuntime,
) {
  return (
    (observed.private_ip != null &&
      observed.private_ip !== current.private_ip) ||
    (observed.internal_hostname != null &&
      observed.internal_hostname !== current.internal_hostname) ||
    (observed.metadata?.gcp_instance_id != null &&
      observed.metadata.gcp_instance_id !== current.gcp_instance_id)
  );
}

async function ensureVmPublicAddress(vm: ComputeVmRow): Promise<ComputeVmRow> {
  // Nebius-managed VMs use provider-assigned dynamic addresses. The instance
  // controller records the observed address and updates DNS after creation.
  // Existing leases with a reserved address keep using it until it is released.
  if (
    getManagedComputeProviderCapabilities(vm.provider).publicAddressModel ===
      "instance-spec" &&
    !vm.public_address_id
  )
    return vm;
  const observed = await observeVmPhase(vm, "ensure_public_address", async () =>
    ensureProviderComputePublicAddress(vm),
  );
  return (await updateComputeVm(vm.id, {
    public_address_id: observed.id,
    public_address_state: "assigned",
    public_address_updated_at: new Date(),
    public_ip: observed.ip,
  }))!;
}

async function ensureVmDns(vm: ComputeVmRow): Promise<ComputeVmRow> {
  if (!vm.public_ip) throw new Error("cannot publish VM DNS without an IP");
  try {
    const dns = await observeVmPhase(vm, "ensure_dns", async () =>
      ensureUnproxiedAddressDns({
        name: vm.public_hostname,
        ipAddress: vm.public_ip!,
        record_id: vm.dns_record_id ?? undefined,
      }),
    );
    return (await updateComputeVm(vm.id, {
      dns_record_id: dns.record_id,
      dns_state: "ready",
      dns_updated_at: new Date(),
      dns_error: null,
    }))!;
  } catch (err) {
    const message = `${(err as Error)?.message ?? err}`.slice(0, 4000);
    await updateComputeVm(vm.id, {
      dns_state: "degraded",
      dns_updated_at: new Date(),
      dns_error: message,
    });
    logger.warn("managed compute DNS is degraded", {
      vm_id: vm.id,
      hostname: vm.public_hostname,
      err: message,
    });
    return (await getComputeVmById(vm.id))!;
  }
}

async function releaseVmNetwork(vm: ComputeVmRow): Promise<ComputeVmRow> {
  await observeVmPhase(vm, "release_dns", async () =>
    deleteHostDns({
      record_id: vm.dns_record_id ?? undefined,
      name: vm.public_hostname,
    }),
  );
  const withoutDns = (await updateComputeVm(vm.id, {
    dns_record_id: null,
    dns_state: "stopped",
    dns_updated_at: new Date(),
    dns_error: null,
  }))!;
  await observeVmPhase(vm, "release_public_address", async () =>
    releaseProviderComputePublicAddress(withoutDns),
  );
  return (await updateComputeVm(vm.id, {
    public_address_id: null,
    public_address_state: "released",
    public_address_updated_at: new Date(),
    public_ip: null,
  }))!;
}

export function managedVmProjectSshConfigNeedsSync(
  vm: Pick<ComputeVmRow, "name" | "metadata">,
): boolean {
  return (
    vm.metadata?.project_ssh_config?.state !== "ready" ||
    vm.metadata?.project_ssh_config?.alias !== vm.name
  );
}

function normalizedProjectAccessKeys(
  access: ComputeVmProjectAccessRow[],
): string[] {
  return Array.from(
    new Set(
      access
        .filter(({ revoked_at }) => !revoked_at)
        .map(({ ssh_public_key }) => `${ssh_public_key ?? ""}`.trim())
        .filter(Boolean),
    ),
  ).sort();
}

// A degraded project grant is retried with exponential backoff. Without it,
// every provider observation (each 30 s per VM) retried every degraded grant;
// each retry issues a project-host token, which pushes the collaborator map to
// the project's host. A grant that fails every time (say, a conflicting Host
// entry in the project's SSH config) then loaded that host forever, and when
// the host was slow the waiting requests used up its whole API.
const PROJECT_ACCESS_SYNC_BACKOFF_BASE_MS = 60_000;
const PROJECT_ACCESS_SYNC_BACKOFF_MAX_MS = 30 * 60_000;

export function projectAccessSyncBackoffMs(failures: number): number {
  const n = Math.max(1, Math.floor(Number(failures) || 0));
  return Math.min(
    PROJECT_ACCESS_SYNC_BACKOFF_MAX_MS,
    PROJECT_ACCESS_SYNC_BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 16),
  );
}

export function projectAccessSyncBackingOff(
  grant: Pick<ComputeVmProjectAccessRow, "state" | "updated_at" | "metadata">,
  now = Date.now(),
): boolean {
  if (grant.state !== "degraded") return false;
  const updated = new Date(grant.updated_at as any).valueOf();
  if (!Number.isFinite(updated)) return false;
  return (
    now - updated <
    projectAccessSyncBackoffMs(grant.metadata?.sync_failures ?? 1)
  );
}

export function managedVmProjectAccessNeedsSync(
  vm: Pick<ComputeVmRow, "metadata">,
  access: ComputeVmProjectAccessRow[],
  opts: { require_provider_persistence?: boolean; now?: number } = {},
): boolean {
  const desiredKeys = normalizedProjectAccessKeys(access);
  const recordedKeys = Array.from(
    new Set(
      (vm.metadata?.project_ssh_public_keys ?? [])
        .map((key) => `${key ?? ""}`.trim())
        .filter(Boolean),
    ),
  ).sort();
  const providerFingerprint = `${
    vm.metadata?.project_ssh_provider_key_fingerprint ?? ""
  }`.trim();
  const expectedProviderFingerprint =
    managedVmProjectAccessKeyFingerprint(access);
  const hasProjectAccessHistory = access.length > 0 || recordedKeys.length > 0;
  return (
    desiredKeys.join("\n") !== recordedKeys.join("\n") ||
    ((opts.require_provider_persistence ?? true) &&
      hasProjectAccessHistory &&
      providerFingerprint !== expectedProviderFingerprint) ||
    access.some(
      (grant) =>
        (grant.revoked_at
          ? grant.state !== "revoked"
          : grant.state !== "ready") &&
        !projectAccessSyncBackingOff(grant, opts.now),
    )
  );
}

export function managedVmProjectAccessKeyFingerprint(
  access: ComputeVmProjectAccessRow[],
): string {
  return createHash("sha256")
    .update(normalizedProjectAccessKeys(access).join("\n"))
    .digest("hex");
}

export function managedVmProjectConfigShouldBeEnabled(
  grant: Pick<ComputeVmProjectAccessRow, "revoked_at">,
): boolean {
  return !grant.revoked_at;
}

async function syncVmProjectAccess(
  vm: ComputeVmRow,
  enabled: boolean,
): Promise<ComputeVmRow> {
  const access = await listComputeVmProjectAccess({
    vm_id: vm.id,
    include_revoked: true,
  });
  const desiredKeys = normalizedProjectAccessKeys(access);
  let next = (await updateComputeVm(vm.id, {
    metadata: {
      ...(vm.metadata ?? {}),
      project_ssh_public_keys: desiredKeys,
    },
  }))!;
  if (enabled) {
    await observeVmPhase(next, "sync_project_ssh_authorized_keys", async () =>
      ensureProviderComputeSshAccess(next),
    );
    next = (await updateComputeVm(vm.id, {
      metadata: {
        ...(next.metadata ?? {}),
        project_ssh_provider_key_fingerprint:
          managedVmProjectAccessKeyFingerprint(access),
      },
    }))!;
  }
  for (const grant of access) {
    const shouldEnableConfig = managedVmProjectConfigShouldBeEnabled(grant);
    if (!shouldEnableConfig && grant.state === "revoked") continue;
    // Another grant may have triggered this pass; a failing one waits out
    // its backoff (the VM-level keys above are already in sync).
    if (projectAccessSyncBackingOff(grant)) continue;
    if (shouldEnableConfig && !grant.ssh_public_key?.trim()) {
      await updateComputeVmProjectAccessState({
        vm_id: vm.id,
        project_id: grant.project_id,
        state: "degraded",
        error: "Project deploy SSH key is missing",
      });
      continue;
    }
    try {
      await observeVmPhase(next, "sync_project_ssh_config", async () =>
        syncManagedVmProjectSshConfig({
          account_id: vm.owner_account_id,
          project_id: grant.project_id,
          vm_id: vm.id,
          vm_name: vm.name,
          // the address itself: it changes on every start where a stop
          // deletes the server, and a DNS name would lag or be cached
          // missing (the name is published only once the VM is ready)
          hostname: vm.public_ip ?? vm.public_hostname,
          enabled: shouldEnableConfig,
          stopped: !vm.public_ip,
          port: vm.public_ip ? providerComputeSshPort(vm) : undefined,
          host_key_generation: managedVmHostIdentityIsEphemeral(vm)
            ? Number(vm.instance_generation ?? 0)
            : undefined,
        }),
      );
      await updateComputeVmProjectAccessState({
        vm_id: vm.id,
        project_id: grant.project_id,
        state: grant.revoked_at ? "revoked" : "ready",
        error: null,
      });
    } catch (err) {
      const message = `${(err as Error)?.message ?? err}`.slice(0, 4000);
      const failures = Number(grant.metadata?.sync_failures ?? 0) + 1;
      logger.warn("managed compute project access reconciliation degraded", {
        vm_id: vm.id,
        project_id: grant.project_id,
        enabled: shouldEnableConfig,
        failures,
        retry_in_ms: projectAccessSyncBackoffMs(failures),
        err: message,
      });
      await updateComputeVmProjectAccessState({
        vm_id: vm.id,
        project_id: grant.project_id,
        state: "degraded",
        error: message,
        sync_failed: true,
      });
    }
  }
  next = (await getComputeVmById(vm.id)) ?? next;
  return next;
}

/** A cloud /home save of a running VM: periodic (queued by the sweep in
 * the worker loop) or asked for by the owner ("Save /home now"). Never
 * changes the VM's state: any failure, including the site config, the SSH
 * identity or the VM's shell, is recorded on the home volume and shown
 * there. Only a lost work lease propagates. */
async function cloudHomeSave(
  vm: ComputeVmRow,
  trigger: "timer" | "user" = "timer",
): Promise<void> {
  if (
    !cloudHomeEnabled(vm) ||
    vm.state !== "ready" ||
    vm.desired_state !== "running" ||
    !vm.public_ip
  ) {
    return;
  }
  try {
    await observeVmPhase(vm, "cloud_home_periodic_save", async () =>
      withComputeVmControllerIdentity(vm, async (identity) =>
        saveCloudHomeNow(
          vm,
          {
            host: vm.public_ip!,
            port: vm.public_ssh_port ?? undefined,
            user: vm.ssh_user || "user",
            privateKeyPath: identity.privateKeyPath,
          },
          undefined,
          { trigger },
        ),
      ),
    );
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    try {
      await recordCloudHomeSaveError(
        vm.id,
        `Saving /home failed: ${(err as Error)?.message ?? err}`,
      );
    } catch (recordErr) {
      logger.warn("could not record a failed cloud /home save", {
        vm_id: vm.id,
        err: `${recordErr}`,
      });
    }
  }
}

async function reconcileVmSshAccess(vm: ComputeVmRow): Promise<void> {
  if (vm.state !== "ready" || !vm.public_ip) return;
  await observeVmPhase(vm, "sync_ssh_authorized_keys", async () =>
    ensureProviderComputeSshAccess(vm),
  );
}

/** A ready VM's metadata: the observed runtime, no generation in progress,
 * and no provision failures (its next failures count from zero). */
export function readyVmMetadata(
  metadata: ComputeVmRow["metadata"] | undefined,
  runtime: ObservedRuntime,
) {
  const { provision_failures: _cleared, ...rest } = metadata ?? {};
  return {
    ...rest,
    runtime: computeRuntimeMetadata(metadata?.runtime, runtime),
    provider_generation_provisioning: false,
  };
}

async function markReady(vm: ComputeVmRow, runtime: ObservedRuntime) {
  const publicIp = runtime.public_ip;
  if (!publicIp) {
    // The provider reported the VM running before its address (or, on
    // RunPod, the pod's SSH endpoint) was published, or a separate read saw
    // it first: not a failure, just not ready yet.
    throw new RetryableComputeWorkError(
      "the VM is running, but its public address is not published yet",
      new Date(Date.now() + 5_000),
      "provisioning",
    );
  }
  const sshPort = runtime.public_ssh_port ?? undefined;
  if (
    vm.home_volume_id &&
    getManagedComputeProviderCapabilities(vm.provider).homeVolumeAttach ===
      "after-create"
  ) {
    // The bootstrap finishes first: mounting /home over SSH while it still
    // runs would race it (it creates the user, installs the keys the mount
    // script restores, and only then records that it is done).
    await observeVmPhase(vm, "wait_bootstrap", async () =>
      waitForSsh(vm, publicIp, { checkHome: false, port: sshPort }),
    );
    // idempotent: an attached volume reports its device again, and the
    // mount script leaves a correctly mounted /home alone
    const volume = await getComputeVolumeById(vm.home_volume_id);
    if (!volume) throw new Error("managed VM home volume row is missing");
    await attachAndMountHomeVolume(vm, volume, { public_ip: publicIp });
  }
  try {
    await observeVmPhase(vm, "verify_bootstrap", async () =>
      waitForSsh(vm, publicIp, { port: sshPort }),
    );
  } catch (err) {
    const current = await getComputeVmById(vm.id);
    if (current && shouldRepairNebiusSshAfterRestart(current, err)) {
      return await repairLostSshAccess(current, err);
    }
    throw err;
  }
  const current = await getComputeVmById(vm.id);
  if (!current || current.desired_state !== "running") {
    if (current?.desired_state === "stopped") return await stop(current);
    if (current?.desired_state === "deleted") return await remove(current);
    return;
  }
  if (cloudHomeEnabled(current)) {
    // The keys sshd accepts come from the hub's records on every start,
    // never from what the restored /home holds. Written BEFORE the restore,
    // so access revoked since the server was created ends before /home is
    // there (sshd reads only the root-owned file outside /home, so the
    // restore can't change it). At this instance's address and port: the
    // row isn't updated with them until the VM is marked ready, below.
    await observeVmPhase(current, "cloud_home_ssh_keys", async () =>
      ensureProviderComputeSshAccess({
        ...current,
        public_ip: publicIp,
        public_ssh_port: sshPort ?? null,
      }),
    );
    // /home is restored before the VM is running: never an empty /home
    try {
      await observeVmPhase(current, "cloud_home_restore", async () =>
        withComputeVmControllerIdentity(current, async (identity) =>
          startCloudHome(current, {
            host: publicIp,
            port: sshPort,
            user: current.ssh_user || "user",
            privateKeyPath: identity.privateKeyPath,
          }),
        ),
      );
    } catch (err) {
      if (!(err instanceof CloudHomeRestoreError)) throw err;
      return await stopForCloudHomeRestoreFailure(current, err);
    }
  }
  // Ready only if the VM is still meant to run this server, checked under
  // the lock stops and deletions take (the restore above may have taken
  // minutes, and the owner may have stopped or deleted it meanwhile, e.g.
  // keeping its /home): otherwise the stop or deletion goes on from here.
  const marked = await updateComputeVmIf(
    vm.id,
    {
      state: "ready",
      public_ip: publicIp,
      public_ssh_port: sshPort ?? null,
      metadata: readyVmMetadata(current.metadata, runtime),
      ready_at: new Date(),
      stopped_at: null,
      error: null,
      observed_bootstrap_revision: vm.bootstrap_revision,
      spot_recovery_state:
        current.effective_pricing_model === "spot"
          ? {
              ...(current.spot_recovery_state ?? {}),
              phase: "idle",
              attempt: 0,
              last_recovered_at: new Date().toISOString(),
            }
          : current.spot_recovery_state,
    },
    (latest) =>
      latest.desired_state === "running" &&
      (latest.instance_generation ?? 0) === (current.instance_generation ?? 0),
  );
  if (marked.skipped) {
    const latest = marked.vm;
    if (!latest || latest.deleted_at) return;
    // (its address, for a cloud /home VM's final save of what it restored)
    const withAddress = {
      ...latest,
      public_ip: publicIp,
      public_ssh_port: sshPort ?? null,
    };
    if (latest.desired_state === "stopped") return await stop(withAddress);
    if (latest.desired_state === "deleted") return await remove(withAddress);
    return;
  }
  let next: ComputeVmRow | undefined = marked.vm;
  next = await ensureVmDns(next!);
  next = await syncVmProjectAccess(next!, true);
  await updateComputeInstance(next!, {
    public_ip: publicIp,
    running: true,
    ready: true,
  });
  await appendComputeEvent({
    vm: next!,
    actor_kind: "worker",
    action: "ready",
    idempotency_key: `ready:${vm.id}:${vm.instance_generation}`,
    old_state: vm.state,
    new_state: "ready",
    status: "success",
  });
  await reconcileVmBilling(next!, "running");
}

export const PROVISION_FAILURE_LIMIT = 3;
// Failures closer together than one reconcile pass count once, so a
// provider blip of a few seconds cannot use up every attempt.
export const PROVISION_FAILURE_SPACING_MS = 15_000;

export function provisionFailureDecision(
  previous: { count?: unknown; last_at?: unknown } | undefined,
  now: number,
): { count: number; counted: boolean; giveUp: boolean } {
  const before = Number(previous?.count);
  const count = Number.isInteger(before) && before > 0 ? before : 0;
  const lastAt = Date.parse(`${previous?.last_at ?? ""}`);
  if (
    count > 0 &&
    Number.isFinite(lastAt) &&
    now - lastAt < PROVISION_FAILURE_SPACING_MS
  ) {
    return { count, counted: false, giveUp: false };
  }
  return {
    count: count + 1,
    counted: true,
    giveUp: count + 1 >= PROVISION_FAILURE_LIMIT,
  };
}

// A VM that cannot be provisioned is not retried forever at reconcile pace:
// after PROVISION_FAILURE_LIMIT spaced, non-retryable failures it is stopped
// with the error shown. The count resets when the VM becomes ready and when
// the user starts it again. Retryable work, spot-capacity recovery and
// ComputeCapacityError keep their own handling.
async function provision(
  vm: ComputeVmRow,
  opts?: { providerConfirmedMissing?: boolean },
) {
  try {
    return await provisionOnce(vm, opts);
  } catch (err) {
    // (a ComputeCapacityError never gets here: provisionOnce stops the VM)
    return await countStartFailure(vm, err);
  }
}

/** A failed provision or provider start: counted (spaced), and after
 * PROVISION_FAILURE_LIMIT the VM is stopped with the error shown; until
 * then the error is rethrown (and the work retried). A start of an existing
 * instance counts too: e.g. one the provider keeps failing to start must
 * not be retried at reconcile pace forever. */
async function countStartFailure(vm: ComputeVmRow, err: unknown) {
  // (the provider-layer backstop refused a mutation: the switch is off; the
  //  VM is stopped with the reason, not counted as a failure)
  if (isProviderTurnedOffError(err)) {
    return await stopForProviderTurnedOff(vm);
  }
  if (
    err instanceof RetryableComputeWorkError ||
    err instanceof ComputeWorkLeaseLostError
  ) {
    throw err;
  }
  const current = (await getComputeVmById(vm.id)) ?? vm;
  if (current.desired_state !== "running") throw err;
  const decision = provisionFailureDecision(
    current.metadata?.provision_failures,
    Date.now(),
  );
  if (decision.counted) {
    await setComputeVmProvisionFailures(vm.id, {
      count: decision.count,
      last_at: new Date().toISOString(),
      last_error: `${err}`.slice(0, 500),
    });
  }
  if (!decision.giveUp) throw err;
  return await stopAfterProvisionFailures(current, err, decision.count);
}

async function stopAfterProvisionFailures(
  vm: ComputeVmRow,
  err: unknown,
  attempts: number,
) {
  const error = `could not start after ${attempts} attempts: ${`${err}`.slice(0, 1000)}`;
  logger.warn("managed compute VM could not be provisioned; stopping it", {
    vm: vm.id.slice(0, 8),
    provider: vm.provider,
    attempts,
    err: `${err}`.slice(0, 300),
  });
  const newState = await stopWithError(vm, error, "provision_failed");
  await setComputeVmProvisionFailures(vm.id, null);
  await appendComputeEvent({
    vm,
    actor_kind: "worker",
    action: "provision_failed",
    idempotency_key: `provision-failed:${vm.id}:${vm.instance_generation}:${Date.now()}`,
    old_state: vm.state,
    new_state: newState,
    status: "failure",
    details: { attempts, error },
  });
}

async function provisionOnce(
  vm: ComputeVmRow,
  opts?: { providerConfirmedMissing?: boolean },
) {
  if (vm.desired_state === "deleted") return await remove(vm);
  if (vm.desired_state === "stopped") {
    await updateComputeVm(vm.id, { state: "stopped", error: null });
    return;
  }
  if (runningVmWorkAlreadySatisfied(vm, opts)) return;
  // A provider switched off creates nothing more: a VM requested just before,
  // or one whose instance is gone, is stopped with the reason instead (on a
  // provider whose stop deletes the instance, each such start would be a new
  // paid instance). A VM that is already running isn't touched.
  if (await providerSwitchedOff(vm.provider)) {
    return await stopForProviderTurnedOff(vm);
  }
  await refreshCourseVmForProvider(vm);
  const replacingReadyGeneration =
    !!vm.ready_at && vm.metadata?.provider_generation_provisioning !== true;
  if (replacingReadyGeneration)
    denyCourseVmMutation(vm, "Provider generation replacement");
  // A generation that never became ready but whose instance is gone (a failed
  // start, or a stop that deleted it) is not continued: its instance row
  // would carry the old instance's creation time (seen on lite2b as "Taking
  // longer than usual · 782m elapsed").
  const beginningNewGeneration =
    replacingReadyGeneration || (await computeInstanceGenerationEnded(vm));
  let provisioning = (await updateComputeVm(vm.id, {
    state: "provisioning",
    instance_generation:
      vm.instance_generation + (beginningNewGeneration ? 1 : 0),
    observed_bootstrap_revision: beginningNewGeneration
      ? null
      : vm.observed_bootstrap_revision,
    error: null,
    metadata: {
      ...vm.metadata,
      provider_generation_provisioning: !!vm.ready_at,
    },
  }))!;
  // This timestamp is the user-visible beginning of provider provisioning,
  // not the later point when the provider creation call returns.
  await insertComputeInstance(provisioning);
  let volume: ComputeVolumeRow | undefined;
  if (provisioning.home_volume_id) {
    volume = await getComputeVolumeById(provisioning.home_volume_id);
    if (!volume || volume.deleted_at || volume.desired_state !== "ready") {
      throw new Error("attached compute volume is unavailable");
    }
    if (!volume.ready_at) {
      throw new RetryableComputeWorkError(
        `waiting for home volume '${volume.name}'`,
        new Date(Date.now() + 2_000),
        "provisioning",
      );
    }
    const disk = await inspectProviderComputeVolume(volume);
    if (!disk) {
      throw new Error(
        `previously ready compute volume '${volume.name}' is missing at the provider`,
      );
    }
    volume = (await updateComputeVolume(volume.id, {
      state: "ready",
      size_gb: volume.desired_size_gb,
      effective_size_gb: disk.size_gb,
      ready_at: volume.ready_at ?? new Date(),
      error: null,
      metadata: { ...(volume.metadata ?? {}), provider: disk },
    }))!;
  }
  provisioning = await ensureVmPublicAddress(provisioning);
  await refreshCourseVmForProvider(provisioning);
  let runtime;
  try {
    runtime = await observeVmPhase(provisioning, "provider_create", async () =>
      createProviderComputeVm(provisioning, volume),
    );
  } catch (err) {
    if (shouldRecoverSpotCapacityFailure(provisioning, err)) {
      return await recoverFromSpotCapacityFailure(provisioning, err);
    }
    if (isComputeCapacityError(err)) {
      return await stopForNoCapacity(provisioning, err);
    }
    throw err;
  }
  const latest = await getComputeVmById(provisioning.id);
  if (!latest) return;
  provisioning = latest;
  await updateComputeInstance(provisioning, {
    provider_instance_id:
      runtime.instance_id ?? provisioning.provider_instance_id,
    public_ip: runtime.public_ip ?? provisioning.public_ip,
  });
  const runtimeMetadata = {
    ...(provisioning.metadata ?? {}),
    runtime: computeRuntimeMetadata(provisioning.metadata?.runtime, runtime),
  };
  if (provisioning.desired_state !== "running") {
    const interrupted = (await updateComputeVm(provisioning.id, {
      state: provisioning.desired_state === "deleted" ? "deleting" : "stopping",
      provider_instance_id:
        runtime.instance_id ?? provisioning.provider_instance_id,
      public_ip: runtime.public_ip ?? provisioning.public_ip,
      public_ssh_port: runtime.public_ip
        ? (runtime.public_ssh_port ?? null)
        : (provisioning.public_ssh_port ?? null),
      metadata: runtimeMetadata,
    }))!;
    await insertComputeInstance(interrupted);
    if (interrupted.desired_state === "deleted") {
      return await remove(interrupted);
    }
    return await stop(interrupted);
  }
  const addressStatus = providerRuntimePublicAddressStatus({
    provider: provisioning.provider,
    expected: provisioning.public_ip,
    observed: runtime.public_ip,
  });
  if (addressStatus === "pending") {
    const waiting = (await updateComputeVm(provisioning.id, {
      provider_instance_id:
        runtime.instance_id ?? provisioning.provider_instance_id,
      public_ip: provisioning.public_ip,
      metadata: runtimeMetadata,
    }))!;
    await insertComputeInstance(waiting);
    throw new RetryableComputeWorkError(
      `${getManagedComputeProviderCapabilities(vm.provider).label} accepted the VM and is still assigning its public IP`,
      new Date(Date.now() + 5_000),
      "provisioning",
    );
  }
  if (addressStatus === "mismatch") {
    throw new Error(
      `provider attached unexpected public IP '${runtime.public_ip ?? "none"}' instead of reserved '${provisioning.public_ip}'`,
    );
  }
  const starting = (await updateComputeVm(vm.id, {
    state: "starting",
    provider_instance_id:
      runtime.instance_id ?? provisioning.provider_instance_id,
    public_ip: runtime.public_ip ?? provisioning.public_ip,
    public_ssh_port: runtime.public_ip
      ? (runtime.public_ssh_port ?? null)
      : (provisioning.public_ssh_port ?? null),
    metadata: runtimeMetadata,
  }))!;
  await insertComputeInstance(starting);
  await reconcileVmBilling(starting, "running");
  // ("after-create" providers attach and mount /home in markReady; for
  // "in-spec" and "provider-mount" it is part of the instance: confirm it)
  if (
    volume &&
    getManagedComputeProviderCapabilities(starting.provider)
      .homeVolumeAttach !== "after-create"
  ) {
    const observedVolume = await waitForVolumeAttachment(volume, starting);
    await updateComputeVolume(
      volume.id,
      {
        attachment_state: "attached",
        error: null,
        metadata: {
          ...(volume.metadata ?? {}),
          provider: observedVolume,
        },
      },
      { fence: "live" },
    );
  }
  await markReady(starting, runtime);
}

/** A VM past its deletion deadline (lease) is stopped, never deleted
 * (stop first, never delete first): the same locked, conditional step as
 * the expiry sweep records the stop intent, its reason and a dedicated stop
 * work item together, and rechecks the deadline under the row lock (an
 * extension that already committed wins). Returns the VM as it is now. */
async function stopExpiredVm(vm: ComputeVmRow): Promise<ComputeVmRow> {
  if (vm.desired_state === "deleted") return vm;
  await enqueueExpiredComputeVms(1, vm.id);
  return (await getComputeVmById(vm.id)) ?? vm;
}

function leaseExpired(vm: ComputeVmRow): boolean {
  return !!vm.expires_at && vm.expires_at.valueOf() <= Date.now();
}

/** A VM whose instance was observed running: ready, once its address is
 * the reserved one. */
async function markObservedRunningReady(
  vm: ComputeVmRow,
  instance: { public_ip?: string | null } | undefined,
) {
  if (
    vm.public_ip &&
    instance?.public_ip &&
    instance.public_ip !== vm.public_ip
  ) {
    throw new Error(
      `running VM public IP drifted from reserved address '${vm.public_ip}' to '${instance.public_ip}'`,
    );
  }
  return await markReady(vm, (instance ?? {}) as any);
}

async function start(vm: ComputeVmRow) {
  if (leaseExpired(vm)) {
    // (re-read after the locked step: an extension committed meanwhile wins,
    //  and the start goes on)
    vm = await stopExpiredVm(vm);
    if (leaseExpired(vm)) return await reconcile(vm);
  }
  if (vm.desired_state === "stopped") return await reconcile(vm);
  if (incompleteStopAttempts(vm)) {
    // a new run; its next stop gets the full number of retries
    await updateComputeVmProviderObservation(vm.id, {
      incomplete_stop_attempts: 0,
    });
  }
  // A provider switched off starts nothing, and this branch always ends the
  // work, from ONE observation: an existing stopped instance isn't started,
  // machine-changed, repriced, replaced or given an address, and nothing is
  // reserved for it; the VM is stopped with the reason. One still in
  // transition is left as it is. One already running is only marked ready
  // (its address checked), nothing else.
  if (
    !runningVmWorkAlreadySatisfied(vm) &&
    (await providerSwitchedOff(vm.provider))
  ) {
    const observed = await inspectAndRecordProviderComputeVm(vm);
    const disposition = providerStartDisposition(observed.status);
    if (disposition === "wait") return;
    if (disposition !== "ready") return await stopForProviderTurnedOff(vm);
    // (the course-funding check a running VM gets: requireCourseVmService
    //  with dispatch, no renewal; no new reservation, though it may sync the
    //  dispatch and binding state)
    await refreshCourseVmForProvider(vm);
    return await markObservedRunningReady(vm, observed.instance);
  }
  await refreshCourseVmForProvider(vm);
  if (runningVmWorkAlreadySatisfied(vm)) return;
  let observed = await inspectAndRecordProviderComputeVm(vm);
  let disposition = providerStartDisposition(observed.status);
  if (disposition === "provision") return await provision(vm);
  if (disposition === "wait") return;
  // (the provider layer refuses these mutations once the switch is off,
  //  e.g. turned off since the check above: what happens then follows the
  //  last observation, see startRefusedAsTurnedOff)
  try {
    if (
      observed.status === "error" &&
      !getManagedComputeProviderCapabilities(vm.provider).stopKeepsInstance &&
      vm.effective_pricing_model === "spot"
    ) {
      // A terminal Nebius instance cannot be started reliably. Replace only the
      // instance while preserving its named boot/home disks and static address.
      await observeVmPhase(vm, "provider_replace_failed_spot", async () =>
        setProviderComputePricing(vm, vm.effective_pricing_model),
      );
      return await provision(vm);
    }
    const observedPricingModel = observed.instance?.metadata?.pricing_model;
    if (
      (observedPricingModel === "spot" ||
        observedPricingModel === "on_demand") &&
      observedPricingModel !== vm.effective_pricing_model
    ) {
      await observeVmPhase(vm, "provider_set_pricing", async () =>
        setProviderComputePricing(vm, vm.effective_pricing_model),
      );
      observed = await inspectAndRecordProviderComputeVm(vm);
      disposition = providerStartDisposition(observed.status);
      if (disposition === "provision") return await provision(vm);
      if (disposition === "wait") return;
    }
    if (disposition === "ready") {
      return await markObservedRunningReady(vm, observed.instance);
    }
    // A stopped Nebius instance whose preset, platform or Spot cap no longer
    // matches the VM (a machine change, or a new cap) is replaced, never started
    // as is: billing and the provider must agree (#684).
    const replacementReason = await nebiusComputeInstanceReplacementReason(
      vm,
      observed.instance,
    );
    if (replacementReason) {
      await observeVmPhase(vm, "provider_replace_stale_instance", async () =>
        replaceProviderComputeInstance(vm),
      );
      await updateComputeInstance(vm, {
        deleted: true,
        terminal_reason: `replaced_${replacementReason}`,
      });
      return await provision(vm);
    }
    await observeVmPhase(vm, "provider_set_machine_type", async () =>
      setProviderComputeMachineType(vm),
    );
    vm = await ensureVmPublicAddress(vm);
    await ensureProviderComputePublicAddressAttached(vm);
  } catch (err) {
    if (!isProviderTurnedOffError(err)) throw err;
    return await startRefusedAsTurnedOff(vm, err, observed);
  }
  await renewCurrentComputeWorkLease();
  vm = (await updateComputeVm(vm.id, {
    state: "starting",
    error: null,
  }))!;
  let confirmedRunning = false;
  try {
    await observeVmPhase(vm, "provider_start", async () => {
      await refreshCourseVmForProvider(vm);
      return await startProviderComputeVm(vm);
    });
    const observed = await inspectAndRecordProviderComputeVm(vm);
    const disposition = providerStartDisposition(observed.status);
    if (disposition === "provision") return await provision(vm);
    if (disposition === "wait") return;
    if (disposition !== "ready") {
      throw new Error(
        `provider VM did not enter a running state after start (status=${observed.status})`,
      );
    }
    confirmedRunning = true;
    if (vm.home_volume_id) {
      const volume = await getComputeVolumeById(vm.home_volume_id);
      if (!volume) throw new Error("attached compute volume is unavailable");
      const observedVolume = await waitForVolumeAttachment(volume, vm);
      await updateComputeVolume(
        volume.id,
        {
          attachment_state: "attached",
          error: null,
          metadata: {
            ...(volume.metadata ?? {}),
            provider: observedVolume,
          },
        },
        { fence: "live" },
      );
    }
    await markReady(vm, observed.instance ?? {});
  } catch (err) {
    const current = await getComputeVmById(vm.id);
    if (current?.desired_state === "stopped") return await reconcile(current);
    if (current?.desired_state === "deleted") return await remove(current);
    if (shouldRecoverSpotCapacityFailure(vm, err)) {
      return await recoverFromSpotCapacityFailure(vm, err);
    }
    // e.g. a Nebius quota with no room, or a Hyperstack server in ERROR:
    // stopped with the reason, not retried
    if (isComputeCapacityError(err)) {
      return await stopForNoCapacity(current ?? vm, err);
    }
    // (a refusal after the instance was seen running: it is kept, never
    //  stopped or counted as a failed start)
    if (confirmedRunning && isProviderTurnedOffError(err)) {
      return await keepRunningInstanceForProviderTurnedOff(current ?? vm, err);
    }
    return await countStartFailure(current ?? vm, err);
  }
}

/** A start whose provider mutation was refused because the provider is now
 * switched off (the provider-layer backstop), before the start itself:
 * nothing was done at the provider. An instance last seen running is kept,
 * with its running intent and the reason shown; any other is stopped with
 * the reason. */
async function startRefusedAsTurnedOff(
  vm: ComputeVmRow,
  err: unknown,
  observed: { status: Parameters<typeof providerStartDisposition>[0] },
): Promise<void> {
  if (providerStartDisposition(observed.status) === "ready") {
    return await keepRunningInstanceForProviderTurnedOff(
      (await getComputeVmById(vm.id)) ?? vm,
      err,
    );
  }
  return await stopForProviderTurnedOff(vm);
}

/** The user-facing reason a VM could not start for lack of capacity. */
export function noCapacityMessage(
  vm: Pick<ComputeVmRow, "provider" | "region"> &
    Partial<Pick<ComputeVmRow, "home_volume_id" | "metadata" | "machine_type">>,
  err: Error,
  suggestion = "",
): string {
  if (isComputeQuotaError(err)) {
    return [`${err.message}.`, suggestion].filter(Boolean).join(" ");
  }
  // a typed error from an adapter says it for the VM as recorded (a start
  // of an existing server may not know its region or machine)
  const capacity = err as ComputeCapacityError;
  const reason =
    isComputeCapacityError(err) && capacity.provider && vm.machine_type
      ? `${noCapacityText({
          provider: vm.provider,
          region: vm.region,
          machine_type: vm.machine_type,
        })}${capacity.detail ? ` (${capacity.detail})` : ""}`
      : err.message;
  const anyMachine =
    effectiveVmCapabilities(vm).stoppedMachineChange ===
    "any-machine-in-region";
  return [
    `${reason}. Start it again later${
      anyMachine ? `, or choose another machine type in ${vm.region}` : ""
    }.`,
    suggestion,
  ]
    .filter(Boolean)
    .join(" ");
}

// No capacity: leave the VM stopped with a clear error, not a retry loop.
// This deliberately overrides the user's desired "running": they decide
// when to try again, or which other machine to choose (the error names
// machines in stock now that would do).
async function stopForNoCapacity(vm: ComputeVmRow, err: Error) {
  const suggestion = await capacitySuggestionFor(vm, {
    anywhere: cloudHomeEnabled(vm),
  });
  logger.info("managed compute VM has no capacity; stopping it", {
    vm: vm.id.slice(0, 8),
    provider: vm.provider,
    region: vm.region,
    machine_type: vm.machine_type,
    err: `${err.message}`.slice(0, 300),
  });
  await stopWithError(
    vm,
    noCapacityMessage(vm, err, suggestion).slice(0, 4000),
    "no_capacity",
  );
}

/** Restoring /home failed: the VM never becomes ready with an empty /home,
 * and isn't retried on every reconcile pass while billed. The failure is
 * recorded (and counted) on its home volume; the VM is stopped with the
 * reason shown, its server deleted (nothing on it was the user's), and the
 * owner told. Starting it again retries the restore. */
async function stopForCloudHomeRestoreFailure(
  vm: ComputeVmRow,
  err: CloudHomeRestoreError,
) {
  logger.warn("cloud /home restore failed; stopping the VM", {
    vm: vm.id.slice(0, 8),
    provider: vm.provider,
    failures: err.failures,
  });
  const error = `${err.message} Start the VM again to retry.`.slice(0, 4000);
  // recorded and told first: the stop below may be retried
  await appendComputeEvent({
    vm,
    actor_kind: "worker",
    action: "cloud_home_restore_failed",
    idempotency_key: `cloud-home-restore-failed:${vm.id}:${vm.instance_generation}`,
    old_state: vm.state,
    new_state: "stopping",
    status: "failure",
    details: { failures: err.failures, error },
  });
  await notifyComputeVmOwner(vm, "cloud_home_restore_failed");
  await stopWithError(vm, error, "cloud_home_restore_failed");
}

// Leave a VM that could not start stopped, with the reason shown. This
// deliberately overrides the desired "running": the user decides when to
// try again. Returns the VM's state afterwards: "stopping" while a VM whose
// stop keeps nothing still has provider resources to delete.
async function stopWithError(
  vm: ComputeVmRow,
  error: string,
  terminalReason: string,
): Promise<"stopped" | "stopping"> {
  // a provider whose stop doesn't keep the instance (RunPod, Hyperstack,
  // Nebius) may still have one running from the start given up on: it is
  // deleted the way its stops delete it, before the VM is marked stopped
  if (
    stopDeletesKeptBootDisk(vm) ||
    !getManagedComputeProviderCapabilities(vm.provider).stopKeepsInstance
  ) {
    return await stopKeepingNothingWithError(vm, error, terminalReason);
  }
  const next = (await updateComputeVm(vm.id, {
    state: "stopped",
    desired_state: "stopped",
    stopped_at: vm.stopped_at ?? new Date(),
    error,
  }))!;
  await updateComputeInstance(next, {
    deleted: true,
    terminal_reason: terminalReason,
  });
  if (!hasCourseVmFunding(next)) await reconcileVmBilling(next, "stopped");
  return "stopped";
}

/** The idempotency key prefix of the stop that finishes a start given up
 * on (stopKeepingNothingWithError); like a Spot price stop, it keeps the
 * VM's error. */
export const GAVE_UP_START_STOP_PREFIX = "gave-up-start-stop:";

/** A start given up on, of a VM whose stop doesn't keep the instance
 * (RunPod, Hyperstack, Nebius; a cloud /home VM on Nebius keeps nothing):
 * the start may have left an instance (running, but no longer billed to the
 * user), or a boot disk (Nebius creates it before the instance). The VM is
 * stopped the way its stops are, deleting them by recorded id (and by name,
 * where the provider can), before it is marked stopped. If that fails, the
 * VM stays "stopping" and "stop" work retries it, never a VM marked stopped
 * with something left (billed, and nothing else deletes it). Its address is
 * cleared first: /home of a server that never became ready is not saved. */
async function stopKeepingNothingWithError(
  vm: ComputeVmRow,
  error: string,
  terminalReason: string,
): Promise<"stopped" | "stopping"> {
  const next = (await updateComputeVm(vm.id, {
    state: "stopping",
    desired_state: "stopped",
    public_ip: null,
    error,
  }))!;
  await updateComputeInstance(next, {
    deleted: true,
    terminal_reason: terminalReason,
  });
  try {
    await stopCurrentVm(next, error);
    return "stopped";
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    // the disk is gone and the VM stopped: what failed came after (e.g.
    // billing), as for any other stop
    if ((await getComputeVmById(vm.id))?.state === "stopped") throw err;
    const retryAt =
      err instanceof RetryableComputeWorkError
        ? err.retryAt
        : new Date(Date.now() + 2 * 60_000);
    logger.warn(
      "managed compute VM start was given up, but deleting what it left failed; the stop will be retried",
      { vm: vm.id.slice(0, 8), provider: vm.provider, err: `${err}` },
    );
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "stop",
      idempotency_key: `${GAVE_UP_START_STOP_PREFIX}${vm.id}:${vm.instance_generation}:${retryAt.toISOString()}`,
      not_before: retryAt,
      // a start accepted meanwhile supersedes it (and owns the server)
      payload: stopWorkGenerations(next),
    });
    return "stopping";
  }
}

async function recoverFromSpotCapacityFailure(vm: ComputeVmRow, err: unknown) {
  const decision = spotCapacityRecoveryDecision(vm);
  const next = (await updateComputeVm(vm.id, {
    state: "recovering",
    spot_recovery_state: {
      ...(vm.spot_recovery_state ?? {}),
      phase: "retrying_spot",
      attempt: decision.attempt,
      next_retry_at: decision.retryAt.toISOString(),
    },
    error: `${err}`.slice(0, 4000),
  }))!;
  if (decision.fallback) {
    return await switchToOnDemand(next);
  }
  throw new RetryableComputeWorkError(`${err}`, decision.retryAt);
}

export async function switchToOnDemand(vm: ComputeVmRow) {
  // (the fallback reprices and starts an instance: on a provider switched off
  //  the VM is stopped with the reason instead)
  if (await providerSwitchedOff(vm.provider)) {
    return await stopForProviderTurnedOff(vm);
  }
  denyCourseVmMutation(vm, "On-demand fallback");
  if (!vm.allow_on_demand_fallback) {
    throw new Error("Standard fallback is not authorized");
  }
  assertStoppedVmChangeSupported(vm.provider, "pricing model");
  const policy =
    normalizeSpotRecoveryPolicy(vm.spot_recovery_policy) ??
    DEFAULT_SPOT_RECOVERY_POLICY;
  const holdUntil =
    vm.spot_recovery_state?.standard_hold_until ??
    new Date(
      Date.now() + policy.rapid_preemption_standard_hold_minutes * 60_000,
    ).toISOString();
  await setProviderComputePricing(vm, "on_demand");
  await renewCurrentComputeWorkLease();
  const fallback = (await updateComputeVm(vm.id, {
    state: "starting",
    effective_pricing_model: "on_demand",
    spot_recovery_state: {
      ...(vm.spot_recovery_state ?? {}),
      phase: "running_standard_fallback",
      fallback_started_at: new Date().toISOString(),
      standard_hold_until: holdUntil,
      attempt: 0,
    },
    error: null,
  }))!;
  await startAfterPricingChange(fallback);
}

// After a pricing change, an instance changed in place is started; otherwise
// the instance was deleted and is provisioned again.
async function startAfterPricingChange(vm: ComputeVmRow) {
  if (
    getManagedComputeProviderCapabilities(vm.provider).pricingModelChange ===
    "in-place"
  ) {
    await start(vm);
  } else {
    await provision(vm);
  }
}

async function probeAndReturnToSpot(vm: ComputeVmRow) {
  denyCourseVmMutation(vm, "Spot pricing switch");
  if (spotStandardHoldIsActive(spotState(vm))) return;
  assertStoppedVmChangeSupported(vm.provider, "pricing model");
  // (a probe creates an instance, and a return to Spot stops and reprices the
  //  running fallback: none of it while the provider is off, which keeps the
  //  fallback running as it is; also work queued before the switch-off)
  if (await providerSwitchedOff(vm.provider)) return;
  const available = await probeProviderComputeSpot(vm);
  await renewCurrentComputeWorkLease();
  // (the probe is slow: the switch may have gone off meanwhile)
  if (await providerSwitchedOff(vm.provider)) return;
  if (!available) {
    const nextProbe = new Date(
      Date.now() + spotProbeIntervalMs(vm.spot_recovery_policy),
    );
    await updateComputeVm(vm.id, {
      spot_recovery_state: {
        ...(vm.spot_recovery_state ?? {}),
        phase: "running_standard_fallback",
        last_probe_at: new Date().toISOString(),
        last_probe_result: "failure",
      },
    });
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "probe_spot",
      idempotency_key: `probe-spot:${vm.id}:${nextProbe.toISOString()}`,
      not_before: nextProbe,
    });
    return;
  }
  await updateComputeVm(vm.id, {
    state: "stopping",
    spot_recovery_state: {
      ...(vm.spot_recovery_state ?? {}),
      phase: "returning_to_spot",
      last_probe_at: new Date().toISOString(),
      last_probe_result: "success",
    },
  });
  await setProviderComputePricing(vm, "spot");
  await renewCurrentComputeWorkLease();
  const spot = (await updateComputeVm(vm.id, {
    state: "starting",
    effective_pricing_model: "spot",
  }))!;
  await startAfterPricingChange(spot);
}

export function computePostStopTransition(
  desiredState: ComputeVmRow["desired_state"],
) {
  if (desiredState === "running") {
    return { state: "starting" as const, action: "start" as const };
  }
  if (desiredState === "deleted") {
    return { state: "deleting" as const, action: "delete" as const };
  }
  return { state: "stopped" as const, action: undefined };
}

// A stop for a Nebius Spot price stop keeps the VM's explanation (#684), as
// does the stop that finishes a start given up on.
export function stopWorkKeepsError(
  idempotencyKey: string | undefined,
): boolean {
  const key = `${idempotencyKey ?? ""}`;
  return (
    key.startsWith("spot-price-stop:") ||
    key.startsWith(GAVE_UP_START_STOP_PREFIX)
  );
}

/** A stop acts only while it still holds (stopIntentHolds): the VM is
 * still meant to be stopped or deleted, with the stop schedule and
 * instance generations it was decided for (`expected`, from the stop
 * work's payload; else as `vm` was read). It is checked under the lock a
 * start takes, held only for that check (never through the final save of
 * /home), and again just before a cloud /home VM's user is quiesced. A stop
 * that no longer holds does nothing: e.g. queued before the owner started
 * the VM again, or for a server since replaced. */
async function stop(
  vm: ComputeVmRow,
  keepError = false,
  expected: StopWorkGenerations = stopWorkGenerations(vm),
) {
  const error = keepError ? (vm.error ?? null) : null;
  const scheduled = !!vm.stop_at && vm.stop_at.valueOf() <= Date.now();
  const current = await lockedStopIntent(vm.id, expected, { scheduled });
  if (!current) {
    logger.info("managed compute stop no longer wanted; nothing done", {
      vm: vm.id.slice(0, 8),
      desired_state: vm.desired_state,
    });
    return;
  }
  await stopCurrentVm(current, error, expected, scheduled);
}

async function stopCurrentVm(
  vm: ComputeVmRow,
  error: string | null = null,
  expected: StopWorkGenerations = stopWorkGenerations(vm),
  scheduled = false,
) {
  if (cloudHomeEnabled(vm)) {
    // Never delete a server holding unsaved /home: kept (and billed) until
    // its final save is confirmed, or the owner discards the changes.
    const saved = await finalCloudHomeSave(
      vm,
      error,
      async () => !!(await lockedStopIntent(vm.id, expected, { scheduled })),
      (latest) => stopIntentHolds(latest, expected, { scheduled }),
    );
    if (saved !== "proceed") return;
  }
  await updateComputeVm(vm.id, { state: "stopping", error });
  const deletesBootDisk = stopDeletesKeptBootDisk(vm);
  if (deletesBootDisk) {
    await deleteInstanceAndBootDiskForStop(vm);
  } else {
    await observeVmPhase(vm, "provider_stop", async () =>
      stopProviderComputeVm(vm),
    );
    if (cloudHomeEnabled(vm)) await cloudHomeInstanceGone(vm);
  }
  const current = await getComputeVmById(vm.id);
  if (!current) return;
  const transition = computePostStopTransition(current.desired_state);
  if (current.desired_state !== "running" && !deletesBootDisk) {
    await observeVmPhase(current, "provider_detach_for_stop", async () =>
      detachNebiusComputeVmForIntentionalStop(current),
    );
  }
  if (current.desired_state !== "running") {
    await confirmServerDeletedForStop(current);
  }
  const networkState =
    current.desired_state === "running"
      ? current
      : // projects' SSH config stops pointing at the address being released
        // (it may soon be someone else's machine): written as stopped
        await releaseVmNetwork(
          await syncVmProjectAccess({ ...current, public_ip: null }, false),
        );
  const providerStoppedAt = new Date().toISOString();
  await updateComputeVmProviderObservation(vm.id, {
    state: "stopped",
    checked_at: providerStoppedAt,
    observed_at: providerStoppedAt,
    error: null,
    public_ip: null,
  });
  const next = (await updateComputeVm(vm.id, {
    state: transition.state,
    stopped_at: current.stopped_at ?? new Date(),
    public_ip:
      current.desired_state === "running" ? networkState.public_ip : null,
    error,
  }))!;
  await updateComputeInstance(next, { stopped: true });
  if (!hasCourseVmFunding(next)) await reconcileVmBilling(next, "stopped");
  if (transition.action) {
    await enqueueComputeWork({
      resource_id: vm.id,
      action: transition.action,
      idempotency_key: `resume-after-stop:${vm.id}:${current.updated_at.toISOString()}`,
    });
  }
}

/** How soon a stop waiting for its server to be deleted looks again. */
export const SERVER_CLEANUP_RETRY_MS = 30_000;

/** A VM whose stops delete its server is marked stopped ("Server deleted")
 * only once its provider has no server of it left: by its recorded id or by
 * its name (a server whose id was never recorded, e.g. from a create that
 * failed). One still there and not already being deleted is deleted (again)
 * here. Until all are gone the VM stays "stopping" with a "cleaning up"
 * reason, and the stop is retried; a pilot's Hyperstack server in ERROR and
 * a Nebius instance outlived "stopped" otherwise. */
async function confirmServerDeletedForStop(vm: ComputeVmRow) {
  if (getManagedComputeProviderCapabilities(vm.provider).stopKeepsInstance) {
    return;
  }
  const label = getManagedComputeProviderCapabilities(vm.provider).label;
  // (a lookup that fails is not "gone": the VM stays stopping, with its
  //  server's ids kept, and the stop is retried; only a successful empty
  //  answer completes it. Marking it stopped on an unknown answer would tell
  //  the owner the server is gone while it may still run and be billed)
  const list = async () => {
    try {
      return await observeVmPhase(vm, "provider_confirm_server_deleted", () =>
        providerComputeInstancesLeft(vm),
      );
    } catch (err) {
      if (err instanceof ComputeWorkLeaseLostError) throw err;
      logger.warn("could not confirm a stopped VM's server is deleted", {
        vm: vm.id.slice(0, 8),
        provider: vm.provider,
        err: `${err}`.slice(0, 300),
      });
      throw new RetryableComputeWorkError(
        `Cleaning up: ${label} couldn't be asked whether the server is gone; it will be asked again: ${`${(err as Error)?.message ?? err}`.slice(0, 300)}`,
        new Date(Date.now() + SERVER_CLEANUP_RETRY_MS),
        "stopping",
      );
    }
  };
  let left = await list();
  if (!left.length) return;
  try {
    for (const instance of left) {
      if (serverBeingDeleted(instance.status)) continue;
      logger.warn("managed compute stop left a server; deleting it", {
        vm: vm.id.slice(0, 8),
        provider: vm.provider,
        instance_id: instance.instance_id,
        status: instance.status,
      });
      await observeVmPhase(vm, "provider_delete_server_left", () =>
        deleteProviderComputeInstanceLeft(vm, instance),
      );
    }
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    throw new RetryableComputeWorkError(
      `Cleaning up: deleting the server at ${label} failed; it will be retried: ${(err as Error)?.message ?? err}`,
      new Date(Date.now() + SERVER_CLEANUP_RETRY_MS),
      "stopping",
    );
  }
  left = await list();
  if (!left.length) return;
  throw new RetryableComputeWorkError(
    `Cleaning up: ${label} is still deleting the server (${left
      .map((i) => `${i.instance_id}${i.status ? ` ${i.status}` : ""}`)
      .join(", ")}); the VM is stopped once it is gone.`,
    new Date(Date.now() + SERVER_CLEANUP_RETRY_MS),
    "stopping",
  );
}

export function serverBeingDeleted(status: string | undefined): boolean {
  return /^(DELETING|TERMINATING)$/i.test(`${status ?? ""}`);
}

const CLOUD_HOME_BLOCK = {
  stale: "stale",
  repair: "repair",
  unsaved: "unsaved",
  transient: "budget",
} as const;

const CLOUD_HOME_BLOCK_NOTICE = {
  stale: "cloud_home_save_stale",
  repair: "cloud_home_save_blocked",
  unsaved: "cloud_home_save_blocked",
  budget: "cloud_home_save_failing",
} as const;

/** The final save of a cloud /home VM's volumes before its server is
 * deleted (policy.ts stopDecision):
 * - confirmed (or nothing to save, or discarded by the owner, or the
 *   server known gone): "proceed" and delete it (a discard or a loss is
 *   recorded as an audit event);
 * - a transient failure within STOP_PUSH_BUDGET_MS of the first attempt:
 *   retried soon (RetryableComputeWorkError; the VM shows "ready" and the
 *   error meanwhile);
 * - stale (exit 3), repair-required (exit 5), unsaved (no record this ready
 *   server restored /home, or no address), or the budget used up: the VM
 *   keeps running and billed, the owner is told once, and the VM's error
 *   says why: "wait-owner". Only the owner's "Stop and discard unsaved
 *   changes" (or a save that succeeds later, retried every
 *   STOP_PUSH_SLOW_RETRY_MS after the budget) lets the stop finish. */
async function finalCloudHomeSave(
  vm: ComputeVmRow,
  error: string | null,
  stillWanted: () => Promise<boolean>,
  /** the stop (or deletion) still holds for the VM as it is now */
  holds: (latest: ComputeVmRow) => boolean,
): Promise<"proceed" | "wait-owner" | "cancelled"> {
  const save = (serverGone = false) =>
    observeVmPhase(vm, "cloud_home_save", async () =>
      withComputeVmControllerIdentity(vm, async (identity) =>
        saveCloudHomeBeforeStop(
          vm,
          vm.public_ip && !serverGone
            ? {
                host: vm.public_ip,
                port: vm.public_ssh_port ?? undefined,
                user: vm.ssh_user || "user",
                privateKeyPath: identity.privateKeyPath,
              }
            : undefined,
          {
            controllerPublicKey: identity.publicKey,
            serverGone,
            stillWanted,
            // shown as stopping only once a save is really attempted (not
            // on each reconcile pass of a stop waiting for the owner); the
            // intent is re-checked in the same locked step, right before
            // the user is quiesced: a start that came first cancels this
            onSaving: async () =>
              !(
                await updateComputeVmIf(
                  vm.id,
                  { state: "stopping", error },
                  holds,
                )
              ).skipped,
          },
        ),
      ),
    );
  let result: CloudHomeFinalSaveResult | undefined;
  try {
    // a server without an address that the provider reports stopped or
    // gone (e.g. its provider stopped it) can't be saved from: its unsaved
    // changes are lost (recorded), and the stop goes on
    result = await save(!vm.public_ip && (await providerServerDown(vm)));
  } catch (caught) {
    if (caught instanceof ComputeWorkLeaseLostError) throw caught;
    // anything else that failed (e.g. the controller identity) is a
    // transient failure too: retried within the same time budget
    const err =
      caught instanceof CloudHomeStopError
        ? caught
        : new CloudHomeStopError(
            `Couldn't save /home before stopping, so the VM was not stopped: ${(caught as Error)?.message ?? caught}`,
            "transient",
            await cloudHomeFinalSaveStartedAt(vm),
          );
    if (err.kind === "transient" && !err.waiting) {
      // a server already gone can't be saved from: nothing to wait for
      if (await providerServerGone(vm)) {
        try {
          result = await save(true);
        } catch (again) {
          if (again instanceof ComputeWorkLeaseLostError) throw again;
        }
      }
    }
    if (!result) return await cloudHomeStopNotDone(vm, err);
  }
  if (result.outcome === "cancelled") {
    logger.info("cloud /home final save: the stop is no longer wanted", {
      vm: vm.id.slice(0, 8),
    });
    return "cancelled";
  }
  if (result && (result.outcome === "lost" || result.outcome === "discarded")) {
    await appendComputeEvent({
      vm,
      actor_kind: result.outcome === "discarded" ? "account" : "worker",
      actor_account_id:
        result.outcome === "discarded" ? (result.by ?? undefined) : undefined,
      action:
        result.outcome === "discarded"
          ? "cloud_home_unsaved_discarded"
          : "cloud_home_unsaved_lost",
      idempotency_key: `cloud-home-${result.outcome}:${vm.id}:${vm.instance_generation}`,
      old_state: vm.state,
      new_state: "stopping",
      status: "success",
      details: {
        last_saved_at: result.last_saved_at?.toISOString() ?? null,
      },
    });
  }
  return "proceed";
}

/** Whether the provider reports the VM's server stopped or gone; unknown
 * counts as no. */
async function providerServerDown(vm: ComputeVmRow): Promise<boolean> {
  try {
    const { status } = await inspectProviderComputeVm(vm);
    return status === "missing" || status === "stopped";
  } catch {
    return false;
  }
}

/** Whether the provider confirms the VM's server is gone (a crash between
 * its deletion and the record of it); unknown counts as no. */
async function providerServerGone(vm: ComputeVmRow): Promise<boolean> {
  try {
    return (await inspectProviderComputeVm(vm)).status === "missing";
  } catch {
    return false;
  }
}

async function cloudHomeStopNotDone(
  vm: ComputeVmRow,
  err: CloudHomeStopError,
): Promise<"wait-owner"> {
  const decision = stopDecision(
    [
      {
        role: "home",
        restored: true,
        stale: err.kind === "stale",
        repairRequired: err.kind === "repair" || err.kind === "unsaved",
      },
    ],
    {
      now: Date.now(),
      stopRequestedAt: err.stopRequestedAt.valueOf(),
      pushedForStop: new Set(),
    },
  );
  if (decision.action === "push" && !err.waiting) {
    throw new RetryableComputeWorkError(
      err.message,
      new Date(Date.now() + STOP_PUSH_RETRY_MS),
      "ready",
    );
  }
  const block = CLOUD_HOME_BLOCK[err.kind];
  const message =
    decision.action === "wait-owner"
      ? `${err.message} ${decision.reason}.`
      : err.message;
  if (!err.waiting) {
    const newly = await cloudHomeStopWaitsForOwner(vm, block, message);
    if (newly) {
      logger.warn("cloud /home final save waits for the owner", {
        vm: vm.id.slice(0, 8),
        block,
      });
      await appendComputeEvent({
        vm,
        actor_kind: "worker",
        action: "cloud_home_save_waits_for_owner",
        idempotency_key: `cloud-home-save-waits:${vm.id}:${vm.instance_generation}:${block}`,
        old_state: vm.state,
        new_state: "ready",
        status: "failure",
        details: { block, error: message.slice(0, 2000) },
      });
      await notifyComputeVmOwner(vm, CLOUD_HOME_BLOCK_NOTICE[block]);
    }
  }
  // the server keeps running (and billed) until the owner decides: shown
  // as such, not as "stopping"
  const shown = (err.waiting ? err.message : message).slice(0, 4000);
  if (vm.state !== "ready" || vm.error !== shown) {
    await updateComputeVm(vm.id, { state: "ready", error: shown });
  }
  if (block === "budget") {
    // still retried, slowly, until it succeeds or the owner discards
    await enqueueComputeWork({
      resource_id: vm.id,
      action: "stop",
      idempotency_key: `cloud-home-save-retry:${vm.id}:${vm.instance_generation}:${Math.floor(Date.now() / STOP_PUSH_SLOW_RETRY_MS)}`,
      not_before: new Date(Date.now() + STOP_PUSH_SLOW_RETRY_MS),
      // only for this stop of this server (stop re-checks both)
      payload: stopWorkGenerations(vm),
    });
  }
  return "wait-owner";
}

/** The stop of a VM whose provider keeps stopped VMs' boot disks, but
 * which must keep nothing (a cloud /home VM on Nebius; /home is already
 * saved): delete the instance (no graceful stop first: nothing on it is
 * kept), then its boot disk, then forget the disk's id so the next start
 * creates a new one. Whatever fails leaves the stop pending and retried,
 * never a VM marked stopped with a disk left: the next start would not
 * reuse it, but it would be billed, and nothing else would delete it. Once
 * the instance is gone its address is cleared, so a retry does not try to
 * save /home from a server that no longer exists. */
async function deleteInstanceAndBootDiskForStop(vm: ComputeVmRow) {
  try {
    await observeVmPhase(vm, "provider_delete_instance_for_stop", async () =>
      detachNebiusComputeVmForIntentionalStop(vm),
    );
  } catch (err) {
    throw new RetryableComputeWorkError(
      `Deleting the server failed; the stop will be retried: ${(err as Error)?.message ?? err}`,
      new Date(Date.now() + 2 * 60_000),
    );
  }
  // the server is gone: recorded first (in the instance row, so a crash
  // before the address is cleared doesn't make a retry try to save /home
  // from a dead host: the plan then sees a known-gone server), then the
  // address with the disk still to delete (durable: every later stop,
  // reconcile, start or move finishes or waits for it), and the instance's
  // hold on its volumes
  await updateComputeInstance(vm, { stopped: true });
  const pending: ComputeVmStopCleanupPending = {
    provider: vm.provider,
    region: vm.region,
    boot_disk_name: vm.boot_disk_id ?? null,
    boot_disk_provider_id: vm.metadata?.runtime?.diskIds?.boot
      ? `${vm.metadata.runtime.diskIds.boot}`
      : null,
    instance_generation: vm.instance_generation ?? null,
    since: new Date().toISOString(),
  };
  vm = (await markComputeVmStopCleanupPending(vm.id, pending)) ?? vm;
  if (cloudHomeEnabled(vm)) await cloudHomeInstanceGone(vm);
  await finishStopCleanup(vm);
}

/** Delete the boot disk a stop left (its instance is already deleted), then
 * forget it and the pending cleanup together. A failure leaves both, and the
 * VM "stopping" (never stopped), retried. The disk is deleted where it was
 * (a VM can't move while this is pending). */
async function finishStopCleanup(vm: ComputeVmRow): Promise<ComputeVmRow> {
  const pending = stopCleanupPending(vm);
  const target: ComputeVmRow = pending
    ? {
        ...vm,
        provider: pending.provider as ComputeVmRow["provider"],
        region: pending.region,
        boot_disk_id: pending.boot_disk_name ?? vm.boot_disk_id,
        metadata: {
          ...(vm.metadata ?? {}),
          runtime: {
            ...(vm.metadata?.runtime ?? {}),
            diskIds: {
              ...(vm.metadata?.runtime?.diskIds ?? {}),
              ...(pending.boot_disk_provider_id
                ? { boot: pending.boot_disk_provider_id }
                : {}),
            },
          },
        },
      }
    : vm;
  try {
    await observeVmPhase(target, "provider_delete_boot_disk_for_stop", () =>
      deleteProviderComputeBootDisk(target),
    );
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    throw new RetryableComputeWorkError(
      `Deleting the server's boot disk failed; the stop will be retried: ${(err as Error)?.message ?? err}`,
      new Date(Date.now() + 2 * 60_000),
      "stopping",
    );
  }
  return (await clearComputeVmBootDiskId(vm.id)) ?? vm;
}

/** The VM as it was where it moved from, for deleting what is left there
 * (with that location's credentials). */
export function oldLocationVm(
  vm: ComputeVmRow,
  cleanup: OldLocationCleanup,
): ComputeVmRow {
  const { runtime: _runtime, ...metadata } = vm.metadata ?? {};
  return {
    ...vm,
    provider: cleanup.provider,
    region: cleanup.region,
    zone: null,
    provider_instance_id: cleanup.instance_id,
    boot_disk_id: cleanup.boot_disk_name,
    public_ip: null,
    metadata: {
      ...metadata,
      provider_instance_name: cleanup.instance_name,
      ...(cleanup.boot_disk_provider_id
        ? { runtime: { diskIds: { boot: cleanup.boot_disk_provider_id } } }
        : {}),
    },
  };
}

/** Delete what a moved VM may have left where it was: any instance and
 * boot disk of its name there (by recorded id and by name), and make sure
 * no disk is left. A failure is retried later, leaving the VM as it is
 * (it may be running elsewhere by then); until it succeeds the VM can't
 * move again. Back where it was, its own stops and starts own that name:
 * nothing is deleted. */
async function cleanupOldLocation(vm: ComputeVmRow) {
  const cleanup = vm.metadata?.old_location_cleanup as
    | OldLocationCleanup
    | undefined;
  if (!cleanup) return;
  if (cleanup.provider !== vm.provider || cleanup.region !== vm.region) {
    const old = oldLocationVm(vm, cleanup);
    try {
      await observeVmPhase(old, "provider_delete_old_location_instance", () =>
        detachNebiusComputeVmForIntentionalStop(old),
      );
      await observeVmPhase(old, "provider_delete_old_location_boot_disk", () =>
        deleteProviderComputeBootDisk(old),
      );
    } catch (err) {
      if (err instanceof ComputeWorkLeaseLostError) throw err;
      throw new RetryableComputeWorkError(
        `Deleting what this VM left in ${cleanup.provider} ${cleanup.region} failed; it will be retried: ${(err as Error)?.message ?? err}`,
        new Date(Date.now() + 10 * 60_000),
        null,
      );
    }
    logger.info("deleted what a moved managed compute VM left behind", {
      vm: vm.id.slice(0, 8),
      provider: cleanup.provider,
      region: cleanup.region,
    });
  }
  await clearComputeVmOldLocationCleanup(vm.id, cleanup as any);
}

async function remove(vm: ComputeVmRow) {
  // stop first, never delete first: a deletion the system decided before
  // stop-first becomes a stop here, the one place a VM is removed, so it
  // holds whichever work item gets here (delete, reconcile, start, ...)
  // (decided under the VM's row lock; never on the row this work read)
  const decided = await decideVmDeletion(vm.id);
  if (decided.decision !== "delete") {
    if (decided.reverted) {
      logger.info("legacy system deletion turned into a stop", {
        vm_id: vm.id,
      });
    }
    const kept = await getComputeVmById(vm.id);
    return kept && kept.desired_state !== "deleted" && !kept.deleted_at
      ? await reconcile(kept)
      : undefined;
  }
  vm = decided.row;
  if (
    cloudHomeEnabled(vm) &&
    vm.metadata?.[CLOUD_HOME_ON_DELETE_KEY] === "keep"
  ) {
    // (a stopped VM's copy was saved and released at its stop: nothing)
    // the owner keeps /home: its server's copy is saved first, exactly like
    // a stop's final save (a deletion is never undone, so it stays wanted).
    // If that can't be done, the server is kept and the owner told, as for
    // a stop; their "Stop and discard unsaved changes" lets it go on.
    if (
      (await finalCloudHomeSave(
        vm,
        null,
        async () => true,
        (latest) => latest.desired_state === "deleted",
      )) !== "proceed"
    )
      return;
  }
  // (only the state: the intent is the row's own, decided above; never
  //  written back from an older copy)
  await updateComputeVm(vm.id, { state: "deleting" });
  if (getManagedComputeProviderCapabilities(vm.provider).stopBeforeDelete) {
    await stopProviderComputeVm(vm);
    await renewCurrentComputeWorkLease();
  }
  vm = await syncVmProjectAccess((await getComputeVmById(vm.id)) ?? vm, false);
  await observeVmPhase(vm, "provider_delete", async () =>
    deleteProviderComputeVm(vm),
  );
  vm = await releaseVmNetwork(vm);
  if (vm.home_volume_id) {
    const volume = await getComputeVolumeById(vm.home_volume_id);
    if (volume) {
      const observed = await inspectProviderComputeVolume(volume);
      if (!observed) {
        await updateComputeVolume(volume.id, {
          state: "failed",
          attachment_state: "unknown",
          error: "previously ready volume is missing at the provider",
        });
        throw new Error(
          `persistent volume '${volume.name}' is missing at the provider`,
        );
      }
      if (observed.users.length) {
        await updateComputeVolume(volume.id, {
          attachment_state: "unknown",
          error: `provider still reports volume users after VM deletion: ${observed.users.join(", ")}`,
          metadata: { ...(volume.metadata ?? {}), provider: observed },
        });
        throw new Error(
          `persistent volume '${volume.name}' detach is not yet confirmed`,
        );
      }
    }
  }
  await renewCurrentComputeWorkLease();
  await detachComputeVolumeFromVm(vm.id);
  // The server is gone, so nothing writes to its cloud /home any more: a
  // kept volume is detached for its owner, and one being deleted (crypto-
  // shredded when the deletion was decided) may now have its objects removed.
  await detachCloudVolumesOfDeletedVm(vm.id);
  const next = (await updateComputeVm(vm.id, {
    state: "deleted",
    desired_state: "deleted",
    public_ip: null,
    deleted_at: new Date(),
    error: null,
  }))!;
  await updateComputeInstance(next, { deleted: true });
  // Sponsored settlement is durable maintenance: payer outages must not turn
  // a confirmed provider deletion into failed resource work.
  if (!hasCourseVmFunding(next)) await closeVmBilling(next);
  // The provider confirmed the deletion, so the VM's own key reaches
  // nothing. A failure here is retried by the worker's startup sweep.
  try {
    await deleteComputeVmSshIdentity(vm.id);
  } catch (err) {
    logger.warn("could not delete a deleted VM's SSH identity", {
      vm: vm.id.slice(0, 8),
      err,
    });
  }
}

/** Whether the site has switched this provider off (see
 * COMPUTE_VM_PROVIDER_ENABLED_SETTING): then nothing new is created on it. */
async function providerSwitchedOff(provider: string): Promise<boolean> {
  if (!isManagedComputeProviderId(provider)) return false;
  return !isComputeVmProviderEnabled(provider, await getServerSettings());
}

/** A VM whose provider was switched off is stopped with the reason;
 * nothing is created, started or reserved for it. */
async function stopForProviderTurnedOff(vm: ComputeVmRow) {
  logger.info("managed compute VM's provider is turned off; stopping it", {
    vm: vm.id.slice(0, 8),
    provider: vm.provider,
  });
  await stopWithError(
    vm,
    providerTurnedOffMessage(vm.provider),
    "provider_turned_off",
  );
}

export function providerTurnedOffMessage(provider: string): string {
  const label = isManagedComputeProviderId(provider)
    ? getManagedComputeProviderCapabilities(provider).label
    : provider;
  return `${label} is turned off on this site, so nothing was created on it.`;
}

/** A volume not yet created on a provider switched off: marked failed with
 * the reason; nothing is created or reserved. */
async function failVolumeForProviderTurnedOff(volume: ComputeVolumeRow) {
  // (a course reservation made before the switch went off is ended, so it
  //  settles, as when course service ends)
  if (hasCourseVolumeFunding(volume)) await endCourseVolumeService(volume);
  // (never on a deleted row: a settled volume stays deleted)
  await updateComputeVolume(
    volume.id,
    { state: "failed", error: providerTurnedOffMessage(volume.provider) },
    { fence: "not-deleted" },
  );
}

async function provisionVolume(volume: ComputeVolumeRow) {
  if (volume.desired_state === "deleted") return await deleteVolume(volume);
  // (a volume requested just before its provider was switched off is never
  //  created there, and nothing is reserved for it)
  if (!volume.ready_at && (await providerSwitchedOff(volume.provider)))
    return await failVolumeForProviderTurnedOff(volume);
  if (hasCourseVolumeFunding(volume)) {
    volume = await reserveCourseVolume(volume);
    if (volume.ready_at) return await reconcileVolume(volume);
    volume = await refreshCourseVolumeForProvider(volume);
  }
  // (already ready, e.g. a provision retry that a reconcile got ahead of:
  //  never created again; reconciled instead, which never recreates either)
  if (volume.ready_at) return await reconcileVolume(volume);
  // (fenced: never on a volume deleted or being deleted meanwhile, e.g.
  //  settled by an admin while this work was running; nothing is created)
  const provisioning = await updateComputeVolume(
    volume.id,
    { state: "provisioning", error: null },
    { fence: "live" },
  );
  if (!provisioning) {
    logger.info("volume deleted meanwhile: not provisioned", {
      volume_id: volume.id,
    });
    return;
  }
  const disk = await ensureProviderComputeVolume(
    await refreshCourseVolumeForProvider(provisioning),
  );
  await renewCurrentComputeWorkLease();
  // (resolved: the pending record dropped in the same write; never on a
  //  deleted row)
  const next = await updateComputeVolume(
    volume.id,
    {
      state: "ready",
      size_gb: volume.desired_size_gb,
      effective_size_gb: disk.size_gb,
      ready_at: volume.ready_at ?? new Date(),
      error: null,
      metadata: { ...(volume.metadata ?? {}), provider: disk },
    },
    { fence: "not-deleted", dropProviderPending: true },
  );
  if (!next) {
    logger.error(
      "volume deleted while its disk was created: the disk is left for the orphan review",
      {
        volume_id: volume.id,
        provider: volume.provider,
        disk,
      },
    );
    return;
  }
  await appendComputeVolumeEvent({
    volume: next,
    actor_kind: "worker",
    action: "ready",
    idempotency_key: `volume-ready:${volume.id}`,
    old_state: volume.state,
    new_state: "ready",
    status: "success",
  });
  await reconcileVolumeBilling(next);
}

async function resizeVolume(volume: ComputeVolumeRow) {
  if (volume.desired_state === "deleted") return await deleteVolume(volume);
  volume = await refreshCourseVolumeForProvider(volume);
  if (volume.desired_size_gb < volume.size_gb) {
    throw new Error("compute volumes cannot be shrunk");
  }
  if (volume.desired_size_gb === volume.size_gb) return;
  // (fenced: never on a volume deleted or being deleted meanwhile, e.g.
  //  settled while this work read the provider; nothing is resized)
  const resizing = await updateComputeVolume(
    volume.id,
    { state: "resizing", error: null },
    { fence: "live" },
  );
  if (!resizing) {
    logger.info("volume deleted meanwhile: not resized", {
      volume_id: volume.id,
    });
    return;
  }
  await resizeProviderComputeVolume(volume);
  await renewCurrentComputeWorkLease();
  if (hasCourseVolumeFunding(volume)) {
    const disk = await inspectProviderComputeVolume(volume);
    if (
      !disk ||
      disk.size_gb <
        effectiveComputeVolumeSizeGb(volume.provider, volume.desired_size_gb)
    )
      throw new Error("Volume growth is not yet confirmed by the provider");
    await recordCourseVolumeGrowth(volume, disk.size_gb);
  }
  // (never on a deleted row; a late provider result is left for the orphan
  //  review)
  const next = await updateComputeVolume(
    volume.id,
    {
      state: "ready",
      size_gb: volume.desired_size_gb,
      effective_size_gb: effectiveComputeVolumeSizeGb(
        volume.provider,
        volume.desired_size_gb,
      ),
      resized_at: new Date(),
      // (ready means ready_at is set: a volume is never marked ready without
      //  it; an earlier value is kept)
      ready_at: volume.ready_at ?? new Date(),
      error: null,
      metadata: {
        ...(volume.metadata ?? {}),
        filesystem_resize_pending: !!volume.attached_vm_id,
      },
    },
    { fence: "not-deleted" },
  );
  if (!next) {
    logger.error(
      "volume deleted while it was resized: left for the orphan review",
      { volume_id: volume.id, provider: volume.provider },
    );
    return;
  }
  await appendComputeVolumeEvent({
    volume: next,
    actor_kind: "worker",
    action: "resize",
    idempotency_key: `volume-resize:${volume.id}:${volume.desired_size_gb}`,
    old_state: volume.state,
    new_state: "ready",
    status: "success",
    details: { size_gb: volume.desired_size_gb },
  });
  await reconcileVolumeBilling(next);
}

async function deleteVolume(volume: ComputeVolumeRow) {
  if (volume.deleted_at)
    return await closeVolumeBilling(await recoverCourseVolumeFunding(volume));
  // stop first, never delete first: only a volume meant to be deleted, and
  // not one whose deletion the system decided before stop-first (kept),
  // decided under its row lock; it goes on with the current row
  const decided = await decideVolumeDeletion(volume.id);
  if (decided.decision !== "delete") {
    if (decided.reverted) {
      logger.info("legacy system volume deletion reverted: kept", {
        volume_id: volume.id,
      });
      const kept = await getComputeVolumeById(volume.id);
      return kept ? await reconcileVolume(kept) : undefined;
    }
    logger.warn("delete work for a volume not meant to be deleted: ignored", {
      volume_id: volume.id,
    });
    return;
  }
  volume = decided.row;
  // (the row as decided, read now: one deleted meanwhile, e.g. settled, only
  //  has its billing closed; the provider is never called for it)
  if (volume.deleted_at)
    return await closeVolumeBilling(await recoverCourseVolumeFunding(volume));
  if (hasCourseVolumeFunding(volume)) {
    volume = await recoverCourseVolumeFunding(volume);
    if (volume.attached_vm_id) {
      await endCourseVolumeService(volume);
      const vm = await getComputeVmById(volume.attached_vm_id);
      if (
        !vm ||
        vm.owner_account_id !== volume.owner_account_id ||
        vm.owning_bay_id !== volume.owning_bay_id ||
        vm.home_volume_id !== volume.id
      )
        throw new Error("Funded volume attachment ownership is uncertain");
      if (vm.desired_state === "running" || (!vm.stopped_at && !vm.deleted_at))
        throw new RetryableComputeWorkError(
          "waiting for attached VM shutdown",
          new Date(Date.now() + 5000),
        );
      await detachProviderComputeHomeVolume(vm, volume);
      await renewCurrentComputeWorkLease();
      const disk = await inspectProviderComputeVolume(volume);
      await renewCurrentComputeWorkLease();
      if (disk?.users.length)
        throw new Error("Volume detach is not confirmed by the provider");
      const client = await getPool().connect();
      try {
        await client.query("BEGIN");
        const {
          rows: [locked],
        } = await client.query<ComputeVolumeRow>(
          "SELECT * FROM compute_volumes WHERE id=$1 FOR UPDATE",
          [volume.id],
        );
        if (
          !locked ||
          locked.attached_vm_id !== vm.id ||
          locked.attachment_generation !== volume.attachment_generation ||
          locked.desired_state !== "deleted"
        )
          throw new Error("Volume attachment changed during funded cleanup");
        const { rowCount } = await client.query(
          "UPDATE compute_vms SET home_volume_id=NULL,updated_at=NOW() WHERE id=$1 AND home_volume_id=$2 AND desired_state<>'running'",
          [vm.id, volume.id],
        );
        if (!rowCount) throw new Error("VM restarted during volume detach");
        await client.query(
          "UPDATE compute_volumes SET attached_vm_id=NULL,attachment_state='detached',detached_at=NOW(),updated_at=NOW() WHERE id=$1",
          [volume.id],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
      volume = (await getComputeVolumeById(volume.id))!;
    }
  }
  if (
    hasCourseVolumeFunding(volume) &&
    !volume.attached_vm_id &&
    volume.attachment_state !== "detached"
  ) {
    const disk = await inspectProviderComputeVolume(volume);
    if (!disk || !disk.users.length)
      volume = (await updateComputeVolume(volume.id, {
        attachment_state: "detached",
      }))!;
  }
  if (volume.attached_vm_id) {
    // (e.g. an account deletion: its VM is being deleted too and releases
    //  the volume; retried, not failed)
    const vm = await getComputeVmById(volume.attached_vm_id);
    if (vm && !vm.deleted_at && vm.desired_state === "deleted") {
      throw new RetryableComputeWorkError(
        "waiting for its VM's deletion to release the volume",
        new Date(Date.now() + 5 * 60_000),
        null,
      );
    }
  }
  if (volume.attached_vm_id || volume.attachment_state !== "detached") {
    throw new Error("cannot delete an attached or uncertain compute volume");
  }
  // (fenced: never on a row deleted meanwhile; the provider isn't called)
  const deleting = await updateComputeVolume(
    volume.id,
    { state: "deleting", error: null },
    { fence: "not-deleted" },
  );
  if (!deleting) {
    logger.info("volume already deleted: the provider delete isn't called", {
      volume_id: volume.id,
    });
    return await closeVolumeBilling(
      await recoverCourseVolumeFunding(
        (await getComputeVolumeById(volume.id)) ?? volume,
      ),
    );
  }
  await deleteProviderComputeVolume(volume);
  await renewCurrentComputeWorkLease();
  const next = (await updateComputeVolume(volume.id, {
    state: "deleted",
    desired_state: "deleted",
    deleted_at: new Date(),
    error: null,
  }))!;
  await appendComputeVolumeEvent({
    volume: next,
    actor_kind: "worker",
    action: "delete",
    idempotency_key: `volume-delete:${volume.id}`,
    old_state: volume.state,
    new_state: "deleted",
    status: "success",
  });
  await closeVolumeBilling(next);
}

/** What an admin checked at the provider before settling a volume that
 * never became ready: all required, and recorded in the audit event. */
export interface NeverCreatedVolumeEvidence {
  /** the provider checked: must be the volume's */
  provider: string;
  /** the region checked: must be the volume's */
  region: string;
  /** what was searched for there: the volume's provider name */
  searched: string;
  /** when the check was made (ISO time, within the last 7 days) */
  checked_at: string;
  /** anything else worth recording */
  note?: string;
}

export class SettleNeverCreatedRefused extends Error {}

// How long after a create attempt its outcome is taken as unknown, on every
// provider: a disk from a create whose result was lost may still appear
// until then. Every provider here makes an accepted create readable (by
// name) once its call returns; this bound is a margin above that for a call
// still in flight (the worker's provider calls and their retries are well
// within it), not a measured provider guarantee. The settlement also reads
// the provider itself after it (refusing on a match or a failed read).
export const CREATE_OUTCOME_UNKNOWN_MS = 30 * 60_000;

/** An admin's settlement of a volume that never became ready and failed,
 * where the provider never reported a disk for it: no pending provider
 * state recorded (of either operation) and no provider record with an id.
 * After checking the provider (the evidence, required and validated), the
 * admin records it deleted, so its funding settles (a course reservation is
 * released; nothing is charged, since it was never ready). One conditional
 * statement: refused unless the volume is failed, never ready, not deleted,
 * not attached, with no such provider evidence, and with no work queued or
 * running for it; the worker's provisioning, attach and ready writes are
 * fenced on deletion, so work that started earlier can't bring it back. The
 * audit event records the evidence, the actor and the row's provider fields
 * as they were. Its only provider call is the strict, read-only lookup
 * (providerComputeVolumeSettlementAbsent) after the window: it never
 * creates, changes or deletes anything at the provider. */
export async function settleNeverCreatedComputeVolume(opts: {
  volume_id: string;
  actor_account_id: string;
  evidence: NeverCreatedVolumeEvidence;
  /** (tests: false = stop right after the commit, as a crash would; the
   *  course recovery sweep then settles the funding) */
  closeBilling?: boolean;
}): Promise<{ volume: ComputeVolumeRow; billing_closed: boolean }> {
  const evidence = opts.evidence ?? ({} as NeverCreatedVolumeEvidence);
  const before = await getComputeVolumeById(opts.volume_id);
  if (!before) throw new SettleNeverCreatedRefused("volume not found");
  const checkedAt = Date.parse(`${evidence.checked_at ?? ""}`);
  // (the last create attempt, as recorded before it: its outcome is unknown
  //  until CREATE_OUTCOME_UNKNOWN_MS after it)
  const attemptRaw = `${(before.metadata as any)?.provider_create_attempt?.at ?? ""}`;
  const attemptAt = Date.parse(attemptRaw);
  const knownAfter = Number.isFinite(attemptAt)
    ? attemptAt + CREATE_OUTCOME_UNKNOWN_MS
    : undefined;
  if (knownAfter != null && Date.now() <= knownAfter) {
    throw new SettleNeverCreatedRefused(
      `a create attempted at ${new Date(attemptAt).toISOString()} has no known outcome before ${new Date(knownAfter).toISOString()}`,
    );
  }
  const problems = [
    knownAfter != null &&
      Number.isFinite(checkedAt) &&
      checkedAt <= knownAfter &&
      `checked_at must be after ${new Date(knownAfter).toISOString()} (the last create attempt and its window)`,
    !before.provider_disk_id && "the volume has no provider name to search for",
    `${evidence.provider ?? ""}` !== before.provider &&
      `provider must be the volume's (${before.provider})`,
    `${evidence.region ?? ""}` !== `${before.region ?? ""}` &&
      `region must be the volume's (${before.region})`,
    (!`${evidence.searched ?? ""}`.trim() ||
      `${evidence.searched}` !== `${before.provider_disk_id ?? ""}`) &&
      `searched must be the volume's provider name (${before.provider_disk_id})`,
    (!Number.isFinite(checkedAt) ||
      checkedAt > Date.now() + 60_000 ||
      checkedAt < Date.now() - 7 * 24 * 60 * 60_000) &&
      "checked_at must be a time within the last 7 days",
  ].filter(Boolean);
  if (problems.length) {
    throw new SettleNeverCreatedRefused(
      `the evidence is incomplete: ${problems.join("; ")}`,
    );
  }
  // A strict, read-only provider lookup of its own: only an authoritative
  // answer that the provider has no volume of its name lets it proceed; a
  // volume of the name, any error or ambiguity, or a provider without such a
  // read refuses.
  let absent: boolean;
  try {
    absent = await providerComputeVolumeSettlementAbsent(before);
  } catch (err) {
    throw new SettleNeverCreatedRefused(
      `the provider couldn't confirm there is no disk: ${err}`,
    );
  }
  if (!absent) {
    throw new SettleNeverCreatedRefused(
      "the provider has a volume for it: it is resolved by adopting or deleting that volume, not settled",
    );
  }
  // The deletion and its audit event commit together, or not at all.
  const client = await getPool().connect();
  let settled: ComputeVolumeRow | undefined;
  try {
    await client.query("BEGIN");
    ({
      rows: [settled],
    } = await client.query<ComputeVolumeRow>(
      `UPDATE compute_volumes v
          SET state='deleted', desired_state='deleted', deleted_at=NOW(),
              error=NULL, updated_at=NOW()
        WHERE v.id=$1 AND v.ready_at IS NULL AND v.deleted_at IS NULL
          AND v.state='failed' AND v.attached_vm_id IS NULL
          AND COALESCE(v.provider_disk_id,'') <> ''
          -- (no sign the provider ever reported it: no pending provider
          --  state, no report of it in any state (provider_seen), no
          --  provider record of any kind)
          AND NOT (COALESCE(v.metadata,'{}'::jsonb) ? 'provider_pending')
          AND NOT (COALESCE(v.metadata,'{}'::jsonb) ? 'provider_seen')
          -- (nor any work, in any state, carrying a sighting not recorded)
          AND NOT EXISTS (
            SELECT 1 FROM compute_resource_work c
             WHERE c.resource_kind='volume' AND c.resource_id=v.id
               AND c.payload ? 'provider_seen_unrecorded')
          AND COALESCE(v.metadata->'provider','null'::jsonb) = 'null'::jsonb
          -- (no create attempted since the checks above: those refused a
          --  create whose outcome may still be unknown, within
          --  CREATE_OUTCOME_UNKNOWN_MS of its attempt)
          AND COALESCE(v.metadata->'provider_create_attempt'->>'at','') = $2
          AND NOT EXISTS (
            SELECT 1 FROM compute_resource_work w
             WHERE w.resource_kind='volume' AND w.resource_id=v.id
               AND w.state IN ('queued','in_progress'))
        RETURNING *`,
      [opts.volume_id, attemptRaw],
    ));
    if (!settled) {
      await client.query("ROLLBACK");
      throw new SettleNeverCreatedRefused(
        "only a failed volume that never became ready, isn't deleted or attached, has a provider name, has no work queued or running, has had no create attempted since the checks, and that the provider never reported (no pending provider state, no recorded report of it in any state, and no provider record) can be settled this way",
      );
    }
    await appendComputeVolumeEvent({
      db: client,
      volume: settled,
      actor_account_id: opts.actor_account_id,
      actor_kind: "admin",
      action: "settle_never_created",
      idempotency_key: `volume-settle-never-created:${settled.id}`,
      old_state: "failed",
      new_state: "deleted",
      status: "success",
      details: {
        evidence: {
          provider: evidence.provider,
          region: evidence.region,
          searched: evidence.searched,
          checked_at: new Date(checkedAt).toISOString(),
          ...(evidence.note ? { note: `${evidence.note}`.slice(0, 1000) } : {}),
        },
        provider_lookup: {
          result: "no match",
          // (what was looked up)
          provider: settled.provider,
          region: settled.region,
          name: settled.provider_disk_id,
        },
        // (the row's provider fields, as the settling statement saw them)
        provider_create_attempt:
          (settled.metadata as any)?.provider_create_attempt ?? null,
        provider_pending: (settled.metadata as any)?.provider_pending ?? null,
        provider_seen: (settled.metadata as any)?.provider_seen ?? null,
        provider: (settled.metadata as any)?.provider ?? null,
      },
    });
    // (durable: its billing is closed by this work even if the close below
    //  is interrupted; deleteVolume's deleted-row branch never calls the
    //  provider)
    await enqueueComputeWork({
      db: client,
      resource_kind: "volume",
      resource_id: settled.id,
      action: "delete_volume",
      idempotency_key: `settle-close-billing:${settled.id}`,
    });
    await client.query("COMMIT");
  } catch (err) {
    if (!(err instanceof SettleNeverCreatedRefused)) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw err;
  } finally {
    client.release();
  }
  // Funding is settled after the commit (a payer call may be remote). If it
  // fails or is interrupted, it is settled anyway: course funding by the
  // course recovery sweep (recoverTerminalCourseVolumeFunding), any other by
  // the delete work queued in the same transaction, whose deleted-row branch
  // only closes billing (no provider call). A never-ready volume of non-course
  // funding has no open billing in any case (reconcileVolumeBilling opens
  // none before ready and closes any found).
  let billing_closed = false;
  if (opts.closeBilling !== false) {
    try {
      await closeVolumeBilling(settled);
      billing_closed = true;
    } catch (err) {
      logger.warn("settled volume's billing left to the recovery sweep", {
        volume_id: settled.id,
        err: `${err}`,
      });
    }
  }
  return {
    volume: (await getComputeVolumeById(settled.id)) ?? settled,
    billing_closed,
  };
}

async function reconcileVolume(volume: ComputeVolumeRow) {
  if (volume.desired_state === "deleted") return await deleteVolume(volume);
  if (hasCourseVolumeFunding(volume)) {
    volume = await reserveCourseVolume(volume);
    volume = await refreshCourseVolumeForProvider(volume);
  }
  const observed = await inspectProviderComputeVolume(volume);
  await renewCurrentComputeWorkLease();
  if (!observed) {
    if (!volume.ready_at) return await provisionVolume(volume);
    await updateComputeVolume(volume.id, {
      state: "failed",
      attachment_state: "unknown",
      error: "previously ready volume is missing at the provider",
    });
    return;
  }
  if (
    observed.size_gb <
    effectiveComputeVolumeSizeGb(volume.provider, volume.desired_size_gb)
  ) {
    return await resizeVolume(volume);
  }
  await recordCourseVolumeGrowth(volume, observed.size_gb);
  const attachedVm = volume.attached_vm_id
    ? await getComputeVmById(volume.attached_vm_id)
    : undefined;
  const attachedToExpectedVm = !!(
    attachedVm && volumeAttachedToVm(observed.users, attachedVm)
  );
  const attachedElsewhere = observed.users.length > 0 && !attachedToExpectedVm;
  // (resolved: the pending record dropped in the same write; never on a
  //  deleted row)
  const next = await updateComputeVolume(
    volume.id,
    {
      state: "ready",
      size_gb: volume.desired_size_gb,
      effective_size_gb: observed.size_gb,
      ready_at: volume.ready_at ?? new Date(),
      attachment_state: attachedElsewhere
        ? "unknown"
        : attachedToExpectedVm
          ? "attached"
          : volume.attached_vm_id
            ? "reserved"
            : "detached",
      error: null,
      metadata: { ...(volume.metadata ?? {}), provider: observed },
    },
    { fence: "not-deleted", dropProviderPending: true },
  );
  if (!next) {
    // (deleted meanwhile, e.g. settled: the disk observed now is left for
    //  the orphan review)
    logger.error(
      "volume deleted while a disk was observed for it: left for the orphan review",
      { volume_id: volume.id, provider: volume.provider, observed },
    );
    return;
  }
  if (hasCourseVolumeFunding(next)) await reconcileVolumeBilling(next);
}

async function reconcileRetainedVolume(volume: ComputeVolumeRow) {
  // Observation is allowed after service ends, but must never provision or
  // resize. Fence the result against a concurrent reauthorization or attach.
  const observed = await inspectProviderComputeVolume(volume);
  await renewCurrentComputeWorkLease();
  const valid =
    observed &&
    observed.size_gb >=
      effectiveComputeVolumeSizeGb(volume.provider, volume.size_gb);
  const attachedVm = volume.attached_vm_id
    ? await getComputeVmById(volume.attached_vm_id)
    : undefined;
  const attached = !!(
    observed &&
    attachedVm &&
    volumeAttachedToVm(observed.users, attachedVm)
  );
  const attachment =
    !valid || (observed.users.length > 0 && !attached)
      ? "unknown"
      : attached
        ? "attached"
        : volume.attached_vm_id
          ? "reserved"
          : "detached";
  await getPool().query(
    `UPDATE compute_volumes SET state=$2,attachment_state=$3,error=$4,
      metadata=jsonb_set(metadata,'{provider}',$5::jsonb),updated_at=clock_timestamp()
      WHERE id=$1 AND desired_state='ready' AND deleted_at IS NULL
        AND attachment_generation=$6
        AND metadata#>>'{billing,course_funding,funding_epoch}'=$7
        AND metadata#>>'{billing,course_funding,service_ended_at}' IS NOT NULL`,
    [
      volume.id,
      valid ? "ready" : "failed",
      attachment,
      valid
        ? null
        : "Retained volume is missing or smaller than expected at the provider; reconciliation is required.",
      JSON.stringify(observed ?? {}),
      volume.attachment_generation,
      volume.metadata.billing.course_funding.funding_epoch,
    ],
  );
}

// The provider reports the instance stopped but not fully released (and so
// still billed); stop it again, a bounded number of times.
async function retryIncompleteStop(vm: ComputeVmRow) {
  const decision = incompleteStopDecision(incompleteStopAttempts(vm));
  if (decision.action === "give-up") {
    if (vm.error !== decision.error) {
      logger.warn("managed compute provider stop did not complete", {
        vm: vm.id.slice(0, 8),
        provider: vm.provider,
        attempts: INCOMPLETE_STOP_RETRY_LIMIT,
      });
      await updateComputeVm(vm.id, { error: decision.error });
    }
    return;
  }
  await updateComputeVmProviderObservation(vm.id, {
    incomplete_stop_attempts: decision.attempt,
  });
  await stop(vm);
}

async function reconcile(vm: ComputeVmRow) {
  if (vm.desired_state === "deleted") {
    return await remove(vm);
  }
  // past its deletion deadline: stopped with a final save, never deleted
  if (leaseExpired(vm)) vm = await stopExpiredVm(vm);
  const observed = await inspectAndRecordProviderComputeVm(vm);
  if (vm.desired_state === "stopped") {
    if (observed.status === "stopping") return;
    if (observed.status === "running" || observed.status === "starting") {
      return await stop(vm);
    }
    // a failed server (e.g. Hyperstack ERROR) of a VM whose stop deletes the
    // server is still there, and may be billed: the stop deletes it
    if (
      observed.status === "error" &&
      !getManagedComputeProviderCapabilities(vm.provider).stopKeepsInstance
    ) {
      return await stop(vm);
    }
    if (providerStopIncomplete(observed.instance)) {
      return await retryIncompleteStop(vm);
    }
    // likewise one still listed as stopped or being deleted: the stop is not
    // done until it is gone (shown as stopping, "cleaning up")
    if (
      observed.status === "stopped" &&
      observed.instance &&
      !getManagedComputeProviderCapabilities(vm.provider).stopKeepsInstance
    ) {
      return await stop(vm);
    }
    if (
      (observed.status === "missing" || observed.status === "stopped") &&
      stopDeletesKeptBootDisk(vm) &&
      vm.state !== "stopped" &&
      (stopCleanupPending(vm) ||
        vm.metadata?.runtime?.diskIds?.boot ||
        observed.status === "stopped")
    ) {
      // the server is gone, or stopped by the provider (e.g. a Spot price
      // stop), but what its stop must delete may be left (the instance, its
      // boot disk): only a finished stop marks it stopped, never with
      // something still billed
      return await stop(vm);
    }
    // the recorded id is gone, but a server of the VM may still be there
    // under its name (or the provider couldn't be asked): a VM whose stops
    // delete the server is marked stopped only on the same id-and-name
    // confirmation the stop itself makes; until then it stays stopping,
    // cleaning up, and nothing below runs
    if (vm.state !== "stopped") await confirmServerDeletedForStop(vm);
    if (incompleteStopAttempts(vm)) {
      await updateComputeVmProviderObservation(vm.id, {
        incomplete_stop_attempts: 0,
      });
    }
    if (vm.error === INCOMPLETE_STOP_ERROR) {
      // the provider finished the stop after all
      vm = (await updateComputeVm(vm.id, { error: null })) ?? vm;
    }
    // the address goes away with the server: projects' SSH config must stop
    // pointing at it (it may be reused by someone else's machine)
    const releasedAddress = !!vm.public_ip;
    if (vm.public_address_id || vm.dns_record_id || vm.public_ip) {
      vm = await releaseVmNetwork(vm);
    }
    const projectAccess = await listComputeVmProjectAccess({
      vm_id: vm.id,
      include_revoked: true,
    });
    if (
      releasedAddress ||
      managedVmProjectAccessNeedsSync(vm, projectAccess, {
        require_provider_persistence: false,
      })
    ) {
      vm = await syncVmProjectAccess(vm, false);
    }
    if (vm.state !== "stopped") {
      await updateComputeVm(vm.id, {
        state: "stopped",
        public_ip: null,
        stopped_at: vm.stopped_at ?? new Date(),
      });
    }
    return;
  }
  const nextRetryAt = vm.spot_recovery_state?.next_retry_at;
  if (
    vm.state === "recovering" &&
    nextRetryAt &&
    new Date(nextRetryAt).valueOf() > Date.now()
  ) {
    return;
  }
  if (observed.status === "running") {
    if (
      vm.public_ip &&
      observed.instance?.public_ip &&
      observed.instance.public_ip !== vm.public_ip
    ) {
      throw new Error(
        `running VM public IP drifted from reserved address '${vm.public_ip}' to '${observed.instance.public_ip}'`,
      );
    }
    if (
      vm.desired_pricing_model === "spot" &&
      vm.effective_pricing_model === "on_demand" &&
      !spotStandardHoldIsActive(spotState(vm)) &&
      // (a probe creates an instance: none while the provider is off)
      !(await providerSwitchedOff(vm.provider))
    ) {
      await enqueueComputeWork({
        resource_id: vm.id,
        action: "probe_spot",
        idempotency_key: `probe-spot:${vm.id}:${Date.now()}`,
      });
    }
    const runtimeMetadata = vm.metadata?.runtime ?? {};
    if (
      vm.state !== "ready" ||
      observed.instance?.public_ip !== vm.public_ip ||
      runtimeIdentityChanged(runtimeMetadata, observed.instance ?? {})
    ) {
      await markReady(vm, observed.instance ?? {});
    } else {
      if (cloudHomeEnabled(vm) && (await cloudHomeStopCancelled(vm))) {
        // the owner wants it running again after a stop whose final save
        // revoked the user's SSH keys (and stopped their processes)
        await observeVmPhase(vm, "sync_ssh_authorized_keys", async () =>
          ensureProviderComputeSshAccess(vm),
        );
        vm = (await updateComputeVm(vm.id, { error: null })) ?? vm;
      }
      if (vm.dns_state !== "ready") vm = await ensureVmDns(vm);
      const projectAccess = await listComputeVmProjectAccess({
        vm_id: vm.id,
        include_revoked: true,
      });
      if (managedVmProjectAccessNeedsSync(vm, projectAccess)) {
        await syncVmProjectAccess(vm, true);
      }
    }
    return;
  }
  if (observed.status === "missing") {
    return await provision(vm, { providerConfirmedMissing: true });
  }
  if (observed.status === "starting" || observed.status === "stopping") {
    // Nebius reports CREATING, UPDATING, STARTING, STOPPING, and DELETING as
    // transitional. The periodic reconcile will observe convergence; issuing
    // another start while the provider is reconciling causes operation races.
    return;
  }
  // Nebius stops a Spot VM when its price rises above the VM's cap (#684).
  // That is not a capacity preemption: stop the VM for the user, with no
  // automatic restart (a restart would be refused until the price falls).
  if (
    vm.state === "ready" &&
    getManagedComputeProviderCapabilities(vm.provider).spotPricing ===
      "max-price" &&
    vm.desired_pricing_model === "spot" &&
    vm.effective_pricing_model === "spot"
  ) {
    // A failed check (e.g. a Nebius billing outage) must not leave the VM
    // "ready" and billed: fall through to the usual spot recovery, whose
    // replacement and start are refused while the price is above the cap.
    let cap: string | undefined;
    try {
      cap = await nebiusComputeSpotPriceStopCap(vm);
    } catch (err) {
      logger.warn("nebius spot price-stop check failed; using spot recovery", {
        vm_id: vm.id,
        err: `${err}`,
      });
    }
    if (cap) return await stopForNebiusSpotPrice(vm, cap, observed);
  }
  // Spot preemption leaves the persistent-root instance terminated. Record it
  // only on the ready -> terminated edge so repeated provider observations do
  // not inflate the circuit-breaker counter.
  if (
    vm.state === "ready" &&
    vm.desired_pricing_model === "spot" &&
    vm.effective_pricing_model === "spot"
  ) {
    const recorded = recordProviderSpotPreemption({
      state: spotState(vm),
      policy: vm.spot_recovery_policy,
    });
    const interrupted = (await updateComputeVm(vm.id, {
      state: "recovering",
      public_ip: null,
      error: !getManagedComputeProviderCapabilities(vm.provider)
        .stopKeepsInstance
        ? "Provider stopped this Spot VM; recreating the instance on a fresh placement while preserving its disks and address. This is usually a Spot preemption, not a capacity error."
        : "Provider stopped this Spot VM; restarting automatically. This is usually a Spot preemption, not a capacity error.",
      spot_recovery_state: {
        ...recorded.state,
        phase: "retrying_spot",
        attempt: 0,
      },
    }))!;
    await updateComputeInstance(interrupted, {
      preempted: true,
      terminal_reason: "provider_spot_interruption",
    });
    await appendComputeEvent({
      vm: interrupted,
      actor_kind: "worker",
      action: "spot_interrupted",
      idempotency_key: `spot-interrupted:${interrupted.id}:${interrupted.instance_generation}:${recorded.state.last_preempted_at}`,
      old_state: "ready",
      new_state: "recovering",
      status: "detected",
      details: {
        provider_state:
          observed.instance?.metadata?.provider_state ??
          observed.instance?.status ??
          observed.status,
      },
    });
    if (recorded.circuit_breaker_triggered && vm.allow_on_demand_fallback) {
      return await switchToOnDemand(interrupted);
    }
    vm = interrupted;
  }
  if (shouldReplaceNebiusSpotInterruption(vm)) {
    // (a replacement creates an instance: none while the provider is off;
    //  the preempted VM is stopped with the reason instead)
    if (await providerSwitchedOff(vm.provider))
      return await stopForProviderTurnedOff(vm);
    denyCourseVmMutation(vm, "Provider generation replacement");
    // A stopped Nebius preemptible instance can be evicted again immediately
    // when restarted on the same placement. Recreate only the instance so the
    // persistent disks and static address survive while Nebius chooses a fresh
    // placement, matching a new Console VM creation.
    await observeVmPhase(vm, "provider_replace_preempted_spot", async () =>
      replaceProviderComputeInstance(vm),
    );
    await updateComputeInstance(vm, {
      deleted: true,
      preempted: true,
      terminal_reason: "provider_spot_interruption",
    });
    return await provision(vm);
  }
  // GCP can restart the same terminated Spot instance while preserving its
  // named root disk.
  await updateComputeVm(vm.id, {
    state: vm.desired_pricing_model === "spot" ? "recovering" : "starting",
    public_ip: null,
  });
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "start",
    idempotency_key: `reconcile-start:${vm.id}:${Date.now()}`,
    not_before: new Date(Date.now() + 5000),
  });
}

/** The user-visible stop after a Nebius Spot price stop: the VM is stopped as
 * if the user had stopped it (compute charges end, disks are kept), and the
 * reason is on the VM and in the stop notice. */
export async function stopForNebiusSpotPrice(
  vm: ComputeVmRow,
  cap: string,
  observed?: { status?: string; instance?: any },
) {
  const detectedAt = new Date().toISOString();
  const stopped = (await updateComputeVm(vm.id, {
    desired_state: "stopped",
    state: "stopping",
    public_ip: null,
    error: nebiusSpotPriceStopMessage(cap),
    spot_recovery_state: { phase: "idle" },
  }))!;
  await updateComputeInstance(stopped, {
    preempted: true,
    terminal_reason: "provider_spot_price_above_max",
  });
  await appendComputeEvent({
    vm: stopped,
    actor_kind: "worker",
    action: "spot_price_stop",
    idempotency_key: `spot-price-stop:${vm.id}:${vm.instance_generation}:${detectedAt}`,
    old_state: vm.state,
    new_state: "stopping",
    status: "detected",
    details: {
      max_price_per_gpu_hour: cap,
      provider_state:
        observed?.instance?.metadata?.provider_state ??
        observed?.instance?.status ??
        observed?.status,
    },
  });
  // the stop notice reads this key's prefix for its reason
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "stop",
    idempotency_key: `spot-price-stop:${vm.id}:${vm.instance_generation}:${detectedAt}`,
    payload: stopWorkGenerations(stopped),
  });
}

/** Work that finishes a stop's pending cleanup first (stopCleanupPending). */
const STOP_CLEANUP_FIRST = new Set([
  "provision",
  "start",
  "stop",
  "reconcile",
  "delete",
  "probe_spot",
]);

export async function handleComputeWork(row: ComputeWorkRow) {
  if (row.resource_kind === "volume") {
    let volume = await getComputeVolumeById(row.resource_id);
    if (!isComputeVolumeV2(volume)) return;
    if (hasCourseVolumeFunding(volume)) {
      if (
        row.payload?.funding_epoch &&
        row.payload.funding_epoch !==
          volume.metadata.billing.course_funding.funding_epoch
      )
        return;
      if (row.action === "funding_transition")
        throw new Error(
          "Volume payer changes require separately approved funding terms",
        );
      if (volume.desired_state === "deleted" || row.action === "delete_volume")
        return await deleteVolume(volume);
      // (a volume not yet created on a provider switched off: nothing is
      //  reserved for it, see provisionVolume)
      if (!volume.ready_at && (await providerSwitchedOff(volume.provider)))
        return await failVolumeForProviderTurnedOff(volume);
      if (!volume.metadata.billing.course_funding.binding)
        volume = await reserveCourseVolume(volume);
      try {
        await requireCourseVolumeService(volume);
      } catch (err) {
        await endCourseVolumeService(volume);
        if (row.action === "reconcile_volume" && volume.ready_at) {
          const current = await getComputeVolumeById(volume.id);
          if (
            current?.desired_state === "ready" &&
            current.metadata?.billing?.course_funding?.service_ended_at
          )
            return await reconcileRetainedVolume(current);
        }
        throw err;
      }
    }
    switch (row.action) {
      case RECORD_PROVIDER_SIGHTING_ACTION:
        // (its sighting was recorded first, from its payload)
        return;
      case "provision_volume":
        return await provisionVolume(volume);
      case "resize_volume":
        return await resizeVolume(volume);
      case "delete_volume":
        return await deleteVolume(volume);
      case "reconcile_volume":
        return await reconcileVolume(volume);
      case "funding_transition":
        return await transitionVolumeFunding(volume, row.payload?.funding_mode);
      default:
        throw new Error(
          `unsupported compute volume work action '${row.action}'`,
        );
    }
  }
  if (row.action === REPAIR_PLAN_ACTION || row.action === REPAIR_APPLY_ACTION) {
    // (cloud /home repair work: about the VM's volume, not the VM: before
    //  the VM checks below, which may skip it or run or stop the VM instead;
    //  it never throws, so its failures never become the VM's state)
    return await runCloudVolumeRepairWork(row);
  }
  let vm = await getComputeVmById(row.resource_id);
  if (!isComputeVmV2(vm)) return;
  if (stopCleanupPending(vm) && STOP_CLEANUP_FIRST.has(row.action)) {
    // a stop deleted the server but not its boot disk: that disk is deleted
    // before anything else happens to the VM (a start would create one of
    // the same name; a stop or reconcile would mark it stopped with a
    // billed disk left)
    vm = await finishStopCleanup(vm);
  }
  if (
    row.payload?.funding_epoch &&
    row.payload.funding_epoch !==
      vm.metadata?.billing?.course_funding?.funding_epoch
  )
    return;
  if (
    hasCourseVmFunding(vm) &&
    !vm.metadata?.billing?.course_funding?.binding &&
    vm.desired_state === "running"
  ) {
    // (not yet launched: on a provider switched off, nothing is reserved)
    if (await providerSwitchedOff(vm.provider))
      return await stopForProviderTurnedOff(vm);
    return await reconcile(await reserveCourseVmLaunch(vm));
  }
  if (hasCourseVmFunding(vm) && vm.desired_state === "running") {
    try {
      const action = await enforceCourseVmFunding(vm);
      if (action) {
        await queueCourseVmEnforcement(vm, action);
        return;
      }
    } catch (err) {
      await queueCourseVmEnforcement(vm, "stop");
      throw err;
    }
  }
  if (
    vm.stop_at &&
    vm.stop_at.valueOf() <= Date.now() &&
    vm.desired_state === "running"
  ) {
    await enqueueScheduledComputeStops(1, vm.id);
    return await reconcile((await getComputeVmById(vm.id))!);
  }
  switch (row.action) {
    case "provision":
      return await provision(vm);
    case "start":
      return await start(vm);
    case "stop":
      return await stop(
        vm,
        stopWorkKeepsError(row.idempotency_key),
        // Stop work queued without generations in its payload (by an older
        // hub, or a path that doesn't record them) is taken as meant for
        // the VM as read now: its current stop schedule and server. It is
        // still refused if the VM is no longer meant to be stopped, and a
        // start that bumps stop_generation after this read makes the
        // locked re-check (stopIntentHolds) refuse it; only a stop queued
        // before a restart that already finished can't be told apart.
        stopWorkGenerationsFromPayload(row.payload) ?? stopWorkGenerations(vm),
      );
    case "delete":
      // only a VM meant to be deleted (stop first, never delete first)
      if (vm.desired_state !== "deleted") {
        logger.warn("delete work for a VM not meant to be deleted: ignored", {
          vm_id: vm.id,
          key: row.idempotency_key,
        });
        return;
      }
      // (a deletion the system decided before stop-first is turned into a
      //  stop by remove(), whatever work reaches it first)
      return await remove(vm);
    case "reconcile":
      return await reconcile(vm);
    case "reconcile_ssh_access":
      return await reconcileVmSshAccess(vm);
    case "funding_transition":
      return await transitionVmFunding(vm, row.payload?.funding_mode);
    case "probe_spot":
      return await probeAndReturnToSpot(vm);
    case "cloud_home_save":
      return await cloudHomeSave(
        vm,
        row.payload?.trigger === "user" ? "user" : "timer",
      );
    case OLD_LOCATION_CLEANUP_ACTION:
      return await cleanupOldLocation(vm);
    default:
      throw new Error(`unsupported compute work action '${row.action}'`);
  }
}

export const SPONSORED_RESOURCE_WRITER_PROTOCOL_VERSION = 1;

// Key directories left by an exited process, and identities whose VM's
// deletion was confirmed but whose row a failed delete left behind.
async function sweepStaleComputeVmSshIdentities(): Promise<void> {
  try {
    const swept = await sweepComputeVmSshIdentityTempDirs();
    const forgotten = await deleteSshIdentitiesOfDeletedComputeVms();
    if (swept || forgotten) {
      logger.info("removed stale managed VM SSH identities", {
        temp_dirs: swept,
        deleted_vm_identities: forgotten,
      });
    }
  } catch (err) {
    logger.warn("managed VM SSH identity sweep failed", { err });
  }
}

/** Run one claimed work item under its lease: the action, then the
 * queue's record of it; a failure is the resource's (except repair work,
 * which is about a volume, never its VM). */
export async function processComputeWorkWithLease(
  row: ComputeWorkRow,
  workerId: string,
): Promise<void> {
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    void heartbeatComputeWork({
      id: row.id,
      worker_id: workerId,
      attempt: row.attempt,
    })
      .then((owned) => {
        if (!owned) markCurrentComputeWorkLeaseLost();
      })
      .catch((err) => {
        markCurrentComputeWorkLeaseLost();
        logger.warn("managed compute work heartbeat failed", {
          id: row.id,
          resource_id: row.resource_id,
          err,
        });
      });
  }, 60_000);
  heartbeat.unref();
  try {
    // (a sighting an earlier attempt couldn't record, carried here: recorded
    //  first, before any provider call, and carried on until it is)
    const carried =
      row.resource_kind === "volume"
        ? row.payload?.[PROVIDER_SEEN_UNRECORDED_KEY]
        : undefined;
    if (carried) {
      try {
        await recordComputeVolumeProviderSeen(row.resource_id, carried);
      } catch (recordErr) {
        throw new ProviderSightingUnrecordedError(
          `a carried provider sighting couldn't be recorded yet (retried): ${recordErr}`,
          carried,
        );
      }
    }
    await handleComputeWork(row);
    const finished = await finishComputeWork({
      id: row.id,
      worker_id: workerId,
      attempt: row.attempt,
      state: "done",
    });
    if (!finished) {
      logger.warn("managed compute work completion lost its lease", {
        id: row.id,
        resource_id: row.resource_id,
        action: row.action,
      });
      return;
    }
    markCurrentComputeWorkLeaseCompleted();
    logger.info("managed compute work completed", {
      id: row.id,
      resource_kind: row.resource_kind,
      resource_id: row.resource_id,
      action: row.action,
      outcome: "success",
      duration_ms: Date.now() - startedAt,
    });
  } catch (err) {
    let error = `${err}`.slice(0, 4000);
    if (
      row.action === REPAIR_PLAN_ACTION ||
      row.action === REPAIR_APPLY_ACTION
    ) {
      // (repair work is about a volume: whatever failed, even the queue's own
      //  record of it, never becomes the VM's state, error or events; the
      //  work is ended as failed when it can be, else reclaimed later, and
      //  its plan is settled by the next request for the volume)
      logger.warn("cloud /home repair work not finished cleanly", {
        id: row.id,
        resource_id: row.resource_id,
        action: row.action,
        err,
      });
      await finishComputeWork({
        id: row.id,
        worker_id: workerId,
        attempt: row.attempt,
        state: "failed",
        error,
      }).catch(() => {});
      return;
    }
    logger.warn("compute work failed", {
      id: row.id,
      resource_id: row.resource_id,
      action: row.action,
      outcome: "failure",
      duration_ms: Date.now() - startedAt,
      err,
    });
    // (any positive report by the provider of this volume, in any state,
    //  retryable or not: kept on the row until it is ready, so it is never
    //  settled as never created; an unknown earlier outcome isn't a report)
    if (row.resource_kind === "volume") {
      const observed =
        err instanceof ProviderVolumeObservedError
          ? err.observed
          : err instanceof RetryableComputeWorkError &&
              err.pending &&
              err.pending.state !== UNKNOWN_CREATE_OUTCOME_STATE
            ? { state: err.pending.state }
            : undefined;
      if (observed) {
        try {
          await recordComputeVolumeProviderSeen(row.resource_id, {
            ...observed,
            at: new Date().toISOString(),
          });
        } catch (recordErr) {
          // (never final on an unrecorded report: retried with the sighting
          //  carried, the volume left as it is, so it can't become
          //  settleable)
          logger.warn("couldn't record the provider's report of a volume", {
            volume_id: row.resource_id,
            err: `${recordErr}`,
          });
          err = new ProviderSightingUnrecordedError(
            `the provider reported this volume, but that couldn't be recorded yet (retried): ${err}`,
            { ...observed, at: new Date().toISOString() },
          );
          error = `${(err as Error).message}`.slice(0, 4000);
        }
      }
    }
    // (a pending provider state is retried with backoff, but not forever:
    //  past its deadline it fails like any other error, with the reason)
    let retryAt =
      err instanceof RetryableComputeWorkError ? err.retryAt : undefined;
    let retryPayload = row.payload;
    let retrying = err instanceof RetryableComputeWorkError;
    if (err instanceof RetryableComputeWorkError && err.pending) {
      const now = Date.now();
      const attempts = Number(row.payload?.pending_attempts) || 0;
      // (a volume's pending episode is recorded on its row, so no other
      //  action, scan or requeue restarts its clock)
      const volume =
        row.resource_kind === "volume"
          ? await getComputeVolumeById(row.resource_id)
          : undefined;
      const op = err.pending.op;
      const since = pendingSince(
        volume
          ? (volume.metadata as any)?.[PROVIDER_PENDING_KEY]
          : row.payload?.[PROVIDER_PENDING_KEY],
        op,
        now,
      );
      const marker = {
        state: err.pending.state,
        since: new Date(since).toISOString(),
        last_seen: new Date(now).toISOString(),
        op,
      };
      if (volume) {
        // (its single key, on the current row; a create's never on a volume
        //  that is ready meanwhile)
        await setComputeVolumeProviderPending(volume.id, marker, {
          onlyIfNotReady: op === "create",
        });
      }
      const next = boundedPendingRetry({ since, attempts }, err.pending, now);
      if (next.give_up) {
        retrying = false;
        // (a volume the provider reported but never made ready: its reserved
        //  funds stay held until the provider's volume is resolved there)
        // (a create deferred for an unknown earlier outcome, with no earlier
        //  report from the provider kept: that isn't claimed)
        const storedState = (volume?.metadata as any)?.[PROVIDER_PENDING_KEY]
          ?.state;
        const reported =
          err.pending.state !== UNKNOWN_CREATE_OUTCOME_STATE ||
          (!!storedState && storedState !== UNKNOWN_CREATE_OUTCOME_STATE);
        const release =
          volume && op === "create" && !volume.ready_at && reported
            ? ". The provider reports a volume for it, so any funds reserved for it stay held until that volume is resolved at the provider (it becomes available and is adopted, or it is deleted there)"
            : "";
        error = `${next.message}: ${error}${release}`.slice(0, 4000);
      } else {
        retryAt = next.retryAt;
        retryPayload = {
          ...(row.payload ?? {}),
          pending_attempts: next.attempts,
          ...(volume ? {} : { [PROVIDER_PENDING_KEY]: marker }),
        };
      }
    }
    // (a sighting not yet recorded: carried in the retry's payload, in the
    //  same write that schedules it, with backoff; an operator is told if it
    //  keeps failing)
    // (a sighting of a volume made by other work, e.g. a VM's teardown
    //  inspecting its home volume: carried by work of that volume's own,
    //  always written; this work is then handled as any retryable failure)
    if (
      err instanceof ProviderSightingUnrecordedError &&
      err.volume_id &&
      !(row.resource_kind === "volume" && row.resource_id === err.volume_id)
    ) {
      await keepVolumeSighting(err.volume_id, err.seen, { recordFirst: false });
    } else if (err instanceof ProviderSightingUnrecordedError) {
      const attempts = Number(row.payload?.seen_record_attempts) || 0;
      retrying = true;
      retryAt = new Date(
        Date.now() +
          Math.min(
            PENDING_RETRY_MAX_MS,
            PENDING_RETRY_FIRST_MS * 2 ** attempts,
          ),
      );
      retryPayload = {
        ...(retryPayload ?? {}),
        [PROVIDER_SEEN_UNRECORDED_KEY]: err.seen,
        seen_record_attempts: attempts + 1,
      };
      if (attempts + 1 >= SIGHTING_RECORD_ALERT_ATTEMPTS) {
        void adminAlert({
          subject: `A provider's sighting of compute volume ${row.resource_id} can't be recorded`,
          body: `Attempt ${attempts + 1} to record a provider's sighting of volume ${row.resource_id} failed: ${error}. The work keeps retrying (the volume is never marked failed or settled meanwhile). Check the database.`,
          dedupMinutes: 60,
        });
      }
      // (this same row, queued again with the sighting in its payload, in
      //  one statement fenced by this attempt: nothing separate to fail or be
      //  dropped as a duplicate; until then, the claimed row is reclaimed with
      //  the payload it had)
      const requeued = await requeueComputeWorkWithPayload({
        id: row.id,
        worker_id: workerId,
        attempt: row.attempt,
        payload: retryPayload,
        not_before: retryAt,
        error,
      }).catch((requeueErr) => {
        logger.warn("couldn't requeue work carrying a provider sighting", {
          id: row.id,
          err: `${requeueErr}`,
        });
        return false;
      });
      if (!requeued) {
        void adminAlert({
          subject: `A provider's sighting of compute volume ${row.resource_id} may be unrecorded`,
          body: `Work ${row.id} couldn't record a provider's sighting of volume ${row.resource_id} (${error}) nor requeue itself carrying it. Don't settle this volume as never created until it is resolved; check the database.`,
          dedupMinutes: 60,
        });
        return;
      }
      markCurrentComputeWorkLeaseCompleted();
      return;
    }
    if (retrying && err instanceof RetryableComputeWorkError && retryAt) {
      const vm =
        row.resource_kind === "vm"
          ? await getComputeVmById(row.resource_id)
          : undefined;
      if (vm) {
        // (work that is not the VM's own lifecycle leaves its row alone)
        if (err.failureState != null) {
          await updateComputeVm(vm.id, {
            state: err.failureState,
            error: err.failureState === "provisioning" ? null : error,
          });
        }
        await appendComputeEvent({
          vm,
          actor_kind: "worker",
          action: row.action,
          idempotency_key: row.idempotency_key,
          old_state: vm.state,
          new_state: err.failureState ?? vm.state,
          status: "retrying",
          details: {
            error,
            retry_at: retryAt.toISOString(),
          },
        });
      }
      // (a volume's retry is recorded too: the reason and when it is next
      //  tried; its state and error are left as they are)
      const volume =
        row.resource_kind === "volume"
          ? await getComputeVolumeById(row.resource_id)
          : undefined;
      if (volume) {
        await appendComputeVolumeEvent({
          volume,
          actor_kind: "worker",
          action: row.action,
          idempotency_key: `${row.idempotency_key}:retrying`,
          old_state: volume.state,
          new_state: volume.state,
          status: "retrying",
          details: { error, retry_at: retryAt.toISOString() },
        });
      }
      // Keep the work lease active until every resource write is complete.
      // updateComputeVm is fenced by this exact work generation, so a
      // reclaimed attempt cannot overwrite its successor.
      const finished = await finishComputeWork({
        id: row.id,
        worker_id: workerId,
        attempt: row.attempt,
        state: "failed",
        error,
      });
      if (!finished) return;
      markCurrentComputeWorkLeaseCompleted();
      await enqueueComputeWork({
        resource_kind: row.resource_kind,
        resource_id: row.resource_id,
        action: row.action,
        idempotency_key: `retry:${row.resource_id}:${row.action}:${retryAt.toISOString()}`,
        payload: retryPayload,
        not_before: retryAt,
      });
      return;
    }
    const vm =
      row.resource_kind === "vm"
        ? await getComputeVmById(row.resource_id)
        : undefined;
    if (vm) {
      await updateComputeVm(vm.id, { state: "failed", error });
      await appendComputeEvent({
        vm,
        actor_kind: "worker",
        action: row.action,
        idempotency_key: row.idempotency_key,
        old_state: vm.state,
        new_state: "failed",
        status: "failure",
        details: { error },
      });
    }
    if (row.resource_kind === "volume") {
      const volume = await getComputeVolumeById(row.resource_id);
      if (volume) {
        // (never on a deleted row: a settled volume stays deleted)
        await updateComputeVolume(
          volume.id,
          { state: "failed", error },
          { fence: "not-deleted" },
        );
        await appendComputeVolumeEvent({
          volume,
          actor_kind: "worker",
          action: row.action,
          idempotency_key: row.idempotency_key,
          old_state: volume.state,
          new_state: "failed",
          status: "failure",
          details: { error },
        });
      }
    }
    // Resource failure is part of this attempt. Commit it while the lease is
    // still active, then release the queue row so no successor can race it.
    const finished = await finishComputeWork({
      id: row.id,
      worker_id: workerId,
      attempt: row.attempt,
      state: "failed",
      error,
    });
    if (!finished) return;
    markCurrentComputeWorkLeaseCompleted();
  } finally {
    clearInterval(heartbeat);
  }
}

export function startComputeVmWorker(
  opts: { interval_ms?: number; concurrency?: number } = {},
) {
  const workerId = `compute-${process.pid}-${randomUUID().slice(0, 8)}`;
  const intervalMs = opts.interval_ms ?? 2000;
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 4));
  let running = false;
  let stopped = false;
  let lastReconcile = 0;
  let lastEgressMeter = 0;
  let lastLiveEgress = 0;
  let lastProviderInventory = 0;
  let lastProviderObservation = 0;
  let providerObservationRunning = false;
  let egressMeterRunning = false;
  let liveEgressRunning = false;
  let providerInventoryRunning = false;
  let vmFundingRunning = false;
  let volumeFundingRunning = false;
  let personalFundingRunning = false;
  let terminalFundingRunning = false;
  let terminalVolumeFundingRunning = false;
  let lastFundingMaintenance = 0;
  let queueSchemaReady = false;
  const activeWork = new Set<Promise<void>>();

  const processWorkWithLease = async (row: ComputeWorkRow) =>
    await processComputeWorkWithLease(row, workerId);

  const processWork = async (row: ComputeWorkRow) =>
    await runWithComputeWorkLease(
      { id: row.id, worker_id: workerId, attempt: row.attempt },
      async () => await processWorkWithLease(row),
    );

  const launchWork = (row: ComputeWorkRow) => {
    let task!: Promise<void>;
    task = processWork(row)
      .catch((err) =>
        logger.warn("managed compute work finalization failed", {
          id: row.id,
          resource_id: row.resource_id,
          err,
        }),
      )
      .finally(() => activeWork.delete(task));
    activeWork.add(task);
  };

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      if (!queueSchemaReady) {
        await ensureComputeWorkQueueSchema();
        await ensureComputeScheduledStopSchema();
        queueSchemaReady = true;
        logger.info("managed compute work queue schema is ready");
        // once: stale hub sb-cloud run dirs; can this hub run sb-cloud?
        void cloudHomeHubStartup();
      }
      await revertLegacySystemDeletionsBeforeWork();
      await enqueueExpiredComputeVms();
      await alertExpiredStopsGivenUp();
      await enqueueScheduledComputeStops();
      await enqueueCourseFundingDeadlines();
      await enqueueCourseVolumeDeadlines();
      if (
        !providerObservationRunning &&
        Date.now() - lastProviderObservation >=
          COMPUTE_PROVIDER_OBSERVATION_INTERVAL_MS
      ) {
        lastProviderObservation = Date.now();
        providerObservationRunning = true;
        void withSessionAdvisoryLock({
          lockKey: COMPUTE_PROVIDER_OBSERVATION_LOCK_KEY,
          fn: refreshComputeProviderObservations,
        })
          .catch((err) =>
            logger.warn("managed compute provider observation pass failed", {
              err,
            }),
          )
          .finally(() => {
            providerObservationRunning = false;
          });
      }
      if (Date.now() - lastReconcile >= 15_000) {
        lastReconcile = Date.now();
        const config = await getComputeVmConfig();
        if (
          !liveEgressRunning &&
          Date.now() - lastLiveEgress >= COMPUTE_LIVE_EGRESS_INTERVAL_MS
        ) {
          lastLiveEgress = Date.now();
          liveEgressRunning = true;
          void withSessionAdvisoryLock({
            lockKey: COMPUTE_LIVE_EGRESS_LOCK_KEY,
            fn: enforceCourseVmLiveEgress,
          })
            .catch((err) =>
              logger.warn("managed compute live egress pass failed", { err }),
            )
            .finally(() => {
              liveEgressRunning = false;
            });
        }
        if (!egressMeterRunning && Date.now() - lastEgressMeter >= 5 * 60_000) {
          lastEgressMeter = Date.now();
          egressMeterRunning = true;
          void withSessionAdvisoryLock({
            lockKey: COMPUTE_EGRESS_METER_LOCK_KEY,
            fn: meterComputeVmPublicEgress,
          })
            .catch((err) =>
              logger.warn("managed compute egress metering pass failed", {
                err,
              }),
            )
            .finally(() => {
              egressMeterRunning = false;
            });
        }
        if (
          !providerInventoryRunning &&
          Date.now() - lastProviderInventory >= 15 * 60_000
        ) {
          lastProviderInventory = Date.now();
          providerInventoryRunning = true;
          void reconcileComputeProviderInventory()
            .catch((err) =>
              logger.warn("managed compute inventory pass failed", { err }),
            )
            .finally(() => {
              providerInventoryRunning = false;
            });
        }
        if (config.emergency_stop) {
          await enqueueComputeEmergencyStops();
        }
        await enqueueComputeReconciliation();
        await enqueueComputeVolumeReconciliation();
      }
      const available = concurrency - activeWork.size;
      if (available > 0) {
        const rows = await claimComputeWork({
          worker_id: workerId,
          limit: available,
        });
        for (const row of rows) launchWork(row);
      }
    } catch (err) {
      logger.warn("compute worker tick failed", { err });
    } finally {
      running = false;
    }
  };
  // Independent of the work loop: cleanup must never delay claiming work.
  void sweepStaleComputeVmSshIdentities();
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  // Keep each maintenance pass single-flight without consuming work slots or
  // abandoning timed-out promises that may still hold account/provider locks.
  const maintenanceTimer = setInterval(() => {
    if (
      stopped ||
      !queueSchemaReady ||
      Date.now() - lastFundingMaintenance < 15_000
    )
      return;
    lastFundingMaintenance = Date.now();
    if (!terminalVolumeFundingRunning) {
      terminalVolumeFundingRunning = true;
      void recoverTerminalCourseVolumeFunding()
        .catch((err) =>
          logger.warn("terminal volume funding recovery failed", { err }),
        )
        .finally(() => {
          terminalVolumeFundingRunning = false;
        });
    }
    if (!vmFundingRunning) {
      vmFundingRunning = true;
      void enforceComputeVmFunding()
        .catch((err) => logger.warn("VM funding maintenance failed", { err }))
        .finally(() => {
          vmFundingRunning = false;
        });
    }
    if (!volumeFundingRunning) {
      volumeFundingRunning = true;
      void enforceComputeVolumeFunding()
        .catch((err) =>
          logger.warn("volume funding maintenance failed", { err }),
        )
        .finally(() => {
          volumeFundingRunning = false;
        });
    }
    if (!personalFundingRunning) {
      personalFundingRunning = true;
      void processVmPersonalFundingHandoffs()
        .catch((err) =>
          logger.warn("personal VM funding handoff remains pending", { err }),
        )
        .finally(() => {
          personalFundingRunning = false;
        });
    }
    if (!terminalFundingRunning) {
      terminalFundingRunning = true;
      void recoverTerminalCourseVmFunding()
        .catch((err) =>
          logger.warn("terminal VM funding recovery failed", { err }),
        )
        .finally(() => {
          terminalFundingRunning = false;
        });
    }
  }, intervalMs);
  let fundingSweepRunning = false;
  const fundingTimer = setInterval(() => {
    if (stopped || !queueSchemaReady || fundingSweepRunning) return;
    fundingSweepRunning = true;
    void enqueueCourseFundingDeadlines()
      .catch((err) =>
        logger.warn("sponsored VM deadline sweep failed", { err }),
      )
      .finally(() => {
        fundingSweepRunning = false;
      });
  }, intervalMs);
  let stopSweepRunning = false;
  let closureSweepRunning = false;
  let noticeSweepRunning = false;
  const noticeTimer = setInterval(() => {
    if (stopped || !queueSchemaReady || noticeSweepRunning) return;
    noticeSweepRunning = true;
    void deliverComputeResourceNotices()
      .catch((err) =>
        logger.warn("compute lifecycle notices deferred", { err }),
      )
      .finally(() => {
        noticeSweepRunning = false;
      });
  }, intervalMs);
  const closureTimer = setInterval(() => {
    if (stopped || !queueSchemaReady || closureSweepRunning) return;
    closureSweepRunning = true;
    void finalizeSettledCourseFundingPools()
      .catch((err) =>
        logger.warn("course funding closure sweep failed", { err }),
      )
      .finally(() => {
        closureSweepRunning = false;
      });
  }, intervalMs);
  let cloudHomeSweepRunning = false;
  const cloudHomeTimer = setInterval(() => {
    if (stopped || !queueSchemaReady || cloudHomeSweepRunning) return;
    cloudHomeSweepRunning = true;
    void (async () => {
      const bucket = Math.floor(Date.now() / 60_000);
      for (const id of await cloudHomeVmsDueForSave()) {
        // at most one queued save per VM (enqueue skips a duplicate)
        await enqueueComputeWork({
          resource_id: id,
          action: "cloud_home_save",
          idempotency_key: `cloud-home-save:${id}:${bucket}`,
          payload: { trigger: "timer" },
        });
      }
      // running VMs whose saves keep failing (or never run): say so loudly
      await flagOverdueCloudHomeSaves();
    })()
      .catch((err) => logger.warn("cloud /home save sweep failed", { err }))
      .finally(() => {
        cloudHomeSweepRunning = false;
      });
  }, intervalMs);
  // Deleted cloud /home volumes: remove their stored objects (the rows are
  // the durable queue; locked objects are retried daily), then the rows;
  // and expired kept volumes are deleted.
  let cloudVolumeCleanupRunning = false;
  let lastCloudVolumeCleanup = 0;
  const cloudVolumeCleanupTimer = setInterval(() => {
    if (
      stopped ||
      !queueSchemaReady ||
      cloudVolumeCleanupRunning ||
      Date.now() - lastCloudVolumeCleanup < 60_000
    )
      return;
    lastCloudVolumeCleanup = Date.now();
    cloudVolumeCleanupRunning = true;
    // kept volumes: a legacy expiry is cleared (they never expire; see
    // docs: Deletion); nothing is deleted
    // saving held for a repair of the saved copy: admins are alerted; and
    // the summaries of refused repair calls whose window ended are written
    void sweepCloudVolumeRepairAlerts()
      .catch((err) =>
        logger.warn("cloud /home repair alert sweep failed", { err }),
      )
      .then(() => flushRepairRefusalSummaries())
      .catch((err) =>
        logger.warn("cloud /home repair refusal summary sweep failed", { err }),
      )
      .then(() => maintainKeptCloudVolumes())
      .catch((err) =>
        logger.warn("kept cloud /home volume sweep failed", { err }),
      )
      // a deleted account's VMs and volumes on this bay are deleted
      .then(() => sweepDeletedAccountCompute())
      .catch((err) =>
        logger.warn("deleted-account compute sweep failed", { err }),
      )
      .then(() => cleanupDeletedCloudVolumes())
      .catch((err) =>
        logger.warn("cloud /home volume cleanup sweep failed", { err }),
      )
      .finally(() => {
        cloudVolumeCleanupRunning = false;
      });
  }, intervalMs);
  // The hub's daily retention of cloud /home volumes (sb-cloud forget
  // --prune, run on the hub), behind managed_vm_home_retention_enabled.
  let cloudVolumeRetentionRunning = false;
  let lastCloudVolumeRetention = 0;
  const cloudVolumeRetentionTimer = setInterval(() => {
    if (
      stopped ||
      !queueSchemaReady ||
      cloudVolumeRetentionRunning ||
      Date.now() - lastCloudVolumeRetention < 10 * 60_000
    )
      return;
    lastCloudVolumeRetention = Date.now();
    cloudVolumeRetentionRunning = true;
    void runCloudVolumeRetention()
      .catch((err) =>
        logger.warn("cloud /home retention sweep failed", { err }),
      )
      .finally(() => {
        cloudVolumeRetentionRunning = false;
      });
  }, intervalMs);
  // Cloud /home's per-region buckets: created, configured and verified
  // hourly (and soon after start); a region's new volumes wait for its
  // bucket to be verified.
  let vmHomeBucketCheckRunning = false;
  let lastVmHomeBucketCheck = 0;
  const vmHomeBucketTimer = setInterval(() => {
    if (
      stopped ||
      !queueSchemaReady ||
      vmHomeBucketCheckRunning ||
      Date.now() - lastVmHomeBucketCheck < VMHOME_BUCKET_CHECK_INTERVAL_MS
    )
      return;
    lastVmHomeBucketCheck = Date.now();
    vmHomeBucketCheckRunning = true;
    void refreshVmHomeBuckets()
      .catch((err) => logger.warn("cloud /home bucket check failed", { err }))
      .finally(() => {
        vmHomeBucketCheckRunning = false;
      });
  }, intervalMs);
  const stopTimer = setInterval(() => {
    if (stopped || !queueSchemaReady || stopSweepRunning) return;
    stopSweepRunning = true;
    void enqueueScheduledComputeStops()
      .catch((err) =>
        logger.warn("scheduled compute stop sweep failed", { err }),
      )
      .finally(() => {
        stopSweepRunning = false;
      });
  }, intervalMs);
  logger.info("compute VM worker started", {
    worker_id: workerId,
    intervalMs,
    concurrency,
  });
  return () => {
    stopped = true;
    clearInterval(timer);
    clearInterval(maintenanceTimer);
    clearInterval(noticeTimer);
    clearInterval(fundingTimer);
    clearInterval(closureTimer);
    clearInterval(stopTimer);
    clearInterval(cloudHomeTimer);
    clearInterval(cloudVolumeCleanupTimer);
    clearInterval(cloudVolumeRetentionTimer);
    clearInterval(vmHomeBucketTimer);
  };
}

/** (tests: the volume work steps, called with a given — possibly stale —
 *  snapshot, as a worker that read the row earlier would) */
export const volumeWorkForTests = {
  deleteVolume,
  resizeVolume,
  failVolumeForProviderTurnedOff,
};
