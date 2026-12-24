/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { getManagedComputeProviderCapabilities } from "@cocalc/util/compute-vm-providers";
import { createHash, randomUUID } from "node:crypto";
import createPurchase from "@cocalc/server/purchases/create-purchase";
import type { PoolClient } from "@cocalc/database/pool";
import type {
  SettleComputeVmFundingRequest,
  ComputeVmFundingSettlement,
} from "@cocalc/util/compute-vm-funding";
import { fundingDate } from "@cocalc/util/compute-funding";
import {
  moneyRoundToCents,
  moneyToDbString,
  toDecimal,
} from "@cocalc/util/money";
import {
  reduceAccountFundingBacking,
  withFundingAccountTransaction,
} from "./backing";
import {
  fundingConflict,
  fundingEvent,
  lockVmFundingReservation,
  type VmFundingReservation,
} from "./vm-reservations";
import { lockPersonalVmReservation } from "./vm-personal-reservations";
import { getLogger } from "@cocalc/backend/logger";

const logger = getLogger("compute:funding:vm-settlement");

/** Exact cumulative metering, rounded only against the cumulative posted total.
 * The remainder survives polling ticks and duplicate observations.
 */
export function cumulativeVmCharge(
  rate: string,
  milliseconds: number,
  ceiling: string,
): { exact: string; charged: string } {
  const exact = toDecimal(rate).mul(Math.max(0, milliseconds)).div(3600_000);
  const bounded = exact.gt(ceiling) ? toDecimal(ceiling) : exact;
  return {
    exact: moneyToDbString(bounded),
    charged: moneyToDbString(moneyRoundToCents(bounded)),
  };
}

/** What a settlement takes from the reserves of its pool and grant: what it
 * charges, and at the end all the reservation has left. A reserve is smaller
 * than what its reservations have left only if its accounting is wrong. The
 * settlement must still succeed, or the hold never closes, so it then takes
 * only what the other reservations don't need, never more than there is.
 * `short` is the rest, over all settlements of this reservation; the audit
 * reports it. The pool and grant are locked, so the others can't change.
 */
async function reserveReductions(
  client: PoolClient,
  row: VmFundingReservation,
  reserved: { pool_usd: string; grant_usd: string },
  reduction: string,
  previous?: { pool_usd: string; grant_usd: string },
) {
  const {
    rows: [others],
  } = await client.query<{ pool_usd: string; grant_usd: string }>(
    `SELECT COALESCE(SUM(remaining),0)::text AS pool_usd,COALESCE(SUM(remaining) FILTER (WHERE grant_id=$2),0)::text AS grant_usd
    FROM (SELECT grant_id,authorized_usd-spent_usd-released_usd AS remaining
      FROM compute_funding_reservations WHERE pool_id=$1 AND id<>$3) r`,
    [row.pool_id, row.grant_id, row.id],
  );
  const take = (budget: "pool_usd" | "grant_usd") => {
    const free = toDecimal(reserved[budget]).minus(others[budget]);
    if (free.gte(reduction)) return reduction;
    return moneyToDbString(free.gt(0) ? free : 0);
  };
  const pool_usd = take("pool_usd");
  const grant_usd = take("grant_usd");
  if (pool_usd === reduction && grant_usd === reduction)
    return { pool_usd, grant_usd, short: previous };
  const missing = (taken: string, before = "0") =>
    moneyToDbString(toDecimal(reduction).minus(taken).plus(before));
  const short = {
    pool_usd: missing(pool_usd, previous?.pool_usd),
    grant_usd: missing(grant_usd, previous?.grant_usd),
  };
  logger.warn("a settlement found less reserved than its hold needs", {
    reservation: row.id,
    short,
  });
  return { pool_usd, grant_usd, short };
}

const RELEASE_REFUSED =
  "Only an expired, undispatched sponsored reservation can be released.";

/** A replaced restart authorization: the VM never ran under it, so nothing is
 * charged and its whole authorization returns to the pool and grant. Runs in
 * settlement's transaction, under the same reservation and source locks.
 */
