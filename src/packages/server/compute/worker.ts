/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  findManagedComputeProviderCapabilities,
  getManagedComputeProviderCapabilities,
} from "@cocalc/util/compute-vm-providers";
import { nebiusSpotPriceStopMessage } from "@cocalc/util/nebius-spot-pricing";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import getLogger from "@cocalc/backend/logger";
import getPool, { withSessionAdvisoryLock } from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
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
  listDeletedVmsWithProjectSshConfig,
  enqueueComputeEmergencyStops,
  enqueueComputeWork,
  enqueueExpiredComputeVms,
  finishComputeWork,
  heartbeatComputeWork,
  renewCurrentComputeWorkLease,
  getComputeVmById,
  insertComputeInstance,
  listComputeVmsForBillingEnforcement,
  listComputeVmsWithQueuedAlerts,
  listComputeVmsWithUnconfirmedStop,
  listComputeVmsWithUnfinishedGiveUp,
  listComputeVmsForEgressMetering,
  listComputeVmsForInventory,
  nextDeletedComputeVmWithUnclosedBilling,
  updateComputeInstance,
  updateComputeVmProviderObservation,
  updateComputeVmIf,
  updateComputeVmEgressMetadata,
  updateComputeVm,
  updateComputeVmWith,
  withLockedComputeVm,
} from "./db";
import {
  ComputeWorkLeaseLostError,
  markCurrentComputeWorkLeaseCompleted,
  markCurrentComputeWorkLeaseLost,
  currentComputeWorkLease,
  extraWorkSlots,
  requireCurrentComputeWorkLease,
  runWithComputeWorkLease,
  withoutComputeWorkLease,
} from "./work-lease";
import { getComputeVmConfig } from "./config";
import { payerChanged } from "./cloud-home/charge";
import {
  deleteCloudHomeServer,
  SERVER_SCOPE,
} from "./cloud-home/delete-server";
import {
  clearForNewServer,
  cloudHomeEnabled,
  finalSave,
  holdOfServer,
  keepServer,
  prepareHome,
  recordLostServerOf,
  restoreHome,
  runCloudHomeSaves,
  serverHoldsHome,
  serverWasMade,
} from "./cloud-home/lifecycle";
import { HELD_SERVER_MESSAGE } from "./cloud-home/run";
import { deleteCloudHomeOfUnfundedVm } from "./cloud-home/deletion-request";
import {
  unfundedVmDays,
  unfundedVolumeDays,
  unpaidStorage,
} from "./cloud-home/unpaid";
import { cloudHomeMaintenance } from "./cloud-home/maintenance";
import { tellCloudHomeOwners } from "./cloud-home/notices";
import { processVmPersonalFundingHandoffs } from "./funding/vm-personal";
import { releaseAbandonedCourseRestarts } from "./funding/vm-restart";
import { recoverTerminalCourseVmFunding } from "./funding/vm-worker-recovery";
import {
  computeResourceIsOwned,
  computeVmDnsLabelIsOwned,
} from "./resource-names";
import { finalizeSettledCourseFundingPools } from "./funding/pool-lifecycle-worker";
import {
  deliverComputeResourceNotices,
  NO_FUNDING_WORK,
} from "./funding/resource-notices";
import {
  beginVolumeDelete,
  checkUnpaidDelete,
  DELETING_UNFUNDED,
  deletionSwitch,
  mayBeUnpaidDelete,
  noteUnpaidDelete,
  seedAgrees,
} from "./funding/unpaid-delete";
import {
  advanceUnfundedDeletion,
  UNTOLD_ALERT_MS,
  unfundedDeletionIsDue,
} from "./funding/unfunded-deletion";
import {
  endPersonalVmFunding,
  endPersonalVolumeFunding,
  ownersAgreement,
} from "./funding/personal-stopped";
import {
  hasCourseVmFunding,
  hasPersonalVmFunding,
  keptWhenStopped,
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
  deleteProviderComputeVm,
  providerRefusedDelete,
  detachNebiusComputeVmForIntentionalStop,
  ensureProviderComputeVolume,
  ensureProviderComputePublicAddress,
  ensureProviderComputePublicAddressAttached,
  ensureProviderComputeSshAccess,
  findProviderComputeInstanceIdByName,
  providerComputeInstanceExists,
  inspectProviderComputeVm,
  inspectProviderComputeVolume,
  getProviderComputePublicEgressBytes,
  listProviderComputeInventory,
  nebiusComputeInstanceReplacementReason,
  nebiusComputeSpotPriceStopCap,
  probeProviderComputeSpot,
  providerComputeInstanceName,
  providerInstanceIdIsProvisional,
  releaseProviderComputePublicAddress,
  replaceProviderComputeInstance,
  resizeProviderComputeVolume,
  setProviderComputeMachineType,
  setProviderComputePricing,
  startProviderComputeVm,
  stopProviderComputeVm,
  stopOrphanProviderComputeInstance,
} from "./provider";
import {
  deletableUnstopped,
  deleteWaitsForStop,
  isComputeVmV2,
  isComputeVolumeV2,
  owedStop,
  PENDING_STOP_SETTLEMENT,
  PROVIDER_DELETED,
  beginDelete,
  deleteTriedByEarlierVersion,
  markDeleteUnsent,
  UNCONFIRMED_DELETE,
  UNCONFIRMED_STOP,
  unconfirmedDelete,
  unconfirmedStop,
  vmDeletedAt,
} from "./contract";
import { getComputeProviderAdapter } from "./providers";
import { isComputeCapacityError } from "./providers/types";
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
  courseVolumeCheckFailed,
  endCourseVolumeService,
  enqueueCourseVolumeDeadlines,
  requireCourseVolumeService,
} from "./funding/volume-funding";
import { sweepCourseRetentions } from "./funding/course-retention";
import { alertRetainedCourseStorage } from "./funding/retained-course-storage";
import {
  BOOT_STORAGE_GENERATION,
  instanceExisted,
  vmHasBootStorage,
} from "./boot-storage";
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
  scheduledStopLockKey,
  START_AWAITING_READY,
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
import { noFundingReasons } from "@cocalc/server/project-host/funding-policy";
import { evaluateDedicatedHostBillingEnforcement } from "@cocalc/server/project-host/spend-enforcement";
import {
  appendComputeVolumeEvent,
  detachComputeVolumeFromVm,
  enqueueComputeVolumeReconciliation,
  getComputeVolumeById,
  listComputeVolumesForInventory,
  recordComputeVolumeFundingSwitch,
  markComputeVolumeTermsApplied,
  nextDeletedComputeVolumeWithUnclosedBilling,
  nextVolumeTermsTime,
  pauseComputeVolumeGrowth,
  dropComputeVolumeFundingSwitch,
  startComputeVolumeFundingSwitch,
  confirmComputeVolumeSize,
  healComputeVolumeEqualModePending,
  updateComputeVolume,
  changeComputeVolumeEnforcement,
  withLockedComputeVolume,
} from "./volume-db";
import type { ComputeVolumeUpdates } from "./volume-db";
import {
  computeVolumeBillingOwed,
  computeVolumeNeverCharged,
  computeVolumeGrowthCancelled,
  computeVolumeGrowthPaused,
  computeVolumeTermsUnapplied,
  computeVolumeSwitchTime,
  computeVolumeTermsUnbilled,
  pendingComputeVolumeGrowth,
  VOLUME_BILLING_UNBILLED,
  volumeBillingTermsStart,
  volumeBillingTermsVersion,
  volumeFundingSwitchPending,
} from "./volume-billing-terms";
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
const COMPUTE_DELETED_BILLING_LOCK_KEY = "managed-compute-deleted-billing";
const COMPUTE_LIVE_EGRESS_LOCK_KEY = "managed-compute-live-egress";
const COMPUTE_DELETED_VOLUME_BILLING_LOCK_KEY =
  "managed-compute-deleted-volume-billing";
const COMPUTE_CLOUD_HOME_NOTICES_LOCK_KEY =
  "managed-compute-cloud-home-notices";
const COMPUTE_CLOUD_HOME_SAVES_LOCK_KEY = "managed-compute-cloud-home-saves";
const COMPUTE_RETAINED_COURSE_ALERT_LOCK_KEY =
  "managed-compute-retained-course-alert";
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
  client?: PoolClient;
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
  await (opts.client ?? pool()).query(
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
  // (since a funding switch that was interrupted)
  return switchedWhile(vm) ?? fallback;
}

async function recordSiteFundedVmInterval(
  vm: ComputeVmRow,
  fallback: "running" | "stopped",
  until = new Date(),
): Promise<Date> {
  const intervalStart = vm.billing_updated_at ?? until;
  const endedAt = until > intervalStart ? until : intervalStart;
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

// Records that the provider has boot storage for `vm`'s generation, on the
// locked row while that generation is still current (nothing is written for
// a superseded generation). Best effort: a failed write (e.g. a lock
// conflict) is logged, never a failure of the work or a provision failure.
// The next inspection that finds the instance records it; until then the
// VM's stopped billing only closes (a small under-charge, nothing open). A
// lost work lease still propagates, as everywhere.
async function recordBootStorage(vm: ComputeVmRow): Promise<void> {
  if (vm.metadata?.[BOOT_STORAGE_GENERATION] === vm.instance_generation) return;
  try {
    const { vm: row } = await updateComputeVmIf(
      vm.id,
      (row) =>
        row.instance_generation === vm.instance_generation &&
        row.metadata?.[BOOT_STORAGE_GENERATION] !== vm.instance_generation,
      (row) => ({
        metadata: {
          ...(row.metadata ?? {}),
          [BOOT_STORAGE_GENERATION]: vm.instance_generation,
        },
      }),
    );
    if (row?.instance_generation === vm.instance_generation) {
      vm.metadata = row.metadata;
    }
  } catch (err) {
    rethrowLeaseLoss(err);
    logger.warn("could not record a managed compute VM's boot storage", {
      vm: vm.id.slice(0, 8),
      generation: vm.instance_generation,
      err: `${err}`.slice(0, 300),
    });
  }
}

// A lost work lease is never handled like another error (logged, or
// followed by more work): it propagates to the worker, which abandons the
// work.
function rethrowLeaseLoss(err: unknown): void {
  if (err instanceof ComputeWorkLeaseLostError) throw err;
}

// an inspection result that means the instance exists
const instanceExists = (status: string | undefined) =>
  status !== undefined && status !== "missing";

// A VM ready and meant to run whose billing is not running: never started
// (pending or unset, or a funding switch that closed the old lane and was
// interrupted), or still stopped from before a restart; sponsored
// (course) VMs are metered on their own.
const INTERRUPTED_BILLING_STATES = ["transitioning", "closed"];
const NOT_RUNNING_BILLING_STATES = new Set([
  "pending",
  ...INTERRUPTED_BILLING_STATES,
  "stopped",
  "site-funded-stopped",
]);
export function runningBillingNotStarted(
  vm: Pick<ComputeVmRow, "billing_state" | "metadata">,
): boolean {
  return (
    !hasCourseVmFunding(vm) &&
    (vm.billing_state == null ||
      NOT_RUNNING_BILLING_STATES.has(vm.billing_state))
  );
}

// A VM about to be marked stopped whose billing still runs (or never
// started): stopped billing first, as a stop does (#1830's rule: only kept
// boot storage is billed while stopped; sponsored VMs are metered on their
// own). A failure propagates, so the VM is not marked stopped.
const UNSETTLED_STOPPED_BILLING_STATES = new Set([
  "pending",
  ...INTERRUPTED_BILLING_STATES,
  "running",
  "site-funded-running",
]);
const stoppedBillingUnsettled = (vm: ComputeVmRow) =>
  vm.billing_state == null ||
  UNSETTLED_STOPPED_BILLING_STATES.has(vm.billing_state);

async function settleStoppedBilling(vm: ComputeVmRow, at: Date) {
  if (hasCourseVmFunding(vm) || !stoppedBillingUnsettled(vm)) return;
  if (INTERRUPTED_BILLING_STATES.includes(vm.billing_state)) {
    // no run to end, only the stopped charge to open
    return await reconcileVmBilling(vm, "stopped");
  }
  // Nothing says when it stopped: owed from `at`, when it was found stopped,
  // however long it then takes to settle.
  const { vm: row } = await updateComputeVmIf(
    vm.id,
    (row) => !owedStop(row),
    (row) => ({
      metadata: withOwedStop(
        vm.billing_state === "running"
          ? { ...row, metadata: withBilledRunningAlert(row, at) }
          : row,
        at,
      ),
    }),
  );
  await settleStop(row ?? vm);
}

// Marked stopped with nothing owed: by a worker from before stops were
// recorded as owed. What was charged since the stop is for an admin to
// correct, never guessed here.
function withBilledRunningAlert(vm: ComputeVmRow, at: Date) {
  const stoppedAt = vm.stopped_at?.toISOString() ?? "an unknown time";
  return withQueuedAlert(
    vm,
    computeAlert(
      vm,
      "stopped_billed_running",
      {
        subject: `Managed compute VM was billed as running while stopped: ${vm.id}`,
        body: `VM ${vm.id} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider} ${vm.region}) is stopped since ${stoppedAt}, but was still billed as running. Its running charge ends at ${at.toISOString()}. The part between these times is not corrected automatically: check it and refund it. See docs/managed-compute-operations.md.`,
      },
      `stopped ${stoppedAt}`,
    ),
  );
}

function withOwedStop(row: ComputeVmRow, at: Date): ComputeVmRow["metadata"] {
  if (owedStop(row)) return row.metadata;
  return {
    ...(row.metadata ?? {}),
    [PENDING_STOP_SETTLEMENT]: {
      at: at.toISOString(),
      instance_generation: row.instance_generation,
    },
  };
}

function withoutOwedStop(vm: Pick<ComputeVmRow, "metadata">) {
  const { [PENDING_STOP_SETTLEMENT]: _settled, ...rest } = vm.metadata ?? {};
  return rest;
}

/** Records that the VM's run ended at `at`, unless a stop is owed already.
 * Returns the time of the stop that is owed. */
async function recordStop(
  vm: ComputeVmRow,
  at: Date,
): Promise<{ vm: ComputeVmRow; stoppedAt: Date }> {
  const { vm: row } = await updateComputeVmIf(
    vm.id,
    (row) => !owedStop(row),
    (row) => ({ metadata: withOwedStop(row, at) }),
  );
  const owed = row && owedStop(row);
  return { vm: row ?? vm, stoppedAt: owed ? new Date(owed.at) : at };
}

const withSwitchedWhileStopped = (row: ComputeVmRow): ComputeVmRow => ({
  ...row,
  metadata: {
    ...row.metadata,
    billing: { ...row.metadata?.billing, switched_while: "stopped" },
  },
});

/** Settles the stop that is owed, if any: before any other change of the VM's
 * billing, and before a new run. Every step can be repeated, also by several
 * workers at once (the ledger refuses the ones that come too late); a failure
 * propagates and leaves it owed. */
async function settleStop(vm: ComputeVmRow): Promise<ComputeVmRow> {
  const owed = owedStop(vm);
  if (!owed) return vm;
  const at = new Date(owed.at);
  await updateComputeInstance(
    { ...vm, instance_generation: owed.instance_generation },
    { stopped: at },
  );
  // (sponsored VMs are metered from the instance record)
  const billed = hasCourseVmFunding(vm) ? {} : await billVm(vm, "stopped", at);
  const { vm: settled } = await updateComputeVmIf(
    vm.id,
    (row) => owedStop(row)?.at === owed.at,
    (row) => ({
      // Refused: a running charge was opened after this stop. Recorded as
      // such: if the VM is not running again, the next pass ends it, with an
      // alert. (Or a funding switch was interrupted, and still is: the VM is
      // stopped for its next try.)
      ...(billed ??
        (INTERRUPTED_BILLING_STATES.includes(row.billing_state)
          ? {}
          : { billing_state: "running" })),
      metadata: withoutOwedStop(
        switchedWhile(row) ? withSwitchedWhileStopped(row) : row,
      ),
      ...(row.desired_state === "running"
        ? {}
        : { stopped_at: row.stopped_at ?? at }),
    }),
  );
  return settled ?? vm;
}

// When the VM's current run began, as far as is recorded here: a stop from
// before that is of an earlier run.
function runStartedAt(vm: ComputeVmRow): number {
  const billed =
    vm.billing_state === "running" || vm.billing_state === "transitioning";
  return Math.max(
    vm.ready_at?.valueOf() ?? 0,
    billed ? (vm.billing_updated_at?.valueOf() ?? 0) : 0,
  );
}

const RUNNING_PROVIDER_STATUSES = new Set(["running", "starting", "stopping"]);

/** Whether the provider's answer says that the VM's run ended: its instance is
 * stopped, or gone. Not if it is still stopping, or shut off without having
 * completed the stop (it can still cost the full price). Any other answer (an
 * error; "missing" for an instance that never was, or whose id is not known
 * yet) says nothing. */
function confirmsStop(
  vm: ComputeVmRow,
  observed: Awaited<ReturnType<typeof inspectProviderComputeVm>>,
): boolean {
  return observed.status === "missing"
    ? instanceExisted(vm) && !providerInstanceIdIsProvisional(vm)
    : observed.status === "stopped" &&
        !providerStopIncomplete(observed.instance);
}

/** For an observation of the VM: when its run ended, if it has. The
 * provider's own time if it reports one, else that of the first observation
 * that confirmed the stop. */
function stoppedAtFrom(
  vm: ComputeVmRow,
  observed: Awaited<ReturnType<typeof inspectProviderComputeVm>>,
  observedAt: string,
): string | null {
  if (
    RUNNING_PROVIDER_STATUSES.has(observed.status) ||
    providerStopIncomplete(observed.instance)
  )
    return null;
  const earlier = observedStopAt(vm)?.toISOString() ?? null;
  if (!confirmsStop(vm, observed)) return earlier;
  const reported = Date.parse(observed.instance?.metadata?.last_stop_at);
  if (reported > runStartedAt(vm) && reported <= Date.parse(observedAt)) {
    return new Date(reported).toISOString();
  }
  return earlier ?? observedAt;
}

/** When the VM's run ended, if it was observed to have. */
function observedStopAt(vm: ComputeVmRow): Date | undefined {
  const observation = vm.metadata?.provider_observation;
  if (observation?.instance_generation !== vm.instance_generation) return;
  const at = Date.parse(observation.stopped_at);
  return at > runStartedAt(vm) ? new Date(at) : undefined;
}

/** In the middle of a funding switch (billing_state is then that of the
 * switch): what was billed, as the switch says in its first write. */
const switchedWhile = (vm: ComputeVmRow): "running" | "stopped" | undefined =>
  INTERRUPTED_BILLING_STATES.includes(vm.billing_state)
    ? vm.metadata?.billing?.switched_while
    : undefined;

/** Billed as running, or as stopped: also in the middle of a funding switch. */
const billedAs = (vm: ComputeVmRow, state: "running" | "stopped") =>
  `${switchedWhile(vm) ?? vm.billing_state ?? ""}`.endsWith(state);

/** A VM that doesn't run yet since it was stopped, although it may be meant to
 * (a Spot VM may have to wait for capacity). Its running charge begins with the
 * run itself. */
const notRunningYet = (vm: ComputeVmRow) =>
  vm.state !== "ready" && billedAs(vm, "stopped");

// A VM found stopped whose run ended without its stop being recorded: the
// worker was lost, or failed, between the provider's stop and that write.
function stopUnrecorded(vm: ComputeVmRow): boolean {
  return (
    vm.state !== "stopped" &&
    !((vm.stopped_at?.valueOf() ?? 0) > runStartedAt(vm)) &&
    (hasCourseVmFunding(vm) || stoppedBillingUnsettled(vm))
  );
}

/** The provider stopped a VM that is meant to run (a Spot preemption), or the
 * owner started it again before its unrecorded stop was found. That run ended
 * then, however long it takes until the VM runs again: only its disk is charged
 * meanwhile. */
const runEndedUnasked = (vm: ComputeVmRow) =>
  !!observedStopAt(vm) &&
  billedAs(vm, "running") &&
  !hasCourseVmFunding(vm) &&
  stopUnrecorded(vm);

export const STOP_UNCONFIRMED_ALERT_MS = 60 * 60_000;

// An unconfirmed stop is open for as long as it is noted on the VM, whatever its
// billing, state or number of tries. It is noted when the VM was asked to stop
// and nothing confirms it: by reconcile, for an answer that isn't a stop, and by
// the pass below, for a VM whose work fails or hangs. Only an answer that the
// instance is stopped or gone (in reconcile), or a new start, ends it: not a stop
// that returned. (A stop after provision failures has its own alert:
// alertGiveUpStillPending.)
const canHaveUnconfirmedStop = (vm: ComputeVmRow) =>
  deleteWaitsForStop(vm) ||
  deleteWaitsForSave(vm) ||
  (vm.desired_state === "stopped" &&
    !vm.deleted_at &&
    vm.metadata?.provision_failures?.stop_requested !== true);

/** A delete, whoever asked for it, that hasn't got past the last save of /home. */
const deleteWaitsForSave = (vm: ComputeVmRow) =>
  vm.desired_state === "deleted" &&
  !vm.deleted_at &&
  unconfirmedStop(vm)?.home === true;

const withStopNoted = (vm: ComputeVmRow): ComputeVmRow["metadata"] => ({
  ...(vm.metadata ?? {}),
  [UNCONFIRMED_STOP]: { since: new Date() },
});

/** For the locked row: whether the VM is still asked for what it was when `vm`
 * was read: the same stop (it was not started, nor stopped again), or a delete. */
const sameRequest = (vm: ComputeVmRow, row: ComputeVmRow) =>
  row.desired_state === vm.desired_state &&
  (row.desired_state === "deleted" ||
    ((row.stop_generation ?? 0) === (vm.stop_generation ?? 0) &&
      row.instance_generation === vm.instance_generation));

/** The VM with its unconfirmed stop noted. Nothing, and no note, if something
 * else was asked for meanwhile: that has its own work. */
async function noteUnconfirmedStop(
  vm: ComputeVmRow,
): Promise<ComputeVmRow | undefined> {
  const { vm: row } = await updateComputeVmIf(
    vm.id,
    (row) => sameRequest(vm, row) && !unconfirmedStop(row),
    (row) => ({ metadata: withStopNoted(row) }),
  );
  return row && sameRequest(vm, row) ? row : undefined;
}

/** Before anything is done for the last save of a cloud /home, for a stop or a delete:
 * whatever ends that early, admins are told if it doesn't go on for an hour. Then
 * nothing else would: a server that was shut down looks like one that has stopped, and
 * a delete isn't noted before it is sent. A time that runs already is kept. (A stop
 * after provision failures has its own alert, but not a delete that comes during it.) */
async function noteWaitForSave(vm: ComputeVmRow) {
  if (
    vm.desired_state === "stopped" &&
    vm.metadata?.provision_failures?.stop_requested === true
  ) {
    return;
  }
  await updateComputeVmIf(
    vm.id,
    (row) => sameRequest(vm, row) && !unconfirmedStop(row)?.home,
    (row) => ({
      metadata: {
        ...row.metadata,
        [UNCONFIRMED_STOP]: {
          since: new Date(),
          ...unconfirmedStop(row),
          home: true,
        },
      },
    }),
  );
}

/** That save goes on, or it is known why it waits (then cloud-home/notices.ts tells
 * whoever has to know). So the hour begins again. */
async function saveGoesOn(vm: ComputeVmRow) {
  await updateComputeVmIf(
    vm.id,
    (row) =>
      sameRequest(vm, row) &&
      unconfirmedStop(row)?.home === true &&
      Date.now() - Date.parse(unconfirmedStop(row)!.since) >= SAVE_GOES_ON_MS,
    (row) => ({
      metadata: {
        ...row.metadata,
        [UNCONFIRMED_STOP]: { since: new Date(), home: true },
      },
    }),
  );
}

/** It can't begin, because the hub can't read the bucket. The hour goes on, so that admins
 * are told. (Later they have it in a daily list: alertUndecidedStops.) */
async function noteBucketUnread(vm: ComputeVmRow) {
  await updateComputeVmIf(
    vm.id,
    (row) =>
      sameRequest(vm, row) &&
      unconfirmedStop(row)?.home === true &&
      !unconfirmedStop(row)!.bucket,
    (row) => ({
      metadata: {
        ...row.metadata,
        [UNCONFIRMED_STOP]: { ...unconfirmedStop(row)!, bucket: true },
      },
    }),
  );
}

/** Nothing waits for that save any more: what follows is the provider's stop or delete,
 * which can hang as any other. The time goes on. But if admins were told that the save
 * can't be tried, it begins again, so that they are told of this, too. */
async function saveIsOver(vm: ComputeVmRow) {
  await updateComputeVmIf(
    vm.id,
    // (late work doesn't change the note of a newer server)
    (row) =>
      row.instance_generation === vm.instance_generation &&
      unconfirmedStop(row)?.home === true,
    (row) => {
      const { since, overdue } = unconfirmedStop(row)!;
      return {
        metadata: {
          ...row.metadata,
          [UNCONFIRMED_STOP]: { since: overdue ? new Date() : since },
        },
      };
    },
  );
}
const SAVE_GOES_ON_MS = 10 * 60_000;
/** Longer than any last save. One that takes this long hangs. */
const LAST_SAVE_MAX_MS = 4 * 60 * 60_000;

/** The provider answered that the VM is stopped or gone, or its delete goes on. */
async function withoutStopNote(vm: ComputeVmRow): Promise<ComputeVmRow> {
  if (!unconfirmedStop(vm)) return vm;
  const { vm: row } = await updateComputeVmIf(
    vm.id,
    (row) => !!unconfirmedStop(row),
    ({ metadata }) => {
      const { [UNCONFIRMED_STOP]: _confirmed, ...rest } = metadata!;
      return { metadata: rest };
    },
  );
  return row ?? vm;
}

/** For a VM meant to run: nothing is left of a stop before. The request to start
 * it clears that already, but not one through an API of an earlier version. */
async function withoutEarlierStop(vm: ComputeVmRow): Promise<ComputeVmRow> {
  if (!unconfirmedStop(vm) && !incompleteStopAttempts(vm)) return vm;
  const { vm: row, applied } = await updateComputeVmIf(
    vm.id,
    (row) => row.desired_state === "running",
    ({ metadata }) => {
      const { [UNCONFIRMED_STOP]: _note, ...rest } = metadata ?? {};
      const { incomplete_stop_attempts: _tries, ...observation } =
        rest.provider_observation ?? {};
      return { metadata: { ...rest, provider_observation: observation } };
    },
  );
  return applied ? row! : vm;
}

const unconfirmedForAnHour = (vm: ComputeVmRow) =>
  Date.now() - Date.parse(unconfirmedStop(vm)?.since ?? "") >=
  STOP_UNCONFIRMED_ALERT_MS;

const waitsForSaveText = (
  vm: ComputeVmRow,
  { since, bucket }: { since: string; bucket?: true },
) => {
  const seen = vm.metadata?.provider_observation ?? {};
  return `VM ${vm.id} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider} ${vm.region}) ${vm.desired_state === "deleted" ? "is to be deleted" : "was asked to stop"}. Before that, its cloud /home has to be saved for the last time, and that hasn't gone on since at least ${since}: ${bucket ? "when it was last looked at, its server said that it has /home, but CoCalc couldn't read the bucket to find out which save that came from" : "CoCalc couldn't look at its server, start it, or find out who pays for it"}. The server may still run, and its disk exists. Both cost money, and what isn't saved is only there. It is billed as "${vm.billing_state}". The provider's last answer: ${seen.provider_state ?? seen.state ?? "none"} (at ${seen.observed_at ?? "an unknown time"}); last error: ${`${seen.error ?? vm.error ?? "none"}`.slice(0, 1000)}. The hub's log has more. CoCalc keeps trying. See "A stop that hangs" in docs/managed-vm-cloud-home.md.`;
};

/** For the maintenance pass: the VM's metadata with its unconfirmed stop noted;
 * and once that is an hour ago, with the alert for admins, once per stop (and once
 * more after an alert that the save of a cloud /home can't be tried: saveIsOver). */
function withUnconfirmedStop(vm: ComputeVmRow): ComputeVmRow["metadata"] {
  if (!canHaveUnconfirmedStop(vm)) return vm.metadata;
  const noted = unconfirmedStop(vm);
  if (!noted) {
    // (it stopped already, and e.g. its billing is left to do. But a server with a cloud
    // /home that was shut down still has to be saved and deleted)
    const stopped =
      vm.state === "stopped" || (!cloudHomeEnabled(vm) && !!observedStopAt(vm));
    return stopped ? vm.metadata : withStopNoted(vm);
  }
  if (noted.overdue || !unconfirmedForAnHour(vm)) return vm.metadata;
  const seen = vm.metadata?.provider_observation ?? {};
  const asked = deleteWaitsForStop(vm)
    ? "is to be deleted automatically (it expired, or its funding ended). It has a volume that is kept, so it is stopped first, unless a person deletes it,"
    : "was asked to stop,";
  return withQueuedAlert(
    {
      metadata: {
        ...vm.metadata,
        [UNCONFIRMED_STOP]: { ...noted, overdue: true },
      },
    },
    computeAlert(
      vm,
      "stop_unconfirmed",
      {
        subject: `Managed compute VM's stop is not confirmed: ${vm.id}`,
        body: noted.home
          ? waitsForSaveText(vm, noted)
          : `VM ${vm.id} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider} ${vm.region}) ${asked} and the provider has not confirmed that it did, since at least ${noted.since}. It may still run. ${hasCourseVmFunding(vm) ? `It is ${hasPersonalVmFunding(vm) ? "funded by its owner, who continued a course's VM on their own money" : "course-funded"}: charged only until it was last seen running, but its reservation is held` : `It is billed as "${vm.billing_state}", and that is not ended automatically`}. The provider's last answer: ${seen.provider_state ?? seen.state ?? "none"} (at ${seen.observed_at ?? "an unknown time"}); last error: ${`${seen.error ?? vm.error ?? "none"}`.slice(0, 1000)}. See docs/managed-compute-operations.md.`,
      },
      `not confirmed since at least ${noted.since}`,
    ),
  );
}

/** The maintenance pass's check of all VMs that were asked to stop: apart from
 * their work, which can fail or hang at any point. */
export async function alertUnconfirmedComputeStops() {
  for (const { id } of await listComputeVmsWithUnconfirmedStop()) {
    try {
      await updateComputeVmIf(
        id,
        (row) => withUnconfirmedStop(row) !== row.metadata,
        (row) => ({ metadata: withUnconfirmedStop(row) }),
      );
    } catch (err) {
      logger.warn("could not check a VM's unconfirmed stop; retried", {
        vm: id.slice(0, 8),
        err: `${err}`.slice(0, 300),
      });
    }
  }
}

async function reconcileVmBilling(
  vm: ComputeVmRow,
  billingState: "running" | "stopped",
  startedAt = new Date(),
) {
  vm = await settleStop(vm);
  if (hasCourseVmFunding(vm)) {
    await meterCourseVm(vm);
    return;
  }
  if (
    billingState === "running" &&
    vm.funding_mode !== "site-funded" &&
    billedAs(vm, "stopped")
  ) {
    // Not "stopped" from before the charge is opened: if the worker is lost
    // before the write below, the charge is still found, and ended.
    vm = (await updateComputeVm(vm.id, { billing_state: "pending" })) ?? vm;
  }
  let billed = await billVm(vm, billingState, startedAt);
  if (!billed) {
    // Refused: the ledger has something later. If the VM was changed since it
    // was read, that is why, and this came too late. If not, this worker's
    // clock is behind, and the VM is not billed as it should be: again from
    // now, by the ledger's clock, and not before what it has.
    await renewCurrentComputeWorkLease();
    const row = await getComputeVmById(vm.id);
    if (!row || goingAway(row) || billingChanged(vm, row)) return;
    billed = (await billVm(row, billingState))!;
  }
  await updateComputeVm(vm.id, billed);
}

const goingAway = (vm: ComputeVmRow) =>
  !!vm.deleted_at || vm.desired_state === "deleted";

const billingChanged = (vm: ComputeVmRow, now: ComputeVmRow) =>
  now.billing_state !== vm.billing_state ||
  now.billing_updated_at?.valueOf() !== vm.billing_updated_at?.valueOf() ||
  now.funding_mode !== vm.funding_mode ||
  now.desired_state !== vm.desired_state ||
  now.instance_generation !== vm.instance_generation;

/** Has the VM billed as `billingState` from `startedAt`. Returns what to
 * record on the VM; nothing if this came too late: the ledger already has a
 * newer run, or the end of the billing, and is unchanged. Without `startedAt`
 * it is billed so from now, whatever the ledger has. */
async function billVm(
  vm: ComputeVmRow,
  billingState: "running" | "stopped",
  startedAt?: Date,
): Promise<Partial<ComputeVmRow> | undefined> {
  if (vm.funding_mode === "site-funded") {
    // (A purchase still open ends where the site's part began. One that began
    // later is of a switch to the account since.)
    const applied = await closeDedicatedHostPurchaseSessionForAccount({
      account_id: vm.owner_account_id,
      host_id: vm.id,
      ended_at: startedAt && (vm.billing_updated_at ?? startedAt),
      keep_newer: !!startedAt,
    });
    if (applied === false) return;
    const endedAt = await recordSiteFundedVmInterval(
      vm,
      billingState,
      startedAt,
    );
    return {
      billing_state: `site-funded-${billingState}`,
      billing_updated_at: endedAt,
    };
  }
  const billing = vm.metadata?.billing;
  const rate =
    billingState === "stopped"
      ? billing?.stopped_rate
      : billing?.running_rates?.[vm.effective_pricing_model];
  const priced = rate?.hourly_cost_usd && rate?.pricing_snapshot;
  if (
    billingState === "stopped" &&
    (!vmHasBootStorage(vm) || (vmDeletedAt(vm) && !priced))
  ) {
    // Nothing billable while stopped (no boot storage was ever created for
    // this generation, or a deleted VM's has no price, and never will): close
    // what is open (e.g. a running purchase), and open nothing.
    const applied = await closeDedicatedHostPurchaseSessionForAccount({
      account_id: vm.owner_account_id,
      host_id: vm.id,
      ended_at: startedAt,
      keep_newer: !!startedAt,
    });
    return applied === false
      ? undefined
      : { billing_state: "stopped", billing_updated_at: new Date() };
  }
  if (!priced) {
    throw new Error(
      `compute VM '${vm.id}' has no ${billingState} pricing snapshot`,
    );
  }
  const applied = await reconcileDedicatedHostPurchaseSessionForAccount({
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
  return applied === false
    ? undefined
    : { billing_state: billingState, billing_updated_at: new Date() };
}

// (a deleted VM's billing ends at its deletion, however late it is closed,
// with nothing left after it)
async function closeVmBilling(vm: ComputeVmRow) {
  vm = await settleStop(vm);
  const deletedAt = vmDeletedAt(vm);
  const until = deletedAt ?? new Date();
  if (hasCourseVmFunding(vm)) {
    await meterCourseVm(vm, true);
    return;
  }
  if (vm.funding_mode === "site-funded") {
    const billingState =
      vm.state === "stopped" || vm.desired_state === "stopped"
        ? "stopped"
        : "running";
    const endedAt = await recordSiteFundedVmInterval(vm, billingState, until);
    await updateComputeVm(vm.id, {
      billing_state: "closed",
      billing_updated_at: endedAt,
    });
    return;
  }
  await closeDedicatedHostPurchaseSessionForAccount({
    account_id: vm.owner_account_id,
    host_id: vm.id,
    ended_at: until,
    keep_newer: !deletedAt,
  });
  await updateComputeVm(vm.id, {
    billing_state: "closed",
    billing_updated_at: new Date(),
  });
}

let deletedBillingCursor: string | undefined;
const DELETED_BILLING_ALERT_MS = 24 * 60 * 60_000;

/** The maintenance pass's close of the billing of deleted VMs whose delete
 * could not close it: at the time of the deletion. Deleted VMs are not
 * reconciled, so nothing else would. It goes through them by id, a few at a
 * time, so ones that keep failing do not hold up the others. */
export async function closeDeletedComputeVmBilling(limit = 20) {
  for (let n = 0; n < limit; n += 1) {
    // (each read just before its close, so that a stop owed is settled once)
    const vm =
      await nextDeletedComputeVmWithUnclosedBilling(deletedBillingCursor);
    deletedBillingCursor = vm?.id;
    if (!vm) return;
    const details = {
      vm: vm.id.slice(0, 8),
      billing_state: vm.billing_state,
      deleted_at: vm.deleted_at,
    };
    try {
      await closeVmBilling(vm);
      logger.info("closed the billing of a deleted VM", details);
    } catch (err) {
      logger.warn("could not close the billing of a deleted VM; retried", {
        ...details,
        err,
      });
      if (Date.now() - vm.deleted_at!.valueOf() >= DELETED_BILLING_ALERT_MS) {
        await alertOncePerGeneration(vm, "deleted_billing_open", {
          subject: `Managed compute VM is deleted, but its billing can't be closed: ${vm.id}`,
          body: `VM ${vm.id} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider} ${vm.region}) was deleted at ${vm.deleted_at!.toISOString()}, but its billing still can't be closed: ${`${err}`.slice(0, 500)}. It is retried, and then ends at the deletion. See docs/managed-compute-operations.md.`,
        });
      }
    }
  }
}

async function volumeDeletedOrDeleting(id: string): Promise<boolean> {
  const current = await getComputeVolumeById(id);
  return (
    !current || !!current.deleted_at || current.desired_state === "deleted"
  );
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
      terms_version: volumeBillingTermsVersion(volume),
    });
    return;
  }
  // (closed at its stored deletion time: see closeTimeFor)
  if (volume.deleted_at) return await closeVolumeBilling(volume);
  // (no billing is opened for a volume deleted or being deleted, checked on
  //  the stored row right before: its deletion closes its billing)
  if (await volumeDeletedOrDeleting(volume.id)) return;
  if (computeVolumeSwitchTime(volume) && !volumeFundingSwitchPending(volume))
    // (nobody asks for the switch that has begun any more)
    volume = await dropComputeVolumeFundingSwitch(
      volume.id,
      volume.funding_mode,
    );
  if (volume.funding_mode === "site-funded") {
    // (its switch to site funding closed the account's purchase; one left or
    //  opened since then ends at that switch. This runs every few minutes, so
    //  an attempt that lost its lease can be here after a switch back to the
    //  account: its older terms_version can't close that purchase, and the
    //  renewal stops it from recording the site's time again)
    await closeDedicatedHostPurchaseSessionForAccount({
      account_id: volume.owner_account_id,
      host_id: volume.id,
      terms_version: volumeBillingTermsVersion(volume),
      ended_at: accountPurchaseEnd(volume, new Date()),
    });
    await renewCurrentComputeWorkLease();
    await recordSiteFundedVolumeInterval(volume, "site-funded-storage");
    await markVolumeTermsApplied(volume);
    await healComputeVolumeEqualModePending(volume.id);
    return;
  }
  // (a switch has begun: its next try bills this funding until its time)
  if (computeVolumeSwitchTime(volume)) return;
  const refused = (await openVolumePurchase(volume)) === false;
  // (deleted while it was being opened: closed at its deletion)
  const raced = await getComputeVolumeById(volume.id);
  if (raced?.deleted_at) return await closeVolumeBilling(raced);
  if (refused) {
    // (these terms are over: another attempt switched or deleted the volume
    //  meanwhile, and this one has lost its lease. Otherwise it stays owed:
    //  tried again, and an operator is told if that goes on for an hour)
    await renewCurrentComputeWorkLease();
    throw new RetryableComputeWorkError(
      `the purchase for compute volume '${volume.id}' was refused: its billing terms are over`,
      new Date(Date.now() + 60_000),
    );
  }
  await updateComputeVolume(volume.id, {
    billing_state: "storage",
    billing_updated_at: new Date(),
  });
  await markVolumeTermsApplied(volume);
  // (a pending request equal to the funding just billed is done)
  await healComputeVolumeEqualModePending(volume.id);
}

