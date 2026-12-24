/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { getManagedComputeProviderCapabilities } from "@cocalc/util/compute-vm-providers";
import { createHash } from "node:crypto";
import type { PoolClient } from "@cocalc/database/pool";
import type {
  ComputeVmFundingBinding,
  CheckComputeVmFundingRequest,
  VmPersonalFundingTerms,
} from "@cocalc/util/compute-vm-funding";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import type { VolumePersonalFundingTerms } from "@cocalc/util/compute-volume-personal-funding";
import { fundingAmount, fundingDate } from "@cocalc/util/compute-funding";
import { moneyToDbString, toDecimal } from "@cocalc/util/money";
import {
  fundingAuthorityEpoch,
  reserveAccountFundingBacking,
  withFundingAccountTransaction,
} from "./backing";
import {
  assertComputeFundingServicePolicy,
  getComputeFundingPolicyInTransaction,
} from "./policy";
import {
  fundingConflict,
  fundingEvent,
  heldForEgress,
  quoteVmFundingAdmission,
  renewedVmFundingHold,
  VM_FUNDING_MARGIN_MS,
  VM_FUNDING_STORAGE_MS,
} from "./vm-reservations";
import type { VmFundingReservation } from "./vm-reservations";
import {
  assertFundingExposureAvailable,
  loadFundingExposureBudget,
} from "./exposure";
import type { FundingExposureBudget } from "./exposure";

interface PersonalConsent {
  id: string;
  payer_account_id: string;
  vm_id: string | null;
  volume_id: string | null;
  terms: VmPersonalFundingTerms | VolumePersonalFundingTerms;
  state: string;
  version: number;
  committed_usd: string;
  spent_usd: string;
}

type PersonalVolumeReservationInput = Pick<
  ComputeVolumeRow,
  "id" | "owner_account_id" | "owning_bay_id" | "provider" | "metadata"
>;
export type PersonalVmReservationInput = Pick<
  ComputeVmRow,
  | "id"
  | "owner_account_id"
  | "owning_bay_id"
  | "provider"
  | "metadata"
  | "instance_generation"
  | "effective_pricing_model"
  | "stop_at"
  | "expires_at"
>;

/** A remote handoff reserves before its owning-bay commit; it has not started
 * a new metered interval merely because funding was prepared. */
export async function reserveUndispatchedPersonalVolumeInTransaction(
  client: PoolClient,
  volume: PersonalVolumeReservationInput,
  consentId: string,
  reservationId: string,
  until: Date,
  exposureBudget: FundingExposureBudget,
  vm?: PersonalVmReservationInput,
): Promise<ComputeVmFundingBinding> {
  return reservePersonalResourceInTransaction(
    client,
    vm,
    consentId,
    until,
    exposureBudget,
    { volume, reservationId },
  );
}

export async function reservePersonalVmInTransaction(
  client: PoolClient,
  vm: PersonalVmReservationInput,
  consentId: string,
  until: Date,
  exposureBudget: FundingExposureBudget,
): Promise<ComputeVmFundingBinding> {
  return reservePersonalResourceInTransaction(
    client,
    vm,
    consentId,
    until,
    exposureBudget,
  );
}

export async function reservePersonalVolumeInTransaction(
  client: PoolClient,
  vm: ComputeVmRow | undefined,
  volume: ComputeVolumeRow,
  consentId: string,
  reservationId: string,
  until: Date,
  exposureBudget: FundingExposureBudget,
  cutover: Date,
): Promise<ComputeVmFundingBinding> {
  const binding = await reservePersonalResourceInTransaction(
    client,
    vm,
    consentId,
    until,
    exposureBudget,
    {
      volume,
      reservationId,
    },
  );
  // The retained disk already exists. Its new funded interval begins at the
  // same atomic cutover as the old interval ends, not at the next worker poll.
  const {
    rows: [row],
  } = await client.query<VmFundingReservation>(
    "UPDATE compute_funding_reservations SET dispatched_at=$2,state='dispatched' WHERE id=$1 AND dispatched_at IS NULL RETURNING *",
    [binding.reservation_id, cutover],
  );
  if (row) await fundingEvent(client, row, "dispatched", binding);
  return binding;
}