async function releaseUndispatchedReservation(
  client: PoolClient,
  opts: SettleComputeVmFundingRequest,
  source: Awaited<ReturnType<typeof lockVmFundingReservation>>,
  now: Date,
): Promise<ComputeVmFundingSettlement> {
  const { pool, grant, reservation: row, binding } = source;
  const unreleased = toDecimal(row.authorized_usd)
    .minus(row.spent_usd)
    .minus(row.released_usd);
  const released = {
    charged_usd: moneyToDbString(0),
    authorized_usd: row.authorized_usd,
    committed_usd: moneyToDbString(0),
    overrun: false,
    released_undispatched: true,
  };
  if (row.state === "settled") {
    if (
      row.dispatched_at ||
      !toDecimal(row.spent_usd).eq(0) ||
      !unreleased.eq(0)
    )
      fundingConflict(RELEASE_REFUSED);
    return released;
  }
  if (
    binding.source.kind !== "course" ||
    row.state !== "reserved" ||
    row.dispatched_at ||
    !toDecimal(row.spent_usd).eq(0) ||
    now < new Date(binding.stop_at) ||
    opts.running_started_at != null ||
    opts.meter_as_of != null ||
    opts.stopped_until != null ||
    opts.deleted != null ||
    opts.public_egress_bytes != null ||
    opts.egress_complete_through != null ||
    opts.egress_finalized != null ||
    opts.successor_reservation_id != null ||
    opts.successor_binding != null ||
    opts.transferred_at != null
  )
    fundingConflict(RELEASE_REFUSED);
  const amount = moneyToDbString(unreleased);
  for (const [table, id] of [
    ["compute_funding_pools", pool.id],
    ["compute_funding_grants", grant.id],
  ] as const) {
    const { rowCount } = await client.query(
      `UPDATE ${table} SET reserved_usd=reserved_usd-$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1 AND reserved_usd>=$2`,
      [id, amount],
    );
    if (rowCount !== 1) fundingConflict(RELEASE_REFUSED);
  }
  const { rowCount } = await client.query(
    `UPDATE compute_funding_reservations SET released_usd=released_usd+$2,protected_usd=0,state='settled',updated_at=clock_timestamp()
    WHERE id=$1 AND state='reserved' AND dispatched_at IS NULL`,
    [row.id, amount],
  );
  if (rowCount !== 1) fundingConflict(RELEASE_REFUSED);
  await fundingEvent(client, row, "canceled-before-dispatch", {
    released_usd: amount,
    reason: "replaced-restart",
  });
  return released;
}

