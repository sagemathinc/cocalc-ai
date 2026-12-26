/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { getManagedComputeProviderCapabilities } from "@cocalc/util/compute-vm-providers";
import { randomUUID } from "node:crypto";
import { getLogger } from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import type {
  ComputeVmFundingBinding,
  ReserveComputeVmFundingRequest,
} from "@cocalc/util/compute-vm-funding";
import { toDecimal } from "@cocalc/util/money";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { COMPUTE_VM_V2_SQL } from "../contract";
import type { ComputeVmRow } from "../types";
import { restartClock } from "./restart-clock";
import { insertComputeInstance } from "../db";
import { fundingConflict } from "./vm-reservations";
import {
  courseVmBinding,
  payerApi,
  meterCourseVm,
  requireSponsoredVmAdmission,
} from "./vm-funding";

const logger = getLogger("compute:funding:vm-restart");

export interface PreparedCourseRestart {
  binding: ComputeVmFundingBinding;
  operation_id: string;
  previous_epoch: string;
}

export async function prepareCourseVmRestart(
  vm: ComputeVmRow,
  operation: string,
  stopAt: Date | null,
): Promise<PreparedCourseRestart | undefined> {
  await requireSponsoredVmAdmission();
  const { rows: replay } = await getPool().query(
    "SELECT 1 FROM compute_resource_events WHERE resource_id=$1 AND action='start' AND idempotency_key=$2 AND status='requested' LIMIT 1",
    [vm.id, operation],
  );
  if (replay.length) return;
  const previous = courseVmBinding(vm);
  if (
    previous.source.kind !== "course" ||
    !vm.stopped_at ||
    vm.state !== "stopped" ||
    vm.desired_state !== "stopped"
  )
    fundingConflict("Restart requires a stopped sponsored VM.");
  if (vm.home_volume_id || vm.allow_on_demand_fallback)
    fundingConflict(
      "Restart requires separately authorized storage and pricing.",
    );
  const egress = vm.metadata.billing.egress;
  if (
    getManagedComputeProviderCapabilities(vm.provider).egressBilled &&
    (!egress?.metered_through_at ||
      new Date(egress.metered_through_at) < vm.stopped_at)
  )
    fundingConflict(
      "Restart is waiting for the stopped run's measured GCP egress.",
    );
  await meterCourseVm(vm);
  const until = new Date(
    Math.min(
      Date.now() + 25 * 60_000,
      vm.expires_at?.valueOf() ?? Infinity,
      stopAt ? stopAt.valueOf() + 5 * 60_000 : Infinity,
    ),
  );
  const rate = vm.metadata.billing.running_rates?.[vm.effective_pricing_model];
  const request: ReserveComputeVmFundingRequest = {
    account_id: previous.payer_account_id,
    source: previous.source,
    resource_id: vm.id,
    resource_generation: vm.instance_generation + 1,
    owner_account_id: vm.owner_account_id,
    owning_bay_id: vm.owning_bay_id,
    funding_epoch: randomUUID(),
    provider: vm.provider,
    hourly_cost_usd: rate?.hourly_cost_usd,
    storage_hourly_cost_usd: vm.metadata.billing.stopped_rate?.hourly_cost_usd,
    pricing_snapshot: rate?.pricing_snapshot,
    requested_until: until.toISOString(),
    previous_reservation_id: previous.reservation_id,
  };
  const candidate: PendingCourseRestart = { operation_id: operation, request };
  const {
    rows: [current],
  } = await getPool().query<ComputeVmRow>(
    `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,course_funding,restart}',COALESCE(metadata#>'{billing,course_funding,restart}',$4::jsonb)),updated_at=clock_timestamp()
    WHERE id=$1 AND metadata#>>'{billing,course_funding,funding_epoch}'=$2 AND instance_generation=$3 AND state='stopped' AND desired_state='stopped' AND deleted_at IS NULL RETURNING *`,
    [
      vm.id,
      previous.funding_epoch,
      vm.instance_generation,
      JSON.stringify(candidate),
    ],
  );
  if (!current)
    fundingConflict("VM changed while preparing its sponsored restart.");
  const api = await payerApi(previous.payer_account_id);
  let pending: PendingCourseRestart =
    current.metadata.billing.course_funding.restart;
  if (pending.request.funding_epoch !== request.funding_epoch) {
    // An earlier attempt is stored. Replace it only once it can no longer
    // become live: its reservation expired, or none was committed and none
    // can be anymore. A lookup failure propagates; it never counts as absent.
    const existing = await lookupPendingRestart(api, pending);
    let expired = existing
      ? new Date(existing.stop_at).valueOf() <= restartClock.now()
      : undefined;
    if (
      expired === undefined &&
      restartClock.now() >=
        restartRequestedUntil(pending) + RESTART_RESERVE_IN_FLIGHT_MS
    ) {
      // Positive absence: re-reserve the old request. It serializes behind any
      // reserve still holding the payer's source locks and returns that row,
      // or, with nothing committed, reaches the quote's time refusal under
      // the same locks. Any other outcome fails closed below.
      const barrier = await reserveAfterDeadline(api, pending);
      if (barrier) {
        expired = new Date(barrier.stop_at).valueOf() <= restartClock.now();
        if (expired) await releaseExpiredRestart(api, pending, barrier);
      } else {
        expired = true;
      }
    } else if (expired) {
      await releaseExpiredRestart(api, pending, existing!);
    }
    if (expired) {
      // Reserve the request as stored: jsonb reorders keys, and a retry of
      // this key reads the stored copy, so its request hash must match.
      pending = await replacePendingRestart(
        vm,
        previous.funding_epoch,
        pending,
        candidate,
      );
    } else if (pending.operation_id !== operation) {
      fundingConflict("Another sponsored restart is pending.");
    }
  }
  const binding = await api.reserveComputeVmFunding(pending.request);
  if (new Date(binding.stop_at).valueOf() <= restartClock.now())
    fundingConflict("The prepared restart authorization expired.");
  return {
    binding,
    operation_id: operation,
    previous_epoch: previous.funding_epoch,
  };
}