async function reservePersonalResourceInTransaction(
  client: PoolClient,
  vm: PersonalVmReservationInput | undefined,
  consentId: string,
  until: Date,
  exposureBudget: FundingExposureBudget,
  home?: { volume: PersonalVolumeReservationInput; reservationId: string },
): Promise<ComputeVmFundingBinding> {
  const resource = home?.volume ?? vm;
  if (!resource) fundingConflict("Missing personal funding resource.");
  const payer = resource.owner_account_id;
  const reservationId = home?.reservationId ?? consentId;
  const resourceKind = home ? "compute-volume" : "compute-vm";
  const {
    rows: [consent],
  } = await client.query<PersonalConsent>(
    "SELECT * FROM compute_vm_personal_consents WHERE id=$1 AND payer_account_id=$2 AND vm_id IS NOT DISTINCT FROM $3::uuid AND volume_id IS NOT DISTINCT FROM $4::uuid FOR UPDATE",
    [consentId, payer, vm?.id ?? null, vm ? null : resource.id],
  );
  if (
    !consent ||
    consent.state !== "preparing" ||
    new Date(consent.terms.ends_at) < until ||
    (home &&
      (!("home_volume_ids" in consent.terms
        ? consent.terms.home_volume_ids.includes(resource.id)
        : consent.terms.volume_id === resource.id) ||
        resource.owner_account_id !== payer ||
        (vm && resource.owning_bay_id !== vm.owning_bay_id)))
  )
    fundingConflict("Personal consent no longer authorizes this handoff.");
  const {
    rows: [existing],
  } = await client.query<VmFundingReservation>(
    "SELECT * FROM compute_funding_reservations WHERE id=$1 AND payer_account_id=$2 FOR UPDATE",
    [reservationId, payer],
  );
  if (existing) {
    const binding = existing.pricing_snapshot.binding;
    if (
      binding.resource_id !== resource.id ||
      binding.source.kind !== "personal" ||
      binding.source.consent_id !== consentId ||
      (binding.resource_kind ?? "compute-vm") !== resourceKind
    )
      fundingConflict("Personal reservation retry changed its resource.");
    return binding;
  }
  const now = new Date();
  const rate =
    home?.volume.metadata.billing.rate ??
    vm!.metadata.billing.running_rates[vm!.effective_pricing_model];
  const storage = home ? rate : vm!.metadata.billing.stopped_rate;
  const quote = quoteVmFundingAdmission(
    {
      requested_until: new Date(now.valueOf() + 25 * 60_000).toISOString(),
      requested_stop_at: new Date(
        Math.min(
          until.valueOf() - VM_FUNDING_MARGIN_MS,
          home ? Infinity : (vm!.stop_at?.valueOf() ?? Infinity),
        ),
      ).toISOString(),
      requested_delete_at: new Date(
        Math.min(
          new Date(consent.terms.ends_at).valueOf() + VM_FUNDING_STORAGE_MS,
          home ? Infinity : (vm!.expires_at?.valueOf() ?? Infinity),
        ),
      ).toISOString(),
      hourly_cost_usd: rate.hourly_cost_usd,
      storage_hourly_cost_usd: storage.hourly_cost_usd,
    },
    now,
  );
  const egress =
    !home && getManagedComputeProviderCapabilities(vm!.provider).egressBilled
      ? fundingAmount(process.env.COCALC_COURSE_VM_EGRESS_RESERVE_USD ?? "1", {
          positive: true,
        })
      : "0";
  const amount = moneyToDbString(
    toDecimal(quote.authorized_usd).plus(heldForEgress(egress)),
  );
  if (
    toDecimal(amount)
      .plus(consent.spent_usd)
      .plus(consent.committed_usd)
      .gt(consent.terms.cap_usd)
  )
    fundingConflict("Personal spending cap cannot cover this reservation.");
  const policy = await getComputeFundingPolicyInTransaction(client, {
    payer_account_id: payer,
    lane: consent.terms.lane,
    for_service: true,
  });
  assertComputeFundingServicePolicy(policy, {
    authorized_usd: amount,
    authorized_until: until.toISOString(),
  });
  await assertFundingExposureAvailable(client, exposureBudget, amount);
  const hold = await reserveAccountFundingBacking(client, {
    payer_account_id: payer,
    source_kind: "resource",
    source_id: reservationId,
    lane: consent.terms.lane,
    authorized_usd: amount,
    capacity_usd: policy.backing_capacity_usd,
  });
  const binding: ComputeVmFundingBinding = {
    source: { kind: "personal", consent_id: consentId },
    payer_account_id: payer,
    payer_authority_epoch: fundingAuthorityEpoch(client, payer),
    reservation_id: reservationId,
    funding_epoch: reservationId,
    resource_kind: resourceKind,
    resource_id: resource.id,
    resource_generation: home
      ? home.volume.metadata.billing.course_funding.binding
          .resource_generation + 1
      : vm!.instance_generation + 1,
    owner_account_id: payer,
    owning_bay_id: resource.owning_bay_id,
    lane: consent.terms.lane,
    ...quote,
    authorized_usd: amount,
    egress_usd: egress,
    authorized_until: until.toISOString(),
  };
  const request = {
    account_id: payer,
    source: binding.source,
    resource_id: resource.id,
    resource_kind: resourceKind,
    resource_generation: binding.resource_generation,
    owner_account_id: payer,
    owning_bay_id: resource.owning_bay_id,
    funding_epoch: reservationId,
    provider: resource.provider,
    hourly_cost_usd: rate.hourly_cost_usd,
    storage_hourly_cost_usd: storage.hourly_cost_usd,
    pricing_snapshot: rate.pricing_snapshot,
    requested_until: until.toISOString(),
  };
  const {
    rows: [row],
  } = await client.query<VmFundingReservation>(
    `INSERT INTO compute_funding_reservations
    (id,payer_account_id,personal_hold_id,personal_lane,resource_id,resource_generation,resource_kind,funding_epoch,operation_id,
    request_hash,pricing_snapshot,authorized_usd,protected_usd,authorized_until,usage_window_5h_id,usage_window_7d_id,state)
    VALUES ($1,$2,$3,$4,$5,$6,$14,$1,$1,$7,$8,$9,$10,$11,$12,$13,'reserved') RETURNING *`,
    [
      reservationId,
      payer,
      hold.id,
      consent.terms.lane,
      resource.id,
      binding.resource_generation,
      createHash("sha256").update(JSON.stringify(request)).digest("hex"),
      { request, binding },
      amount,
      binding.protected_usd,
      until,
      policy.windows["5h"].window!.id,
      policy.windows["7d"].window!.id,
      resourceKind,
    ],
  );
  await client.query(
    "UPDATE compute_vm_personal_consents SET committed_usd=committed_usd+$2,updated_at=clock_timestamp() WHERE id=$1",
    [consentId, amount],
  );
  await fundingEvent(client, row, "reserved", binding);
  return binding;
}