/** The account's purchase for the volume's current terms, opened (or kept)
 * from when they began: the time of the change, kept across retries. The first one
 * begins when it is opened. (If the reply to that was lost, it is kept as it is.)
 * False if it was refused, as these terms are over. */
async function openVolumePurchase(volume: ComputeVolumeRow): Promise<boolean> {
  const rate = volume.metadata?.billing?.rate;
  if (!rate?.hourly_cost_usd || !rate?.pricing_snapshot) {
    throw new Error(`compute volume '${volume.id}' has no pricing snapshot`);
  }
  return await reconcileDedicatedHostPurchaseSessionForAccount({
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
    started_at: computeVolumeNeverCharged(volume)
      ? new Date()
      : volumeBillingTermsStart(volume),
    terms_version: volumeBillingTermsVersion(volume),
  });
}

/** Where a purchase of the account's ends that is closed at `at`. While the
 * site pays there shouldn't be one: one left or opened since ends where the
 * site's funding began, whichever path closes it. */
function accountPurchaseEnd(volume: ComputeVolumeRow, at: Date): Date {
  const since = volume.metadata?.billing?.funding_since;
  return volume.funding_mode === "site-funded" && since && new Date(since) < at
    ? new Date(since)
    : at;
}

// (the rate this reconcile billed is applied: recorded only if it is still
//  the stored one)
async function markVolumeTermsApplied(volume: ComputeVolumeRow) {
  const since = (volume.metadata as any)?.billing?.rate_since;
  if (since != null) await markComputeVolumeTermsApplied(volume.id, `${since}`);
}

/** Work for whatever a live, ready volume's billing still owes, queued
 * after every successful volume action, by the funding sweep and by the API:
 * a funding switch requested but not applied (its own work, so a request
 * accepted while other work ran isn't stranded); billing left closed or
 * mid-switch with no purchase for the current funding (reopened); a rate not
 * yet applied (work that only reconciles billing, so it never depends on
 * growth still pending at the provider); and growth, or its cancellation, to
 * settle.
 * Nothing for a volume deleted or being deleted, or course funded. */
export async function enqueueVolumeBillingFollowUps(volumeId: string) {
  const volume = await getComputeVolumeById(volumeId);
  if (
    !volume ||
    !volume.ready_at ||
    volume.deleted_at ||
    volume.desired_state === "deleted" ||
    hasCourseVolumeFunding(volume)
  )
    return;
  const billing = (volume.metadata as any)?.billing ?? {};
  const pending = billing.pending_funding_mode;
  if (pending && pending !== volume.funding_mode) {
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: volume.id,
      action: "funding_transition",
      idempotency_key: `switch:${volume.id}:${pending}:${Date.now()}`,
      payload: { funding_mode: pending },
    });
  } else if (
    computeVolumeTermsUnbilled(volume) ||
    computeVolumeNeverCharged(volume)
  ) {
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: volume.id,
      action: "funding_transition",
      idempotency_key: `billing:${volume.id}:${Date.now()}`,
      payload: { funding_mode: volume.funding_mode },
    });
  }
  // (not while it is paused, nor while it has to wait for the billing above:
  //  each try ends it, pauses it or leaves it waiting, so this can't cycle)
  if (
    pendingComputeVolumeGrowth(volume) &&
    !computeVolumeGrowthPaused(volume) &&
    !computeVolumeBillingOwed(volume)
  ) {
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: volume.id,
      action: "resize_volume",
      idempotency_key: `growth:${volume.id}:${Date.now()}`,
    });
  }
}

/** Ends the volume's billing on these terms, for a switch or its deletion.
 * Every step may already have been done by an earlier try whose result was
 * lost. The account's bay keeps which terms are over, so a purchase for them
 * can't be opened any more, however late the request arrives. */
async function closeVolumeBilling(
  volume: ComputeVolumeRow,
  // (when it ends: a funding switch's time; else the volume's stored deletion
  //  time, however late the close runs, retries included)
  at: Date = closeTimeFor(volume),
) {
  if (hasCourseVolumeFunding(volume)) return await meterCourseVolume(volume);
  // (only the purchase for these terms, or older ones: a switch's attempt that
  //  lost its lease can't close the purchase opened since. A deleted volume
  //  keeps none, whatever its terms)
  const version = volumeBillingTermsVersion(volume);
  const terms_version =
    volume.deleted_at && new Date(volume.deleted_at) > version
      ? new Date(volume.deleted_at)
      : version;
  await renewCurrentComputeWorkLease();
  const site = volume.funding_mode === "site-funded";
  if (
    !site &&
    computeVolumeTermsUnbilled(volume) &&
    !computeVolumeNeverCharged(volume)
  ) {
    // (what is still owed is charged first, from its own start: the time
    //  until `at` isn't left at the old rate, or uncharged. Refused if an
    //  earlier try has already ended these terms)
    await openVolumePurchase(volume);
  }
  await closeDedicatedHostPurchaseSessionForAccount({
    account_id: volume.owner_account_id,
    host_id: volume.id,
    ended_at: accountPurchaseEnd(volume, at),
    terms_version,
    terms_ended: true,
  });
  if (site) {
    await renewCurrentComputeWorkLease();
    await recordSiteFundedVolumeInterval(volume, "closed", at);
    return;
  }
  await updateComputeVolume(volume.id, {
    billing_state: "closed",
    billing_updated_at: at,
  });
}

let deletedVolumeBillingCursor: string | undefined;

/** The maintenance pass's close of the billing of deleted volumes whose delete
 * could not close it: at the time of the deletion. Deleted volumes are not
 * reconciled, so nothing else would. It goes through them by id, a few at a
 * time, so ones that keep failing do not hold up the others. */
export async function closeDeletedComputeVolumeBilling(limit = 20) {
  for (let n = 0; n < limit; n += 1) {
    const volume = await nextDeletedComputeVolumeWithUnclosedBilling(
      deletedVolumeBillingCursor,
    );
    deletedVolumeBillingCursor = volume?.id;
    if (!volume) return;
    const details = {
      volume_id: volume.id,
      billing_state: volume.billing_state,
      deleted_at: volume.deleted_at,
    };
    try {
      await closeVolumeBilling(volume);
      logger.info("closed the billing of a deleted volume", details);
    } catch (err) {
      logger.warn("could not close the billing of a deleted volume; retried", {
        ...details,
        err: `${err}`,
      });
      if (
        Date.now() - new Date(volume.deleted_at!).valueOf() >
        UNAPPLIED_TERMS_ALERT_MS
      )
        void adminAlert({
          subject: `A deleted compute volume's billing isn't closed: ${volume.name}`,
          body: `Volume ${volume.id} was deleted at ${new Date(volume.deleted_at!).toISOString()}, and closing its billing keeps failing. It is retried, and ends at the deletion whenever it succeeds; check why it fails.`,
          dedupMinutes: 4 * 60,
        });
    }
  }
}

function closeTimeFor(volume: ComputeVolumeRow): Date {
  return volume.deleted_at ? new Date(volume.deleted_at) : new Date();
}

/** The site's storage since the last record, through `at` (default: now), and
 * how far it got (billing_updated_at) with the new billing state: in one
 * transaction on the locked row, so whatever fails, a retry records no time
 * twice. */
async function recordSiteFundedVolumeInterval(
  { id }: ComputeVolumeRow,
  billing_state: string,
  at?: Date,
): Promise<void> {
  await withLockedComputeVolume(id, async (client, volume) => {
    if (volume.funding_mode !== "site-funded") return;
    // (once a switch to the account has begun, the site pays until its time)
    const endedBy = at ?? computeVolumeSwitchTime(volume);
    let endedAt = endedBy ?? (await nextVolumeTermsTime(volume, { client }));
    if (volume.deleted_at && new Date(volume.deleted_at) < endedAt) {
      endedAt = new Date(volume.deleted_at);
    }
    await insertSiteFundedVolumeUsage(client, volume, endedAt);
    await updateComputeVolume(
      id,
      { billing_state, billing_updated_at: endedAt },
      { client },
    );
  });
}