interface PendingCourseRestart {
  operation_id: string;
  request: ReserveComputeVmFundingRequest;
}

// Until shortly after requested_until, an absent reservation is treated as a
// reserve still in flight. Afterwards the barrier below decides; this bound
// only avoids probing while a fresh reserve is likely running.
const RESTART_RESERVE_IN_FLIGHT_MS = 5 * 60_000;

function restartRequestedUntil(pending: PendingCourseRestart): number {
  const until = Date.parse(pending.request?.requested_until ?? "");
  return Number.isFinite(until) ? until : -Infinity;
}

// The quote's refusals for a request whose requested_until has passed. Both
// are raised after the payer's source locks are taken (vm-reservations.ts).
// A billing-authority payer appends its command reference; any other shape
// is not recognised and fails closed.
const DEADLINE_REFUSALS = [
  "Funding must cover fifteen useful minutes plus the shutdown margin.",
  "The VM stop or deletion deadline has already passed.",
];

function isDeadlineRefusal(err: unknown): boolean {
  const message = (err as Error)?.message;
  if (typeof message !== "string") return false;
  return DEADLINE_REFUSALS.some(
    (refusal) =>
      message === refusal ||
      message.startsWith(`${refusal} [billing authority command `),
  );
}

async function reserveAfterDeadline(
  api: Awaited<ReturnType<typeof payerApi>>,
  pending: PendingCourseRestart,
): Promise<ComputeVmFundingBinding | undefined> {
  try {
    return await api.reserveComputeVmFunding(pending.request);
  } catch (err) {
    if (isDeadlineRefusal(err)) return undefined;
    throw err;
  }
}

async function lookupPendingRestart(
  api: Awaited<ReturnType<typeof payerApi>>,
  { request }: PendingCourseRestart,
): Promise<ComputeVmFundingBinding | null | undefined> {
  return await api.lookupComputeVmFunding({
    account_id: request.account_id,
    source: request.source,
    resource_kind: "compute-vm",
    resource_id: request.resource_id,
    resource_generation: request.resource_generation,
    owner_account_id: request.owner_account_id,
    owning_bay_id: request.owning_bay_id,
    funding_epoch: request.funding_epoch,
  });
}

async function releaseExpiredRestart(
  api: Awaited<ReturnType<typeof payerApi>>,
  pending: PendingCourseRestart,
  binding: ComputeVmFundingBinding,
): Promise<void> {
  const result = await api.settleComputeVmFunding({
    account_id: pending.request.account_id,
    binding,
    running_until: binding.stop_at,
    release_undispatched: true,
  });
  // Fail closed: a payer that does not confirm the release (e.g. an older
  // version that ignores the flag) must not get a second reservation.
  if (
    result.released_undispatched !== true ||
    result.committed_usd == null ||
    !toDecimal(result.committed_usd).eq(0)
  )
    fundingConflict(
      "The expired restart authorization could not be released yet; try again later.",
    );
}

async function replacePendingRestart(
  vm: ComputeVmRow,
  previousEpoch: string,
  old: PendingCourseRestart,
  next: PendingCourseRestart,
): Promise<PendingCourseRestart> {
  const { rows } = await getPool().query<{ restart: PendingCourseRestart }>(
    `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,course_funding,restart}',$4::jsonb),updated_at=clock_timestamp()
    WHERE id=$1 AND metadata#>>'{billing,course_funding,funding_epoch}'=$2 AND instance_generation=$3 AND state='stopped' AND desired_state='stopped' AND deleted_at IS NULL
      AND metadata#>>'{billing,course_funding,restart,operation_id}'=$5 AND metadata#>>'{billing,course_funding,restart,request,funding_epoch}'=$6
    RETURNING metadata#>'{billing,course_funding,restart}' AS restart`,
    [
      vm.id,
      previousEpoch,
      vm.instance_generation,
      JSON.stringify(next),
      old.operation_id,
      old.request.funding_epoch,
    ],
  );
  if (!rows.length)
    fundingConflict("VM changed while preparing its sponsored restart.");
  return rows[0].restart;
}