export async function lockPersonalVmReservation(
  client: PoolClient,
  opts: CheckComputeVmFundingRequest,
) {
  const supplied = opts.binding;
  if (
    supplied.source.kind !== "personal" ||
    opts.account_id !== supplied.owner_account_id ||
    opts.account_id !== supplied.payer_account_id
  )
    fundingConflict("Stale personal VM authority.");
  await (
    await import("./authority")
  ).assertFundingReservationAuthority(
    client,
    opts.account_id,
    fundingAuthorityEpoch(client, opts.account_id),
    supplied,
  );
  const {
    rows: [consent],
  } = await client.query<PersonalConsent>(
    "SELECT * FROM compute_vm_personal_consents WHERE id=$1 AND payer_account_id=$2 FOR UPDATE",
    [supplied.source.consent_id, opts.account_id],
  );
  const {
    rows: [hold],
  } = await client.query<{ id: string; remaining_usd: string }>(
    "SELECT id,remaining_usd FROM account_funding_holds WHERE payer_account_id=$1 AND source_kind='resource' AND source_id=$2 FOR UPDATE",
    [opts.account_id, supplied.reservation_id],
  );
  const {
    rows: [reservation],
  } = await client.query<VmFundingReservation & { personal_hold_id: string }>(
    "SELECT * FROM compute_funding_reservations WHERE id=$1 AND payer_account_id=$2 FOR UPDATE",
    [supplied.reservation_id, opts.account_id],
  );
  const binding = reservation?.pricing_snapshot?.binding;
  if (
    !consent ||
    !hold ||
    !binding ||
    reservation.personal_hold_id !== hold.id ||
    binding.source.kind !== "personal" ||
    binding.source.consent_id !== consent.id ||
    ((binding.resource_kind ?? "compute-vm") === "compute-volume"
      ? !("home_volume_ids" in consent.terms
          ? consent.terms.home_volume_ids.includes(supplied.resource_id)
          : consent.volume_id === supplied.resource_id &&
            consent.terms.volume_id === supplied.resource_id)
      : consent.vm_id !== supplied.resource_id) ||
    (binding.resource_kind ?? "compute-vm") !==
      (supplied.resource_kind ?? "compute-vm")
  )
    fundingConflict("Missing personal VM reservation or consent.");
  for (const key of [
    "resource_id",
    "resource_generation",
    "funding_epoch",
    "owner_account_id",
    "owning_bay_id",
    "payer_account_id",
  ] as const)
    if (binding[key] !== supplied[key])
      fundingConflict("Personal VM binding changed.");
  return {
    reservation,
    binding,
    consent,
    hold_id: hold.id,
    hold_remaining_usd: hold.remaining_usd,
    pool: null,
    grant: null,
  };
}