async function insertSiteFundedVolumeUsage(
  client: PoolClient,
  volume: ComputeVolumeRow,
  endedAt: Date,
): Promise<void> {
  // Site usage is only for a volume that existed: from when it became ready
  // (never before, e.g. from a funding switch before it was created) to its
  // deletion (never after, however late this runs). A volume never ready
  // records nothing.
  if (!volume.ready_at) return;
  const readyAt = new Date(volume.ready_at);
  const from = volume.billing_updated_at ?? endedAt;
  const startedAt = new Date(
    Math.min(endedAt.valueOf(), Math.max(from.valueOf(), readyAt.valueOf())),
  );
  // (each rate for its own time: those that ended since the last record, then
  //  the current one)
  const { rate, past_rates = [] } = volume.metadata?.billing ?? {};
  let start = startedAt;
  for (const segment of [...past_rates, { rate, until: endedAt }]) {
    const end = new Date(
      Math.min(endedAt.valueOf(), new Date(segment.until).valueOf()),
    );
    if (!(end > start)) continue;
    const seconds = (end.valueOf() - start.valueOf()) / 1000;
    await recordSiteFundedUsage({
      client,
      resource: volume,
      resource_kind: "volume",
      usage_kind: "storage",
      started_at: start,
      ended_at: end,
      quantity: seconds,
      unit: "seconds",
      provider_cost_usd:
        (seconds / 3600) *
        Number(
          segment.rate?.provider_hourly_cost_usd ??
            segment.rate?.hourly_cost_usd ??
            0,
        ),
      metadata: { pricing_snapshot: segment.rate?.pricing_snapshot },
    });
    start = end;
  }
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

// How often a funding switch that waits for the VM's stop looks again (the stop
// itself goes on meanwhile, by the usual reconciles). Normally the stop's own
// work is finished first, so this is for one that was lost or is stuck.
const FUNDING_SWITCH_RECHECK_MS = 10 * 60_000;

async function transitionVmFunding(
  vm: ComputeVmRow,
  targetValue: unknown,
): Promise<void> {
  denyCourseVmMutation(vm, "Funding transition");
  const target = requireFundingTransitionTarget(targetValue);
  // (a VM that is deleted, or will be, keeps its funding: its billing is
  // closed with it)
  if (goingAway(vm)) return;
  if (vm.desired_state === "stopped" && vm.state !== "stopped") {
    // a stop that is not finished (e.g. its worker was lost): the switch
    // comes after it, so the run is charged until its end, on the old lane
    let failed: unknown;
    try {
      await reconcile(vm);
    } catch (err) {
      rethrowLeaseLoss(err);
      failed = err;
    }
    const current = await getComputeVmById(vm.id);
    if (!current || goingAway(current)) {
      if (failed) throw failed;
      return;
    }
    vm = current;
    // (a VM is only marked stopped once its stop is confirmed and billed)
    if (
      failed ||
      (vm.desired_state === "stopped" &&
        (vm.state !== "stopped" || owedStop(vm)))
    ) {
      throw new RetryableComputeWorkError(
        `the funding switch waits until the VM has stopped${failed ? `: ${failed}` : ""}`,
        new Date(Date.now() + FUNDING_SWITCH_RECHECK_MS),
        null,
      );
    }
  }
  // (a stop still owed is settled first: only then the row says whether the VM
  //  runs)
  vm = await settleStop(vm);
  const billingState =
    vm.desired_state === "running" && !notRunningYet(vm)
      ? "running"
      : "stopped";
  if (vm.funding_mode !== target) {
    const before = vm.funding_mode;
    if (before === "site-funded") {
      await reconcileVmBilling(vm, billingState);
    } else {
      // (first, so that it is found if this is interrupted once closed; with
      //  what is billed, for the next try and for the pass for the site's VMs)
      vm =
        (await updateVmPatchingBilling(
          vm.id,
          { billing_state: "transitioning" },
          () => ({ switched_while: billingState }),
        )) ?? vm;
      await closeVmBilling(vm);
    }
    const changed = new Date();
    vm = (await updateVmPatchingBilling(
      vm.id,
      {
        funding_mode: target,
        billing_state: "transitioning",
        billing_updated_at: changed,
      },
      // (and what was told and decided about the funding before is over)
      (billing) => ({
        ...(cloudHomeEnabled(vm)
          ? payerChanged(billing, {
              until: changed.toISOString(),
              funding_mode: before,
            })
          : {}),
        funding_mode: target,
        pending_funding_mode: null,
        enforcement: undefined,
        switched_while: billingState,
      }),
    ))!;
  }
  await reconcileVmBilling(vm, billingState);
}

/** The sweep's periodic record of a site-funded volume's storage, on the row
 * as it is now. A failure isn't the disk's: the sweep queues it again. */
async function recordSiteFundedVolumeUsage(volume: ComputeVolumeRow) {
  if (volume.funding_mode !== "site-funded") return;
  try {
    await reconcileVolumeBilling(volume);
  } catch (err) {
    rethrowLeaseLoss(err);
    logger.warn("couldn't record a site-funded volume's usage", {
      volume_id: volume.id,
      err: `${err}`,
    });
  }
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
  // (checked when it runs, not when it was queued: a volume deleted or being
  //  deleted meanwhile is left to its deletion, which closes its billing)
  if (await volumeDeletedOrDeleting(volume.id)) return;
  if (volume.funding_mode !== target) {
    // (only the request still pending is applied: one superseded or never
    //  requested is skipped before anything is closed, and the stored
    //  request, if any, gets its own work)
    if (volume.metadata?.billing?.pending_funding_mode !== target) {
      await enqueueVolumeBillingFollowUps(volume.id);
      return;
    }
    try {
      // (one switch time, on the row before anything is closed: on every try,
      //  the old funding ends and the new one starts then)
      const switchedAt = await startComputeVolumeFundingSwitch(
        volume.id,
        target,
      );
      if (switchedAt) await closeVolumeBilling(volume, switchedAt);
      const result =
        switchedAt &&
        (await recordComputeVolumeFundingSwitch(volume.id, target, switchedAt));
      if (!result?.switched) {
        // (superseded meanwhile: not applied; billing is reopened for what
        //  is stored, and any newer request gets its own work)
        await enqueueVolumeBillingFollowUps(volume.id);
        return;
      }
      volume = result.volume;
    } catch (err) {
      // (a terminal failure before the switch was recorded drops the
      //  request, so it doesn't block every later switch; a retryable
      //  failure or a lost lease keeps it, for the retry or the current
      //  attempt)
      if (
        !(err instanceof RetryableComputeWorkError) &&
        !(err instanceof ComputeWorkLeaseLostError)
      ) {
        await dropComputeVolumeFundingSwitch(volume.id, target).catch(
          (dropErr) =>
            logger.warn("couldn't drop a failed funding switch", {
              volume_id: volume.id,
              err: `${dropErr}`,
            }),
        );
      }
      throw err;
    }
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

type FundingSnapshot = Awaited<
  ReturnType<typeof getDedicatedHostPolicySnapshotForAccount>
>;
/** One sweep's snapshots, by account and funding mode (also if it can't be read, so
 * that this doesn't take its time again for each of its VMs and volumes). */
type FundingSnapshots = Map<string, Promise<FundingSnapshot>>;

/** What the account that pays for it has, and whether it can pay now. */
async function accountFunding(
  resource: ComputeVmRow | ComputeVolumeRow,
  snapshots: FundingSnapshots,
) {
  const funding_mode_override = resource.funding_mode as
    | "account-prepaid"
    | "account-postpaid";
  const key = `${resource.owner_account_id}:${funding_mode_override}`;
  let found = snapshots.get(key);
  if (!found) {
    found = getDedicatedHostPolicySnapshotForAccount({
      account_id: resource.owner_account_id,
      funding_mode_override,
    });
    snapshots.set(key, found);
  }
  const snapshot = applyDedicatedHostFundingModeOverride(
    await found,
    funding_mode_override,
  );
  const lane = fundingLane(resource)!;
  return {
    snapshot,
    lane,
    lane_allowed: selectDedicatedHostFundingLane(snapshot) === lane,
  };
}

async function vmFunding(vm: ComputeVmRow, snapshots: FundingSnapshots) {
  const { snapshot, lane, lane_allowed } = await accountFunding(vm, snapshots);
  const hourly_cost_usd = vmHourlyRate(vm);
  return {
    decision: evaluateDedicatedHostBillingEnforcement({
      snapshot,
      funding_lane: lane,
      hourly_cost_usd,
      lane_allowed,
    }),
    reasons: noFundingReasons(snapshot, lane, hourly_cost_usd),
  };
}

const VM_BLOCKED = "stopped_billing_blocked";

// a look at the account is used for a deletion only for so long
const FUNDING_LOOK_MS = 10_000;

/** Since when it can't be paid: this time ends with a payment, and a later one has
 * another beginning. */
const unfundedSince = (
  kind: "vm" | "volume",
  enforcement: Record<string, any> | undefined,
): string | undefined =>
  (kind === "vm" ? enforcement?.blocked_at : enforcement?.first_detected_at) ??
  undefined;

/** Changes what is stored about a VM or volume that can't be paid, on the locked row
 * as it is now: only if that is still about the same time without funding (`since`;
 * undefined if there was none), owner and funding, and it isn't being deleted. So a
 * sweep that read it earlier doesn't undo what another hub, or its owner, did since. */
async function changeEnforcement(
  kind: "vm" | "volume",
  { id, funding_mode, owner_account_id }: ComputeVmRow | ComputeVolumeRow,
  since: string | undefined,
  change: (current: Record<string, any>) => Record<string, any> | undefined,
): Promise<Record<string, any> | undefined> {
  const decide = (row: ComputeVmRow | ComputeVolumeRow) => {
    const enforcement = row.metadata?.billing?.enforcement;
    return !row.deleted_at &&
      row.desired_state !== "deleted" &&
      row.owner_account_id === owner_account_id &&
      row.funding_mode === funding_mode &&
      unfundedSince(kind, enforcement) === since
      ? change(enforcement ?? {})
      : undefined;
  };
  if (kind === "volume")
    return await changeComputeVolumeEnforcement(id, decide);
  let enforcement: Record<string, any> | undefined;
  const { applied } = await updateComputeVmIf(
    id,
    (row) => !!(enforcement = decide(row)),
    ({ metadata }) => ({
      metadata: { ...metadata, billing: { ...metadata?.billing, enforcement } },
    }),
  );
  return applied ? enforcement : undefined;
}

/** The account can pay for the VM (perhaps not for long): a time without funding is
 * over, with its notices and its date. */
async function vmIsFunded(
  vm: ComputeVmRow,
  since: string | undefined,
  decision: Awaited<ReturnType<typeof vmFunding>>["decision"],
) {
  const now = new Date().toISOString();
  await changeEnforcement("vm", vm, since, (current) =>
    decision.action === "none"
      ? { state: "ok", recovered_at: now }
      : {
          ...decision,
          first_detected_at: current.first_detected_at ?? now,
        },
  );
}

/** (as vmIsFunded) */
const volumeIsFunded = async (
  volume: ComputeVolumeRow,
  since: string | undefined,
) =>
  await changeEnforcement("volume", volume, since, () => ({
    state: "ok",
    recovered_at: new Date().toISOString(),
  }));

/** (for advanceUnfundedDeletion) */
const changeDeletion =
  (
    kind: "vm" | "volume",
    resource: ComputeVmRow | ComputeVolumeRow,
    since: string,
  ): Parameters<typeof advanceUnfundedDeletion>[0]["change"] =>
  async (next) =>
    (
      await changeEnforcement(kind, resource, since, (current) => {
        const deletion = next(current.deletion);
        return deletion && { ...current, deletion };
      })
    )?.deletion;

/** A VM or volume whose account can't be looked at is left as it is, and so are its
 * notices and its date. If it can't be paid, its owner isn't told either: an admin is,
 * after some days. */
async function fundingUnknown(
  kind: "vm" | "volume",
  resource: ComputeVmRow | ComputeVolumeRow,
  err: unknown,
) {
  const { id, owner_account_id } = resource;
  logger.warn("couldn't check whether a VM or volume can be paid", {
    kind,
    id,
    err,
  });
  const since = unfundedSince(kind, resource.metadata?.billing?.enforcement);
  if (!since) return;
  try {
    // (gone with the next look that works: that writes all of the enforcement)
    const enforcement = await changeEnforcement(
      kind,
      resource,
      since,
      (current) => ({
        ...current,
        unknown_since: current.unknown_since ?? new Date().toISOString(),
      }),
    );
    if (
      enforcement &&
      Date.now() - Date.parse(enforcement.unknown_since) >= UNTOLD_ALERT_MS
    )
      void adminAlert({
        subject: `The account of an unfunded ${kind === "vm" ? "VM" : "home volume"} can't be checked: ${id}`,
        body: `Account ${owner_account_id} couldn't pay for it since ${since}, and since ${enforcement.unknown_since} that can't be checked, nor can its owner be told: ${err}. It is kept, at the site's risk, until that works.`,
        dedupMinutes: 24 * 60,
        dedupBySubject: true,
      });
  } catch (err) {
    logger.warn("couldn't note that a funding check failed", { kind, id, err });
  }
}

/** Deletes it, as its owner's account can't pay for it since then. Decided on the row
 * as it is, after a new look at the account, and in one commit with the work: if
 * another sweep saw that it was paid, or it was started, or its funding changes, it is
 * kept. The account's home may be another bay, so the look at it can't be in that
 * transaction. It comes last, and if the row can't be had soon after it, the next
 * sweep looks again. */
async function deleteUnfundedVm(
  { id, funding_mode, owner_account_id }: ComputeVmRow,
  since: string,
): Promise<void> {
  const deletable = (vm: ComputeVmRow, switched_on: string | null) => {
    const { enforcement, pending_funding_mode } = vm.metadata?.billing ?? {};
    return (
      vm.state === "stopped" &&
      vm.desired_state === "stopped" &&
      !vm.deleted_at &&
      vm.owner_account_id === owner_account_id &&
      vm.funding_mode === funding_mode &&
      !hasCourseVmFunding(vm) &&
      !pending_funding_mode &&
      enforcement?.blocked_at === since &&
      unfundedDeletionIsDue(enforcement.deletion, switched_on)
    );
  };
  const vm = await getComputeVmById(id);
  const { unfunded_deletion } = await getComputeVmConfig();
  if (!vm || !deletable(vm, unfunded_deletion)) return;
  const looked = Date.now();
  const { decision } = await vmFunding(vm, new Map());
  if (decision.action !== "request_drain")
    return await vmIsFunded(vm, since, decision);
  if (!(await seedAgrees("account", unfunded_deletion))) return;
  await withLockedComputeVm(id, async (client, row) => {
    if (
      !row ||
      !deletable(row, await deletionSwitch(client, "account", true)) ||
      Date.now() - looked > FUNDING_LOOK_MS ||
      !(await unpaidStorage(row))
    )
      return;
    const { billing } = row.metadata;
    const idempotency_key = `billing-delete:${id}:${billing.enforcement.deletion.delete_at}`;
    const work = await enqueueComputeWork(
      {
        resource_id: id,
        action: "delete",
        idempotency_key,
        payload: NO_FUNDING_WORK,
      },
      { client },
    );
    // (an earlier one isn't done yet: after it)
    if (!work) return;
    const updates = beginDelete(row);
    await updateComputeVmWith(client, id, {
      ...updates,
      metadata: {
        ...updates.metadata,
        billing: {
          ...billing,
          enforcement: { ...billing.enforcement, state: DELETING_UNFUNDED },
        },
      },
    });
    await noteUnpaidDelete(client, "vm", id, {
      payer: "account",
      switched_on: billing.enforcement.deletion.switched_on ?? "",
      was: row,
    });
    if (cloudHomeEnabled(row))
      await deleteCloudHomeOfUnfundedVm(client, { vm_id: id, idempotency_key });
  });
}

/** (as deleteUnfundedVm; and it is kept if a VM has it, or has reserved it) */
async function deleteUnfundedVolume(
  { id, funding_mode, owner_account_id }: ComputeVolumeRow,
  since: string,
): Promise<void> {
  const deletable = (volume: ComputeVolumeRow, switched_on: string | null) => {
    const { enforcement, pending_funding_mode } =
      volume.metadata?.billing ?? {};
    return (
      !volume.deleted_at &&
      volume.desired_state !== "deleted" &&
      !volume.attached_vm_id &&
      volume.attachment_state === "detached" &&
      volume.owner_account_id === owner_account_id &&
      volume.funding_mode === funding_mode &&
      !hasCourseVolumeFunding(volume) &&
      !pending_funding_mode &&
      enforcement?.first_detected_at === since &&
      unfundedDeletionIsDue(enforcement.deletion, switched_on)
    );
  };
  const volume = await getComputeVolumeById(id);
  const { unfunded_deletion } = await getComputeVmConfig();
  if (!volume || !deletable(volume, unfunded_deletion)) return;
  const looked = Date.now();
  if ((await accountFunding(volume, new Map())).lane_allowed) {
    await volumeIsFunded(volume, since);
    return;
  }
  if (!(await seedAgrees("account", unfunded_deletion))) return;
  await withLockedComputeVolume(id, async (client, row) => {
    if (
      !deletable(row, await deletionSwitch(client, "account", true)) ||
      Date.now() - looked > FUNDING_LOOK_MS
    )
      return;
    const work = await enqueueComputeWork(
      {
        resource_kind: "volume",
        resource_id: id,
        action: "delete_volume",
        idempotency_key: `billing-delete-volume:${id}:${row.metadata!.billing.enforcement.deletion.delete_at}`,
        payload: NO_FUNDING_WORK,
      },
      { client },
    );
    if (!work) return;
    await updateComputeVolume(
      id,
      { desired_state: "deleted", state: "deleting", error: null },
      { client },
    );
    await changeComputeVolumeEnforcement(
      id,
      ({ metadata }) => ({
        ...metadata!.billing.enforcement,
        state: DELETING_UNFUNDED,
      }),
      { client },
    );
    await noteUnpaidDelete(client, "volume", id, {
      payer: "account",
      switched_on: row.metadata!.billing.enforcement.deletion.switched_on ?? "",
      was: row,
    });
  });
}

/** It is being deleted because its owner's account couldn't pay for it. */
const deletingUnfunded = (volume: ComputeVolumeRow) =>
  volume.metadata?.billing?.enforcement?.state === DELETING_UNFUNDED;

/** A volume that is to be deleted. An admin is told if that isn't done a day after it
 * was asked for. If it is for lack of money, it is tried again 10 minutes after the last
 * try, only here. (Any other is tried again by its reconciliation.) */
async function deleteVolumeAgain(volume: ComputeVolumeRow) {
  const {
    rows: [{ since, late, recent }],
  } = await getPool().query<{
    since: Date | null;
    late: boolean | null;
    recent: boolean | null;
  }>(
    `SELECT MIN(created_at) AS since,
            MIN(created_at) < NOW() - INTERVAL '1 day' AS late,
            MAX(updated_at) > NOW() - INTERVAL '10 minutes' AS recent
       FROM compute_resource_work
      WHERE resource_id=$1 AND action='delete_volume'`,
    [volume.id],
  );
  const check = await checkUnpaidDelete("volume", volume.id, {
    working: false,
  });
  if (check === "kept") return;
  if (late)
    void adminAlert({
      subject: `A home volume isn't deleted yet: ${volume.id}`,
      body: `Volume ${volume.id} ('${volume.name}', owner ${volume.owner_account_id}, ${volume.provider} ${volume.region}) is to be deleted since ${new Date(since!).toISOString()}. Its disk may still cost money. Attachment state: ${volume.attachment_state}${volume.attachment_state === "detached" ? "" : " (it is only deleted once it is known to be detached)"}; last error: ${`${volume.error ?? "none"}`.slice(0, 1000)}.${check === "wait" ? " That order was CoCalc's own and doesn't count any more, so it isn't tried again: check at the provider if the disk still exists." : ""}`,
      dedupMinutes: 24 * 60,
      dedupBySubject: true,
    });
  if (
    recent ||
    check === "wait" ||
    !deletingUnfunded(volume) ||
    volume.attached_vm_id ||
    volume.attachment_state !== "detached"
  )
    return;
  await enqueueComputeWork({
    resource_kind: "volume",
    resource_id: volume.id,
    action: "delete_volume",
    idempotency_key: `delete-volume-again:${volume.id}:${Date.now()}`,
    payload: NO_FUNDING_WORK,
  });
}

/** What happens to a VM that its owner's account pays for, if it can't. */
async function enforceAccountVmFunding(
  vm: ComputeVmRow,
  snapshots: FundingSnapshots,
): Promise<void> {
  const { decision, reasons } = await vmFunding(vm, snapshots);
  const previous = vm.metadata?.billing?.enforcement;
  const before = unfundedSince("vm", previous);
  if (decision.action !== "request_drain") {
    if (
      decision.action !== "none" ||
      (previous?.state && previous.state !== "ok")
    )
      await vmIsFunded(vm, before, decision);
    return;
  }
  const now = new Date().toISOString();
  const stopped = vm.state === "stopped";
  // (it was started since: its account could pay then, so this is a new time)
  const restarted = vm.desired_state === "running";
  const { vm: blocked, applied } = await updateComputeVmIf(
    vm.id,
    // (not if its owner has started, stopped or deleted it since it was read)
    (row) =>
      sameRequest(vm, row) &&
      row.state === vm.state &&
      row.owner_account_id === vm.owner_account_id &&
      row.funding_mode === vm.funding_mode &&
      unfundedSince("vm", row.metadata?.billing?.enforcement) === before,
    ({ metadata }) => {
      const current = metadata?.billing?.enforcement;
      const same = current?.state === VM_BLOCKED && !restarted;
      return {
        desired_state: "stopped",
        state: stopped ? "stopped" : "stopping",
        metadata: {
          ...metadata,
          billing: {
            ...metadata?.billing,
            enforcement: {
              ...decision,
              state: VM_BLOCKED,
              first_detected_at: current?.first_detected_at ?? now,
              blocked_at: (same && current.blocked_at) || now,
              stopped_at: stopped
                ? (current?.stopped_at ?? now)
                : current?.stopped_at,
              deletion: same ? current.deletion : undefined,
            },
          },
        },
      };
    },
  );
  if (!applied) return;
  const { blocked_at: since, deletion } = blocked!.metadata.billing.enforcement;
  if (!stopped) {
    if (vm.state !== "stopping")
      await enqueueComputeWork({
        resource_id: vm.id,
        action: "stop",
        idempotency_key: `billing-stop:${vm.id}:${since}`,
        payload: {
          ...NO_FUNDING_WORK,
          stop_generation: blocked!.stop_generation ?? 0,
        },
      });
    return;
  }
  // (nobody is told that something is deleted which mustn't be, or whose cost isn't known)
  const storage = await unpaidStorage(blocked!);
  if (!storage) return;
  // Only now, at the lower rate of a stopped VM, is it known that its disk
  // can't be paid: what is left of a balance can last for weeks.
  const config = await getComputeVmConfig();
  const { unfunded_deletion: switched_on } = config;
  const advanced = await advanceUnfundedDeletion({
    kind: "vm",
    resource: vm,
    since,
    days: unfundedVmDays(config, storage.cloud_drive),
    ...storage,
    switched_on,
    reasons,
    deletion,
    change: changeDeletion("vm", vm, since),
  });
  if (switched_on === null)
    void adminAlert({
      subject: `A VM is unfunded: ${vm.id}`,
      body: `VM ${vm.id} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider} ${vm.region}) is stopped, and its owner's account can't pay for its ${storage.cloud_drive ? "cloud drive" : "disk"} since ${since}. Automatic deletion is turned off, so it is kept, at the site's risk.`,
      dedupMinutes: 24 * 60,
      dedupBySubject: true,
    });
  if (unfundedDeletionIsDue(advanced, switched_on))
    await deleteUnfundedVm(vm, since);
}

export async function enforceComputeVmFunding() {
  const rows = await listComputeVmsForBillingEnforcement();
  const snapshots: FundingSnapshots = new Map();
  for (const vm of rows) {
    if (hasCourseVmFunding(vm)) {
      if (!vm.metadata?.billing?.course_funding?.binding) continue;
      if (keptWhenStopped(vm) && vm.state === "stopped") {
        try {
          const ordinary = await endPersonalVmFunding(vm.id);
          if (ordinary) {
            await settleStop(ordinary);
            continue;
          }
        } catch (err) {
          logger.warn("couldn't end a stopped VM's personal funding yet", {
            vm_id: vm.id,
            err: `${err}`,
          });
        }
      }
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
        // A stop or delete under way records the usage itself, up to when the
        // provider stopped. If none was under way after `until` was taken, the
        // provider had not stopped the VM by then.
        const until = new Date();
        const current = await getComputeVmById(vm.id);
        if (
          !current ||
          current.funding_mode !== "site-funded" ||
          current.desired_state === "deleted" ||
          current.state === "stopping"
        )
          continue;
        await reconcileVmBilling(
          current,
          current.state === "stopped" ||
            owedStop(current) ||
            notRunningYet(current)
            ? "stopped"
            : "running",
          until,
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
    try {
      await enforceAccountVmFunding(vm, snapshots);
    } catch (err) {
      await fundingUnknown("vm", vm, err);
    }
  }
}

/** What happens to a home volume that its owner's account pays for, if it can't. */
async function enforceAccountVolumeFunding(
  volume: ComputeVolumeRow,
  config: Pick<
    Awaited<ReturnType<typeof getComputeVmConfig>>,
    | "unfunded_deletion"
    | "unfunded_volume_delete_days"
    | "unfunded_volume_max_exposure_usd"
  >,
  snapshots: FundingSnapshots,
): Promise<void> {
  const { snapshot, lane, lane_allowed } = await accountFunding(
    volume,
    snapshots,
  );
  const previous = volume.metadata?.billing?.enforcement;
  const before = unfundedSince("volume", previous);
  if (lane_allowed) {
    if (previous?.state === "unfunded") await volumeIsFunded(volume, before);
    return;
  }
  const now = Date.now();
  const since = before ?? new Date(now).toISOString();
  const hourlyCost = Number(
    volume.metadata?.billing?.rate?.hourly_cost_usd ?? 0,
  );
  const exposureUsd =
    (hourlyCost * Math.max(0, now - Date.parse(since))) / 3_600_000;
  const enforcement = await changeEnforcement(
    "volume",
    volume,
    before,
    (current) => ({
      state: "unfunded",
      first_detected_at: since,
      estimated_exposure_usd: exposureUsd.toFixed(6),
      deletion: current.deletion,
    }),
  );
  if (!enforcement) return;
  const deletion = await advanceUnfundedDeletion({
    kind: "volume",
    resource: volume,
    since,
    days: unfundedVolumeDays(config, hourlyCost),
    switched_on: config.unfunded_deletion,
    reasons: noFundingReasons(snapshot, lane, hourlyCost),
    deletion: enforcement.deletion,
    change: changeDeletion("volume", volume, since),
  });
  void adminAlert({
    subject: `Managed compute volume is unfunded: ${volume.name}`,
    body: `Volume ${volume.id} (${volume.size_gb} GB, account ${volume.owner_account_id}, project ${volume.project_id}) is unfunded. Estimated storage is $${(hourlyCost * 730).toFixed(2)}/month; current unfunded exposure is $${exposureUsd.toFixed(2)}. ${deletion?.delete_at ? `Automatic deletion is scheduled for ${deletion.delete_at}, once its owner got each notice.` : config.unfunded_deletion === null ? "Automatic deletion is turned off." : "Automatic deletion is scheduled once its owner is told."} Attachment state: ${volume.attachment_state}.`,
    dedupMinutes: 4 * 60,
    dedupBySubject: true,
  });
  if (unfundedDeletionIsDue(deletion, config.unfunded_deletion))
    await deleteUnfundedVolume(volume, since);
}

// (a new rate still unapplied this long after it took effect: an operator is
//  told)
const UNAPPLIED_TERMS_ALERT_MS = 60 * 60_000;

export async function enforceComputeVolumeFunding({
  follow_ups = true,
}: { follow_ups?: boolean } = {}) {
  const [volumes, config] = await Promise.all([
    listComputeVolumesForInventory(),
    getComputeVmConfig(),
  ]);
  const snapshots: FundingSnapshots = new Map();
  for (const volume of volumes) {
    if (!isComputeVolumeV2(volume)) continue;
    // (whatever a live volume's billing still owes, queued again here too,
    //  whatever lost its work: a requested switch, billing left mid-switch,
    //  an unapplied rate; an operator is told if one stays for an hour)
    if (follow_ups) {
      await enqueueVolumeBillingFollowUps(volume.id).catch((err) =>
        logger.warn("couldn't queue a volume's billing follow-up", {
          volume_id: volume.id,
          err: `${err}`,
        }),
      );
    }
    if (
      volume.ready_at &&
      !volume.deleted_at &&
      volume.desired_state !== "deleted" &&
      !hasCourseVolumeFunding(volume)
    ) {
      const billing = (volume.metadata as any)?.billing ?? {};
      const rateSince = Date.parse(`${billing.rate_since ?? ""}`);
      const unapplied =
        computeVolumeTermsUnapplied(volume) &&
        Number.isFinite(rateSince) &&
        Date.now() - rateSince > UNAPPLIED_TERMS_ALERT_MS;
      // (a pending request's age, from when it was marked; billing left
      //  mid-switch or closed, from its last billing update)
      // (a request for another funding still outstanding: its age, from
      //  pending_since; a request marked before that existed (or with an
      //  invalid stamp) falls back to its billing's last update. Otherwise,
      //  billing left closed or mid-switch: from its last billing update)
      const outstanding =
        billing.pending_funding_mode &&
        billing.pending_funding_mode !== volume.funding_mode;
      const stamped = Date.parse(`${billing.pending_since ?? ""}`);
      const billedAt = Date.parse(`${volume.billing_updated_at ?? ""}`);
      const recovering =
        volume.billing_state === "transitioning" ||
        volume.billing_state === "closed";
      // (a new volume whose first charge was never opened)
      const uncharged = computeVolumeNeverCharged(volume);
      // (both at once: billing closed while another request waits; the older
      //  of the two ages, so neither hides the other)
      const changing = outstanding
        ? Number.isFinite(stamped)
          ? volume.billing_state === "closed" && Number.isFinite(billedAt)
            ? Math.min(stamped, billedAt)
            : stamped
          : billedAt
        : recovering
          ? billedAt
          : NaN;
      // (and while nothing was ever charged, that is missing since it was ready,
      //  whatever is requested, dropped or left without a time meanwhile)
      const times = [changing, uncharged ? volume.ready_at.valueOf() : NaN];
      const since = Math.min(...times.filter(Number.isFinite));
      const switching =
        Number.isFinite(since) && Date.now() - since > UNAPPLIED_TERMS_ALERT_MS;
      if (unapplied || switching) {
        void adminAlert({
          subject: `A compute volume's billing change isn't applied yet: ${volume.name}`,
          body: `Volume ${volume.id} has ${unapplied ? `a new rate since ${new Date(rateSince).toISOString()}` : uncharged ? "its first charge" : `a funding change (billing ${volume.billing_state}, pending ${billing.pending_funding_mode ?? "none"})`} that its billing hasn't applied for over an hour. Its work keeps being queued; check why it fails.`,
          dedupMinutes: 4 * 60,
        });
      }
    }
    const fundingMode = volume.funding_mode;
    if (hasCourseVolumeFunding(volume)) {
      try {
        // (its charge is then opened by the follow-ups of the next pass)
        if (
          ownersAgreement(volume) &&
          (await endPersonalVolumeFunding(volume.id))
        )
          continue;
        await enforceCourseVolumeFunding(volume);
      } catch (err) {
        logger.warn("sponsored volume funding remains pending", {
          volume_id: volume.id,
          err,
        });
      }
      continue;
    }
    // (nothing is told, decided or recorded about one that is being deleted: its
    //  deletion does the rest)
    if (volume.desired_state === "deleted") {
      try {
        await deleteVolumeAgain(volume);
      } catch (err) {
        logger.warn("couldn't look after the deletion of a volume", {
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
        // (as the volume's own work, so it never runs beside a funding
        //  switch: from this older row it would close the new purchase and
        //  record the site's time again)
        await enqueueComputeWork({
          resource_kind: "volume",
          resource_id: volume.id,
          action: "record_site_usage",
          idempotency_key: `site-usage:${volume.id}:${Date.now()}`,
        });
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
    try {
      await enforceAccountVolumeFunding(volume, config, snapshots);
    } catch (err) {
      await fundingUnknown("volume", volume, err);
    }
  }
}

export async function meterComputeVmPublicEgress() {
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
    // (nothing is metered after the deletion, also while its cleanup isn't done)
    const deletedAt = vmDeletedAt(vm);
    const resourceEnd =
      deletedAt && deletedAt < watermark ? deletedAt : watermark;
    const periodEnd = nextCalendarMonthStartAfter(start);
    const last = resourceEnd < periodEnd ? resourceEnd : periodEnd;
    // (metered past the deletion already, if its time was stored late: only the
    // end is left to record)
    const end = deletedAt && start > deletedAt ? start : last;
    const finalize =
      !!vm.deleted_at && vm.deleted_at <= watermark && end >= vm.deleted_at;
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
export function courseVmNeedsLiveEgressCheck(vm: ComputeVmRow): boolean {
  return (
    // an unknown provider (an old or foreign row) is skipped, never allowed
    // to stop the pass for every other VM
    findManagedComputeProviderCapabilities(vm.provider)?.egressBilled ===
      true &&
    vm.desired_state === "running" &&
    !vm.deleted_at &&
    hasCourseVmFunding(vm) &&
    !!vm.metadata?.billing?.course_funding?.binding
  );
}

async function enforceCourseVmLiveEgress() {
  const candidates = (await listComputeVmsForEgressMetering()).filter(
    courseVmNeedsLiveEgressCheck,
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

export async function reconcileComputeProviderInventory() {
  const inventoryConfig = await getComputeVmConfig();
  const [vms, volumes] = await Promise.all([
    listComputeVmsForInventory(),
    listComputeVolumesForInventory(),
  ]);
  const providerInventory = await listProviderComputeInventory({
    vms,
    volumes,
  });
  const providerKey = (provider: string, id: string) => `${provider}:${id}`;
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
    ...vms.map(({ provider, boot_disk_id }) =>
      providerKey(provider, boot_disk_id),
    ),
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
        const deletable =
          row.observation_count >= 2 &&
          !!row.eligible_delete_at &&
          row.eligible_delete_at <= new Date();
        if (!row.stopped_at) {
          const stopped = await stopOrphanProviderComputeInstance(
            {
              provider: instance.provider,
              resource_id: instance.instance_id,
              resource_name: instance.name,
              region: instance.region,
              zone: instance.zone,
            },
            { beforeDelete: deletable },
          );
          if (stopped) {
            await updateComputeOrphan(row.id, {
              state: "stopped",
              stopped_at: new Date(),
              last_error: null,
            });
            return;
          }
          // (in error, and it may be deleted: below)
        }
        if (deletable) {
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
  // (never fails the pass: each check and reminder stands alone)
  try {
    await remindConflictingInstances(vms.filter(isComputeVmV2));
  } catch (err) {
    logger.warn("managed compute conflicting instance reminders failed", {
      err: `${err}`.slice(0, 300),
    });
  }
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

// `failureState` null leaves the VM's state as it is. `retryAction` retries
// with another action than the failed work's: "reconcile" re-derives what
// to do from the VM as it is then, where replaying the work (e.g. a stop)
// could act on an intent that changed meanwhile.
export class RetryableComputeWorkError extends Error {
  constructor(
    message: string,
    readonly retryAt: Date,
    readonly failureState: "provisioning" | "recovering" | null = "recovering",
    readonly retryAction?: "reconcile",
  ) {
    super(message);
    this.name = "RetryableComputeWorkError";
  }
}

export function computeWorkFailureState(err: unknown) {
  return err instanceof RetryableComputeWorkError
    ? (err.failureState ?? undefined)
    : "failed";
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
    // (replacing its server would lose what isn't saved)
    !cloudHomeEnabled(vm) &&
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

/** A shell test: the home disk is what is mounted at /home/user. (Compared without asking
 * for both first, no disk at all would be the home disk: "readlink -f" has no output for
 * an empty name, and none for a device whose folder is missing.) */
export function homeDiskIsMounted(device: string): string {
  return [
    `home_device=$(readlink -f ${device})`,
    'test -n "$home_device"',
    "mounted=$(findmnt -n -o SOURCE /home/user)",
    'test -n "$mounted"',
    'test "$(readlink -f "$mounted")" = "$home_device"',
  ].join(" && ");
}

export function managedVmReadinessCommand(
  vm: ComputeVmRow,
  expectedHomeDevice?: string,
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
    ...(expectedHomeDevice ? [homeDiskIsMounted(expectedHomeDevice)] : []),
  ].join(" && ");
  return `bash -lc ${shellQuote(checks)}`;
}

async function inspectAndRecordProviderComputeVm(vm: ComputeVmRow) {
  const checkedAt = new Date().toISOString();
  try {
    const observed = await inspectProviderComputeVm(vm);
    const answeredAt = new Date();
    const observedAt = answeredAt.toISOString();
    const updated = await updateComputeVmProviderObservation(vm.id, {
      state: observed.status,
      checked_at: checkedAt,
      observed_at: observedAt,
      instance_generation: vm.instance_generation,
      stopped_at: stoppedAtFrom(vm, observed, observedAt),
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
    if (instanceExists(observed.status)) await recordBootStorage(vm);
    return { ...observed, answeredAt };
  } catch (err) {
    rethrowLeaseLoss(err);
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
  // A provider that deletes the instance on an intentional stop (keeping its
  // disks) has nothing to observe while stopped; provider inventory detects
  // cloud drift independently. An unknown provider (an old or foreign row)
  // is not observed either: its observation would throw and stop the pass
  // for every other VM.
  const capabilities = findManagedComputeProviderCapabilities(vm.provider);
  if (capabilities == null) return false;
  return !(
    !capabilities.stopKeepsInstance &&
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
  timeoutMs = (vm.operating_system ?? "linux") === "windows"
    ? 12 * 60_000
    : 180_000,
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "SSH is not ready";
  const homeVolume = vm.home_volume_id
    ? await getComputeVolumeById(vm.home_volume_id)
    : undefined;
  if (vm.home_volume_id && !homeVolume) {
    throw new Error("managed VM home volume row is missing");
  }
  const expectedHomeDevice = homeVolume
    ? getComputeProviderAdapter(vm.provider).homeVolumeDevicePath(homeVolume)
    : undefined;
  const command = managedVmReadinessCommand(vm, expectedHomeDevice);
  await withComputeVmControllerIdentity(vm, async (identity) => {
    while (Date.now() < deadline) {
      if (!vmReadinessIntentIsRunning(await getComputeVmById(vm.id))) return;
      try {
        await new Promise<void>((resolve, reject) => {
          const socket = net.createConnection({ host, port: 22 });
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error("TCP 22 timeout"));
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
          }),
          { timeout: 15_000 },
        );
        return;
      } catch (err) {
        lastError = `${err}`;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    throw new Error(`SSH readiness timed out: ${lastError}`);
  });
}

export function managedVmReadinessSshArgs(opts: {
  privateKeyPath: string;
  destination: string;
  command: string;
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
  await updateComputeVolume(volume.id, {
    attachment_state: "attached",
    error: null,
    metadata: { ...(volume.metadata ?? {}), attached_device: device },
  });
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
  "public_ip" | "private_ip" | "internal_hostname" | "metadata"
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
    rethrowLeaseLoss(err);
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
  // ("ready" with failures: a write that says the VM is stopped failed)
  if (
    grant.state !== "degraded" &&
    !(grant.state === "ready" && grant.metadata?.sync_failures > 0)
  )
    return false;
  const updated = new Date(grant.updated_at as any).valueOf();
  if (!Number.isFinite(updated)) return false;
  return (
    now - updated <
    projectAccessSyncBackoffMs(grant.metadata?.sync_failures ?? 1)
  );
}

/** Whether a project's SSH config is not known to say what it should: that
 * the VM is stopped (no address), as the project itself confirmed, or, for a
 * running VM, anything but that. After a day, a stopped VM's name (its DNS
 * record goes with the address) is in no cache any more: projects that never
 * confirmed, e.g. as they aren't running, are left alone. (The same in SQL:
 * enqueueComputeReconciliation.) */
const STOPPED_NOTE_RETRY_MS = 24 * 60 * 60_000;
function projectSshConfigOutdated(
  grant: ComputeVmProjectAccessRow,
  vm: { public_ip?: string | null; stopped_at?: Date | null },
  now = Date.now(),
): boolean {
  if (grant.revoked_at) return false;
  const said = grant.metadata?.ssh_config;
  if (vm.public_ip) return said === "stopped" || said === "unknown";
  return (
    said !== "stopped" &&
    now - (vm.stopped_at?.valueOf() ?? now) < STOPPED_NOTE_RETRY_MS
  );
}

export function managedVmProjectAccessNeedsSync(
  vm: Pick<ComputeVmRow, "metadata"> &
    Partial<Pick<ComputeVmRow, "public_ip" | "stopped_at">>,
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
          : grant.state !== "ready" ||
            (vm.public_ip !== undefined &&
              projectSshConfigOutdated(grant, vm, opts.now))) &&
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

/** Without vm.public_ip, projects' SSH config says that the VM is stopped.
 * now: also try projects that are waiting out their backoff, as when the VM
 * starts. waiting: collects the projects left out for that; only: just these.
 * remove: the VM is being deleted, so its entry goes. until: no project is
 * asked after that. retry: not those that confirmed what they are asked for. */
async function syncVmProjectAccess(
  vm: ComputeVmRow,
  enabled: boolean,
  {
    now = false,
    waiting,
    only,
    remove = false,
    until = Infinity,
    retry = false,
  }: {
    now?: boolean;
    waiting?: Set<string>;
    only?: Set<string>;
    remove?: boolean;
    until?: number;
    retry?: boolean;
  } = {},
): Promise<ComputeVmRow> {
  const access = await listComputeVmProjectAccess({
    vm_id: vm.id,
    include_revoked: true,
  });
  const desiredKeys = normalizedProjectAccessKeys(access);
  let next = (await updateVmPatchingMetadata(vm.id, {}, (metadata) => ({
    ...metadata,
    project_ssh_public_keys: desiredKeys,
  })))!;
  if (enabled) {
    await observeVmPhase(next, "sync_project_ssh_authorized_keys", async () =>
      ensureProviderComputeSshAccess(next),
    );
    next = (await updateVmPatchingMetadata(vm.id, {}, (metadata) => ({
      ...metadata,
      project_ssh_provider_key_fingerprint:
        managedVmProjectAccessKeyFingerprint(access),
    })))!;
  }
  for (const grant of access) {
    if (Date.now() >= until) break;
    if (only && !only.has(grant.project_id)) continue;
    const shouldEnableConfig =
      !remove && managedVmProjectConfigShouldBeEnabled(grant);
    if (grant.revoked_at && grant.state === "revoked") continue;
    // (asking again could only lose the confirmation, e.g. by a timeout)
    const said = grant.metadata?.ssh_config;
    const confirmed = remove
      ? said === "none"
      : !grant.revoked_at &&
        !vm.public_ip &&
        grant.state === "ready" &&
        said === "stopped";
    if (retry && confirmed) continue;
    // Another grant may have triggered this pass; a failing one waits out
    // its backoff (the VM-level keys above are already in sync).
    if (!now && projectAccessSyncBackingOff(grant)) {
      waiting?.add(grant.project_id);
      continue;
    }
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
      const said = await observeVmPhase(
        next,
        "sync_project_ssh_config",
        async () =>
          syncManagedVmProjectSshConfig({
            account_id: vm.owner_account_id,
            project_id: grant.project_id,
            vm_id: vm.id,
            vm_name: vm.name,
            hostname: vm.public_hostname,
            enabled: shouldEnableConfig,
            stopped: !vm.public_ip,
          }),
      );
      if (shouldEnableConfig && !vm.public_ip && said?.stopped !== true) {
        // (an older one ignores it, and answers as for any other entry)
        throw new Error(
          "the project didn't confirm that it noted the VM as stopped",
        );
      }
      await updateComputeVmProjectAccessState({
        vm_id: vm.id,
        project_id: grant.project_id,
        state: grant.revoked_at ? "revoked" : "ready",
        error: null,
        ssh_config: !shouldEnableConfig
          ? "none"
          : vm.public_ip
            ? "running"
            : "stopped",
      });
    } catch (err) {
      rethrowLeaseLoss(err);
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
        // The project's access still works if only the note that the VM is
        // stopped is missing, e.g. as the project isn't running either: it is
        // retried, and the VM's next start needs nothing from it.
        state:
          grant.state === "ready" && !grant.revoked_at && !vm.public_ip
            ? "ready"
            : "degraded",
        error: message,
        sync_failed: true,
        ssh_config: "unknown",
      });
    }
  }
  next = (await getComputeVmById(vm.id)) ?? next;
  return next;
}

async function reconcileVmSshAccess(vm: ComputeVmRow): Promise<void> {
  if (vm.state !== "ready" || !vm.public_ip) return;
  await observeVmPhase(vm, "sync_ssh_authorized_keys", async () =>
    ensureProviderComputeSshAccess(vm),
  );
}

/** A ready VM's metadata: the observed runtime, no generation in progress,
 * no start awaiting readiness, no provision failures (its next failures
 * count from zero), and no readiness-loss alert (a later loss alerts
 * again). */
export function readyVmMetadata(
  metadata: ComputeVmRow["metadata"] | undefined,
  runtime: ObservedRuntime,
) {
  const {
    provision_failures: _cleared,
    readiness_lost_alerted_generation: _alerted,
    [START_AWAITING_READY]: _started,
    ...rest
  } = metadata ?? {};
  return {
    ...rest,
    runtime: computeRuntimeMetadata(metadata?.runtime, runtime),
    provider_generation_provisioning: false,
  };
}

async function markReady(vm: ComputeVmRow, runtime: ObservedRuntime) {
  // the start and instance this readiness check is for, as on entry: a stop
  // and new start during the check must not be marked ready by it
  const checkedStart = vm.stop_generation ?? 0;
  const publicIp = runtime.public_ip;
  if (!publicIp) throw new Error("provider VM has no public IPv4 address");
  if (cloudHomeEnabled(vm) && !(await keepServer(vm, paidTimeLeftOf(vm)))) {
    // (its stop went too far: it is deleted, and then the VM starts with a new one)
    return await stopCurrentVm(vm);
  }
  if (
    vm.home_volume_id &&
    getManagedComputeProviderCapabilities(vm.provider).homeVolumeAttach ===
      "after-create"
  ) {
    // idempotent: an attached volume reports its device again, and the
    // mount script leaves a correctly mounted /home alone
    const volume = await getComputeVolumeById(vm.home_volume_id);
    if (!volume) throw new Error("managed VM home volume row is missing");
    await attachAndMountHomeVolume(vm, volume, { public_ip: publicIp });
  }
  try {
    await observeVmPhase(vm, "verify_bootstrap", async () =>
      waitForSsh(vm, publicIp),
    );
  } catch (err) {
    rethrowLeaseLoss(err);
    const current = await getComputeVmById(vm.id);
    if (current && shouldRepairNebiusSshAfterRestart(current, err)) {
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
      await observeVmPhase(repairing, "provider_replace_lost_ssh", async () =>
        replaceProviderComputeInstance(repairing),
      );
      await updateComputeInstance(repairing, {
        deleted: true,
        terminal_reason: "lost_managed_ssh_authorization",
      });
      return await provision(repairing);
    }
    throw err;
  }
  if (cloudHomeEnabled(vm) && !(await homeIsThere(vm, publicIp))) return;
  // Ready only for the start and instance that were checked: written from
  // the locked row, never over an owner's newer stop or start (a start that
  // only changed the shutdown timer just costs one more check). A lock
  // conflict is a plain error, as updateComputeVm's was (no whole-work
  // retry).
  const readyWrite = await updateComputeVmIf(
    vm.id,
    (row) =>
      row.desired_state === "running" &&
      (row.stop_generation ?? 0) === checkedStart &&
      row.instance_generation === vm.instance_generation,
    (row) => ({
      state: "ready",
      public_ip: publicIp,
      metadata: readyVmMetadata(row.metadata, runtime),
      ready_at: new Date(),
      stopped_at: null,
      error: null,
      observed_bootstrap_revision: vm.bootstrap_revision,
      spot_recovery_state:
        row.effective_pricing_model === "spot"
          ? {
              ...(row.spot_recovery_state ?? {}),
              phase: "idle",
              attempt: 0,
              last_recovered_at: new Date().toISOString(),
            }
          : row.spot_recovery_state,
    }),
  );
  if (!readyWrite.applied) {
    const current = readyWrite.vm;
    if (current?.desired_state === "stopped") return await stop(current);
    if (current?.desired_state === "deleted") return await remove(current);
    return;
  }
  let next = readyWrite.vm;
  next = await ensureVmDns(next!);
  next = await syncVmProjectAccess(next!, true, { now: true });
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

/** Before a VM with a cloud /home becomes ready: its files are restored on a new server.
 * False if they can't be, and the VM was stopped for that: it never runs with an empty
 * /home. */
async function homeIsThere(
  vm: ComputeVmRow,
  public_ip: string,
): Promise<boolean> {
  vm = { ...vm, public_ip };
  const outcome = await observeVmPhase(vm, "restore_home", async () =>
    restoreHome(vm),
  );
  switch (outcome.kind) {
    case "failed":
      await stopFailedStart(vm, outcome.message);
      return false;
    case "superseded":
      throw retryThroughReconcile("the VM no longer wants this start", 0);
    case "not-yet": {
      const wait = (outcome.retry_at?.valueOf() ?? 0) - Date.now();
      throw retryThroughReconcile(
        "the VM's /home can't be restored yet",
        Math.max(HOME_RETRY_MS, wait),
      );
    }
  }
  // (the restored files have the logins of the last save, and a stop that was cancelled
  // has taken them away)
  await letUsersIn(vm);
  return true;
}

const HOME_RETRY_MS = 5_000;

async function letUsersIn(vm: ComputeVmRow) {
  // (the keys may have changed during the restore)
  const { metadata, ssh_public_key } = (await getComputeVmById(vm.id)) ?? vm;
  await observeVmPhase(vm, "sync_ssh_authorized_keys", async () =>
    ensureProviderComputeSshAccess({ ...vm, metadata, ssh_public_key }),
  );
}

/** The VM is stopped although its server runs, with the reason shown: its owner decides
 * when to try again. */
async function stopFailedStart(vm: ComputeVmRow, error: string) {
  const { vm: marked, applied } = await updateVmIf(
    vm.id,
    (row) => stillWantsCreate(row, vm),
    (row) => ({
      desired_state: "stopped",
      state: "stopping",
      error,
      metadata: {
        ...(row.metadata ?? {}),
        provision_failures: {
          count: 1,
          last_at: new Date().toISOString(),
          last_error: error,
          error,
          stop_requested: true,
        },
      },
    }),
  );
  if (!applied) {
    throw retryThroughReconcile("the VM no longer wants this start", 0);
  }
  await finishStopAfterProvisionFailures(marked!, error, 1, vm.state);
}

/** For how long (ms) from now somebody pays for the VM's server. */
const paidTimeLeftOf = (vm: ComputeVmRow) => async () => {
  vm = (await getComputeVmById(vm.id)) ?? vm;
  if (hasCourseVmFunding(vm)) {
    const { binding } = vm.metadata!.billing.course_funding;
    return binding ? Date.parse(binding.authorized_until) - Date.now() : 0;
  }
  if (vm.funding_mode === "site-funded") return Infinity;
  const { decision } = await vmFunding(asRunning(vm), new Map());
  return decision.action === "request_drain" ? 0 : Infinity;
};

/** (a VM that is to be stopped has the rate of a stopped one already) */
const asRunning = (vm: ComputeVmRow): ComputeVmRow => ({
  ...vm,
  state: "ready",
  desired_state: "running",
});

/** Before a VM's server is stopped or deleted for good, unless the VM is started
 * again. False if that has to wait, because its cloud /home isn't saved yet: the VM runs
 * on, and the next reconcile comes back here. After true, the server must be deleted,
 * whatever the VM is meant to do by then. */
async function homeIsSaved(vm: ComputeVmRow): Promise<boolean> {
  if (!cloudHomeEnabled(vm)) return true;
  const paidTimeLeft = paidTimeLeftOf(vm);
  if (await serverHoldsHome(vm)) {
    await noteWaitForSave(vm);
    const { status, instance } = await inspectAndRecordProviderComputeVm(vm);
    const hold = await holdOfServer(vm);
    if (status === "missing") {
      await recordLostServerOf(vm);
    } else if (hold === "held") {
      await switchOffHeldServer(vm, status === "stopped");
      return false;
    } else if (status === "stopped") {
      // Shut down by its user, or by the provider: it is started again to save its
      // files. Not if nobody pays for that: then they can't be saved. (But one that was
      // held, and that an admin keeps, was switched off by CoCalc.)
      const paid =
        hold === "kept"
          ? Infinity
          : await paidTimeLeft().catch((err) => {
              rethrowLeaseLoss(err);
              logger.warn(
                "can't find out who pays for a VM that was shut down",
                { vm_id: vm.id, err: `${err}` },
              );
              return undefined;
            });
      if (paid === undefined) return false;
      if (paid > 0) {
        await startProviderComputeVm(vm);
        throw retryThroughReconcile(
          "the VM was shut down; it runs again until its /home is saved",
          15_000,
        );
      }
    } else {
      vm = await atItsAddress(vm, instance?.public_ip || null);
    }
  }
  let asked = false;
  const began = Date.now();
  const goesOn = setInterval(() => {
    if (Date.now() - began < LAST_SAVE_MAX_MS) saveGoesOn(vm).catch(() => {});
  }, SAVE_GOES_ON_MS);
  const outcome = await observeVmPhase(vm, "save_home", async () =>
    finalSave(vm, {
      usd_per_hour: Number(vmHourlyRate(asRunning(vm))),
      paidTimeLeft,
      stillWanted: async () => {
        asked = true;
        const row = await getComputeVmById(vm.id);
        return (
          !!row &&
          row.desired_state !== "running" &&
          row.instance_generation === vm.instance_generation
        );
      },
    }),
  ).finally(() => clearInterval(goesOn));
  if (outcome === "stop") {
    await saveIsOver(vm);
    return true;
  }
  if (outcome === "held") {
    await switchOffHeldServer(vm);
    return false;
  }
  if (outcome === "undecided") await noteBucketUnread(vm);
  else await saveGoesOn(vm);
  if (outcome === "cancelled") {
    throw retryThroughReconcile("the VM's stop was cancelled", 0);
  }
  const instance = `${vm.id}:${vm.instance_generation}`;
  const last = letInAt.get(instance) ?? 0;
  if (asked || Date.now() - last >= LET_IN_AGAIN_MS) {
    // (its programs were ended, and only the hub could get in)
    try {
      await letUsersIn(vm);
      letInAt.set(instance, Date.now());
    } catch (err) {
      rethrowLeaseLoss(err);
      letInAt.delete(instance);
      logger.warn("could not let the users of a VM in again; retried", {
        vm: vm.id.slice(0, 8),
        err: `${err}`.slice(0, 300),
      });
    }
  }
  return false;
}

/** Until an admin has looked at a server its files stay as they are, on its disk. That can
 * take days, so it doesn't run on meanwhile, for nothing or at its owner's cost: it is
 * switched off, and its charge ends then, as by any stop. If that fails it is tried again,
 * and after an hour admins are told, as for any stop. */
async function switchOffHeldServer(vm: ComputeVmRow, off = false) {
  if (!off) {
    await observeVmPhase(vm, "provider_stop", async () =>
      stopProviderComputeVm(vm),
    );
  }
  vm = (await getComputeVmById(vm.id)) ?? vm;
  if (vm.error !== HELD_SERVER_MESSAGE) {
    await updateComputeVm(vm.id, { error: HELD_SERVER_MESSAGE });
  }
  if (!billedAs(vm, "stopped") || owedStop(vm)) {
    const at = observedStopAt(vm) ?? new Date();
    await settleStop((await recordStop(vm, at)).vm);
  }
  await saveGoesOn(vm);
}

/** The VM, with the address that the provider says its server has now. The row's can be
 * missing: a server that was shut down gets it back only once the VM is ready. Null if
 * the server has none, whatever the row says. */
async function atItsAddress(
  vm: ComputeVmRow,
  public_ip: string | null,
): Promise<ComputeVmRow> {
  if (public_ip === vm.public_ip) return vm;
  if (public_ip && !vm.public_ip) {
    // (also for "save now" while the stop waits)
    await updateVmIf(
      vm.id,
      (row) => sameRequest(vm, row) && !row.public_ip,
      () => ({ public_ip }),
    );
  } else {
    logger.warn("a VM's server has another address than its row", {
      vm: vm.id.slice(0, 8),
      expected: vm.public_ip,
      public_ip,
    });
  }
  return { ...vm, public_ip };
}

/** When users were let in again while a stop waits. Now and then again: this hub may
 * not know that another one has thrown them out since. */
const letInAt = new Map<string, number>();
const LET_IN_AGAIN_MS = 5 * 60_000;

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

function provisionFailedError(attempts: number, err: unknown): string {
  return `could not start after ${attempts} attempts: ${`${err}`.slice(0, 1000)}`;
}

// A VM that cannot be brought up is not retried forever at reconcile pace:
// after PROVISION_FAILURE_LIMIT spaced, non-retryable failures it is stopped
// with the error shown. Both a provision and reconcile's readiness check of a
// running instance count, through countProvisionFailures. The count resets
// when the VM becomes ready and when a new start request begins. Retryable
// work, spot-capacity recovery and ComputeCapacityError keep their own
// handling.
async function provision(
  vm: ComputeVmRow,
  opts?: { providerConfirmedMissing?: boolean },
) {
  // (a ComputeCapacityError never fails here: provisionOnce stops the VM)
  return await countProvisionFailures(vm, () => provisionOnce(vm, opts));
}

// Deployment gate, off unless set to "1": an owner's in-place restart of a
// VM that was ready before counts as a bring-up (START_AWAITING_READY), so a
// restart that never comes up reaches the give-up. Off, for every funding
// mode, until a stop can be settled across a later start: a restart may
// already be billed as running (e.g. after a funding switch while meant to
// run), and a give-up whose stopped billing is retried later would bill
// that stopped time at the running rate. Off, such a restart only alerts,
// as before; a first boot and a replacement generation still give up.
export const PER_START_GIVE_UP_ENV = "COCALC_COMPUTE_PER_START_GIVE_UP";

export function perStartGiveUpEnabled(): boolean {
  return process.env[PER_START_GIVE_UP_ENV] === "1";
}

// The current generation is being brought up: the VM never became ready, a
// new generation (a replacement instance) is being provisioned, or (only
// with the per-start gate on) an owner's new start has not become ready yet
// (START_AWAITING_READY, set by the start's own write and cleared when
// ready). A session that was ready in this start and then lost its
// readiness is not.
export function bringingUpCurrentGeneration(
  vm: Pick<ComputeVmRow, "ready_at" | "metadata">,
): boolean {
  return (
    !vm.ready_at ||
    vm.metadata?.provider_generation_provisioning === true ||
    (perStartGiveUpEnabled() && vm.metadata?.[START_AWAITING_READY] === true)
  );
}

async function countProvisionFailures<T>(
  vm: ComputeVmRow,
  attempt: () => Promise<T>,
): Promise<T | void> {
  // the start this attempt belongs to: an owner's stop or new start moves it
  const startEpoch = vm.stop_generation ?? 0;
  try {
    return await attempt();
  } catch (err) {
    if (
      err instanceof RetryableComputeWorkError ||
      err instanceof ComputeWorkLeaseLostError
    ) {
      throw err;
    }
    const current = (await getComputeVmById(vm.id)) ?? vm;
    if (current.desired_state !== "running") throw err;
    if (!bringingUpCurrentGeneration(current)) {
      // never stopped automatically: the session (and its billing) stays
      await alertReadinessLost(current, err);
      throw err;
    }
    // The count, and at the limit the stop request, in one conditional
    // write, decided from the locked row: only while it is the same start
    // (stop_generation unchanged since the attempt began), the same instance
    // generation, still bringing it up and still meant to run. A stop or a
    // new start meanwhile never inherits this failure: nothing is written,
    // and the error propagates as any failed attempt's does.
    const now = Date.now();
    let decision: ReturnType<typeof provisionFailureDecision> | undefined;
    let error = "";
    const { vm: counted, applied } = await updateVmIf(
      vm.id,
      (row) => {
        if (
          row.desired_state !== "running" ||
          (row.stop_generation ?? 0) !== startEpoch ||
          row.instance_generation !== current.instance_generation ||
          !bringingUpCurrentGeneration(row)
        ) {
          return false;
        }
        decision = provisionFailureDecision(
          row.metadata?.provision_failures,
          now,
        );
        return decision.counted;
      },
      (row) => {
        const failures = {
          count: decision!.count,
          last_at: new Date(now).toISOString(),
          last_error: `${err}`.slice(0, 1000),
        };
        if (!decision!.giveUp) {
          return {
            metadata: { ...(row.metadata ?? {}), provision_failures: failures },
          };
        }
        // The give-up's intent, nothing terminal yet: desired "stopped" with
        // the reason shown, and the mark that the stop is under way.
        error = provisionFailedError(decision!.count, err);
        return {
          desired_state: "stopped",
          state: "stopping",
          error,
          metadata: {
            ...(row.metadata ?? {}),
            provision_failures: { ...failures, stop_requested: true },
          },
        };
      },
    );
    if (!applied || !decision?.giveUp) throw err;
    logger.warn("managed compute VM could not be provisioned; stopping it", {
      vm: vm.id.slice(0, 8),
      provider: vm.provider,
      attempts: decision.count,
      err: `${err}`.slice(0, 300),
    });
    return await finishStopAfterProvisionFailures(
      counted!,
      error,
      decision.count,
      current.state,
    );
  }
}

// A lock conflict (deadlock or serialization failure) in a conditional VM
// update is transient: the work is retried shortly, and never counted as a
// provision failure.
const TRANSIENT_LOCK_SQLSTATES = new Set(["40P01", "40001"]);

function isTransientLockConflict(err: unknown): boolean {
  return TRANSIENT_LOCK_SQLSTATES.has(`${(err as any)?.code ?? ""}`);
}

function retryableLockConflict(err: unknown): unknown {
  return isTransientLockConflict(err)
    ? new RetryableComputeWorkError(
        `managed compute VM update conflicted with another transaction: ${err}`,
        new Date(Date.now() + 2_000),
      )
    : err;
}

async function updateVmIf(
  ...args: Parameters<typeof updateComputeVmIf>
): ReturnType<typeof updateComputeVmIf> {
  try {
    return await updateComputeVmIf(...args);
  } catch (err) {
    throw retryableLockConflict(err);
  }
}

// updateComputeVm, with the metadata keys this code owns patched on the
// locked current row: a concurrent write to its other keys (e.g. an owner's
// new start, which resets the failure count and marks the start) is kept,
// never overwritten with a copy read before an await.
// A lock conflict here propagates as a plain error, as updateComputeVm's
// did: never a retryable one, which would replay the whole work (a funding
// transition, a stop) after a newer intent such as a delete or a start.
async function updateVmPatchingMetadata(
  id: string,
  updates: Partial<ComputeVmRow>,
  patch: (
    metadata: NonNullable<ComputeVmRow["metadata"]>,
  ) => ComputeVmRow["metadata"],
): Promise<ComputeVmRow | undefined> {
  const { vm } = await updateComputeVmIf(
    id,
    () => true,
    (row) => ({ ...updates, metadata: patch(row.metadata ?? {}) }),
  );
  return vm;
}

// The VM's billing.* keys from `billing`, patched on the locked row (see
// updateVmPatchingMetadata): funding and enforcement write only these.
async function updateVmPatchingBilling(
  id: string,
  updates: Partial<ComputeVmRow>,
  billing: (current: Record<string, any>) => Record<string, any>,
): Promise<ComputeVmRow | undefined> {
  return await updateVmPatchingMetadata(id, updates, (metadata) => ({
    ...metadata,
    billing: {
      ...(metadata.billing ?? {}),
      ...billing(metadata.billing ?? {}),
    },
  }));
}

// Admin alerts of the VM work paths are only queued on the VM
// (metadata.pending_alerts), in a locked write, never sent there: a send can
// hang or fail, and no stop, start or delete waits on it. The maintenance
// pass delivers them (deliverQueuedComputeAlerts). Each is keyed by its
// occurrence (the generation and what distinguishes it: a ready session, a
// create attempt, an instance), and its subject names the same, since
// subjects are deduplicated for a day: a delivered occurrence is recorded
// by its key (metadata.delivered_alerts), and never suppresses another.
interface QueuedComputeAlert {
  key: string;
  subject: string;
  body: string;
  queued_at: string;
  /** failed sends so far, and when the next one is due (backoff) */
  attempts?: number;
  next_attempt_at?: string;
}

const DELIVERED_ALERTS_KEPT = 50;

function queuedAlerts(vm: Pick<ComputeVmRow, "metadata">) {
  return (vm.metadata?.pending_alerts ?? []) as QueuedComputeAlert[];
}

function computeAlert(
  vm: Pick<ComputeVmRow, "instance_generation">,
  kind: string,
  alert: { subject: string; body: string },
  occurrence?: string,
): QueuedComputeAlert {
  return {
    key: `${kind}:${vm.instance_generation}:${occurrence ?? ""}`,
    subject: `${alert.subject} (generation ${vm.instance_generation}${
      occurrence ? `, ${occurrence}` : ""
    })`,
    body: alert.body,
    queued_at: new Date().toISOString(),
  };
}

// (neither queued nor delivered yet)
function alertIsNew(
  row: Pick<ComputeVmRow, "metadata">,
  alert: QueuedComputeAlert,
): boolean {
  const delivered: string[] = row.metadata?.delivered_alerts ?? [];
  return (
    !delivered.includes(alert.key) &&
    !queuedAlerts(row).some((a) => a.key === alert.key)
  );
}

/** The row's metadata with the alert queued, unless that occurrence is
 * already queued or delivered: for use inside a locked write. */
function withQueuedAlert(
  row: Pick<ComputeVmRow, "metadata">,
  alert: QueuedComputeAlert,
): ComputeVmRow["metadata"] {
  if (!alertIsNew(row, alert)) return row.metadata ?? {};
  return {
    ...(row.metadata ?? {}),
    pending_alerts: [...queuedAlerts(row), alert],
  };
}

// Queues an alert in its own locked write (a failure propagates: the work
// is retried, and queues it then).
async function alertOncePerGeneration(
  vm: ComputeVmRow,
  kind: string,
  alert: { subject: string; body: string },
  occurrence?: string,
) {
  const queued = computeAlert(vm, kind, alert, occurrence);
  await updateVmIf(
    vm.id,
    (row) => alertIsNew(row, queued),
    (row) => ({ metadata: withQueuedAlert(row, queued) }),
  );
}

export const QUEUED_ALERT_DELIVERY_BATCH = 100;
export const QUEUED_ALERT_SEND_TIMEOUT_MS = 30_000;
// (about one maintenance tick, then doubling)
const QUEUED_ALERT_BACKOFF_MS = 15_000;
const QUEUED_ALERT_BACKOFF_MAX_MS = 60 * 60_000;
// sends that may still be running (a send past its time limit keeps its
// place here until it settles, and is not sent again meanwhile)
const alertSendsInFlight = new Set<string>();

/** The maintenance pass's delivery of queued VM alerts: deleted and expired
 * VMs included (an alert queued by a delete is still sent), the ones due
 * first. Each send has a time limit, and one that fails or hangs does not
 * hold up the others: a failed alert is tried again after a backoff (so
 * failing ones do not fill every batch), and one past its time limit is not
 * sent again until it settles (then it records its own outcome). A
 * delivered alert leaves the queue, recorded by its key. */
export async function deliverQueuedComputeAlerts(
  limit = QUEUED_ALERT_DELIVERY_BATCH,
  sendTimeoutMs = QUEUED_ALERT_SEND_TIMEOUT_MS,
): Promise<number> {
  let delivered = 0;
  // (the ones still being sent are left out before the limit applies, so
  // hung sends never take a batch's places from the others)
  for (const vm of await listComputeVmsWithQueuedAlerts(limit, [
    ...alertSendsInFlight,
  ])) {
    for (const alert of queuedAlerts(vm)) {
      const due = Date.parse(alert.next_attempt_at ?? "");
      if (Number.isFinite(due) && due > Date.now()) continue;
      const inFlight = `${vm.id}:${alert.key}`;
      if (alertSendsInFlight.has(inFlight)) continue;
      alertSendsInFlight.add(inFlight);
      const sending = adminAlert({
        subject: alert.subject,
        body: alert.body,
        dedupMinutes: 24 * 60,
        dedupBySubject: true,
        errorOnFail: true,
      })
        .then(
          async () => {
            await recordQueuedAlert(vm.id, alert, true);
            return true;
          },
          async (err) => {
            logger.warn("managed compute admin alert failed; retried later", {
              vm: vm.id.slice(0, 8),
              subject: alert.subject,
              err: `${err}`.slice(0, 300),
            });
            await recordQueuedAlert(vm.id, alert, false);
            return false;
          },
        )
        .finally(() => alertSendsInFlight.delete(inFlight));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const sent = await Promise.race([
        sending,
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), sendTimeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (sent) delivered += 1;
    }
  }
  return delivered;
}

// A delivered alert leaves the queue (recorded by its key); a failed one
// gets its next attempt, later each time. (A record that cannot be written
// leaves it queued: a later send is dropped by the subject dedup.)
async function recordQueuedAlert(
  vmId: string,
  alert: QueuedComputeAlert,
  delivered: boolean,
) {
  try {
    await updateComputeVmIf(
      vmId,
      (row) => queuedAlerts(row).some((a) => a.key === alert.key),
      (row) => {
        const { pending_alerts: _queue, ...metadata } = row.metadata ?? {};
        const queue = queuedAlerts(row).flatMap((a) => {
          if (a.key !== alert.key) return [a];
          if (delivered) return [];
          const attempts = (a.attempts ?? 0) + 1;
          const backoff = Math.min(
            QUEUED_ALERT_BACKOFF_MAX_MS,
            QUEUED_ALERT_BACKOFF_MS * 2 ** (attempts - 1),
          );
          return [
            {
              ...a,
              attempts,
              next_attempt_at: new Date(Date.now() + backoff).toISOString(),
            },
          ];
        });
        return {
          metadata: {
            ...metadata,
            ...(queue.length ? { pending_alerts: queue } : {}),
            ...(delivered
              ? {
                  delivered_alerts: [
                    ...(row.metadata?.delivered_alerts ?? []),
                    alert.key,
                  ].slice(-DELIVERED_ALERTS_KEPT),
                }
              : {}),
          },
        };
      },
    );
  } catch (err) {
    logger.warn("could not record a queued admin alert's outcome", {
      vm: vmId.slice(0, 8),
      err: `${err}`.slice(0, 300),
    });
  }
}

// Once per generation, until the VM is ready again (readyVmMetadata); each
// ready session's loss is its own alert.
async function alertReadinessLost(vm: ComputeVmRow, err: unknown) {
  logger.warn("managed compute VM that was ready lost its readiness", {
    vm: vm.id.slice(0, 8),
    provider: vm.provider,
    err: `${err}`.slice(0, 300),
  });
  await alertOncePerGeneration(
    vm,
    "readiness_lost_alerted_generation",
    {
      subject: `Managed compute VM lost readiness: ${vm.id}`,
      body: `VM ${vm.id} (${vm.provider}, generation ${vm.instance_generation}) was ready, and its readiness check now fails. It is left running and billed; it is not stopped automatically. Last error: ${`${err}`.slice(0, 1000)}`,
    },
    vm.ready_at ? `ready at ${new Date(vm.ready_at).toISOString()}` : undefined,
  );
}

// A give-up still unfinished (its stopped billing still pending) this long
// after it began alerts the admins, once per generation: checked by every
// reconcile of the marked VM before anything else (so neither a failing
// provider inspection nor a stop the provider still reports in progress
// skips it), whether that reconcile then finishes it or not. Reconcile
// retries it whenever it next reaches the VM, and its open purchase is closed
// at the first successful retry; under a persistent failure, nothing else
// bounds how long that purchase stays open.
export const GIVE_UP_PENDING_ALERT_MS = 60 * 60_000;

// (true if this call sent it)
async function alertGiveUpStillPending(
  vm: ComputeVmRow,
  failedAt: unknown,
  err: unknown,
): Promise<boolean> {
  const since = Date.parse(`${failedAt ?? ""}`);
  if (!Number.isFinite(since) || Date.now() - since < GIVE_UP_PENDING_ALERT_MS)
    return false;
  // Once per give-up: the mark is on the give-up's own marker (gone with it,
  // and with a new start's reset), set before sending and cleared if the
  // send fails.
  const thisGiveUp = (row: ComputeVmRow) =>
    row.metadata?.provision_failures?.stop_requested === true &&
    `${row.metadata.provision_failures.last_at ?? ""}` === `${failedAt}`;
  const withMark = (row: ComputeVmRow, sent: boolean) => {
    const { alerted_unfinished: _mark, ...failures } =
      row.metadata!.provision_failures;
    return {
      metadata: {
        ...(row.metadata ?? {}),
        provision_failures: sent
          ? { ...failures, alerted_unfinished: true }
          : failures,
      },
    };
  };
  try {
    const { applied } = await updateVmIf(
      vm.id,
      (row) =>
        thisGiveUp(row) &&
        row.metadata!.provision_failures.alerted_unfinished !== true,
      (row) => withMark(row, true),
    );
    if (!applied) return false;
  } catch (markErr) {
    rethrowLeaseLoss(markErr);
    logger.warn("could not mark an unfinished give-up's alert", {
      vm: vm.id.slice(0, 8),
      err: `${markErr}`.slice(0, 300),
    });
    return false;
  }
  const givenUpAt = new Date(since).toISOString();
  try {
    await adminAlert({
      subject: `Managed compute VM stop after provision failures still unfinished: ${vm.id} (generation ${vm.instance_generation}, given up at ${givenUpAt})`,
      body: `VM ${vm.id.slice(0, 8)} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider}, generation ${vm.instance_generation}) was given up at ${givenUpAt}, and its stop (its stopped billing) has not been finished since; its open purchase stays open until that succeeds. Last error: ${`${err}`.slice(0, 1000)}`,
      dedupMinutes: 24 * 60,
      dedupBySubject: true,
      errorOnFail: true,
    });
    return true;
  } catch (alertErr) {
    logger.warn("could not alert about an unfinished give-up", {
      vm: vm.id.slice(0, 8),
      err: `${alertErr}`.slice(0, 300),
    });
    try {
      await updateVmIf(
        vm.id,
        (row) =>
          thisGiveUp(row) &&
          row.metadata!.provision_failures.alerted_unfinished === true,
        (row) => withMark(row, false),
      );
    } catch (clearErr) {
      rethrowLeaseLoss(clearErr);
      logger.warn("could not clear an unfinished give-up's alert mark", {
        vm: vm.id.slice(0, 8),
        err: `${clearErr}`.slice(0, 300),
      });
    }
    return false;
  }
}

/** Maintenance sweep, independent of reconcile (which may never get as far
 * as the VM, e.g. while its provider inspection keeps failing): alerts for
 * every give-up still unfinished past GIVE_UP_PENDING_ALERT_MS. */
export async function alertUnfinishedComputeGiveUps(): Promise<number> {
  let alerted = 0;
  for (const vm of await listComputeVmsWithUnfinishedGiveUp()) {
    const failures = vm.metadata?.provision_failures;
    if (failures?.alerted_unfinished === true) continue;
    if (
      await alertGiveUpStillPending(
        vm,
        failures?.last_at,
        vm.error ?? failures?.last_error,
      )
    ) {
      alerted += 1;
    }
  }
  return alerted;
}

// A give-up without a confirmed instance id: the provider uses provisional
// ids and never reported one, so an instance may exist that inspection
// cannot see (and a stop cannot reach).
async function alertUnconfirmedInstance(vm: ComputeVmRow) {
  const instanceName =
    vm.metadata?.provider_instance_name ?? vm.provider_instance_id;
  await alertOncePerGeneration(vm, "unconfirmed_instance_alerted_generation", {
    subject: `Managed compute VM gave up without a confirmed provider instance: ${vm.id}`,
    body: `VM ${vm.id.slice(0, 8)} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider} ${vm.region}, generation ${vm.instance_generation}) was stopped after failed provisioning, but the provider never reported an instance id. An instance named '${instanceName}' may exist; check the provider console.`,
  });
}

// A provider create of the VM's current generation, recorded on the VM
// (metadata.provider_create) right before the provider's create request is
// sent (inside the provider's create: `beforeSend`):
//   "pending": sent; whether the provider accepted it, and which instance id
//     it assigned, is not known. The provider may have accepted it and its
//     answer, or the write of the id it assigned, been lost.
//   "confirmed": the id the provider assigned is the VM's
//     provider_instance_id.
//   "absent": the provider refused the create (no capacity), or a lookup by
//     the instance's name, started PROVIDER_CREATE_SETTLE_MS or more after
//     the create was sent, found no instance.
// While a create is pending, provider_instance_id is the provisional name
// or the previous generation's id: an inspection, a stop or a delete by that
// id cannot reach the instance the create made, and another create could
// make a second instance. So before any of them, the instance is found by
// its name, where the create was sent (resolveProviderCreate). A pending
// create is never replaced by another attempt's.
export interface ProviderCreateMarker {
  generation: number;
  provider: string;
  name: string;
  state: "pending" | "confirmed" | "absent";
  requested_at: string;
  /** where the create was sent: the instance is looked up there (a GCP
   * create without a zone cannot be: its lookup fails, alerts and is
   * retried, never "none") */
  region: string;
  zone?: string | null;
  /** the provider account (GCP project, Nebius parent project) */
  account?: string | null;
  /** provider_instance_id when the create was sent */
  prior_instance_id: string;
  /** the provider answered the create */
  accepted_at?: string;
  instance_id?: string;
  resolved_at?: string;
  resolved_by?: "create" | "name" | "refusal";
}

/** The VM's create, if it is pending. Also one of an earlier generation:
 * a generation bumped while a create was pending (a funding cutover) does
 * not make its instance any less real, and it carries the same name. */
export function unresolvedProviderCreate(
  vm: Pick<ComputeVmRow, "instance_generation" | "metadata">,
): ProviderCreateMarker | undefined {
  const marker = vm.metadata?.provider_create as
    | ProviderCreateMarker
    | undefined;
  return marker?.state === "pending" &&
    marker.generation <= vm.instance_generation
    ? marker
    : undefined;
}

function withProviderCreate(
  row: ComputeVmRow,
  marker: ProviderCreateMarker,
): ComputeVmRow["metadata"] {
  return { ...(row.metadata ?? {}), provider_create: marker };
}

// A retry of work that waits on (or follows) a pending create's resolution:
// through reconcile, which re-derives the intent, never a replay of the
// work itself; the VM's state is left as it is.
function retryThroughReconcile(message: string, delayMs: number) {
  return new RetryableComputeWorkError(
    message,
    new Date(Date.now() + delayMs),
    null,
    "reconcile",
  );
}

/** What identifies one start of a VM. */
type StartAttempt = Pick<
  ComputeVmRow,
  "instance_generation" | "stop_generation"
>;

// The VM, as it is now, still wants the create this attempt was started
// for: meant to run, not deleted or expired, the same start (stop_generation
// moves with each owner stop and start) and the same generation.
function stillWantsCreate(row: ComputeVmRow, attempt: StartAttempt): boolean {
  return (
    row.desired_state === "running" &&
    !row.deleted_at &&
    !(row.expires_at && row.expires_at.valueOf() <= Date.now()) &&
    (row.stop_generation ?? 0) === (attempt.stop_generation ?? 0) &&
    row.instance_generation === attempt.instance_generation
  );
}

// Written right before the create request is sent, in the provider account
// of the credentials the create uses; refused (so nothing is sent) while an
// earlier create is still pending, or once the VM no longer wants this
// create (then reconcile follows its intent).
async function markProviderCreatePending(
  vm: ComputeVmRow,
  account: string | undefined,
  // the start and generation this attempt began (not of a row read since)
  attempt: StartAttempt,
): Promise<ProviderCreateMarker> {
  const marker: ProviderCreateMarker = {
    generation: attempt.instance_generation,
    provider: vm.provider,
    name: providerComputeInstanceName(vm),
    state: "pending",
    requested_at: new Date().toISOString(),
    region: vm.region,
    zone: vm.zone ?? null,
    account: account ?? null,
    prior_instance_id: vm.provider_instance_id,
  };
  const { vm: marked, applied } = await updateVmIf(
    vm.id,
    (row) => stillWantsCreate(row, attempt) && !unresolvedProviderCreate(row),
    (row) => ({ metadata: withProviderCreate(row, marker) }),
  );
  if (!applied || !marked) {
    throw retryThroughReconcile(
      marked && unresolvedProviderCreate(marked)
        ? `an earlier create is still unresolved; no other is sent`
        : `the VM no longer wants this create (stopped, deleted, restarted or replaced); nothing was sent`,
      marked && unresolvedProviderCreate(marked) ? 5_000 : 0,
    );
  }
  return marker;
}

// This attempt's create, refused by the provider (no capacity): it made no
// instance. Only this attempt's own mark is resolved.
async function markProviderCreateRefused(
  vm: ComputeVmRow,
  sent: ProviderCreateMarker | undefined,
) {
  if (!sent) return; // refused before anything was sent
  await updateVmIf(
    vm.id,
    (row) => unresolvedProviderCreate(row)?.requested_at === sent.requested_at,
    (row) => ({
      metadata: withProviderCreate(row, {
        ...unresolvedProviderCreate(row)!,
        state: "absent",
        resolved_at: new Date().toISOString(),
        resolved_by: "refusal",
      }),
    }),
  );
}

// A database error that a retry a moment later can succeed past: a lock
// conflict (deadlock or serialization failure) or a lost connection.
const TRANSIENT_CONNECTION_ERROR_CODES = new Set([
  "57P01",
  "57P02",
  "57P03",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
]);

export function isTransientDatabaseError(err: unknown): boolean {
  const code = `${(err as any)?.code ?? ""}`;
  return (
    TRANSIENT_LOCK_SQLSTATES.has(code) ||
    TRANSIENT_CONNECTION_ERROR_CODES.has(code) ||
    // connection exceptions
    code.startsWith("08") ||
    /connection terminated|timeout exceeded when trying to connect/i.test(
      `${(err as any)?.message ?? ""}`,
    )
  );
}

export const ACCEPTED_CREATE_WRITE_ATTEMPTS = 5;
const ACCEPTED_CREATE_WRITE_BACKOFF_MS = 100;

// The provider accepted a create: the id it assigned goes on the VM first,
// before anything else that can fail after the provider's answer (the work
// heartbeat included), so that reconcile, a stop and a give-up reach this
// instance. A transient database error is retried here, in place, and is
// never counted as a provision failure; if every attempt fails, the work is
// retried through reconcile (uncounted), the create stays pending, and the
// instance is found by its name.
// The write is fenced on the generation the create was for, and on the VM's
// instance id still being the one from before the create (or this one): it
// never writes into a newer generation, or over an id recorded since.
// It is the one write made even after the work lease was lost: the id the
// provider assigned for this generation is a fact, which whoever holds the
// work next needs (and would otherwise have to look up by name). Then the
// lease loss is rethrown, and nothing further is done.
// A late answer (the create was already resolved otherwise, e.g. marked
// absent; the VM is no longer meant to run; or the lease was lost) also
// queues a reconcile (a delete, for a VM being deleted), so that the
// instance is stopped, deleted, or brought up as the VM's intent is then.
async function recordAcceptedCreate(
  vm: ComputeVmRow,
  runtime: Pick<HostRuntime, "instance_id"> & { scope_account?: string },
  sent: ProviderCreateMarker | undefined,
): Promise<ComputeVmRow | undefined> {
  // the VM as it was before the create was sent
  const generation = vm.instance_generation;
  const priorInstanceId = vm.provider_instance_id;
  const assigned = runtime.instance_id || undefined;
  const acceptedAt = new Date().toISOString();
  let markerBefore: ProviderCreateMarker | undefined;
  // "recorded": this attempt's create, on the VM; "already": the VM has
  // this id; "conflict": another attempt's create is the VM's (or the VM
  // moved on), and this instance is kept aside for cleanup; "none": no id
  // to record, and the create is not this attempt's any more
  let outcome = "none" as
    | "recorded"
    | "already"
    | "conflict"
    | "unrecorded"
    | "none";
  // this attempt's instance: where its create was sent (or, adopted with
  // no create sent, the VM's placement), in the account of the credentials
  // the create used
  const account = sent?.account ?? runtime.scope_account ?? null;
  const attemptInstance = (row: ComputeVmRow) =>
    instanceIdentity({
      instance_id: assigned ?? "",
      account,
      region: sent?.region ?? row.region,
      zone: sent ? sent.zone : row.zone,
    });
  let result: Awaited<ReturnType<typeof updateComputeVmIf>> | undefined;
  for (let attempt = 1; !result; attempt += 1) {
    try {
      result = await withoutComputeWorkLease(() =>
        updateComputeVmIf(
          vm.id,
          () => true,
          (row) => {
            markerBefore = row.metadata?.provider_create;
            // Fenced on this attempt (its pending mark, by the time it was
            // sent), the generation, and the VM's id still being the one
            // from before the create: a late answer never replaces a newer
            // attempt's mark or id.
            const thisAttempt = sent
              ? markerBefore?.requested_at === sent.requested_at
              : !unresolvedProviderCreate(row); // (adopted: none was sent)
            if (
              thisAttempt &&
              row.instance_generation === generation &&
              (row.provider_instance_id === priorInstanceId ||
                (!!assigned && row.provider_instance_id === assigned))
            ) {
              outcome = "recorded";
              // (an instance recorded as conflicting that becomes the VM's,
              // e.g. adopted by the provider's create, is no longer one)
              const own = assigned
                ? withoutConflictingInstance(row, attemptInstance(row))
                : row;
              return {
                ...(assigned ? { provider_instance_id: assigned } : {}),
                metadata: withProviderCreate(own, {
                  ...(sent ?? {
                    generation,
                    provider: row.provider,
                    name: providerComputeInstanceName(row),
                    state: "pending",
                    requested_at: acceptedAt,
                    region: row.region,
                    zone: row.zone ?? null,
                    account,
                    prior_instance_id: priorInstanceId,
                  }),
                  accepted_at: acceptedAt,
                  // without an id, the create is accepted but unresolved
                  ...(assigned
                    ? {
                        state: "confirmed",
                        instance_id: assigned,
                        resolved_at: acceptedAt,
                        resolved_by: "create",
                      }
                    : {}),
                }),
              };
            }
            if (!assigned) {
              outcome = "none";
              return {};
            }
            // (a GCP id is its name: the same id in another zone, or in
            // another project, is another instance)
            const conflict = attemptInstance(row);
            if (isVmOwnInstance(row, conflict)) {
              outcome = "already";
              const own = withoutConflictingInstance(row, conflict);
              return own === row ? {} : { metadata: own.metadata };
            }
            const zone = conflict.zone;
            // An instance whose name is unique only per zone, without a
            // zone, cannot be told apart from the VM's own: not recorded
            // (only alerted).
            // (the alert is queued in the same write)
            if (zone == null && instanceNamesUniquePerZone(row)) {
              outcome = "unrecorded";
              return {
                metadata: withQueuedAlert(
                  row,
                  conflictingInstanceAlert(row, {
                    ...conflict,
                    recorded: false,
                  }),
                ),
              };
            }
            outcome = "conflict";
            // (recorded again, not twice; the same id in another zone is
            // another instance, and stays recorded)
            const without = withoutConflictingInstance(row, conflict);
            return {
              metadata: withQueuedAlert(
                {
                  metadata: {
                    ...without.metadata,
                    conflicting_instances: [
                      ...conflictingInstances(without),
                      {
                        ...conflict,
                        generation,
                        requested_at: sent?.requested_at ?? acceptedAt,
                        recorded_at: acceptedAt,
                      },
                    ],
                  },
                },
                conflictingInstanceAlert(row, { ...conflict, recorded: true }),
              ),
            };
          },
        ),
      );
    } catch (err) {
      const transient = isTransientDatabaseError(err);
      if (!transient || attempt >= ACCEPTED_CREATE_WRITE_ATTEMPTS) {
        requireCurrentComputeWorkLease();
        if (!transient) throw err;
        throw retryThroughReconcile(
          `could not record the instance the provider created: ${err}`,
          5_000,
        );
      }
      logger.warn("managed compute instance id write failed; retrying", {
        vm: vm.id.slice(0, 8),
        generation,
        attempt,
        err: `${err}`.slice(0, 300),
      });
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          ACCEPTED_CREATE_WRITE_BACKOFF_MS * 2 ** (attempt - 1),
        ),
      );
    }
  }
  const { vm: row } = result;
  if (row && outcome === "recorded") {
    const late =
      !!sent &&
      (markerBefore?.requested_at !== sent.requested_at ||
        markerBefore.state !== "pending");
    if (
      late ||
      row.desired_state !== "running" ||
      currentComputeWorkLease()?.lost
    ) {
      // (outside the lease too: the follow-up is part of the same fact)
      await withoutComputeWorkLease(() =>
        enqueueComputeWork({
          resource_id: vm.id,
          action: row.desired_state === "deleted" ? "delete" : "reconcile",
          idempotency_key: `accepted-create:${vm.id}:${generation}:${assigned ?? acceptedAt}`,
        }),
      );
    }
  }
  requireCurrentComputeWorkLease();
  if (!row) return undefined;
  if (outcome !== "recorded" && outcome !== "already") {
    throw new Error(
      `the VM changed while the provider accepted its create of generation ${generation}; instance '${assigned ?? providerComputeInstanceName(vm)}' was not recorded as the VM's${outcome === "none" ? "" : " (it is a conflicting instance: left running, and alerted)"}`,
    );
  }
  return row;
}

// An instance a create made that is not the VM's (another attempt's create
// is): recorded in metadata.conflicting_instances, and alerted. It is never
// stopped or deleted automatically: it has the VM's name, so it could yet
// become the VM's own (adopted by a later create or lookup by name), and a
// stop or delete racing that would lose the VM's instance. The provider
// inventory keeps it, as any instance with a VM's name, reminds an admin
// daily while a check still finds it (one that cannot be checked is kept, and
// logged, without a reminder), and drops the record once the provider no
// longer has it.
export interface ConflictingInstance {
  instance_id: string;
  generation: number;
  requested_at: string;
  region: string;
  zone?: string | null;
  account?: string | null;
  recorded_at: string;
  reminded_at?: string;
}

function conflictingInstances(
  vm: Pick<ComputeVmRow, "metadata">,
): ConflictingInstance[] {
  return vm.metadata?.conflicting_instances ?? [];
}

// An instance's identity at the provider: its id (a GCP id is its name, so
// the id alone is not enough) in a provider account, region and zone. Built
// and compared only by these two functions.
export interface InstanceIdentity {
  instance_id: string;
  account: string | null;
  region: string;
  zone: string | null;
}

export function instanceIdentity(instance: {
  instance_id: string;
  account?: string | null;
  region: string;
  zone?: string | null;
}): InstanceIdentity {
  return {
    instance_id: instance.instance_id,
    account: instance.account ?? null,
    region: instance.region,
    zone: instance.zone ?? null,
  };
}

export function sameInstance(
  a: Parameters<typeof instanceIdentity>[0],
  b: Parameters<typeof instanceIdentity>[0],
): boolean {
  const x = instanceIdentity(a);
  const y = instanceIdentity(b);
  return (
    x.instance_id === y.instance_id &&
    x.account === y.account &&
    x.region === y.region &&
    x.zone === y.zone
  );
}

// Whether this is certainly the VM's own instance. A provider's own id is
// enough. Where the id is only a name (GCP), another project or zone can have
// the same one: the VM's latest create, whatever its state, must have been
// sent to exactly this account, region and zone. Anything unknown is no
// evidence: the instance is then kept aside and alerted, never dropped.
function isVmOwnInstance(
  vm: ComputeVmRow,
  instance: InstanceIdentity,
): boolean {
  if (instance.instance_id !== vm.provider_instance_id) return false;
  if (!instanceNamesUniquePerZone(vm)) return true;
  const marker = vm.metadata?.provider_create as
    | ProviderCreateMarker
    | undefined;
  return (
    !!marker?.account &&
    !!marker.zone &&
    sameInstance({ ...marker, instance_id: vm.provider_instance_id }, instance)
  );
}

// The VM without this instance among its conflicting ones (the same row if
// it was not one).
function withoutConflictingInstance(
  row: ComputeVmRow,
  instance: InstanceIdentity,
): ComputeVmRow {
  const conflicts = conflictingInstances(row);
  const kept = conflicts.filter((c) => !sameInstance(c, instance));
  if (kept.length === conflicts.length) return row;
  return {
    ...row,
    metadata: { ...(row.metadata ?? {}), conflicting_instances: kept },
  };
}

function instanceNamesUniquePerZone(vm: Pick<ComputeVmRow, "provider">) {
  return (
    getComputeProviderAdapter(vm.provider).instanceNamesUniquePer === "zone"
  );
}

// (an alert's occurrence for an instance: its whole identity)
function instanceOccurrence(instance: Parameters<typeof instanceIdentity>[0]) {
  const { instance_id, account, region, zone } = instanceIdentity(instance);
  return `instance ${instance_id} in ${account ?? "unknown account"}/${zone ?? region}`;
}

function conflictingInstanceAlertBody(
  vm: ComputeVmRow,
  conflict: {
    instance_id: string;
    region: string;
    zone?: string | null;
    account?: string | null;
  },
) {
  const where = `${vm.provider}, account '${conflict.account ?? "unknown"}', region '${conflict.region}', zone '${conflict.zone ?? "unknown"}'`;
  return `VM ${vm.id} ('${vm.name}', owner ${vm.owner_account_id}) has a second provider instance with its name '${providerComputeInstanceName(vm)}': instance '${conflict.instance_id}' (${where}). It was NOT stopped or deleted, and it is still running at the provider and costing money (it is not billed to anyone). Before deleting it by hand, check at the provider that: the instance id is '${conflict.instance_id}', in exactly that account, region and zone; and it is NOT the VM's current instance, '${vm.provider_instance_id}'${vm.zone ? ` in zone '${vm.zone}'` : ""} (read the VM again first: a later create can adopt the second instance as the VM's own, and then it must stay). This alert repeats daily while the worker can still see the instance; if it cannot check there (e.g. the credentials are now for another account), no reminder follows, so do not take silence as its deletion. See docs/managed-compute-operations.md.`;
}

// (queued in the same write that records the conflict)
function conflictingInstanceAlert(
  vm: ComputeVmRow,
  conflict: {
    instance_id: string;
    region: string;
    zone?: string | null;
    account?: string | null;
    recorded: boolean;
  },
): QueuedComputeAlert {
  return computeAlert(
    vm,
    "conflicting-instance",
    {
      subject: `Managed compute VM has a second provider instance: ${vm.id}`,
      body: `${conflictingInstanceAlertBody(vm, conflict)}${
        conflict.recorded
          ? ""
          : " Its zone is unknown, so it could not be told apart from the VM's own instance and is NOT recorded: no daily reminder will follow."
      }`,
    },
    instanceOccurrence(conflict),
  );
}

export const CONFLICTING_INSTANCE_REMINDER_MS = 24 * 60 * 60_000;

// From the provider inventory pass, for each VM's conflicting instances: an
// instance the provider (asked strictly, where it was made) no longer has is
// dropped from the record; one it still has is alerted again at most once a
// day. A check that fails keeps the record as it is.
async function remindConflictingInstances(vms: ComputeVmRow[]) {
  for (const vm of vms) {
    for (const conflict of conflictingInstances(vm)) {
      let exists: boolean;
      try {
        exists = await providerComputeInstanceExists(vm, conflict);
      } catch (err) {
        logger.warn("could not check a conflicting managed compute instance", {
          vm: vm.id.slice(0, 8),
          instance: conflict.instance_id,
          err: `${err}`.slice(0, 300),
        });
        continue;
      }
      // (after the awaited check, only this recorded occurrence changes)
      const same = (c: ConflictingInstance) =>
        sameInstance(c, conflict) && c.recorded_at === conflict.recorded_at;
      if (!exists) {
        await updateComputeVmIf(
          vm.id,
          (row) => conflictingInstances(row).some(same),
          (row) => ({
            metadata: {
              ...(row.metadata ?? {}),
              conflicting_instances: conflictingInstances(row).filter(
                (c) => !same(c),
              ),
            },
          }),
        );
        continue;
      }
      const last = Date.parse(conflict.reminded_at ?? conflict.recorded_at);
      if (
        Number.isFinite(last) &&
        Date.now() - last < CONFLICTING_INSTANCE_REMINDER_MS
      ) {
        continue;
      }
      // queued, with the reminder's time, in one write (delivered by the
      // maintenance pass)
      const remindedAt = new Date().toISOString();
      const reminder = computeAlert(
        vm,
        "conflicting-instance-reminder",
        {
          subject: `Managed compute VM still has a second provider instance: ${vm.id}`,
          body: conflictingInstanceAlertBody(vm, conflict),
        },
        `${instanceOccurrence(conflict)}, reminded at ${remindedAt}`,
      );
      await updateComputeVmIf(
        vm.id,
        (row) => conflictingInstances(row).some(same),
        (row) => ({
          metadata: withQueuedAlert(
            {
              metadata: {
                ...(row.metadata ?? {}),
                conflicting_instances: conflictingInstances(row).map((c) =>
                  same(c) ? { ...c, reminded_at: remindedAt } : c,
                ),
              },
            },
            reminder,
          ),
        }),
      );
    }
  }
}

// Once per generation: a create whose instance could not be looked up.
async function alertUnresolvedProviderCreate(
  vm: ComputeVmRow,
  marker: ProviderCreateMarker,
  err: unknown,
) {
  await alertOncePerGeneration(
    vm,
    "unresolved-create",
    {
      subject: `Managed compute VM create has no confirmed provider instance: ${vm.id}`,
      body: `VM ${vm.id.slice(0, 8)} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider} account '${marker.account ?? "unknown"}', ${marker.region}${marker.zone ? `/${marker.zone}` : ""}): a create of generation ${marker.generation} was sent to the provider at ${marker.requested_at}, and the id of the instance it made was never confirmed. Looking the instance up by its name '${marker.name}' failed: ${`${err}`.slice(0, 500)}. The VM is not marked stopped, no other create is sent, and the lookup is retried. An instance named '${marker.name}' may be running, unbilled; check the provider console. See docs/managed-compute-operations.md for clearing a create that stays unresolved.`,
    },
    `create sent at ${marker.requested_at}`,
  );
}

// A create taken as absent after the settle time (queued in the same write
// that marks it absent).
function absentProviderCreateAlert(
  vm: ComputeVmRow,
  marker: ProviderCreateMarker,
): QueuedComputeAlert {
  return computeAlert(
    vm,
    "absent-create",
    {
      subject: `Managed compute VM create was never listed at the provider: ${vm.id}`,
      body: `VM ${vm.id.slice(0, 8)} ('${vm.name}', owner ${vm.owner_account_id}, ${vm.provider} ${marker.region}${marker.zone ? `/${marker.zone}` : ""}, account '${marker.account ?? "unknown"}'): the outcome of a create of generation ${marker.generation}, sent at ${marker.requested_at}, was never confirmed, and no instance named '${marker.name}' was found there ${PROVIDER_CREATE_SETTLE_MS / 60_000} minutes later, so it is taken as never made. If an instance of that name exists, it is not managed (nor billed); check the provider console. See docs/managed-compute-operations.md.`,
    },
    `create sent at ${marker.requested_at}`,
  );
}

// How long after a create was sent an instance it made is certainly found
// by name. A provider's listing is eventually consistent: an accepted
// create's instance can be missing from it for a moment (it is listed as
// soon as the provider records it, CREATING, normally within seconds). Ten
// minutes is a wide margin over that, and the same as the window after
// which a silent worker's work is reclaimed. A give-up whose creates all
// failed after being sent waits at most this long to be marked stopped, and
// a VM meant to run waits as long before another create is sent.
export const PROVIDER_CREATE_SETTLE_MS = 10 * 60_000;
// how soon a pending create is looked up again
const PROVIDER_CREATE_RECHECK_MS = 60_000;

// Before the provider is asked about the VM's instance, told to stop or
// delete it, or sent another create: a pending create of the current
// generation is resolved by the instance's name, where it was sent.
// - Found: its id is saved, and the caller goes on with it. (An instance
//   with the previous generation's id is not this create's, unless ids are
//   names, as on GCP.)
// - Not found by a lookup that started PROVIDER_CREATE_SETTLE_MS or more
//   after the create was sent: the create is marked absent (an alert, once
//   per generation), and the caller goes on with the VM's id.
// - Not found yet: still unresolved. The work is retried through reconcile,
//   uncounted, with nothing written: the VM is not marked stopped, a give-up
//   keeps its mark, and no other create is sent.
// - The lookup fails (including one that cannot see the create's scope):
//   the same, with an alert (once per generation).
async function resolveProviderCreate(vm: ComputeVmRow): Promise<ComputeVmRow> {
  const marker = unresolvedProviderCreate(vm);
  if (!marker) return vm;
  const lookupStartedAt = Date.now();
  const settled =
    lookupStartedAt - Date.parse(marker.requested_at) >=
    PROVIDER_CREATE_SETTLE_MS;
  let instanceId: string | undefined;
  try {
    instanceId = await findProviderComputeInstanceIdByName(
      vm,
      {
        region: marker.region ?? vm.region,
        zone: marker.zone !== undefined ? marker.zone : vm.zone,
        account: marker.account,
      },
      // (a second instance a late answer made has the same name)
      // (where names are unique per zone, a create without a zone excludes
      // nothing: no conflict can be told apart from its instance)
      marker.zone == null && instanceNamesUniquePerZone(vm)
        ? []
        : conflictingInstances(vm)
            .filter((c) =>
              sameInstance(c, { ...marker, instance_id: c.instance_id }),
            )
            .map((c) => c.instance_id),
    );
  } catch (err) {
    rethrowLeaseLoss(err);
    logger.warn("managed compute VM's created instance could not be found", {
      vm: vm.id.slice(0, 8),
      provider: vm.provider,
      generation: vm.instance_generation,
      err: `${err}`.slice(0, 300),
    });
    await alertUnresolvedProviderCreate(vm, marker, err);
    throw retryThroughReconcile(
      `the instance a create of generation ${vm.instance_generation} may have made could not be looked up by its name '${marker.name}': ${`${err}`.slice(0, 500)}`,
      PROVIDER_CREATE_RECHECK_MS,
    );
  }
  if (
    instanceId &&
    instanceId === marker.prior_instance_id &&
    instanceId !== marker.name
  ) {
    // the previous generation's instance (not deleted yet), not this one's
    if (settled) {
      const err = `only the previous generation's instance '${instanceId}' is named '${marker.name}'`;
      await alertUnresolvedProviderCreate(vm, marker, err);
      throw retryThroughReconcile(err, PROVIDER_CREATE_RECHECK_MS);
    }
    instanceId = undefined;
  }
  if (!instanceId && !settled) {
    throw retryThroughReconcile(
      `the instance a create of generation ${vm.instance_generation} may have made is not found by its name '${marker.name}' yet; looked up again until ${PROVIDER_CREATE_SETTLE_MS / 60_000} minutes after the create`,
      PROVIDER_CREATE_RECHECK_MS,
    );
  }
  let resolved: ComputeVmRow | undefined;
  let applied: boolean;
  try {
    ({ vm: resolved, applied } = await updateVmIf(
      vm.id,
      (row) =>
        unresolvedProviderCreate(row)?.requested_at === marker.requested_at &&
        row.provider_instance_id === vm.provider_instance_id,
      (row) => ({
        ...(instanceId ? { provider_instance_id: instanceId } : {}),
        // (found: an instance recorded as conflicting meanwhile, e.g. by a
        // late answer that raced this lookup, is now the VM's own)
        metadata: withProviderCreate(
          instanceId
            ? withoutConflictingInstance(
                row,
                instanceIdentity({ ...marker, instance_id: instanceId }),
              )
            : {
                ...row,
                metadata: withQueuedAlert(
                  row,
                  absentProviderCreateAlert(row, marker),
                ),
              },
          {
            ...marker,
            state: instanceId ? "confirmed" : "absent",
            ...(instanceId ? { instance_id: instanceId } : {}),
            resolved_at: new Date().toISOString(),
            resolved_by: "name",
          },
        ),
      }),
    ));
  } catch (err) {
    if (err instanceof RetryableComputeWorkError) {
      throw retryThroughReconcile(err.message, 2_000);
    }
    throw err;
  }
  if (!resolved) return vm;
  if (!applied) {
    if (unresolvedProviderCreate(resolved)) {
      throw retryThroughReconcile(
        `the VM's provider create of generation ${vm.instance_generation} changed while it was looked up`,
        2_000,
      );
    }
    return resolved;
  }
  logger.info("managed compute VM's pending create resolved by name", {
    vm: vm.id.slice(0, 8),
    provider: vm.provider,
    generation: vm.instance_generation,
    found: !!instanceId,
  });
  return resolved;
}

// Marks the stop after provision failures that is under way, until its
// terminal writes: kept if the provider stop fails, so reconcile finishes it.
function giveUpStillCurrent(generation: number) {
  return (row: ComputeVmRow) =>
    row.desired_state === "stopped" &&
    row.instance_generation === generation &&
    row.metadata?.provision_failures?.stop_requested === true;
}

function withoutProvisionFailures(metadata: ComputeVmRow["metadata"]) {
  const { provision_failures: _cleared, ...rest } = metadata ?? {};
  return rest;
}

// A newer owner intent replaced this give-up: a delete goes through remove;
// a new start (or a stop) is left to the work it queued.
async function followNewerIntent(vm: ComputeVmRow | undefined) {
  if (vm?.desired_state === "deleted" && !vm.deleted_at) {
    return await remove(vm);
  }
}

// The provider comes first. A failure after the create was accepted (the
// address check, the /home attach, readiness) leaves an instance at the
// provider, which keeps running, unbilled, unless it is stopped here: it is
// stopped through the usual stop path, which then marks the VM stopped and
// stops billing. Only after that is the instance generation marked terminal,
// and deleted only if no instance remains (the provider's stop deletes it).
// A provider stop that throws propagates with nothing terminal written and
// billing unchanged.
// The terminal writes are fenced on this give-up's mark: an owner's delete
// or new start meanwhile (e.g. during the inspection) is followed instead.
// The mark is cleared last, after billing and the event: a failure before
// that (e.g. the billing call) leaves the give-up marked, and reconcile,
// which always includes a marked VM, finishes it. Every step repeats safely.
// A create of this generation whose instance id was never confirmed is
// first resolved by the instance's name; if it cannot be, nothing is
// written and the give-up is retried (resolveProviderCreate).
async function finishStopAfterProvisionFailures(
  vm: ComputeVmRow,
  error: string,
  attempts: number,
  oldState: ComputeVmRow["state"] = vm.state,
) {
  const stillCurrent = giveUpStillCurrent(vm.instance_generation);
  vm = await resolveProviderCreate(vm);
  let instanceMayExist = true;
  try {
    const { status } = await inspectProviderComputeVm(vm);
    instanceMayExist = status !== "missing";
    if (instanceExists(status)) await recordBootStorage(vm);
  } catch (err) {
    rethrowLeaseLoss(err);
    logger.warn("managed compute VM inspection failed; stopping it anyway", {
      vm: vm.id.slice(0, 8),
      provider: vm.provider,
      err: `${err}`.slice(0, 300),
    });
  }
  const current = await getComputeVmById(vm.id);
  if (!current || !stillCurrent(current)) {
    return await followNewerIntent(current);
  }
  if (cloudHomeEnabled(vm)) {
    if (!(await homeIsSaved(current))) return; // (reconcile finishes it)
    // (its disk can be there without a server, and isn't kept)
    instanceMayExist = true;
  }
  // Before any terminal write (a lost alert would not be resent once the
  // give-up's mark is cleared): an id the provider never confirmed means an
  // instance may exist that the inspection could not see.
  if (providerInstanceIdIsProvisional(current)) {
    await alertUnconfirmedInstance(current);
  }
  // (the give-up's event key)
  const failedAt = current.metadata?.provision_failures?.last_at;
  if (!failedAt) {
    throw new Error("a stop after provision failures has no failure time");
  }
  let stopped: ComputeVmRow;
  if (instanceMayExist) {
    // (stopCurrentVm itself follows an intent that changes during the stop)
    await stopCurrentVm(current, error);
    const claim = await updateVmIf(vm.id, stillCurrent, () => ({}));
    if (!claim.applied) return;
    stopped = claim.vm!;
    await updateComputeInstance(stopped, {
      deleted: !getManagedComputeProviderCapabilities(vm.provider)
        .stopKeepsInstance,
      terminal_reason: "provision_failed",
    });
  } else {
    // no instance (e.g. every create failed, or an earlier try of this
    // give-up stopped one that its provider deleted): nothing to stop
    const stoppedAt = observedStopAt(current) ?? new Date();
    const claim = await updateVmIf(vm.id, stillCurrent, (row) => ({
      state: "stopped",
      stopped_at: row.stopped_at ?? stoppedAt,
      error,
      metadata: withOwedStop(row, stoppedAt),
    }));
    if (!claim.applied) return await followNewerIntent(claim.vm);
    stopped = claim.vm!;
    await updateComputeInstance(stopped, {
      deleted: true,
      terminal_reason: "provision_failed",
    });
    await settleStop(stopped);
  }
  await appendComputeEvent({
    vm: stopped,
    actor_kind: "worker",
    action: "provision_failed",
    // the same key when a resumed give-up records it again, so only once
    idempotency_key: `provision-failed:${vm.id}:${vm.instance_generation}:${failedAt}`,
    once: true,
    old_state: oldState,
    new_state: "stopped",
    status: "failure",
    details: { attempts, error },
  });
  await updateVmIf(vm.id, stillCurrent, (row) => ({
    metadata: withoutProvisionFailures(row.metadata),
  }));
}

async function provisionOnce(
  vm: ComputeVmRow,
  opts?: { providerConfirmedMissing?: boolean },
) {
  if (vm.desired_state === "deleted") return await remove(vm);
  // (a provision replayed after a stop: the usual stop reconciliation, which
  // resolves a pending create and stops a live instance first)
  if (vm.desired_state === "stopped") return await reconcile(vm);
  if (runningVmWorkAlreadySatisfied(vm, opts)) return;
  // An earlier create of this generation whose outcome is unknown is
  // resolved before another is sent: a second create could make a second
  // instance (and its adopt-by-name relies on the listing that may have
  // missed the first). While it is not found yet, nothing is sent.
  if (unresolvedProviderCreate(vm)) {
    const resolved = await resolveProviderCreate(vm);
    if (resolved.metadata?.provider_create?.state !== "absent") {
      // its instance is adopted (or, never, still unresolved): what to do
      // is derived again
      throw retryThroughReconcile(
        "an earlier create's instance was found by its name; reconciling it",
        0,
      );
    }
    // absent: a create may be sent, if the VM (read again by the lookup's
    // write) is still meant to run
    return await provisionOnce(resolved, opts);
  }
  await refreshCourseVmForProvider(vm);
  // (a stop still owed is of the run before this one)
  await settleStop(vm);
  const beginningNewGeneration = cloudHomeEnabled(vm)
    ? await serverWasMade(vm)
    : !!vm.ready_at && vm.metadata?.provider_generation_provisioning !== true;
  if (beginningNewGeneration)
    denyCourseVmMutation(vm, "Provider generation replacement");
  if (cloudHomeEnabled(vm)) {
    if (!opts?.providerConfirmedMissing) {
      const { status } = await inspectProviderComputeVm(vm);
      // (this work was replayed, and its server was made: it isn't replaced)
      if (status !== "missing") return await reconcile(vm);
    }
    await clearedForNewServer(vm);
    if (vm.public_ip || vm.public_address_id || vm.dns_record_id) {
      // The last server had them: it was lost, or the VM was started while it was
      // being stopped. The new one gets an address of its own.
      await releaseVmNetwork(
        await syncVmProjectAccess({ ...vm, public_ip: null }, false, {
          retry: true,
        }),
      );
    }
    // (without the id of the disk that is gone)
    const { metadata } = (await getComputeVmById(vm.id)) ?? vm;
    vm = { ...vm, metadata };
  }
  // (only while the VM still wants this start: otherwise reconcile follows
  // its intent)
  const started = await updateVmIf(
    vm.id,
    (row) => stillWantsCreate(row, vm),
    (row) => ({
      state: "provisioning",
      instance_generation:
        vm.instance_generation + (beginningNewGeneration ? 1 : 0),
      observed_bootstrap_revision: beginningNewGeneration
        ? null
        : vm.observed_bootstrap_revision,
      error: null,
      metadata: {
        ...(row.metadata ?? {}),
        provider_generation_provisioning: !!vm.ready_at,
      },
    }),
  );
  if (!started.applied || !started.vm) {
    throw retryThroughReconcile(
      "the VM no longer wants this start (stopped, deleted or restarted)",
      0,
    );
  }
  let provisioning = started.vm;
  // what the VM must still be at the send, whatever is read in between
  const attempt = {
    instance_generation: started.vm.instance_generation,
    stop_generation: started.vm.stop_generation,
  };
  // This timestamp is the user-visible beginning of provider provisioning,
  // not the later point when the provider creation call returns.
  await insertComputeInstance(provisioning);
  if (cloudHomeEnabled(provisioning)) {
    const refused = await prepareHome(provisioning);
    if (refused) {
      return await stopWithError(
        provisioning,
        attempt,
        refused,
        "cloud_home_refused",
      );
    }
  }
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
    // (what was observed: growth still pending at the provider stays pending)
    volume = await recordObservedVolumeSize(volume, disk.size_gb, {
      state: "ready",
      ready_at: volume.ready_at ?? new Date(),
      error: null,
      metadata: { ...(volume.metadata ?? {}), provider: disk },
    });
  }
  provisioning = await ensureVmPublicAddress(provisioning);
  await refreshCourseVmForProvider(provisioning);
  let runtime;
  let accepted: ComputeVmRow | undefined;
  // this attempt's pending mark, once its create is sent
  let sent: ProviderCreateMarker | undefined;
  try {
    ({ runtime, accepted } = await observeVmPhase(
      provisioning,
      "provider_create",
      async () => {
        const created = await createProviderComputeVm(provisioning, volume, {
          beforeAll: cloudHomeEnabled(provisioning)
            ? async ({ account }) => {
                const { region, zone } = provisioning;
                await updateVmPatchingMetadata(provisioning.id, {}, (row) => ({
                  ...row,
                  [SERVER_SCOPE]: { region, zone, account },
                }));
              }
            : undefined,
          // Recorded right before the provider sends the create (a failure
          // before that sent nothing): if the provider accepts it and its
          // answer, or the write of its id, is lost, the instance is found
          // by name.
          beforeSend: async ({ account }) => {
            sent = await markProviderCreatePending(
              provisioning,
              account,
              attempt,
            );
          },
        });
        // the provider's id goes on the VM before anything else after its
        // answer (the phase's work heartbeat included)
        return {
          runtime: created,
          accepted: await recordAcceptedCreate(provisioning, created, sent),
        };
      },
    ));
  } catch (err) {
    if (shouldRecoverSpotCapacityFailure(provisioning, err)) {
      await markProviderCreateRefused(provisioning, sent);
      return await recoverFromSpotCapacityFailure(provisioning, err);
    }
    if (isComputeCapacityError(err)) {
      await markProviderCreateRefused(provisioning, sent);
      if (cloudHomeEnabled(provisioning)) {
        await clearedForNewServer(provisioning);
      }
      return await stopForNoCapacity(provisioning, attempt, err);
    }
    throw err;
  }
  if (!accepted) return; // the VM row is gone
  // The provider accepted the create, and its instance id is on the VM (the
  // address is not adopted here, so an unexpected one is caught below), so
  // that reconcile and a stop reach this instance. A provisional id (the
  // name, before the provider assigns one) is never inspected or stopped at
  // the provider. Without a confirmed id, whether an instance exists is
  // unknown: retry, and the next create finds it by name.
  provisioning = accepted;
  // Then (never before the id: a failure here must leave this instance
  // reachable by a stop) the record that this generation has boot storage.
  await recordBootStorage(provisioning);
  if (providerInstanceIdIsProvisional(provisioning)) {
    throw new RetryableComputeWorkError(
      "the provider accepted the VM but has not reported its instance id",
      new Date(Date.now() + 5_000),
      "provisioning",
    );
  }
  await updateComputeInstance(provisioning, {
    provider_instance_id:
      runtime.instance_id ?? provisioning.provider_instance_id,
    public_ip: runtime.public_ip ?? provisioning.public_ip,
  });
  const withRuntime = (metadata: NonNullable<ComputeVmRow["metadata"]>) => ({
    ...metadata,
    runtime: computeRuntimeMetadata(metadata.runtime, runtime),
  });
  if (provisioning.desired_state !== "running") {
    const interrupted = (await updateVmPatchingMetadata(
      provisioning.id,
      {
        state:
          provisioning.desired_state === "deleted" ? "deleting" : "stopping",
        provider_instance_id:
          runtime.instance_id ?? provisioning.provider_instance_id,
        public_ip: runtime.public_ip ?? provisioning.public_ip,
      },
      withRuntime,
    ))!;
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
    const waiting = (await updateVmPatchingMetadata(
      provisioning.id,
      {
        provider_instance_id:
          runtime.instance_id ?? provisioning.provider_instance_id,
        public_ip: provisioning.public_ip,
      },
      withRuntime,
    ))!;
    await insertComputeInstance(waiting);
    throw new RetryableComputeWorkError(
      "Nebius accepted the VM and is still assigning its public IP",
      new Date(Date.now() + 5_000),
      "provisioning",
    );
  }
  if (addressStatus === "mismatch") {
    throw new Error(
      `provider attached unexpected public IP '${runtime.public_ip ?? "none"}' instead of reserved '${provisioning.public_ip}'`,
    );
  }
  const starting = (await updateVmPatchingMetadata(
    vm.id,
    {
      state: "starting",
      provider_instance_id:
        runtime.instance_id ?? provisioning.provider_instance_id,
      public_ip: runtime.public_ip ?? provisioning.public_ip,
    },
    withRuntime,
  ))!;
  await insertComputeInstance(starting);
  await reconcileVmBilling(starting, "running");
  // ("after-create" providers attach and mount /home in markReady)
  if (
    volume &&
    getManagedComputeProviderCapabilities(starting.provider)
      .homeVolumeAttach === "in-spec"
  ) {
    const observedVolume = await waitForVolumeAttachment(volume, starting);
    await updateComputeVolume(volume.id, {
      attachment_state: "attached",
      error: null,
      metadata: {
        ...(volume.metadata ?? {}),
        provider: observedVolume,
      },
    });
  }
  await markReady(starting, runtime);
}

/** Nothing is left of a VM's earlier servers with a cloud /home, or this is tried again
 * soon: a disk that can't be deleted yet still costs. */
async function clearedForNewServer(vm: ComputeVmRow) {
  const result = await clearForNewServer(vm);
  if (result.boot_disk === "left") throw diskLeft(result.error);
}

const diskLeft = (error: string) =>
  retryThroughReconcile(
    `the disk of the VM's last server isn't deleted yet: ${error.slice(0, 500)}`,
    30_000,
  );

async function start(vm: ComputeVmRow) {
  // (its delete has its own work)
  if (goingAway(vm)) return;
  if (vm.expires_at && vm.expires_at.valueOf() <= Date.now()) {
    return await remove(vm);
  }
  if (vm.desired_state === "stopped") return await reconcile(vm);
  // (the inspection below reaches the instance by its id, and a provision
  // may send a create: a create whose id was never confirmed is resolved
  // first; then what to do is derived from the VM as it is now, since its
  // intent may have changed during the lookup)
  if (unresolvedProviderCreate(vm)) {
    await resolveProviderCreate(vm);
    const current = await getComputeVmById(vm.id);
    if (!current) return;
    if (unresolvedProviderCreate(current)) {
      // (never dispatched again on a create still unresolved)
      throw retryThroughReconcile(
        "the VM's pending create is still unresolved",
        PROVIDER_CREATE_RECHECK_MS,
      );
    }
    return await reconcile(current);
  }
  vm = await withoutEarlierStop(vm);
  await refreshCourseVmForProvider(vm);
  if (runningVmWorkAlreadySatisfied(vm)) return;
  // (a stop still owed is of the run before this one)
  vm = await settleStop(vm);
  let observed = await inspectAndRecordProviderComputeVm(vm);
  // (nor is it started before the end of a run found only now is charged)
  if (runEndedUnasked(vm))
    vm = await settleStop((await recordStop(vm, observedStopAt(vm)!)).vm);
  // (a held server isn't changed or switched on at the provider, only off)
  if (
    cloudHomeEnabled(vm) &&
    observed.status !== "missing" &&
    (await holdOfServer(vm)) === "held"
  ) {
    return await stopFailedStart(vm, HELD_SERVER_MESSAGE);
  }
  let disposition = providerStartDisposition(observed.status);
  if (disposition === "provision") return await provision(vm);
  if (disposition === "wait") return;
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
    (observedPricingModel === "spot" || observedPricingModel === "on_demand") &&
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
    if (
      vm.public_ip &&
      observed.instance?.public_ip &&
      observed.instance.public_ip !== vm.public_ip
    ) {
      throw new Error(
        `running VM public IP drifted from reserved address '${vm.public_ip}' to '${observed.instance.public_ip}'`,
      );
    }
    return await markReady(vm, observed.instance ?? {});
  }
  // A stopped Nebius instance whose preset, platform or Spot cap no longer
  // matches the VM (a machine change, or a new cap) is replaced, never started
  // as is: billing and the provider must agree (#684).
  // (Not one with a cloud /home: its files may not be saved. It gets its machine when
  // its server is made, at every start.)
  const replacementReason = cloudHomeEnabled(vm)
    ? undefined
    : await nebiusComputeInstanceReplacementReason(vm, observed.instance);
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
  await renewCurrentComputeWorkLease();
  const starting = await markStarting(vm, { error: null });
  if (!starting) return;
  vm = starting;
  try {
    const sent = await observeVmPhase(vm, "provider_start", async () => {
      await refreshCourseVmForProvider(vm);
      // (once more, as late as possible: that can take a while)
      const current = await getComputeVmById(vm.id);
      if (!current || goingAway(current)) return false;
      await startProviderComputeVm(vm);
      return true;
    });
    if (!sent) return;
    const observed = await inspectAndRecordProviderComputeVm(vm);
    const disposition = providerStartDisposition(observed.status);
    if (disposition === "provision") return await provision(vm);
    if (disposition === "wait") return;
    if (disposition !== "ready") {
      throw new Error(
        `provider VM did not enter a running state after start (status=${observed.status})`,
      );
    }
    if (vm.home_volume_id) {
      const volume = await getComputeVolumeById(vm.home_volume_id);
      if (!volume) throw new Error("attached compute volume is unavailable");
      const observedVolume = await waitForVolumeAttachment(volume, vm);
      await updateComputeVolume(volume.id, {
        attachment_state: "attached",
        error: null,
        metadata: {
          ...(volume.metadata ?? {}),
          provider: observedVolume,
        },
      });
    }
    await markReady(vm, observed.instance ?? {});
  } catch (err) {
    rethrowLeaseLoss(err);
    const current = await getComputeVmById(vm.id);
    if (current?.desired_state === "stopped") return await reconcile(current);
    if (current?.desired_state === "deleted") return await remove(current);
    if (shouldRecoverSpotCapacityFailure(vm, err)) {
      return await recoverFromSpotCapacityFailure(vm, err);
    }
    throw err;
  }
}

/** Records that the VM is being started, unless it is deleted or to be: a
 * delete that was asked for since the VM was read stays, and nothing is
 * returned. */
async function markStarting(
  vm: ComputeVmRow,
  updates: Partial<ComputeVmRow>,
): Promise<ComputeVmRow | undefined> {
  const { vm: row, applied } = await updateComputeVmIf(
    vm.id,
    (row) => !goingAway(row),
    () => ({ ...updates, state: "starting" }),
  );
  return applied ? row : undefined;
}

/** The user-facing reason a VM could not start for lack of capacity. */
export function noCapacityMessage(
  vm: Pick<ComputeVmRow, "provider" | "region">,
  err: Error,
): string {
  const anyMachine =
    getManagedComputeProviderCapabilities(vm.provider).stoppedMachineChange ===
    "any-machine-in-region";
  return `${err.message}. Start it again later${
    anyMachine ? `, or choose another machine type in ${vm.region}` : ""
  }.`;
}

// No capacity: leave the VM stopped with a clear error, not a retry loop.
// This deliberately overrides the user's desired "running": they decide
// when to try again, or which other machine to choose.
async function stopForNoCapacity(
  vm: ComputeVmRow,
  attempt: StartAttempt,
  err: Error,
) {
  await stopWithError(vm, attempt, noCapacityMessage(vm, err), "no_capacity");
}

// Leave a VM that could not start stopped, with the reason shown. This
// deliberately overrides the desired "running": the user decides when to
// try again. Only that of the start which failed: if its owner has deleted,
// stopped or started the VM since, reconcile follows that instead.
async function stopWithError(
  vm: ComputeVmRow,
  attempt: StartAttempt,
  error: string,
  terminalReason: string,
) {
  const stoppedAt = observedStopAt(vm) ?? new Date();
  const { vm: next, applied } = await updateComputeVmIf(
    vm.id,
    (row) => stillWantsCreate(row, attempt),
    (row) => ({
      state: "stopped",
      desired_state: "stopped",
      stopped_at: vm.stopped_at ?? stoppedAt,
      error,
      metadata: withOwedStop(row, stoppedAt),
    }),
  );
  if (!applied || !next) {
    throw retryThroughReconcile("the VM no longer wants this start", 0);
  }
  await updateComputeInstance(next, {
    deleted: true,
    terminal_reason: terminalReason,
  });
  await settleStop(next);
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

async function switchToOnDemand(vm: ComputeVmRow) {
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
  const fallback = await markStarting(vm, {
    effective_pricing_model: "on_demand",
    spot_recovery_state: {
      ...(vm.spot_recovery_state ?? {}),
      phase: "running_standard_fallback",
      fallback_started_at: new Date().toISOString(),
      standard_hold_until: holdUntil,
      attempt: 0,
    },
    error: null,
  });
  if (fallback) await startAfterPricingChange(fallback);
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

// Whether the VM only fell back to Standard and may go back to Spot now: it is
// meant to run, and its owner still wants Spot.
function mayReturnToSpot(vm: ComputeVmRow): boolean {
  return (
    vm.desired_state === "running" &&
    vm.desired_pricing_model === "spot" &&
    vm.effective_pricing_model === "on_demand" &&
    !spotStandardHoldIsActive(spotState(vm))
  );
}

// Each look for Spot capacity makes a throw-away VM at the provider: only one
// per interval of the VM's policy, whatever came of the last one.
function spotProbeIsDue(vm: ComputeVmRow): boolean {
  const last = Date.parse(spotState(vm).last_probe_at ?? "");
  // (never looked yet: NaN)
  return !(last > Date.now() - spotProbeIntervalMs(vm.spot_recovery_policy));
}

async function probeAndReturnToSpot(vm: ComputeVmRow) {
  denyCourseVmMutation(vm, "Spot pricing switch");
  if (!mayReturnToSpot(vm)) return;
  assertStoppedVmChangeSupported(vm.provider, "pricing model");
  // (recorded before the look, so that one that throws counts too. The next one
  // is queued by a reconcile, once it is due. It isn't due if this same work was
  // begun before, by a worker that was lost)
  const probing = await updateComputeVmIf(
    vm.id,
    (row) => mayReturnToSpot(row) && spotProbeIsDue(row),
    (row) => ({
      spot_recovery_state: {
        ...(row.spot_recovery_state ?? {}),
        last_probe_at: new Date().toISOString(),
      },
    }),
  );
  if (!probing.applied) return;
  const available = await probeProviderComputeSpot(probing.vm!);
  await renewCurrentComputeWorkLease();
  // The look takes a while. If the owner stopped the VM or made it Standard
  // meanwhile, that stays, and nothing is changed at the provider.
  const looked = await updateComputeVmIf(vm.id, mayReturnToSpot, (row) => ({
    ...(available ? { state: "stopping" } : {}),
    spot_recovery_state: {
      ...(row.spot_recovery_state ?? {}),
      phase: available ? "returning_to_spot" : "running_standard_fallback",
      last_probe_result: available ? "success" : "failure",
    },
  }));
  if (!available || !looked.applied) return;
  vm = looked.vm!;
  await setProviderComputePricing(vm, "spot");
  await renewCurrentComputeWorkLease();
  const spot = await markStarting(vm, { effective_pricing_model: "spot" });
  if (spot) await startAfterPricingChange(spot);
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

// A stop for a Nebius Spot price stop keeps the VM's explanation (#684).
export function stopWorkKeepsError(
  idempotencyKey: string | undefined,
): boolean {
  return `${idempotencyKey ?? ""}`.startsWith("spot-price-stop:");
}

async function stop(vm: ComputeVmRow, keepError = false) {
  // A pending create is resolved first (the lookup can be slow), then the
  // intent is read again. A stop runs only while the VM is meant to be
  // stopped: a delayed or replayed stop work never stops a VM started (or
  // being deleted) since; reconcile derives what to do instead.
  if (unresolvedProviderCreate(vm)) {
    await resolveProviderCreate(vm);
    vm = (await getComputeVmById(vm.id)) ?? vm;
  }
  if (vm.desired_state !== "stopped") return await reconcile(vm);
  const error = keepError ? (vm.error ?? null) : null;
  // (it can take an hour: not under the lock below, which a start needs)
  if (!(await homeIsSaved(vm))) return;
  if (vm.stop_at && vm.stop_at.valueOf() <= Date.now()) {
    await withSessionAdvisoryLock({
      lockKey: scheduledStopLockKey(vm.id),
      fn: async () => {
        const current = await getComputeVmById(vm.id);
        if (
          !current ||
          current.desired_state !== "stopped" ||
          current.stop_generation !== vm.stop_generation ||
          !current.stop_at ||
          current.stop_at.valueOf() > Date.now()
        )
          return;
        await stopCurrentVm(current, error);
      },
    });
    return;
  }
  await stopCurrentVm(vm, error);
}

async function stopCurrentVm(vm: ComputeVmRow, error: string | null = null) {
  // (an instance whose id was never confirmed is found by name first)
  vm = await resolveProviderCreate(vm);
  const stopping = await updateComputeVm(vm.id, { state: "stopping", error });
  // The run, and its charge, end when the provider's stop returns, or when the
  // VM was found stopped before that (e.g. an earlier try of this stop was
  // interrupted): recorded before anything else, also before the renewal of
  // the work's lease.
  const alreadyStoppedAt = observedStopAt(stopping ?? vm);
  const { stoppedAt, returnedAt } = await observeVmPhase(
    vm,
    "provider_stop",
    async () => {
      const left = cloudHomeEnabled(vm)
        ? await deleteCloudHomeServer(vm.id)
        : undefined;
      if (!left) await stopProviderComputeVm(vm);
      const returnedAt = new Date();
      const { vm: ended, stoppedAt } = await recordStop(
        vm,
        alreadyStoppedAt ?? returnedAt,
      );
      if (left) await updateComputeInstance(vm, { deleted: true });
      if (left?.boot_disk === "left") {
        // The run has ended. But the VM isn't stopped before its disk is gone, too.
        await settleStop(ended);
        throw diskLeft(left.error);
      }
      return { stoppedAt, returnedAt };
    },
  );
  const current = await getComputeVmById(vm.id);
  if (!current) return;
  const transition = computePostStopTransition(current.desired_state);
  if (current.desired_state !== "running" && !cloudHomeEnabled(current)) {
    await observeVmPhase(current, "provider_detach_for_stop", async () =>
      detachNebiusComputeVmForIntentionalStop(current),
    );
  }
  const waiting = new Set<string>();
  const networkState =
    current.desired_state === "running"
      ? current
      : // projects' SSH config says "stopped" before the address is released
        // (it may soon be someone else's machine)
        await releaseVmNetwork(
          await syncVmProjectAccess({ ...current, public_ip: null }, false, {
            waiting,
          }),
        );
  const observedAt = returnedAt.toISOString();
  await updateComputeVmProviderObservation(vm.id, {
    state: "stopped",
    checked_at: observedAt,
    observed_at: observedAt,
    instance_generation: vm.instance_generation,
    stopped_at: stoppedAt.toISOString(),
    error: null,
    public_ip: null,
  });
  // From the locked row: an owner's start (or delete) during the stop above
  // gets the state, and the work, that it needs, not a stale "stopped". A
  // lock conflict is a plain error, as updateComputeVm's was: a retryable one
  // would replay the stop after a newer start.
  let final = transition;
  const next = (
    await updateComputeVmIf(
      vm.id,
      () => true,
      (row) => {
        final = computePostStopTransition(row.desired_state);
        const unchanged = row.desired_state === current.desired_state;
        return {
          state: final.state,
          stopped_at: current.stopped_at ?? stoppedAt,
          public_ip:
            row.desired_state === "running" ? networkState.public_ip : null,
          error: unchanged ? error : row.error,
        };
      },
    )
  ).vm!;
  await settleStop(next);
  const transitionAction = final.action;
  if (transitionAction) {
    await enqueueComputeWork({
      resource_id: vm.id,
      action: transitionAction,
      idempotency_key: `resume-after-stop:${vm.id}:${current.updated_at.toISOString()}`,
    });
  } else {
    await tellWaitingProjects(next, waiting);
  }
}

/** Projects that failed before, and so were left out while the VM was being
 * stopped, are tried once more now that the stop is recorded. */
async function tellWaitingProjects(vm: ComputeVmRow, waiting: Set<string>) {
  if (!waiting.size) return;
  try {
    await syncVmProjectAccess({ ...vm, public_ip: null }, false, {
      now: true,
      only: waiting,
    });
  } catch (err) {
    rethrowLeaseLoss(err);
    logger.warn("projects could not be told that a managed VM stopped", {
      vm: vm.id.slice(0, 8),
      err,
    });
  }
}

const REMOVE_SSH_CONFIG_MS = 30_000;

/** A part of the billing of a VM that is being deleted, as soon as it can be done:
 * what follows can take days. A failure doesn't hold up the delete, whose last step
 * does whatever is left. */
async function billWhileDeleting(
  vm: ComputeVmRow,
  bill: (vm: ComputeVmRow) => Promise<unknown>,
): Promise<ComputeVmRow> {
  try {
    await bill(vm);
  } catch (err) {
    rethrowLeaseLoss(err);
    logger.warn("could not settle the billing of a VM being deleted; retried", {
      vm: vm.id.slice(0, 8),
      err: `${err}`.slice(0, 300),
    });
  }
  const row = await getComputeVmById(vm.id);
  return row ? { ...row, public_ip: vm.public_ip } : vm;
}

const DELETE_RETRY_MAX_MS = 10 * 60_000;

/** The provider refused the VM's delete (or the stop before it), or didn't confirm it:
 * for its owner, and after an hour for admins. It is tried again less and less often,
 * since this can last for days. `refused`: what this try sent can't delete the instance
 * any more, nor could anything before it. Returns false if its owner started the VM
 * meanwhile, which ended the delete. */
async function noteUnconfirmedDelete(
  vm: ComputeVmRow,
  err: unknown,
  { refused = false }: { refused?: boolean } = {},
): Promise<boolean> {
  rethrowLeaseLoss(err);
  const error = `${(err as Error)?.message ?? err}`.slice(0, 1000);
  const { vm: row } = await updateComputeVmIf(
    vm.id,
    (row) => row.desired_state === "deleted" && !vmDeletedAt(row),
    (row) => {
      const now = Date.now();
      const since =
        unconfirmedDelete(row)?.since ?? new Date(now).toISOString();
      const lasts = now - Date.parse(since);
      const metadata = {
        ...(refused ? markDeleteUnsent(row, true).metadata : row.metadata),
        [UNCONFIRMED_DELETE]: {
          since,
          error,
          retry_at: new Date(
            now + Math.min(lasts / 10, DELETE_RETRY_MAX_MS),
          ).toISOString(),
        },
      };
      return {
        metadata:
          // (one that waits for its stop has that alert)
          lasts < STOP_UNCONFIRMED_ALERT_MS || deleteWaitsForStop(row)
            ? metadata
            : withQueuedAlert({ metadata }, deleteAlert(row, since, error)),
      };
    },
  );
  return row?.desired_state === "deleted";
}

/** With what the provider's support needs to know. */
const deleteAlert = (vm: ComputeVmRow, since: string, error: string) =>
  computeAlert(
    vm,
    "delete_unconfirmed",
    {
      subject: `Managed compute VM is not deleted by its provider: ${vm.id}`,
      body: `VM ${vm.id} ('${vm.name}', owner ${vm.owner_account_id}) is to be deleted, and ${vm.provider} has refused that, or not confirmed it, since ${since}. The instance: ${vm.provider_instance_id}, named '${providerComputeInstanceName(vm)}', in ${vm.zone ?? vm.region}. The last error: ${error}. ${hasCourseVmFunding(vm) ? `It is ${hasPersonalVmFunding(vm) ? "funded by its owner, who continued a course's VM on their own money" : "course-funded"}` : `It is billed as "${vm.billing_state}" until it is deleted`}. CoCalc keeps trying. See "If the provider refuses the delete" in docs/managed-compute-operations.md.`,
    },
    `since ${since}`,
  );

/** Whether what the VM's delete does first (its stop, or else the end of its instance)
 * is to be recorded as the end of its run.
 * Its billing state can be behind (e.g. "pending", if the worker was lost after it
 * opened the charge). But a VM that never got ready was never charged, and one whose
 * billing is closed has no charge open: none is begun by its delete. */
const runEndsWithDelete = (vm: ComputeVmRow) =>
  stopUnrecorded(vm) &&
  (hasCourseVmFunding(vm) ||
    `${vm.billing_state}`.endsWith("running") ||
    (!!vm.ready_at && vm.billing_state !== "closed"));

async function remove(vm: ComputeVmRow) {
  // (an instance whose id was never confirmed is found by name first)
  if (!vmDeletedAt(vm)) vm = await resolveProviderCreate(vm);
  const { vm: row, applied } = await updateComputeVmIf(
    vm.id,
    ({ desired_state, expires_at }) =>
      desired_state === "deleted" ||
      (!!expires_at && expires_at.valueOf() <= Date.now()),
    (row) => ({
      state: "deleting",
      desired_state: "deleted",
      ...(deleteTriedByEarlierVersion(row)
        ? { metadata: markDeleteUnsent(row, false).metadata }
        : {}),
    }),
  );
  if (!applied) return; // (its owner started it, which has its own work)
  vm = row!;
  if (vmDeletedAt(vm) && !hasCourseVmFunding(vm)) {
    // An earlier try deleted it: its billing is closed before any other step,
    // and without asking the provider again, which may not answer.
    vm = await billWhileDeleting(vm, closeVmBilling);
  } else if (owedStop(vm)) {
    vm = await billWhileDeleting(vm, settleStop);
  }
  if (!vmDeletedAt(vm) && !(await homeIsSaved(vm))) return;
  let stoppedAt: Date | undefined;
  // Recorded at once, and settled now: the steps after it can take long, or be tried
  // again for days. A time that is known already stays.
  const runEnded = async (at: Date) => {
    if (runEndsWithDelete(vm)) {
      ({ vm } = await recordStop(vm, observedStopAt(vm) ?? at));
      vm = await billWhileDeleting(vm, settleStop);
    }
    // (what the delete waits for now, if it fails, isn't the stop)
    vm = await withoutStopNote(vm);
  };
  if (
    getManagedComputeProviderCapabilities(vm.provider).stopBeforeDelete &&
    // (once the provider has deleted it, only the rest is left)
    !vmDeletedAt(vm)
  ) {
    try {
      const stopped = await stopProviderComputeVm(vm, {
        beforeDelete: deletableUnstopped(vm),
      });
      // (else it is in error, and is deleted without a confirmed stop)
      if (stopped !== false) stoppedAt = new Date();
    } catch (err) {
      rethrowLeaseLoss(err);
      // An instance that can't be stopped can still be deleted: a stop that
      // was tried again to the limit, or for an hour, doesn't hold it up.
      // (The hour is of the stop before, if it was noted; else from now.)
      // But an automatic delete waits if the VM has a volume that is kept.
      if (
        !deletableUnstopped(vm) ||
        (!unconfirmedForAnHour(vm) &&
          incompleteStopAttempts(vm) < INCOMPLETE_STOP_RETRY_LIMIT)
      ) {
        await noteUnconfirmedStop(vm);
        if (!(await noteUnconfirmedDelete(vm, err))) return;
        throw err;
      }
      logger.warn("could not stop a managed compute VM; deleting it anyway", {
        vm: vm.id.slice(0, 8),
        err: `${err}`.slice(0, 300),
      });
    }
    // The run ends when the provider's stop returned, not with the delete.
    // (Without a stop it ends when the instance is gone.)
    if (stoppedAt) await runEnded(stoppedAt);
    await renewCurrentComputeWorkLease();
  }
  // (whether nothing was sent before that can still delete the instance)
  let unsent = false;
  if (!vmDeletedAt(vm)) {
    // Under the row's lock: either this or a start by its owner comes first.
    const { applied } = await updateComputeVmIf(
      vm.id,
      (row) => row.desired_state === "deleted",
      (row) => {
        const before = markDeleteUnsent(row, false);
        unsent = before.unsent;
        return { metadata: before.metadata };
      },
    );
    if (!applied) return;
  }
  // Projects that can't be reached must not hold up the delete: each may take
  // half a minute. What is not removed here, and what waits out a backoff, is
  // left to removeSshConfigOfDeletedVms.
  vm = await syncVmProjectAccess(
    { ...((await getComputeVmById(vm.id)) ?? vm), public_ip: null },
    false,
    { remove: true, until: Date.now() + REMOVE_SSH_CONFIG_MS },
  );
  // (once: a VM that the provider has deleted has only its cleanup left)
  if (!vmDeletedAt(vm)) {
    vm = await observeVmPhase(vm, "provider_delete", async () => {
      try {
        if (cloudHomeEnabled(vm)) {
          // (also a disk that a failed start left without its id)
          const left = await deleteCloudHomeServer(vm.id);
          await runEnded(new Date());
          if (left.boot_disk === "left") throw diskLeft(left.error);
        } else {
          await deleteProviderComputeVm(vm, () => runEnded(new Date()));
        }
      } catch (err) {
        const refused =
          unsent && (await providerRefusedDelete(vm, err).catch(() => false));
        await noteUnconfirmedDelete(vm, err, { refused });
        throw err;
      }
      // (before anything else, also the renewal of the work's lease)
      const at = new Date().toISOString();
      const { vm: row } = await updateComputeVmIf(
        vm.id,
        (row) => !vmDeletedAt(row),
        ({ metadata }) => ({
          metadata: { ...metadata, [PROVIDER_DELETED]: at },
        }),
      );
      return { ...vm, metadata: row?.metadata ?? vm.metadata };
    });
    if (!hasCourseVmFunding(vm)) {
      vm = await billWhileDeleting(vm, closeVmBilling);
    }
  }
  const deletedAt = vmDeletedAt(vm)!;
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
  // (a stop still owed is when the run ended, whichever try this is)
  const owed = owedStop(vm);
  stoppedAt = owed ? new Date(owed.at) : (stoppedAt ?? deletedAt);
  const next = (await updateComputeVm(vm.id, {
    state: "deleted",
    desired_state: "deleted",
    public_ip: null,
    stopped_at: vm.stopped_at ?? stoppedAt,
    // (where the billing ends)
    deleted_at: deletedAt,
    error: null,
  }))!;
  await updateComputeInstance(next, { deleted: true, stopped: stoppedAt });
  // Sponsored settlement is durable maintenance: payer outages must not turn
  // a confirmed provider deletion into failed resource work.
  if (hasCourseVmFunding(next)) await settleStop(next);
  else await closeVmBilling(next);
  // The provider confirmed the deletion, so the VM's own key reaches
  // nothing. A failure here is retried by the worker's startup sweep.
  try {
    await deleteComputeVmSshIdentity(vm.id);
  } catch (err) {
    rethrowLeaseLoss(err);
    logger.warn("could not delete a deleted VM's SSH identity", {
      vm: vm.id.slice(0, 8),
      err,
    });
  }
}

/** A disk seen at the provider, recorded on its volume: see
 * confirmComputeVolumeSize. A course volume's growth slice starts first. */
async function recordObservedVolumeSize(
  volume: ComputeVolumeRow,
  size_gb: number,
  updates: ComputeVolumeUpdates,
  opts?: { settle_cancelled?: boolean },
): Promise<ComputeVolumeRow> {
  await recordCourseVolumeGrowth(volume, size_gb);
  const result = await confirmComputeVolumeSize(
    volume.id,
    size_gb,
    updates,
    opts,
  );
  if (result.unbilled) {
    void adminAlert({
      subject: `A compute volume's disk is larger than what is billed: ${volume.name}`,
      body: `The provider's disk of volume ${volume.id} has ${result.unbilled} GB; its owner pays for ${result.volume.size_gb} GB, and no growth is pending. Usually the owner cancelled the growth and the provider did it later. A disk can't shrink: ask the owner to request ${result.unbilled} GB, or leave it.`,
      dedupMinutes: 4 * 60,
    });
  }
  return result.volume;
}

// (about 8 minutes after the first)
const GROWTH_ALERT_TRIES = 6;

/** A try to grow a volume, or to settle a cancelled growth, didn't: the next
 * waits (pauseComputeVolumeGrowth), and an operator is told once if it stays
 * so. The periodic reconcile tries again; nothing is queued for later, which
 * would hold up what the owner asks for meanwhile. */
async function pauseVolumeGrowth(volume: ComputeVolumeRow, reason: string) {
  const tries = await pauseComputeVolumeGrowth(volume.id);
  logger.warn("volume growth isn't settled; it is retried later", {
    volume_id: volume.id,
    tries,
    reason,
  });
  if (tries !== GROWTH_ALERT_TRIES) return;
  void adminAlert({
    subject: `A compute volume's growth isn't confirmed: ${volume.name}`,
    body: `Volume ${volume.id} (${volume.size_gb} GB) was asked to grow to ${pendingComputeVolumeGrowth(volume)?.size_gb} GB. After ${tries} tries: ${reason}. It is retried less and less often, down to once an hour, and billed for ${volume.size_gb} GB until the provider shows the larger disk. The owner can cancel it by requesting the current size.`,
    dedupMinutes: 4 * 60,
  });
}

async function provisionVolume(volume: ComputeVolumeRow) {
  if (volume.desired_state === "deleted") return await deleteVolume(volume);
  if (hasCourseVolumeFunding(volume)) {
    volume = await reserveCourseVolume(volume);
    if (volume.ready_at) return await reconcileVolume(volume);
    volume = await refreshCourseVolumeForProvider(volume);
  }
  if (volume.ready_at) {
    throw new Error(
      `refusing to recreate previously ready compute volume '${volume.name}'`,
    );
  }
  const provisioning = (await updateComputeVolume(volume.id, {
    state: "provisioning",
    error: null,
  }))!;
  const disk = await ensureProviderComputeVolume(
    await refreshCourseVolumeForProvider(provisioning),
  );
  await renewCurrentComputeWorkLease();
  const next = await recordObservedVolumeSize(volume, disk.size_gb, {
    state: "ready",
    ready_at: volume.ready_at ?? new Date(),
    error: null,
    metadata: { ...(volume.metadata ?? {}), provider: disk },
  });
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

/** The provider's part of a volume's growth: a refusal or an outage there
 * pauses the growth too. */
async function tryVolumeGrowth<T>(
  volume: ComputeVolumeRow,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    rethrowLeaseLoss(err);
    await pauseVolumeGrowth(volume, `${err}`.slice(0, 500));
    throw err;
  }
}

async function resizeVolume(volume: ComputeVolumeRow) {
  if (volume.desired_state === "deleted") return await deleteVolume(volume);
  volume = await refreshCourseVolumeForProvider(volume);
  if (volume.desired_size_gb < volume.size_gb) {
    throw new Error("compute volumes cannot be shrunk");
  }
  if (volume.desired_size_gb === volume.size_gb) {
    // (nothing to grow: a repricing at the same size, or a retry after the
    //  provider confirmed the size but billing wasn't reconciled; billing
    //  only for a volume that exists. Growth cancelled meanwhile is settled by
    //  what the provider has: dropped, or billed if the disk did grow)
    if (
      volume.ready_at &&
      computeVolumeGrowthCancelled(volume) &&
      !computeVolumeGrowthPaused(volume)
    ) {
      const disk = await tryVolumeGrowth(volume, () =>
        inspectProviderComputeVolume(volume),
      );
      await renewCurrentComputeWorkLease();
      if (disk && disk.size_gb > 0)
        volume = await recordObservedVolumeSize(
          volume,
          disk.size_gb,
          { state: "ready", error: null },
          { settle_cancelled: true },
        );
      else
        await pauseVolumeGrowth(
          volume,
          "it was cancelled, but the provider doesn't report the disk's size",
        );
    }
    if (volume.ready_at && !volume.deleted_at)
      await reconcileVolumeBilling(volume);
    return;
  }
  if (computeVolumeGrowthPaused(volume)) return;
  await updateComputeVolume(volume.id, { state: "resizing", error: null });
  const course = hasCourseVolumeFunding(volume);
  const needed = effectiveComputeVolumeSizeGb(
    volume.provider,
    volume.desired_size_gb,
  );
  // (a retry may find the disk already grown)
  const disk = await tryVolumeGrowth(volume, async () => {
    const found = course
      ? undefined
      : await inspectProviderComputeVolume(volume);
    if (found && found.size_gb >= needed) return found;
    await resizeProviderComputeVolume(volume);
    await renewCurrentComputeWorkLease();
    // (the size is read back: the provider's answer to the resize, or none,
    //  doesn't prove that the disk has grown, and an unknown size is no proof)
    return await inspectProviderComputeVolume(volume);
  });
  await renewCurrentComputeWorkLease();
  if (!disk || !(disk.size_gb >= needed)) {
    const message = "Volume growth is not yet confirmed by the provider";
    if (course) throw new Error(message);
    await pauseVolumeGrowth(volume, message);
    return;
  }
  const next = await recordObservedVolumeSize(volume, disk.size_gb, {
    state: "ready",
    // (a resize the provider confirmed means the disk exists: a volume marked
    //  ready has ready_at, so its billing opens; an earlier value is kept)
    ready_at: volume.ready_at ?? new Date(),
    error: null,
    metadata: {
      ...(volume.metadata ?? {}),
      filesystem_resize_pending: !!volume.attached_vm_id,
    },
  });
  // (it waits for billing to record an earlier change: a reconcile after that
  //  finds the disk grown)
  if (pendingComputeVolumeGrowth(next)) return;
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

// (the disk is gone, so the deletion is done: what its billing still owes is
//  retried by closeDeletedComputeVolumeBilling, until closed)
async function closeDeletedVolumeBilling(volume: ComputeVolumeRow) {
  try {
    await closeVolumeBilling(volume);
  } catch (err) {
    rethrowLeaseLoss(err);
    if (hasCourseVolumeFunding(volume)) throw err;
    logger.warn("could not close a deleted volume's billing yet", {
      volume_id: volume.id,
      err: `${err}`,
    });
  }
}

async function deleteVolume(volume: ComputeVolumeRow) {
  if (volume.deleted_at)
    return await closeDeletedVolumeBilling(
      await recoverCourseVolumeFunding(volume),
    );
  // (its work can be older than what is wanted now)
  if (
    (await checkUnpaidDelete("volume", volume.id, { working: true })) !== "go"
  )
    return;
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
  if (volume.attached_vm_id || volume.attachment_state !== "detached") {
    throw new Error("cannot delete an attached or uncertain compute volume");
  }
  if (!(await beginVolumeDelete(volume.id))) return;
  await deleteProviderComputeVolume(volume);
  await renewCurrentComputeWorkLease();
  // (a switch that has begun won't be done: the old funding goes on from its
  //  time to the deletion)
  if (computeVolumeSwitchTime(volume))
    volume = await dropComputeVolumeFundingSwitch(
      volume.id,
      volume.metadata?.billing?.pending_funding_mode,
    );
  const next = (await updateComputeVolume(volume.id, {
    state: "deleted",
    desired_state: "deleted",
    deleted_at: await nextVolumeTermsTime(volume),
    ...(volume.billing_state === "closed"
      ? { billing_state: VOLUME_BILLING_UNBILLED }
      : {}),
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
  await closeDeletedVolumeBilling(next);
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
  const small =
    observed.size_gb <
    effectiveComputeVolumeSizeGb(volume.provider, volume.desired_size_gb);
  const paused = small && computeVolumeGrowthPaused(volume);
  if (small && !paused) return await resizeVolume(volume);
  const attachedVm = volume.attached_vm_id
    ? await getComputeVmById(volume.attached_vm_id)
    : undefined;
  const attachedToExpectedVm = !!(
    attachedVm && volumeAttachedToVm(observed.users, attachedVm)
  );
  const attachedElsewhere = observed.users.length > 0 && !attachedToExpectedVm;
  // (growth found done here, its own work having failed after the provider
  //  grew the disk, is charged from now: rate_since makes billing owe it, and
  //  the follow-ups after this work, and the sweep, queue it until applied)
  const next = await recordObservedVolumeSize(
    volume,
    observed.size_gb,
    {
      state: "ready",
      ready_at: volume.ready_at ?? new Date(),
      attachment_state: attachedElsewhere
        ? "unknown"
        : attachedToExpectedVm
          ? "attached"
          : volume.attached_vm_id
            ? "reserved"
            : "detached",
      error: null,
      // (still to be grown, or the reason it isn't)
      ...(paused ? { state: volume.state, error: volume.error } : {}),
      metadata: { ...(volume.metadata ?? {}), provider: observed },
    },
    { settle_cancelled: computeVolumeGrowthCancelled(volume) },
  );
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
      await updateComputeVmIf(
        vm.id,
        (row) => sameRequest(vm, row),
        () => ({ error: decision.error }),
      );
    }
    // (a stop that returned ended the run, whatever the instance does now)
    await settleStop(vm);
    return;
  }
  const { vm: counted, applied } = await updateComputeVmIf(
    vm.id,
    (row) => sameRequest(vm, row),
    ({ metadata }) => ({
      metadata: {
        ...metadata,
        provider_observation: {
          ...metadata?.provider_observation,
          incomplete_stop_attempts: decision.attempt,
        },
      },
    }),
  );
  // (something else was asked for since the look: that has its own work)
  if (applied) await stop(counted!);
}

async function reconcile(vm: ComputeVmRow) {
  if (
    (vm.expires_at && vm.expires_at.valueOf() <= Date.now()) ||
    vm.desired_state === "deleted"
  ) {
    return await remove(vm);
  }
  // The inspection, and a stop or give-up below, reach the instance by its
  // id: an id that a create never confirmed is resolved by the instance's
  // name first. Until it is, a VM meant to run waits too (another create
  // could make a second instance). The lookup can be slow: what to do is
  // then derived again from the VM as it is now (its intent, expiry,
  // generation and give-up).
  if (unresolvedProviderCreate(vm)) {
    await resolveProviderCreate(vm);
    const current = await getComputeVmById(vm.id);
    if (!current) return;
    if (unresolvedProviderCreate(current)) {
      // (never dispatched again on a create still unresolved)
      throw retryThroughReconcile(
        "the VM's pending create is still unresolved",
        PROVIDER_CREATE_RECHECK_MS,
      );
    }
    return await reconcile(current);
  }
  const failures = vm.metadata?.provision_failures;
  const giveUpUnfinished =
    vm.desired_state === "stopped" && failures?.stop_requested === true;
  if (giveUpUnfinished) {
    // before the inspection (which may throw) and the "stopping" return
    await alertGiveUpStillPending(
      vm,
      failures.last_at,
      vm.error ?? failures.last_error,
    );
  }
  if (vm.desired_state === "running") vm = await withoutEarlierStop(vm);
  const observed = await inspectAndRecordProviderComputeVm(vm);
  const observedAt = observed.answeredAt;
  if (vm.desired_state === "stopped") {
    const runs =
      observed.status === "running" || observed.status === "starting";
    const stopped = observed.status === "missing" || confirmsStop(vm, observed);
    const notedBefore = !!unconfirmedStop(vm);
    // (one that runs is just being stopped, unless it was stopped before)
    if (
      !stopped &&
      !(runs && vm.state !== "stopped") &&
      canHaveUnconfirmedStop(vm)
    ) {
      const noted = await noteUnconfirmedStop(vm);
      if (!noted) return;
      vm = noted;
    }
    if (observed.status === "stopping" && !unconfirmedForAnHour(vm)) return;
    if (giveUpUnfinished) {
      // a stop after provision failures whose provider stop failed: finish
      // it, with its reason (the failed work replaced the VM's error)
      try {
        return await finishStopAfterProvisionFailures(
          vm,
          failures.error ??
            provisionFailedError(failures.count, failures.last_error),
          failures.count,
        );
      } catch (err) {
        rethrowLeaseLoss(err);
        await alertGiveUpStillPending(vm, failures.last_at, err);
        throw err;
      }
    }
    // (sent at every look, without the limit below)
    if (runs) return await stop(vm);
    // (its server may be gone, or shut down, before its files were saved or its disk was
    // deleted)
    if (cloudHomeEnabled(vm) && vm.state !== "stopped") return await stop(vm);
    if (!stopped) {
      // Incomplete, or stuck, or an error or a state that isn't known. The stop
      // is sent again, a few times. (An error of a VM that was stopped before
      // can pass: only if the next look finds it too.)
      if (
        vm.state === "stopped" &&
        !notedBefore &&
        !providerStopIncomplete(observed.instance)
      ) {
        return;
      }
      return await retryIncompleteStop(vm);
    }
    vm = await withoutStopNote(vm);
    if (incompleteStopAttempts(vm)) {
      await updateComputeVmProviderObservation(vm.id, {
        incomplete_stop_attempts: 0,
      });
    }
    if (vm.error === INCOMPLETE_STOP_ERROR) {
      // the provider finished the stop after all
      vm = (await updateComputeVm(vm.id, { error: null })) ?? vm;
    }
    if (stopUnrecorded(vm)) {
      ({ vm } = await recordStop(vm, observedStopAt(vm) ?? observedAt));
    }
    const projectAccess = await listComputeVmProjectAccess({
      vm_id: vm.id,
      include_revoked: true,
    });
    const withoutIp = { ...vm, public_ip: null };
    const waiting = new Set<string>();
    // before the address is released, as in stopCurrentVm; and until each
    // project's config is confirmed to say "stopped"
    if (
      vm.public_ip ||
      managedVmProjectAccessNeedsSync(withoutIp, projectAccess, {
        require_provider_persistence: false,
      })
    ) {
      const releasing = !!vm.public_ip;
      vm = await syncVmProjectAccess(withoutIp, false, {
        waiting: releasing ? waiting : undefined,
        retry: !releasing,
      });
    }
    if (vm.public_address_id || vm.dns_record_id || vm.public_ip) {
      vm = await releaseVmNetwork(vm);
    }
    // Stopped billing is settled before the VM is marked stopped: if it
    // fails, the VM is not marked, and the next pass settles it. It ends when
    // the VM was seen stopped, however long the projects took since.
    if (owedStop(vm)) vm = await settleStop(vm);
    else await settleStoppedBilling(vm, observedAt);
    if (vm.state !== "stopped") {
      await updateComputeVm(vm.id, {
        state: "stopped",
        public_ip: null,
        stopped_at: vm.stopped_at ?? observedAt,
        // (of work that failed, e.g. an earlier try of this stop: that is over,
        // and no reason why the VM is stopped)
        ...(vm.state === "failed" ? { error: null } : {}),
      });
    }
    await tellWaitingProjects(vm, waiting);
    return;
  }
  if (runEndedUnasked(vm)) {
    ({ vm } = await recordStop(vm, observedStopAt(vm)!));
    try {
      vm = await settleStop(vm);
    } catch (err) {
      // (still owed: settled by the next look, or before the next run. That the
      //  VM was stopped is recorded all the same)
      rethrowLeaseLoss(err);
      logger.warn("could not end the charge of a stopped VM's run yet", {
        vm_id: vm.id,
        err: `${err}`,
      });
    }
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
    const runtimeMetadata = vm.metadata?.runtime ?? {};
    const needsReady =
      vm.state !== "ready" ||
      observed.instance?.public_ip !== vm.public_ip ||
      runtimeIdentityChanged(runtimeMetadata, observed.instance ?? {});
    // While the current generation is being brought up, an address drift or
    // a failed readiness check counts like a failed provision: the instance
    // is stopped after the limit, not run (often unbilled) forever. For a
    // session that was ready, either one alerts and never stops it.
    const checked = await countProvisionFailures(vm, async () => {
      if (
        vm.public_ip &&
        observed.instance?.public_ip &&
        observed.instance.public_ip !== vm.public_ip
      ) {
        throw new Error(
          `running VM public IP drifted from reserved address '${vm.public_ip}' to '${observed.instance.public_ip}'`,
        );
      }
      if (mayReturnToSpot(vm) && spotProbeIsDue(vm)) {
        await enqueueComputeWork({
          resource_id: vm.id,
          action: "probe_spot",
          idempotency_key: `probe-spot:${vm.id}:${Date.now()}`,
        });
      }
      if (needsReady) await markReady(vm, observed.instance ?? {});
      return true;
    });
    if (checked !== true) return; // stopped after provision failures
    if (!needsReady) {
      // A ready VM meant to run whose billing is not running (never started:
      // e.g. the work that marked it ready lost its lease before billing it;
      // or still stopped from before the restart) is billed running from
      // now on, as the normal path bills from when it acts: first, before
      // DNS or project access can fail. (This is the desired-running path:
      // a stop in progress has desired "stopped" and never gets here.)
      // So is one whose previous stop is still owed.
      if (runningBillingNotStarted(vm) || owedStop(vm)) {
        await reconcileVmBilling(vm, "running");
        vm = (await getComputeVmById(vm.id)) ?? vm;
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
      rethrowLeaseLoss(err);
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
  });
}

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
      if (!volume.metadata.billing.course_funding.binding)
        volume = await reserveCourseVolume(volume);
      try {
        await requireCourseVolumeService(volume);
      } catch (err) {
        await courseVolumeCheckFailed(volume, err);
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
    // The deletion for lack of money has its own work, and its own time to be tried
    // again (deleteVolumeAgain): other work, also if it was queued before, doesn't
    // delete it. (Once it is deleted, that only closes its billing.)
    if (
      volume.desired_state === "deleted" &&
      !volume.deleted_at &&
      deletingUnfunded(volume) &&
      ["provision_volume", "resize_volume", "reconcile_volume"].includes(
        row.action,
      )
    )
      return;
    switch (row.action) {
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
      case "record_site_usage":
        return await recordSiteFundedVolumeUsage(volume);
      default:
        throw new Error(
          `unsupported compute volume work action '${row.action}'`,
        );
    }
  }
  const vm = await getComputeVmById(row.resource_id);
  if (!isComputeVmV2(vm)) return;
  if (
    mayBeUnpaidDelete(vm) &&
    (await checkUnpaidDelete("vm", vm.id, { working: true })) !== "go"
  )
    return;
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
      return await stop(vm, stopWorkKeepsError(row.idempotency_key));
    case "delete":
      return await remove(vm);
    case "reconcile":
      return await reconcile(vm);
    case "reconcile_ssh_access":
      return await reconcileVmSshAccess(vm);
    case "funding_transition":
      return await transitionVmFunding(vm, row.payload?.funding_mode);
    case "probe_spot":
      return await probeAndReturnToSpot(vm);
    default:
      throw new Error(`unsupported compute work action '${row.action}'`);
  }
}

export const SPONSORED_RESOURCE_WRITER_PROTOCOL_VERSION = 1;

/** Run one claimed work item under its lease: the action, then the
 * queue's record of it, then (for a volume) any follow-up its billing
 * needs. The worker loop calls it inside runWithComputeWorkLease. */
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
    if (row.resource_kind === "volume") {
      await enqueueVolumeBillingFollowUps(row.resource_id).catch((err) =>
        logger.warn("couldn't queue a volume's unapplied billing terms", {
          volume_id: row.resource_id,
          err: `${err}`,
        }),
      );
    }
    logger.info("managed compute work completed", {
      id: row.id,
      resource_kind: row.resource_kind,
      resource_id: row.resource_id,
      action: row.action,
      outcome: "success",
      duration_ms: Date.now() - startedAt,
    });
  } catch (err) {
    const error = `${err}`.slice(0, 4000);
    logger.warn("compute work failed", {
      id: row.id,
      resource_id: row.resource_id,
      action: row.action,
      outcome: "failure",
      duration_ms: Date.now() - startedAt,
      err,
    });
    if (err instanceof RetryableComputeWorkError) {
      const vm =
        row.resource_kind === "vm"
          ? await getComputeVmById(row.resource_id)
          : undefined;
      if (vm) {
        if (err.failureState) {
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
            retry_at: err.retryAt.toISOString(),
          },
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
      const retryAction = err.retryAction ?? row.action;
      await enqueueComputeWork({
        resource_kind: row.resource_kind,
        resource_id: row.resource_id,
        action: retryAction,
        idempotency_key: `retry:${row.resource_id}:${retryAction}:${err.retryAt.toISOString()}`,
        payload: row.payload,
        not_before: err.retryAt,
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
        await updateComputeVolume(volume.id, { state: "failed", error });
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

/** Deleted VMs' entries in the SSH config of projects that could not be
 * reached, or were not asked, when the VM was deleted: tried again, with the
 * usual backoff, for a week. An entry left behind reaches nothing (its host
 * name is gone), but keeps another VM of that name from being connected to the
 * project. */
export async function removeSshConfigOfDeletedVms(): Promise<void> {
  for (const vm of await listDeletedVmsWithProjectSshConfig()) {
    try {
      await syncVmProjectAccess({ ...vm, public_ip: null }, false, {
        remove: true,
        retry: true,
      });
    } catch (err) {
      logger.warn("could not remove a deleted VM's project SSH config", {
        vm: vm.id.slice(0, 8),
        err,
      });
    }
  }
}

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
  let lastDeletedSshConfig = 0;
  let deletedSshConfigRunning = false;
  let lastLiveEgress = 0;
  let lastProviderInventory = 0;
  let lastProviderObservation = 0;
  let providerObservationRunning = false;
  let egressMeterRunning = false;
  let liveEgressRunning = false;
  let providerInventoryRunning = false;
  let vmFundingRunning = false;
  let deletedBillingRunning = false;
  let giveUpSweepRunning = false;
  let unconfirmedStopsRunning = false;
  // (first after 10 minutes: after a long outage nothing is settled yet)
  let nextRetainedCourseAlert = Date.now() + 10 * 60_000;
  let nextCourseRetentionSweep = nextRetainedCourseAlert;
  let alertDeliveryRunning = false;
  let volumeFundingRunning = false;
  let personalFundingRunning = false;
  let terminalFundingRunning = false;
  let terminalVolumeFundingRunning = false;
  let deletedVolumeBillingRunning = false;
  let lastFundingMaintenance = 0;
  let lastVolumeFollowUps = 0;
  let cloudHomeNoticesRunning = false;
  let lastCloudHomeNotices = 0;
  let cloudHomeSavesRunning = false;
  const cloudHomeUpkeep = cloudHomeMaintenance();
  let lastRestartRelease = 0;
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
      }
      await enqueueExpiredComputeVms();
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
          !deletedSshConfigRunning &&
          Date.now() - lastDeletedSshConfig >= 60_000
        ) {
          lastDeletedSshConfig = Date.now();
          deletedSshConfigRunning = true;
          void removeSshConfigOfDeletedVms()
            .catch((err) =>
              logger.warn("deleted VMs' SSH config sweep failed", { err }),
            )
            .finally(() => {
              deletedSshConfigRunning = false;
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
      const available = concurrency + extraWorkSlots() - activeWork.size;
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
    if (!alertDeliveryRunning) {
      alertDeliveryRunning = true;
      void deliverQueuedComputeAlerts()
        .catch((err) =>
          logger.warn("queued admin alert delivery failed", { err }),
        )
        .finally(() => {
          alertDeliveryRunning = false;
        });
    }
    if (!unconfirmedStopsRunning) {
      unconfirmedStopsRunning = true;
      void alertUnconfirmedComputeStops()
        .catch((err) =>
          logger.warn("the check of unconfirmed stops failed", { err }),
        )
        .finally(() => {
          unconfirmedStopsRunning = false;
        });
    }
    if (!giveUpSweepRunning) {
      giveUpSweepRunning = true;
      void alertUnfinishedComputeGiveUps()
        .catch((err) =>
          logger.warn("unfinished give-up alert sweep failed", { err }),
        )
        .finally(() => {
          giveUpSweepRunning = false;
        });
    }
    if (Date.now() >= nextRetainedCourseAlert) {
      nextRetainedCourseAlert = Date.now() + 60 * 60_000;
      // (one worker at a time, so that they don't all send the daily alert)
      void withSessionAdvisoryLock({
        lockKey: COMPUTE_RETAINED_COURSE_ALERT_LOCK_KEY,
        fn: alertRetainedCourseStorage,
      }).catch((err) => {
        nextRetainedCourseAlert = Date.now() + 10 * 60_000;
        logger.error("could not tell admins what the site pays for", { err });
      });
    }
    if (Date.now() >= nextCourseRetentionSweep) {
      nextCourseRetentionSweep = Date.now() + 60 * 60_000;
      void sweepCourseRetentions().catch((err) =>
        logger.warn("course retention sweep failed", { err }),
      );
    }
    if (!vmFundingRunning) {
      vmFundingRunning = true;
      void enforceComputeVmFunding()
        .catch((err) => logger.warn("VM funding maintenance failed", { err }))
        .finally(() => {
          vmFundingRunning = false;
        });
    }
    if (!deletedBillingRunning) {
      deletedBillingRunning = true;
      void withSessionAdvisoryLock({
        lockKey: COMPUTE_DELETED_BILLING_LOCK_KEY,
        fn: closeDeletedComputeVmBilling,
      })
        .catch((err) =>
          logger.warn("closing the billing of deleted VMs failed", { err }),
        )
        .finally(() => {
          deletedBillingRunning = false;
        });
    }
    if (!deletedVolumeBillingRunning) {
      deletedVolumeBillingRunning = true;
      void withSessionAdvisoryLock({
        lockKey: COMPUTE_DELETED_VOLUME_BILLING_LOCK_KEY,
        fn: closeDeletedComputeVolumeBilling,
      })
        .catch((err) =>
          logger.warn("closing the billing of deleted volumes failed", { err }),
        )
        .finally(() => {
          deletedVolumeBillingRunning = false;
        });
    }
    cloudHomeUpkeep();
    if (
      !cloudHomeNoticesRunning &&
      Date.now() - lastCloudHomeNotices >= 60_000
    ) {
      lastCloudHomeNotices = Date.now();
      cloudHomeNoticesRunning = true;
      // (one worker at a time, so that admins don't get the same alert from each)
      void withSessionAdvisoryLock({
        lockKey: COMPUTE_CLOUD_HOME_NOTICES_LOCK_KEY,
        fn: tellCloudHomeOwners,
      })
        .catch((err) =>
          logger.warn("telling owners about their cloud /home failed", { err }),
        )
        .finally(() => {
          cloudHomeNoticesRunning = false;
        });
    }
    if (!cloudHomeSavesRunning) {
      cloudHomeSavesRunning = true;
      // (one worker at a time, for as long as there is a save to make)
      void withSessionAdvisoryLock({
        lockKey: COMPUTE_CLOUD_HOME_SAVES_LOCK_KEY,
        fn: async () => runCloudHomeSaves({ stopped: () => stopped }),
      })
        .catch((err) => logger.warn("saving cloud /homes failed", { err }))
        .finally(() => {
          cloudHomeSavesRunning = false;
        });
    }
    if (!volumeFundingRunning) {
      volumeFundingRunning = true;
      // (work that keeps failing is queued again once a minute, not on every
      //  pass)
      const follow_ups = Date.now() - lastVolumeFollowUps >= 60_000;
      if (follow_ups) lastVolumeFollowUps = Date.now();
      void enforceComputeVolumeFunding({ follow_ups })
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
        .then(async () => {
          // (each one left asks its payer's bay)
          if (Date.now() - lastRestartRelease < 5 * 60_000) return;
          lastRestartRelease = Date.now();
          await releaseAbandonedCourseRestarts();
        })
        .catch((err) =>
          logger.warn("releasing abandoned VM restarts failed", { err }),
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
  };
}