/** Runs inside the scheduled-start transaction after it locks the current VM. */
export async function applyPreparedCourseRestart(
  db: PoolClient,
  vm: ComputeVmRow,
  prepared: PreparedCourseRestart,
): Promise<ComputeVmRow> {
  const current = vm.metadata.billing.course_funding;
  const pending = current.restart;
  if (
    current.funding_epoch !== prepared.previous_epoch ||
    pending?.operation_id !== prepared.operation_id ||
    pending.request.funding_epoch !== prepared.binding.funding_epoch ||
    vm.state !== "stopped" ||
    vm.desired_state !== "stopped" ||
    !vm.stopped_at ||
    vm.instance_generation + 1 !== prepared.binding.resource_generation
  )
    fundingConflict("Sponsored restart resource generation changed.");
  const cutover = new Date();
  const binding = prepared.binding;
  if (new Date(binding.stop_at) <= cutover)
    fundingConflict("Sponsored restart authority expired before dispatch.");
  const history = [
    ...(current.history ?? []),
    {
      binding: current.binding,
      running_until: vm.stopped_at.toISOString(),
      transferred_at: cutover.toISOString(),
      successor_reservation_id: binding.reservation_id,
      successor_binding: binding,
      egress: vm.metadata.billing.egress ?? {},
    },
  ];
  const {
    rows: [updated],
  } = await db.query<ComputeVmRow>(
    `UPDATE compute_vms SET instance_generation=$2,stopped_at=NULL,accrued_cost=0,
    metadata=jsonb_set(jsonb_set(jsonb_set(metadata,'{billing,course_funding}',$3::jsonb),'{billing,egress}',$4::jsonb),'{provider_generation_provisioning}','true'::jsonb),updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
    [
      vm.id,
      binding.resource_generation,
      JSON.stringify({
        source: binding.source,
        binding,
        funding_epoch: binding.funding_epoch,
        retention_agreement: current.retention_agreement,
        history,
      }),
      JSON.stringify({
        total_bytes: 0,
        metered_through_at: cutover.toISOString(),
        finalized: false,
      }),
    ],
  );
  await insertComputeInstance(updated, db);
  return updated;
}

const RELEASE_BATCH_SIZE = 20;
const FIRST_ID = "00000000-0000-0000-0000-000000000000";
let releaseCursor = FIRST_ID;

/** A restart that was prepared but never applied (its request failed, or its
 * worker was lost), and that nobody tried again: its reservation is released
 * once it has expired, also if the VM is deleted since. Else the payer's money
 * stays reserved, and a course's budget that holds it can't be closed. Without
 * a reservation nothing is held: the request stays stored, for one that is
 * still committed late, until a new restart replaces it. If the VM's owner took
 * it over since, the request went along. It doesn't keep their agreement from
 * ending, and is then stored with the past one (personal-stopped.ts). */
export async function releaseAbandonedCourseRestarts(): Promise<void> {
  const { rows } = await getPool().query<ComputeVmRow>(
    `SELECT * FROM compute_vms WHERE owning_bay_id=$1 AND id>$2
       AND ${COMPUTE_VM_V2_SQL}
       AND (metadata#>'{billing,course_funding,restart,request}' IS NOT NULL
         OR metadata#>'{billing,past_course_funding,restart,request}' IS NOT NULL)
     ORDER BY id LIMIT $3`,
    [getConfiguredBayId(), releaseCursor, RELEASE_BATCH_SIZE],
  );
  releaseCursor =
    rows.length === RELEASE_BATCH_SIZE ? rows[rows.length - 1].id : FIRST_ID;
  for (const vm of rows) {
    const { course_funding, past_course_funding } = vm.metadata.billing;
    const pending: PendingCourseRestart = (
      course_funding?.restart?.request ? course_funding : past_course_funding
    ).restart;
    // (its reservation never ends later than requested_until)
    if (
      restartClock.now() <
      restartRequestedUntil(pending) + RESTART_RESERVE_IN_FLIGHT_MS
    )
      continue;
    try {
      const api = await payerApi(pending.request.account_id);
      const binding = await lookupPendingRestart(api, pending);
      if (!binding) continue;
      // (the payer refuses it for one that hasn't expired, or was used)
      await releaseExpiredRestart(api, pending, binding);
      // (not one that has replaced it meanwhile. The agreement may have ended
      //  meanwhile, too: so wherever it is now)
      await getPool().query(
        `UPDATE compute_vms SET updated_at=clock_timestamp(),
           metadata=metadata #- CASE WHEN metadata#>>'{billing,course_funding,restart,request,funding_epoch}'=$2
             THEN '{billing,course_funding,restart}'::text[] ELSE '{billing,past_course_funding,restart}'::text[] END
         WHERE id=$1 AND $2 IN (metadata#>>'{billing,course_funding,restart,request,funding_epoch}',
           metadata#>>'{billing,past_course_funding,restart,request,funding_epoch}')`,
        [vm.id, pending.request.funding_epoch],
      );
      logger.info("released the reservation of an abandoned restart", {
        vm_id: vm.id,
        reservation_id: binding.reservation_id,
      });
    } catch (err) {
      logger.warn("an abandoned restart's reservation remains", {
        vm_id: vm.id,
        err,
      });
    }
  }
}