export async function checkPersonalVmFunding(
  opts: CheckComputeVmFundingRequest,
): Promise<ComputeVmFundingBinding> {
  const exposureBudget = opts.renew_until
    ? await loadFundingExposureBudget(opts.binding.owning_bay_id)
    : undefined;
  return withFundingAccountTransaction(opts.account_id, async (client) => {
    const { reservation, binding, consent, hold_id, hold_remaining_usd } =
      await lockPersonalVmReservation(client, opts);
    const now = new Date();
    if (
      consent.state !== "active" ||
      new Date(consent.terms.ends_at) <= now ||
      new Date(binding.stop_at) <= now ||
      ["settled", "settling"].includes(reservation.state)
    )
      fundingConflict("Personal VM funding authorization ended.");
    const meter = reservation.pricing_snapshot.meter;
    if (
      binding.resource_kind !== "compute-volume" &&
      getManagedComputeProviderCapabilities(
        reservation.pricing_snapshot.request.provider,
      ).egressBilled
    ) {
      if (
        toDecimal(meter?.public_egress_bytes ?? 0)
          .div(1e9)
          .mul("0.1")
          .gte(binding.egress_usd)
      )
        fundingConflict("Personal VM egress cap exhausted.");
      if (
        reservation.dispatched_at &&
        now.valueOf() -
          new Date(
            meter?.egress_complete_through ?? reservation.dispatched_at,
          ).valueOf() >
          15 * 60_000
      )
        fundingConflict("Personal VM egress observation is stale.");
    }
    const policy = await getComputeFundingPolicyInTransaction(client, {
      payer_account_id: opts.account_id,
      lane: binding.lane,
      for_service: true,
      already_reserved: true,
    });
    assertComputeFundingServicePolicy(policy, {
      authorized_usd: reservation.authorized_usd,
      authorized_until: binding.authorized_until,
      already_reserved: true,
      // (as a course's: a usage window that ends doesn't end the service. What is
      //  held counts in full in the next one too)
      rolling_service: true,
    });
    if (opts.renew_until) {
      const until = new Date(
        Math.min(
          new Date(fundingDate(opts.renew_until)).valueOf(),
          new Date(consent.terms.ends_at).valueOf(),
          now.valueOf() + 20 * 60_000,
        ),
      );
      if (until > reservation.authorized_until) {
        const next = renewedVmFundingHold(reservation, until, [
          hold_remaining_usd,
          consent.committed_usd,
        ]);
        const change = next.change_usd;
        const grows = toDecimal(change).gt(0);
        if (
          grows &&
          (toDecimal(consent.spent_usd)
            .plus(consent.committed_usd)
            .plus(change)
            .gt(consent.terms.cap_usd) ||
            toDecimal(change).gt(policy.available_backing_usd))
        )
          fundingConflict("Personal VM renewal exceeds its cap or backing.");
        // (without more to hold, the new end is still checked)
        assertComputeFundingServicePolicy(policy, {
          authorized_usd: grows ? change : next.authorized_usd,
          authorized_until: until.toISOString(),
          already_reserved: !grows,
          rolling_service: true,
        });
        // (also with nothing more to hold: it checks, under its lock, that the
        // rollout still admits service)
        await assertFundingExposureAvailable(
          client,
          exposureBudget!,
          grows ? change : "0",
        );
        await client.query(
          "UPDATE account_funding_holds SET authorized_usd=authorized_usd+$2,remaining_usd=remaining_usd+$2,updated_at=clock_timestamp() WHERE id=$1",
          [hold_id, change],
        );
        binding.authorized_usd = next.authorized_usd;
        binding.protected_usd = next.protected_usd;
        binding.authorized_until = until.toISOString();
        binding.stop_at = new Date(
          until.valueOf() - VM_FUNDING_MARGIN_MS,
        ).toISOString();
        binding.storage_delete_at = new Date(
          until.valueOf() + VM_FUNDING_STORAGE_MS,
        ).toISOString();
        await client.query(
          "UPDATE compute_funding_reservations SET authorized_usd=$2,protected_usd=$3,authorized_until=$4,pricing_snapshot=jsonb_set(pricing_snapshot,'{binding}',$5::jsonb),updated_at=clock_timestamp() WHERE id=$1",
          [
            reservation.id,
            next.authorized_usd,
            next.protected_usd,
            until,
            JSON.stringify(binding),
          ],
        );
        await client.query(
          "UPDATE compute_vm_personal_consents SET committed_usd=committed_usd+$2,updated_at=clock_timestamp() WHERE id=$1",
          [consent.id, change],
        );
        await fundingEvent(client, reservation, "renewed", binding);
      }
    }
    if (opts.dispatch && !reservation.dispatched_at) {
      await client.query(
        "UPDATE compute_funding_reservations SET dispatched_at=clock_timestamp(),state='dispatched' WHERE id=$1",
        [reservation.id],
      );
      await fundingEvent(client, reservation, "dispatched", binding);
    }
    return binding;
  });
}