export async function settleComputeVmFundingLocal(
  opts: SettleComputeVmFundingRequest,
): Promise<ComputeVmFundingSettlement> {
  // Confirm the successor on its payer home before taking any local financial
  // lock. The owning bay persisted this binding with its cutover; a VM row in
  // the old payer's database is neither required nor authoritative.
  let successorConfirmed = false;
  if (opts.successor_binding) {
    const next = opts.successor_binding;
    if (
      !opts.transferred_at ||
      next.reservation_id !== opts.successor_reservation_id ||
      next.reservation_id === opts.binding.reservation_id ||
      next.resource_id !== opts.binding.resource_id ||
      (next.resource_kind ?? "compute-vm") !==
        (opts.binding.resource_kind ?? "compute-vm") ||
      next.owner_account_id !== opts.binding.owner_account_id ||
      next.owning_bay_id !== opts.binding.owning_bay_id ||
      next.resource_generation <= opts.binding.resource_generation
    )
      fundingConflict("Invalid successor funding identity.");
    const { payerApi } = await import("./vm-funding");
    const confirmed = await (
      await payerApi(next.payer_account_id)
    ).lookupComputeVmFunding({
      account_id: next.payer_account_id,
      source: next.source,
      resource_kind: next.resource_kind,
      resource_id: next.resource_id,
      resource_generation: next.resource_generation,
      owner_account_id: next.owner_account_id,
      owning_bay_id: next.owning_bay_id,
      funding_epoch: next.funding_epoch,
    });
    if (confirmed?.reservation_id !== next.reservation_id)
      fundingConflict("Successor funding reservation has not committed.");
    successorConfirmed = true;
  }
  return withFundingAccountTransaction(opts.account_id, async (client) => {
    if (opts.release_undispatched) {
      // Course-only: a replaced restart authorization never ran.
      if (opts.binding.source.kind !== "course")
        fundingConflict(RELEASE_REFUSED);
      const course = await lockVmFundingReservation(client, opts);
      const {
        rows: [{ now }],
      } = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
      return await releaseUndispatchedReservation(client, opts, course, now);
    }
    const source =
      opts.binding.source.kind === "personal"
        ? await lockPersonalVmReservation(client, opts)
        : await lockVmFundingReservation(client, opts);
    const { pool, grant, reservation: row, binding } = source;
    const currentCommitment = moneyToDbString(
      toDecimal(row.authorized_usd)
        .minus(row.spent_usd)
        .minus(row.released_usd),
    );
    const {
      rows: [{ now }],
    } = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    let runEnd = new Date(fundingDate(opts.running_until));
    const reportedEnd =
      opts.stopped_until == null
        ? undefined
        : new Date(fundingDate(opts.stopped_until));
    let storageEnd = reportedEnd;
    if (
      runEnd > now ||
      (storageEnd && (storageEnd < runEnd || storageEnd > now))
    )
      fundingConflict("Invalid trusted VM metering interval.");
    const previous = row.pricing_snapshot.meter;
    const postedCharge = moneyToDbString(
      toDecimal(row.spent_usd).plus(previous?.payer_egress_overage_usd ?? 0),
    );
    const previousOverrun =
      toDecimal(previous?.platform_overrun_usd ?? 0).gt(0) ||
      toDecimal(previous?.payer_egress_overage_usd ?? 0).gt(0);
    const meterAsOf = new Date(
      fundingDate(opts.meter_as_of ?? opts.stopped_until ?? opts.running_until),
    );
    const runStart =
      opts.running_started_at == null
        ? undefined
        : new Date(fundingDate(opts.running_started_at));
    if (
      meterAsOf > now ||
      runEnd > meterAsOf ||
      (storageEnd && storageEnd > meterAsOf) ||
      (runStart &&
        (runStart > runEnd ||
          !row.dispatched_at ||
          runStart < row.dispatched_at))
    )
      fundingConflict("Invalid persisted VM running interval.");
    // Owning-bay reads can arrive out of order across RPC or sweep workers.
    // Older observations are no-ops, not permanent no-rewind settlement errors.
    if (previous?.meter_as_of && meterAsOf < new Date(previous.meter_as_of))
      return {
        charged_usd: postedCharge,
        authorized_usd: row.authorized_usd,
        committed_usd: currentCommitment,
        overrun: previousOverrun,
      };
    if (
      previous?.running_started_at &&
      previous.running_started_at !== runStart?.toISOString()
    )
      fundingConflict(
        "VM running interval start changed within a funding epoch.",
      );
    const transferredAt = opts.transferred_at ?? previous?.transferred_at;
    const successorId =
      opts.successor_reservation_id ?? previous?.successor_reservation_id;
    if (transferredAt || successorId) {
      if (
        !transferredAt ||
        !successorId ||
        !storageEnd ||
        storageEnd.toISOString() !== fundingDate(transferredAt) ||
        (previous?.transferred_at &&
          previous.transferred_at !== transferredAt) ||
        (previous?.successor_reservation_id &&
          previous.successor_reservation_id !== successorId)
      )
        fundingConflict("Invalid VM funding handoff interval.");
      if (!successorConfirmed && !previous?.transferred_at) {
        const {
          rows: [successor],
        } = await client.query(
          `SELECT r.id FROM compute_funding_reservations r JOIN compute_vms v ON v.id=r.resource_id
        WHERE r.id=$1 AND r.resource_id=$2 AND r.id<>$3 AND r.state<>'settled'
          AND v.owner_account_id=$4 AND v.metadata#>>'{billing,course_funding,binding,reservation_id}'=r.id::text`,
          [successorId, binding.resource_id, row.id, binding.owner_account_id],
        );
        if (!successor)
          fundingConflict("Successor VM funding has not committed.");
      }
    }
    const egressBytes =
      opts.public_egress_bytes ?? previous?.public_egress_bytes ?? 0;
    if (
      !Number.isSafeInteger(egressBytes) ||
      egressBytes < (previous?.public_egress_bytes ?? 0)
    )
      fundingConflict("Egress meter must be a monotonic safe integer.");
    const completeThrough =
      opts.egress_complete_through ?? previous?.egress_complete_through;
    if (
      completeThrough &&
      (new Date(fundingDate(completeThrough)) > now ||
        (previous?.egress_complete_through &&
          new Date(completeThrough) <
            new Date(previous.egress_complete_through)))
    )
      fundingConflict(
        "Egress watermark cannot rewind or extend into the future.",
      );
    // A deletion can be recorded after a metering that was already past it. The
    // charge then ends there: ignored as older, it would leave the hold open for good.
    if (
      previous?.running_started_at &&
      opts.deleted === true &&
      !transferredAt &&
      storageEnd
    ) {
      const metered = new Date(
        previous.stopped_until ?? previous.running_until,
      );
      if (storageEnd < metered) storageEnd = metered;
    }
    // A stop can be found later, with the provider's own time: just before the
    // last answer that the VM runs, up to which it was metered. The run then
    // ends there. (Ignored as older, it would leave the hold open for good.)
    if (
      previous?.running_started_at &&
      storageEnd &&
      runEnd < new Date(previous.running_until) &&
      storageEnd >= new Date(previous.running_until)
    )
      runEnd = new Date(previous.running_until);
    // A confirmed cutover is authoritative even if an older worker observed
    // the prior epoch beyond it. The charge calculation below still refuses
    // any reversal of an already-posted charge; that needs reconciliation.
    if (previous?.running_started_at && !successorConfirmed) {
      if (
        runEnd < new Date(previous.running_until) ||
        (previous.stopped_until &&
          (runEnd.valueOf() !== new Date(previous.running_until).valueOf() ||
            !storageEnd ||
            storageEnd < new Date(previous.stopped_until)))
      )
        return {
          charged_usd: postedCharge,
          authorized_usd: row.authorized_usd,
          committed_usd: currentCommitment,
          overrun: previousOverrun,
        };
    }
    if (row.state === "settled")
      return {
        charged_usd: postedCharge,
        authorized_usd: row.authorized_usd,
        committed_usd: currentCommitment,
        overrun: previousOverrun,
      };
    const request = row.pricing_snapshot.request;
    const runMs = runStart
      ? Math.max(
          0,
          Math.min(runEnd.valueOf(), row.authorized_until.valueOf()) -
            runStart.valueOf(),
        )
      : 0;
    const storageMs =
      runStart && storageEnd
        ? Math.max(
            0,
            Math.min(
              storageEnd.valueOf(),
              new Date(binding.storage_delete_at).valueOf(),
            ) - runEnd.valueOf(),
          )
        : 0;
    const running = cumulativeVmCharge(
      request.hourly_cost_usd,
      runMs,
      moneyToDbString(
        toDecimal(binding.authorized_usd)
          .minus(binding.protected_usd)
          .minus(binding.egress_usd),
      ),
    );
    const storage = cumulativeVmCharge(
      request.storage_hourly_cost_usd,
      storageMs,
      binding.protected_usd,
    );
    const egressExact = getManagedComputeProviderCapabilities(request.provider)
      .egressBilled
      ? toDecimal(egressBytes).div(1_000_000_000).mul("0.1")
      : toDecimal(0);
    const allocatedEgress = egressExact.gt(binding.egress_usd)
      ? toDecimal(binding.egress_usd)
      : egressExact;
    const allocatedExact = toDecimal(running.exact)
      .plus(storage.exact)
      .plus(allocatedEgress);
    const payerExact = pool
      ? toDecimal(running.exact).plus(storage.exact).plus(egressExact)
      : allocatedExact;
    const payerCharged = moneyRoundToCents(payerExact);
    const previousPayerEgressOverage = toDecimal(
      previous?.payer_egress_overage_usd ?? 0,
    );
    // Both amounts are rounded, so their difference can fall by a cent while
    // the usage grows. The overage then stays as it was, and the allocation
    // takes the rest: no part of a posted charge is ever reversed.
    const roundedOverage = payerCharged.minus(
      moneyRoundToCents(allocatedExact),
    );
    const payerEgressOverage = roundedOverage.gt(previousPayerEgressOverage)
      ? roundedOverage
      : previousPayerEgressOverage;
    const allocatedCharged = payerCharged.minus(payerEgressOverage);
    const allocationDelta = allocatedCharged.minus(row.spent_usd);
    const overageDelta = payerEgressOverage.minus(previousPayerEgressOverage);
    const purchaseDelta = allocationDelta.plus(overageDelta);
    if (allocationDelta.lt(0) || overageDelta.lt(0))
      fundingConflict("VM metering would reverse a posted charge.");
    const protectedRemaining = toDecimal(binding.protected_usd).minus(
      storage.charged,
    );
    // A course resource is kept after its hold ends, and the site pays from then
    // on (retained-course-storage.ts). So that storage is not an overrun, and
    // nothing is left to hold credit for.
    const holdEnd = new Date(binding.storage_delete_at);
    const holdEnded = !!pool && !!storageEnd && storageEnd >= holdEnd;
    const overrun =
      !!(runStart && runEnd > row.authorized_until) ||
      !!(!pool && runStart && storageEnd && storageEnd > holdEnd) ||
      egressExact.gt(allocatedEgress);
    const platformOverrun = toDecimal(request.hourly_cost_usd)
      .mul(
        runStart
          ? Math.max(0, runEnd.valueOf() - row.authorized_until.valueOf())
          : 0,
      )
      .div(3600_000)
      .plus(
        toDecimal(request.storage_hourly_cost_usd)
          .mul(
            !pool && runStart && storageEnd
              ? Math.max(0, storageEnd.valueOf() - holdEnd.valueOf())
              : 0,
          )
          .div(3600_000),
      )
      .plus(pool ? 0 : egressExact.minus(allocatedEgress));
    if (purchaseDelta.gt(0)) {
      // Each ledger segment is closed and has an explicit cost. In particular,
      // no cost_per_hour-only purchase can extrapolate beyond authorization.
      let start =
        previous?.stopped_until ??
        previous?.running_until ??
        runStart?.toISOString() ??
        completeThrough ??
        runEnd.toISOString();
      const end = storageEnd ?? runEnd;
      if (new Date(start) >= end)
        start =
          previous?.egress_complete_through ?? runStart?.toISOString() ?? start;
      const exactWithCarry = payerExact
        .minus(row.spent_usd)
        .minus(previousPayerEgressOverage);
      const operation = randomUUID();
      const purchaseId = await createPurchase({
        client,
        account_id: opts.account_id,
        service: "dedicated-host",
        cost: purchaseDelta,
        unrounded_cost: exactWithCarry,
        time: end,
        period_start: new Date(start),
        period_end: end,
        tag: `course-compute:${binding.funding_epoch}`,
        description: {
          type: "dedicated-host",
          host_id: binding.resource_id,
          resource_kind: binding.resource_kind ?? "compute-vm",
          product_kind:
            binding.resource_kind === "compute-volume"
              ? undefined
              : "virtual-machine",
          provider: request.provider,
          funding_lane: binding.lane === "prepaid" ? "prepaid" : "credit",
          hourly_cost_usd: request.hourly_cost_usd,
        },
      });
      await client.query(
        `INSERT INTO compute_funding_purchase_attributions
        (purchase_id,payer_account_id,reservation_id,operation_id,request_hash,started_at,ended_at,exact_cost_usd,charged_usd,course_egress_overage_usd)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          purchaseId,
          opts.account_id,
          row.id,
          operation,
          createHash("sha256").update(JSON.stringify(opts)).digest("hex"),
          start,
          end,
          moneyToDbString(exactWithCarry),
          moneyToDbString(purchaseDelta),
          moneyToDbString(overageDelta),
        ],
      );
      if (allocationDelta.gt(0))
        await reduceAccountFundingBacking(client, {
          payer_account_id: opts.account_id,
          hold_id: pool ? pool.hold_id : source.hold_id!,
          amount_usd: moneyToDbString(allocationDelta),
        });
    }
    // A validated handoff ends network use at the confirmed stop, but bills
    // retained storage until cutover. Its frozen egress snapshot need not cover
    // that later storage-only interval. Deletion still requires its own watermark.
    // A course's ended hold needs the egress of the finished run.
    const finalized =
      (opts.deleted === true || !!transferredAt || holdEnded) &&
      (!getManagedComputeProviderCapabilities(request.provider).egressBilled ||
        binding.resource_kind === "compute-volume" ||
        (holdEnded &&
          completeThrough != null &&
          new Date(completeThrough) >= runEnd) ||
        (opts.egress_finalized === true &&
          completeThrough != null &&
          new Date(completeThrough) >=
            // (the egress ends with the VM, not where its charge does)
            (transferredAt ? runEnd : (reportedEnd ?? runEnd))));
    const release = finalized
      ? toDecimal(row.authorized_usd)
          .minus(allocatedCharged)
          .minus(row.released_usd)
      : toDecimal(0);
    const reduction = moneyToDbString(allocationDelta.plus(release));
    let releaseShort: { pool_usd: string; grant_usd: string } | undefined;
    if (pool && grant) {
      const { short, ...taken } = await reserveReductions(
        client,
        row,
        { pool_usd: pool.reserved_usd, grant_usd: grant.reserved_usd },
        reduction,
        previous?.release_short,
      );
      releaseShort = short;
      await client.query(
        "UPDATE compute_funding_pools SET spent_usd=spent_usd+$2,reserved_usd=reserved_usd-$3,version=version+1,updated_at=clock_timestamp() WHERE id=$1",
        [pool.id, moneyToDbString(allocationDelta), taken.pool_usd],
      );
      await client.query(
        "UPDATE compute_funding_grants SET spent_usd=spent_usd+$2,reserved_usd=reserved_usd-$3,version=version+1,updated_at=clock_timestamp() WHERE id=$1",
        [grant.id, moneyToDbString(allocationDelta), taken.grant_usd],
      );
    } else {
      await client.query(
        "UPDATE compute_vm_personal_consents SET spent_usd=spent_usd+$2,committed_usd=committed_usd-$3,updated_at=clock_timestamp() WHERE id=$1",
        [source.consent!.id, moneyToDbString(allocationDelta), reduction],
      );
      if (release.gt(0))
        await reduceAccountFundingBacking(client, {
          payer_account_id: opts.account_id,
          hold_id: source.hold_id!,
          amount_usd: moneyToDbString(release),
        });
    }
    const meter = {
      running_started_at: runStart?.toISOString() ?? null,
      meter_as_of: meterAsOf.toISOString(),
      running_until: runEnd.toISOString(),
      stopped_until: storageEnd?.toISOString(),
      public_egress_bytes: egressBytes,
      egress_complete_through: completeThrough,
      egress_finalized:
        opts.egress_finalized ?? previous?.egress_finalized ?? false,
      platform_overrun_usd: moneyToDbString(platformOverrun),
      payer_egress_overage_usd: moneyToDbString(payerEgressOverage),
      transferred_at: transferredAt,
      successor_reservation_id: successorId,
      release_short: releaseShort,
    };
    await client.query(
      `UPDATE compute_funding_reservations SET spent_usd=$2,released_usd=released_usd+$3,
      protected_usd=$4,state=$5,pricing_snapshot=jsonb_set(pricing_snapshot,'{meter}',$6::jsonb),updated_at=clock_timestamp() WHERE id=$1`,
      [
        row.id,
        moneyToDbString(allocatedCharged),
        moneyToDbString(release),
        finalized ? "0" : moneyToDbString(protectedRemaining),
        finalized
          ? "settled"
          : storageEnd || opts.deleted
            ? "settling"
            : runStart
              ? "consuming"
              : row.state,
        JSON.stringify(meter),
      ],
    );
    await fundingEvent(client, row, overrun ? "uncertain" : "charged", {
      ...meter,
      delta_usd: moneyToDbString(purchaseDelta),
      allocated_delta_usd: moneyToDbString(allocationDelta),
      course_egress_overage_delta_usd: moneyToDbString(overageDelta),
      released_usd: moneyToDbString(release),
      cumulative_exact_usd: moneyToDbString(payerExact),
      overrun,
      deleted: opts.deleted === true,
    });
    return {
      charged_usd: moneyToDbString(payerCharged),
      authorized_usd: row.authorized_usd,
      committed_usd: moneyToDbString(
        toDecimal(row.authorized_usd)
          .minus(allocatedCharged)
          .minus(row.released_usd)
          .minus(release),
      ),
      overrun,
    };
  });
}
