/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import { toDecimal } from "@cocalc/util/money";
import { COMPUTE_VOLUME_V2_SQL } from "./contract";
import { enqueueComputeWork } from "./db";
import type { ComputeVolumeRow } from "./types";
import {
  COMPUTE_VOLUME_BILLING_OWED_ERROR,
  cancelsComputeVolumeGrowth,
  computeVolumeBillingOwed,
  computeVolumeSwitchTime,
  computeVolumeGrowthCancelled,
  computeVolumeSizeRequestError,
  pendingComputeVolumeGrowth,
  volumeBillingTermsVersion,
} from "./volume-billing-terms";
import { effectiveComputeVolumeSizeGb } from "./volume-size";
import { computeWorkLeaseSql, requireFencedResourceUpdate } from "./work-lease";

const pool = () => getPool();

type NewVolume = Omit<
  ComputeVolumeRow,
  | "created_at"
  | "updated_at"
  | "ready_at"
  | "resized_at"
  | "detached_at"
  | "deleted_at"
>;

export async function insertComputeVolume(
  row: NewVolume,
  maxPerAccount: number,
): Promise<ComputeVolumeRow> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<ComputeVolumeRow>(
      `SELECT * FROM compute_volumes
       WHERE owner_account_id=$1 AND idempotency_key=$2
         AND ${COMPUTE_VOLUME_V2_SQL}
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [row.owner_account_id, row.idempotency_key],
    );
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return existing.rows[0];
    }
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('compute-volume-admission', 0))",
    );
    const { rows: countRows } = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM compute_volumes
       WHERE owner_account_id=$1 AND deleted_at IS NULL
         AND ${COMPUTE_VOLUME_V2_SQL}`,
      [row.owner_account_id],
    );
    const count = Number(countRows[0]?.count ?? 0);
    if (count >= maxPerAccount) {
      throw new Error(
        `managed compute volume account limit reached (${count}/${maxPerAccount})`,
      );
    }
    const collision = await client.query(
      `SELECT id FROM compute_volumes
       WHERE owner_account_id=$1 AND name=$2 AND deleted_at IS NULL
         AND ${COMPUTE_VOLUME_V2_SQL}
       LIMIT 1 FOR UPDATE`,
      [row.owner_account_id, row.name],
    );
    if (collision.rowCount) {
      throw new Error(`compute volume name '${row.name}' is already in use`);
    }
    const { rows } = await client.query<ComputeVolumeRow>(
      `INSERT INTO compute_volumes (
         id, name, owner_account_id, owning_bay_id, project_id, provider, region, zone,
         role, funding_mode, provider_spec, disk_type, filesystem, size_gb,
         desired_size_gb, effective_size_gb, provider_disk_id,
         state, desired_state, attached_vm_id, attachment_generation,
         attachment_state, created_at, updated_at, monthly_price_per_gb,
         authorized_monthly_cost, billing_state, idempotency_key, error, metadata
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
         $19,$20,$21,$22,NOW(),NOW(),$23,$24,$25,$26,$27,$28
       ) RETURNING *`,
      [
        row.id,
        row.name,
        row.owner_account_id,
        row.owning_bay_id,
        row.project_id ?? null,
        row.provider,
        row.region,
        row.zone,
        row.role,
        row.funding_mode,
        row.provider_spec,
        row.disk_type,
        row.filesystem,
        row.size_gb,
        row.desired_size_gb,
        row.effective_size_gb,
        row.provider_disk_id,
        row.state,
        row.desired_state,
        row.attached_vm_id ?? null,
        row.attachment_generation,
        row.attachment_state,
        row.monthly_price_per_gb,
        row.authorized_monthly_cost,
        row.billing_state,
        row.idempotency_key,
        row.error ?? null,
        row.metadata,
      ],
    );
    await client.query("COMMIT");
    return rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function getComputeVolumeById(
  id: string,
  { client }: { client?: PoolClient } = {},
) {
  const { rows } = await (client ?? pool()).query<ComputeVolumeRow>(
    "SELECT * FROM compute_volumes WHERE id=$1",
    [id],
  );
  return rows[0];
}

export async function resolveOwnedComputeVolume(opts: {
  owner_account_id: string;
  id_or_name: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
     WHERE owner_account_id=$1 AND (id::text=$2 OR name=$2) ${deletedClause}
       AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY created_at DESC LIMIT 1`,
    [opts.owner_account_id, opts.id_or_name],
  );
  return rows[0];
}

export async function resolveProjectComputeVolume(opts: {
  project_id: string;
  id_or_name: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
     WHERE project_id=$1 AND (id::text=$2 OR name=$2) ${deletedClause}
       AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY created_at DESC LIMIT 2`,
    [opts.project_id, opts.id_or_name],
  );
  if (rows.length > 1) {
    throw new Error(
      `compute volume name '${opts.id_or_name}' is ambiguous in this project; use its UUID`,
    );
  }
  return rows[0];
}

export async function listOwnedComputeVolumes(opts: {
  owner_account_id: string;
  project_id?: string;
  include_deleted?: boolean;
}) {
  const params: any[] = [opts.owner_account_id];
  let projectClause = "";
  if (opts.project_id) {
    params.push(opts.project_id);
    projectClause = `AND project_id=$${params.length}`;
  }
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
     WHERE owner_account_id=$1 ${projectClause} ${deletedClause}
       AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY created_at DESC`,
    params,
  );
  return rows;
}

export async function listProjectComputeVolumes(opts: {
  project_id: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
     WHERE project_id=$1 ${deletedClause}
       AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY created_at DESC`,
    [opts.project_id],
  );
  return rows;
}

export async function listComputeVolumesForInventory() {
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
      WHERE deleted_at IS NULL
      ORDER BY created_at`,
  );
  return rows;
}

/** What updateComputeVolume may write: not the sizes, which are written only
 * with their rate, by requestComputeVolumeSize and confirmComputeVolumeSize. */
export type ComputeVolumeUpdates = Omit<
  Partial<ComputeVolumeRow>,
  "size_gb" | "desired_size_gb" | "resized_at"
>;

export async function updateComputeVolume(
  id: string,
  updates: ComputeVolumeUpdates,
  { client }: { client?: PoolClient } = {},
) {
  // (billing metadata is an object or absent: anything else, an array
  //  included, would lose the named billing terms, so it is refused)
  const billing = (updates.metadata as any)?.billing;
  if (
    billing != null &&
    (typeof billing !== "object" || Array.isArray(billing))
  ) {
    throw new Error("a compute volume's billing metadata must be an object");
  }
  const allowed = new Set([
    "project_id",
    "effective_size_gb",
    "funding_mode",
    "state",
    "desired_state",
    "attached_vm_id",
    "attachment_state",
    "ready_at",
    "detached_at",
    "deleted_at",
    "monthly_price_per_gb",
    "authorized_monthly_cost",
    "billing_state",
    "billing_updated_at",
    "error",
    "metadata",
  ]);
  const entries = Object.entries(updates).filter(([key]) => allowed.has(key));
  if (!entries.length) return await getComputeVolumeById(id, { client });
  const values = entries.map(([, value]) => value);
  // Provider observations must not overwrite a concurrently renewed funding
  // binding or metering checkpoint carried in an older metadata snapshot.
  // Nor the volume's billing terms: its rate (with its pricing snapshot),
  // when its rate and funding took effect (rate_since, funding_since), which
  // rate its billing has applied (rate_applied_since), the rates before it not
  // yet recorded for the site (past_rates), growth requested and not yet
  // confirmed (requested), a disk seen larger than what is billed
  // (unbilled_size_gb), and a pending funding switch
  // (pending_funding_mode) with its time (switch_at), and what was decided and
  // told as it can't be paid (enforcement: a deletion that a payment has ended
  // must not come back). Those are written only by their own writers on the
  // stored row (requestComputeVolumeSize, confirmComputeVolumeSize,
  // markComputeVolumeTermsApplied, changeComputeVolumeEnforcement, and
  // begin/start/record/drop for a switch); any snapshot write keeps the
  // row's values, exactly (nested nulls included).
  const termKeys = [
    "rate",
    "requested",
    "past_rates",
    "unbilled_size_gb",
    "rate_since",
    "rate_applied_since",
    "funding_since",
    "pending_funding_mode",
    "pending_since",
    "switch_at",
    "enforcement",
  ];
  const storedTerms = termKeys
    .map(
      (key) =>
        `CASE WHEN COALESCE(metadata->'billing','{}'::jsonb) ? '${key}'
           THEN jsonb_build_object('${key}', metadata#>'{billing,${key}}')
           ELSE '{}'::jsonb END`,
    )
    .join(" || ");
  // (stripped from the incoming metadata whenever it has billing, even if
  //  the row has none of them yet: only their writers set them. Billing
  //  metadata that isn't an object, an array included, is refused before
  //  the write.)
  const terms = (i: number) =>
    `CASE WHEN COALESCE(metadata->'billing','{}'::jsonb) ?| array[${termKeys.map((k) => `'${k}'`).join(",")}]
              OR COALESCE($${i}::jsonb,'{}'::jsonb) ? 'billing'
       THEN jsonb_set(COALESCE($${i}::jsonb,'{}'::jsonb),'{billing}',
         (COALESCE($${i}::jsonb->'billing','{}'::jsonb) ${termKeys.map((k) => `- '${k}'`).join(" ")})
         || ${storedTerms},
         true)
       ELSE $${i}::jsonb END`;
  const assignments = entries.map(([key], index) =>
    key === "metadata"
      ? `metadata=CASE WHEN metadata#>'{billing,course_funding}' IS NOT NULL
        THEN jsonb_set(${terms(index + 2)},'{billing,course_funding}',metadata#>'{billing,course_funding}') ELSE ${terms(index + 2)} END`
      : key === "ready_at"
        ? `ready_at=COALESCE(ready_at,$${index + 2})`
        : `${key}=$${index + 2}`,
  );
  const lease = computeWorkLeaseSql(values.length + 2);
  const { rows } = await (client ?? pool()).query<ComputeVolumeRow>(
    `${lease.cte} UPDATE compute_volumes SET ${assignments.join(", ")}, updated_at=NOW()
     WHERE id=$1${lease.clause} RETURNING *`,
    [id, ...values, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

/** When a change of the volume's billing terms takes effect: now by the
 * database's clock, the same for every hub and worker, and always after its
 * last change, so each change has a newer terms version, and after what the
 * site has already recorded. */
export async function nextVolumeTermsTime(
  volume: ComputeVolumeRow,
  { client }: { client?: PoolClient } = {},
): Promise<Date> {
  const { rows } = await (client ?? pool()).query<{ now: Date }>(
    "SELECT clock_timestamp() AS now",
  );
  return new Date(
    Math.max(
      new Date(rows[0].now).valueOf(),
      volumeBillingTermsVersion(volume).valueOf() + 1,
      volume.funding_mode === "site-funded" && volume.billing_updated_at
        ? new Date(volume.billing_updated_at).valueOf() + 1
        : 0,
    ),
  );
}

export async function withLockedComputeVolume<T>(
  id: string,
  fn: (client: PoolClient, volume: ComputeVolumeRow) => Promise<T>,
): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<ComputeVolumeRow>(
      "SELECT * FROM compute_volumes WHERE id=$1 FOR UPDATE",
      [id],
    );
    if (!rows[0]) throw new Error(`compute volume ${id} not found`);
    const result = await fn(client, rows[0]);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** The sizes and the billing keys that go with them, in one statement: the
 * only write of either (for a course volume's requested size and rate, see
 * reserveCourseVolumeGrowth). */
async function writeVolumeSizeTerms(
  client: PoolClient,
  id: string,
  sizes: Pick<ComputeVolumeRow, "size_gb" | "desired_size_gb" | "resized_at">,
  billing: Record<string, any>,
  {
    remove = [],
    monthly,
  }: { remove?: string[]; monthly?: ReturnType<typeof monthlyCost> } = {},
) {
  await client.query(
    `UPDATE compute_volumes
        SET size_gb=$2, desired_size_gb=$3, resized_at=COALESCE($4,resized_at),
            authorized_monthly_cost=COALESCE($7,authorized_monthly_cost),
            monthly_price_per_gb=COALESCE($8,monthly_price_per_gb),
            metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('billing',
              (COALESCE(metadata->'billing','{}'::jsonb) - $5::text[]) || $6::jsonb),
            updated_at=NOW()
      WHERE id=$1`,
    [
      id,
      sizes.size_gb,
      sizes.desired_size_gb,
      sizes.resized_at ?? null,
      remove,
      JSON.stringify(billing),
      monthly?.authorized_monthly_cost ?? null,
      monthly?.monthly_price_per_gb ?? null,
    ],
  );
}

/** What a size costs a month at a rate, as the API writes it for a request:
 * what the owner is shown, and what a later funding change is authorized for. */
function monthlyCost(
  volume: ComputeVolumeRow,
  size_gb: number,
  rate?: Record<string, any>,
) {
  if (rate?.hourly_cost_usd == null) return;
  const monthly = toDecimal(rate.hourly_cost_usd).mul(730);
  return {
    authorized_monthly_cost: monthly.toFixed(6),
    monthly_price_per_gb: monthly
      .div(effectiveComputeVolumeSizeGb(volume.provider, size_gb))
      .toFixed(6),
  };
}

// (compared as a number and as JSON)
function sameVolumeRate(a: any, b: any): boolean {
  const json = (x: any) => JSON.parse(JSON.stringify(x ?? null));
  return (
    a?.hourly_cost_usd != null &&
    b?.hourly_cost_usd != null &&
    toDecimal(a.hourly_cost_usd).eq(toDecimal(b.hourly_cost_usd)) &&
    isDeepStrictEqual(json(a.pricing_snapshot), json(b.pricing_snapshot))
  );
}

/** The billing keys of a rate that takes effect at `at`. rate_since says that
 * billing owes this rate until it is recorded as applied. The site's cost is
 * recorded only every few minutes, so for a site-funded volume the rate until
 * now is kept with its end (past_rates). */
function rateTakingEffect(
  volume: ComputeVolumeRow,
  rate: Record<string, any> | undefined,
  at: Date,
): Record<string, any> {
  const billing = volume.metadata?.billing ?? {};
  const until = at.toISOString();
  return {
    ...(rate ? { rate } : {}),
    rate_since: until,
    ...(rate && billing.rate && volume.funding_mode === "site-funded"
      ? {
          past_rates: [
            ...(billing.past_rates ?? []),
            { rate: billing.rate, until },
          ],
        }
      : {}),
  };
}

/** The size the owner asks for, with its rate (and optionally another
 * funding), decided and written at once on the locked row.
 *
 * A larger size is only a request: desired_size_gb and billing.requested. The
 * confirmed size_gb and billing.rate, which are what is billed, stay until
 * confirmComputeVolumeSize. Asking for the current size cancels a pending
 * request (its volume work finds out first whether the provider has grown the
 * disk anyway); any other size is refused while one is pending. At the
 * current size, a new rate or snapshot takes effect now. Whatever would start
 * another change while billing still owes the last one is refused. */
export async function requestComputeVolumeSize(
  id: string,
  opts: {
    size_gb: number;
    rate: Record<string, any>;
    updates?: ComputeVolumeUpdates;
    funding_mode?: ComputeVolumeRow["funding_mode"];
  },
): Promise<ComputeVolumeRow> {
  return await withLockedComputeVolume(id, async (client, volume) => {
    if (volume.deleted_at || volume.desired_state === "deleted")
      throw new Error("the volume is deleted or being deleted");
    const refused = computeVolumeSizeRequestError(volume, opts.size_gb);
    if (refused) throw new Error(refused);
    const owed = computeVolumeBillingOwed(volume);
    const cancels = cancelsComputeVolumeGrowth(volume, opts.size_gb);
    const sameRate = sameVolumeRate(volume.metadata?.billing?.rate, opts.rate);
    if (owed && !cancels && !sameRate && opts.size_gb === volume.size_gb)
      throw new Error(COMPUTE_VOLUME_BILLING_OWED_ERROR);
    if (
      opts.funding_mode &&
      !(await beginComputeVolumeFundingTransition(id, opts.funding_mode, {
        client,
      }))
    )
      throw new Error(
        `another funding switch is pending, or ${COMPUTE_VOLUME_BILLING_OWED_ERROR}`,
      );
    const now = await nextVolumeTermsTime(volume, { client });
    const pending = pendingComputeVolumeGrowth(volume);
    const size_gb = cancels ? volume.size_gb : opts.size_gb;
    const billing: Record<string, any> = {};
    let monthly: ReturnType<typeof monthlyCost>;
    if (size_gb > volume.size_gb) {
      billing.requested = {
        size_gb,
        rate: opts.rate,
        since: pending?.since ?? now.toISOString(),
      };
    } else {
      // (growth requested before `requested` was kept: recorded now, so it is
      //  still billed if the provider did it)
      if (pending) {
        const { size_gb, rate, since } = pending;
        billing.requested = { size_gb, rate, since };
      }
      // (the same rate is stored too: its provider cost may differ. Growth is
      //  cancelled even if a new rate isn't taken now: the stored one stays)
      if (sameRate) billing.rate = opts.rate;
      else if (!owed)
        Object.assign(billing, rateTakingEffect(volume, opts.rate, now));
      else
        monthly = monthlyCost(volume, size_gb, volume.metadata?.billing?.rate);
    }
    await writeVolumeSizeTerms(
      client,
      id,
      { size_gb: volume.size_gb, desired_size_gb: size_gb },
      billing,
    );
    return (await updateComputeVolume(
      id,
      {
        ...opts.updates,
        ...monthly,
        // (until its work has grown the disk, or settled a cancellation)
        ...(billing.requested ? { state: "resizing" } : {}),
      },
      { client },
    ))!;
  });
}

/** What was seen at the provider, and the only place where a requested size
 * becomes the volume's size: when the disk is seen to be at least that large,
 * the size and its rate take effect together, now, and billing owes them
 * (rate_since) until it has applied them. A smaller disk, or one whose size
 * is unknown (0 or NaN), promotes nothing. A disk never shrinks, so an older
 * observation can't promote wrongly either. While billing still owes an
 * earlier change, the request waits, and a later look at the disk promotes it.
 *
 * A disk larger than the volume with nothing requested (a cancelled growth
 * that the provider did later) isn't billed: nobody asks for it. It is kept as
 * billing.unbilled_size_gb, and returned as `unbilled` when that size is first
 * seen.
 *
 * settle_cancelled: a cancelled request is dropped if the disk was seen not
 * to have grown. Only for the volume's own work, which never overlaps a
 * resize, and only if the request was cancelled before the disk was read.
 *
 * Fenced by the work lease. */
export async function confirmComputeVolumeSize(
  id: string,
  observed_size_gb: number | undefined,
  updates: ComputeVolumeUpdates,
  { settle_cancelled = false }: { settle_cancelled?: boolean } = {},
): Promise<{ volume: ComputeVolumeRow; grown: boolean; unbilled?: number }> {
  const observed = Number(observed_size_gb);
  const known = Number.isFinite(observed) && observed > 0;
  return await withLockedComputeVolume(id, async (client, volume) => {
    const course = !!volume.metadata?.billing?.course_funding;
    const pending = pendingComputeVolumeGrowth(volume);
    const largeEnough =
      !!pending &&
      known &&
      observed >=
        effectiveComputeVolumeSizeGb(volume.provider, pending.size_gb);
    const grown = largeEnough && !computeVolumeBillingOwed(volume);
    const unbilled =
      !pending &&
      !course &&
      known &&
      observed >
        effectiveComputeVolumeSizeGb(volume.provider, volume.size_gb) &&
      observed !== volume.metadata?.billing?.unbilled_size_gb
        ? observed
        : undefined;
    const at = await nextVolumeTermsTime(volume, { client });
    if (grown) {
      const rate = volume.metadata?.billing?.requested?.rate;
      await writeVolumeSizeTerms(
        client,
        id,
        {
          size_gb: pending.size_gb,
          desired_size_gb: pending.size_gb,
          resized_at: at,
        },
        // (a course volume's rate and its start are its growth slice's)
        course ? {} : rateTakingEffect(volume, rate, at),
        {
          remove: ["requested"],
          // (a cancellation wrote what the smaller size costs)
          monthly: course
            ? undefined
            : monthlyCost(volume, pending.size_gb, pending.rate),
        },
      );
    } else if (unbilled) {
      await writeVolumeSizeTerms(client, id, volume, {
        unbilled_size_gb: unbilled,
      });
    } else if (
      settle_cancelled &&
      known &&
      !largeEnough &&
      computeVolumeGrowthCancelled(volume)
    ) {
      await writeVolumeSizeTerms(
        client,
        id,
        volume,
        {},
        { remove: ["requested"] },
      );
    }
    const next = await updateComputeVolume(
      id,
      {
        ...updates,
        ...(known ? { effective_size_gb: observed } : {}),
        ...(updates.ready_at && !volume.ready_at ? { ready_at: at } : {}),
        // (grown, but waiting for billing)
        ...(largeEnough && !grown ? { state: "resizing" } : {}),
      },
      { client },
    );
    return { volume: next!, grown, unbilled };
  });
}

/** A try to grow the disk, or to settle a cancellation, that didn't: the next
 * one waits 15 seconds, then twice as long each time, up to an hour. Returns
 * how many there were since the owner asked. Fenced by the work lease. */
export async function pauseComputeVolumeGrowth(id: string): Promise<number> {
  return await withLockedComputeVolume(id, async (client, volume) => {
    const requested = pendingComputeVolumeGrowth(volume);
    if (!requested || volume.metadata?.billing?.course_funding) return 0;
    const tries = (requested.tries ?? 0) + 1;
    const delay = Math.min(15_000 * 2 ** (tries - 1), 60 * 60_000);
    await writeVolumeSizeTerms(client, id, volume, {
      requested: {
        ...requested,
        tries,
        retry_at: new Date(Date.now() + delay).toISOString(),
      },
    });
    await updateComputeVolume(id, { state: volume.state }, { client });
    return tries;
  });
}

/** The volume's billing has applied the rate that took effect at
 * `rate_since` (a reconcile opened or kept the purchase for it, or recorded
 * the site's cost through it): recorded only if that is still the stored
 * rate's start, so a newer rate stays unapplied. */
export async function markComputeVolumeTermsApplied(
  id: string,
  rate_since: string,
): Promise<void> {
  await pool().query(
    `UPDATE compute_volumes
        SET metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('billing',
              (COALESCE(metadata->'billing','{}'::jsonb) - 'past_rates')
              || jsonb_build_object('rate_applied_since',$2::text)),
            updated_at=NOW()
      WHERE id=$1 AND metadata#>>'{billing,rate_since}' = $2`,
    [id, rate_since],
  );
}

/** The time of the pending switch to `target` (computeVolumeSwitchTime), stored
 * now unless an earlier try did. None if that isn't the pending request, or the
 * volume is deleted or being deleted. Fenced by the work lease. */
export async function startComputeVolumeFundingSwitch(
  id: string,
  target: string,
): Promise<Date | undefined> {
  return await withLockedComputeVolume(id, async (client, volume) => {
    if (
      volume.deleted_at ||
      volume.desired_state === "deleted" ||
      volume.metadata?.billing?.pending_funding_mode !== target
    )
      return;
    const stored = computeVolumeSwitchTime(volume);
    if (stored) return stored;
    const at = await nextVolumeTermsTime(volume, { client });
    const lease = computeWorkLeaseSql(3);
    const { rows } = await client.query(
      `${lease.cte} UPDATE compute_volumes
          SET metadata=jsonb_set(metadata,'{billing,switch_at}',to_jsonb($2::text)),updated_at=NOW()
        WHERE id=$1${lease.clause} RETURNING id`,
      [id, at.toISOString(), ...lease.values],
    );
    requireFencedResourceUpdate(rows[0]);
    return at;
  });
}

/** The switch to `target` won't be done (it failed, or the volume is deleted):
 * it is no longer pending. If its time was stored, the old funding may have
 * been billed only until then, and its purchase can't be opened again on the
 * terms that ended: so from then on it has new terms, with billing owed. (The
 * site's records just go on.) Another request still pending is kept, with the
 * time. Fenced by the work lease. */
export async function dropComputeVolumeFundingSwitch(
  id: string,
  target?: string | null,
): Promise<ComputeVolumeRow> {
  return await withLockedComputeVolume(id, async (client, volume) => {
    const pending = volume.metadata?.billing?.pending_funding_mode;
    if (volume.deleted_at || (pending && pending !== target)) return volume;
    const at = computeVolumeSwitchTime(volume);
    const resumed = !!at && volume.funding_mode !== "site-funded";
    const lease = computeWorkLeaseSql(4);
    const { rows } = await client.query<ComputeVolumeRow>(
      `${lease.cte} UPDATE compute_volumes
          SET billing_state=CASE WHEN $3 THEN 'transitioning' ELSE billing_state END,
              metadata=jsonb_set(metadata,'{billing}',((metadata->'billing') - 'switch_at') || $2::jsonb),
              updated_at=NOW()
        WHERE id=$1${lease.clause} RETURNING *`,
      [
        id,
        JSON.stringify({
          pending_funding_mode: null,
          pending_since: null,
          ...(resumed ? { funding_since: at } : {}),
        }),
        resumed,
        ...lease.values,
      ],
    );
    return requireFencedResourceUpdate(rows[0])!;
  });
}

/** A pending switch equal to the funding the volume already has is dropped
 * (after its billing is reconciled): only if that is still the pending
 * target, so a different pending request is kept. Fenced by the work
 * lease. */
export async function healComputeVolumeEqualModePending(
  id: string,
): Promise<void> {
  const lease = computeWorkLeaseSql(2);
  await pool().query(
    `${lease.cte} UPDATE compute_volumes
        SET metadata=jsonb_set(jsonb_set(metadata,'{billing,pending_funding_mode}','null'::jsonb),
              '{billing,pending_since}','null'::jsonb),
            updated_at=NOW()
      WHERE id=$1 AND metadata#>>'{billing,pending_funding_mode}' = funding_mode${lease.clause}`,
    [id, ...lease.values],
  );
}

/** A funding switch, on the stored row, applied only if it is still the
 * pending request (billing.pending_funding_mode = funding_mode): the funding
 * mode, the time it took effect (funding_since: the new funding's purchase
 * starts then, on this run or any retry), and the pending switch cleared. A
 * request superseded meanwhile, or a volume deleted or being deleted, is
 * never switched (switched: false; no field of the row changes). No other
 * metadata is written. Fenced by the work lease. */
export async function recordComputeVolumeFundingSwitch(
  id: string,
  funding_mode: ComputeVolumeRow["funding_mode"],
  at: Date,
): Promise<{ volume: ComputeVolumeRow; switched: boolean }> {
  const lease = computeWorkLeaseSql(4);
  const { rows } = await pool().query(
    `${lease.cte ? `${lease.cte},` : "WITH"} old AS (
       SELECT id,
              (metadata#>>'{billing,pending_funding_mode}' = $2
               -- (never on a volume deleted or being deleted)
               AND deleted_at IS NULL
               AND desired_state IS DISTINCT FROM 'deleted') AS applies
         FROM compute_volumes WHERE id=$1 FOR UPDATE)
     UPDATE compute_volumes v
        SET funding_mode=CASE WHEN old.applies THEN $2 ELSE v.funding_mode END,
            billing_state=CASE WHEN old.applies THEN 'transitioning' ELSE v.billing_state END,
            billing_updated_at=CASE WHEN old.applies THEN $3::timestamptz ELSE v.billing_updated_at END,
            metadata=CASE WHEN old.applies
              THEN COALESCE(v.metadata,'{}'::jsonb) || jsonb_build_object('billing',
                (COALESCE(v.metadata->'billing','{}'::jsonb) - 'switch_at' - 'enforcement') || jsonb_build_object(
                  'funding_mode',$2::text,
                  'pending_funding_mode',NULL,
                  'pending_since',NULL,
                  'funding_since',to_jsonb($3::timestamptz)))
              ELSE v.metadata END,
            updated_at=CASE WHEN old.applies THEN NOW() ELSE v.updated_at END
       FROM old WHERE v.id=old.id${lease.clause}
     RETURNING v.*, COALESCE(old.applies,false) AS switched`,
    [id, funding_mode, at, ...lease.values],
  );
  const row = requireFencedResourceUpdate(rows[0]);
  if (!row) throw new Error(`compute volume ${id} not found`);
  const { switched, ...volume } = row;
  return { volume: volume as ComputeVolumeRow, switched: !!switched };
}

/** A volume's billing enforcement, changed on the locked row: `change` returns it, or
 * undefined to leave it as it is. No other metadata is rewritten (the provider's
 * record, a pending state). Returns what is written. */
export async function changeComputeVolumeEnforcement(
  id: string,
  change: (volume: ComputeVolumeRow) => Record<string, any> | undefined,
  { client }: { client?: PoolClient } = {},
): Promise<Record<string, any> | undefined> {
  if (!client)
    return await withLockedComputeVolume(
      id,
      async (client) =>
        await changeComputeVolumeEnforcement(id, change, { client }),
    );
  const { rows } = await client.query<ComputeVolumeRow>(
    "SELECT * FROM compute_volumes WHERE id=$1 FOR UPDATE",
    [id],
  );
  const enforcement = change(rows[0]);
  if (enforcement)
    await client.query(
      `UPDATE compute_volumes
          SET metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('billing',
                COALESCE(metadata->'billing','{}'::jsonb) || jsonb_build_object('enforcement',$2::jsonb)),
              updated_at=NOW()
        WHERE id=$1`,
      [id, JSON.stringify(enforcement)],
    );
  return enforcement;
}

/** Marks a funding switch as pending, only on a live volume: not deleted and
 * not being deleted, checked in the write itself (a delete can begin while
 * the request is being authorized), and with no switch to another target
 * already pending (one target at a time, until the switch is recorded), nor
 * an earlier change that billing still owes (as computeVolumeBillingOwed).
 * Returns undefined, and nothing is written, otherwise. */
export async function beginComputeVolumeFundingTransition(
  id: string,
  pending_funding_mode: string,
  { client }: { client?: PoolClient } = {},
): Promise<ComputeVolumeRow | undefined> {
  const { rows } = await (client ?? pool()).query<ComputeVolumeRow>(
    // (a request for the funding the volume already has leaves nothing
    //  pending, and drops an equal pending left behind; decided on the
    //  locked row. pending_since is when the request was first marked.)
    `UPDATE compute_volumes
     SET billing_state=CASE WHEN funding_mode = $2 THEN billing_state
                            ELSE 'transitioning' END,
         metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
           'billing',
           COALESCE(metadata->'billing','{}'::jsonb)
             || CASE WHEN funding_mode = $2
                  THEN jsonb_build_object('pending_funding_mode', NULL,
                                          'pending_since', NULL)
                  ELSE jsonb_build_object(
                    'pending_funding_mode', $2::text,
                    'pending_since', COALESCE(
                      CASE WHEN metadata#>>'{billing,pending_funding_mode}' = $2
                        THEN metadata#>'{billing,pending_since}' END,
                      to_jsonb(NOW())))
                END),
         updated_at=NOW()
     WHERE id=$1 AND deleted_at IS NULL
       AND desired_state IS DISTINCT FROM 'deleted'
       AND COALESCE(metadata#>>'{billing,pending_funding_mode}', $2) = $2
       AND (funding_mode = $2
         OR metadata#>>'{billing,pending_funding_mode}' = $2
         OR ready_at IS NULL
         OR (COALESCE(billing_state,'') NOT IN ('pending','transitioning','closed')
           AND COALESCE(metadata#>>'{billing,rate_since}','') IN
             ('',COALESCE(metadata#>>'{billing,rate_applied_since}',''))))
     RETURNING *`,
    [id, pending_funding_mode],
  );
  return rows[0];
}

/** The next deleted volume (by id) whose billing is still to be closed.
 * Without one whose work is unfinished (its delete closes it) and
 * course-funded ones (settled on their own). The partial index
 * compute_volumes_deleted_unclosed_billing keeps this proportional to these
 * volumes. */
export async function nextDeletedComputeVolumeWithUnclosedBilling(
  after = "00000000-0000-0000-0000-000000000000",
): Promise<ComputeVolumeRow | undefined> {
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes AS volume
      WHERE deleted_at IS NOT NULL AND billing_state <> 'closed' AND id > $1
        AND ${COMPUTE_VOLUME_V2_SQL}
        AND metadata#>>'{billing,course_funding}' IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM compute_resource_work AS work
           WHERE work.resource_id=volume.id AND work.state IN ('queued','in_progress')
        )
      ORDER BY id LIMIT 1`,
    [after],
  );
  return rows[0];
}

export async function detachComputeVolumeFromVm(vmId: string) {
  const { rows } = await pool().query<ComputeVolumeRow>(
    `UPDATE compute_volumes
     SET attached_vm_id=NULL, attachment_state='detached', detached_at=NOW(),
         updated_at=NOW()
     WHERE attached_vm_id=$1 AND deleted_at IS NULL RETURNING *`,
    [vmId],
  );
  return rows[0];
}

export async function appendComputeVolumeEvent(opts: {
  volume: ComputeVolumeRow;
  actor_account_id?: string;
  actor_kind: string;
  action: string;
  idempotency_key: string;
  old_state?: string;
  new_state?: string;
  status: string;
  details?: Record<string, any>;
}) {
  await pool().query(
    `INSERT INTO compute_resource_events (
       id, resource_kind, resource_id, owner_account_id, project_id,
       actor_account_id, actor_kind, action, idempotency_key, old_state,
       new_state, status, details, created_at
     ) VALUES ($1,'volume',$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10,$11,NOW())`,
    [
      randomUUID(),
      opts.volume.id,
      opts.volume.owner_account_id,
      opts.actor_account_id ?? null,
      opts.actor_kind,
      opts.action,
      opts.idempotency_key,
      opts.old_state ?? null,
      opts.new_state ?? null,
      opts.status,
      opts.details ?? {},
    ],
  );
}

export async function enqueueComputeVolumeReconciliation(limit = 100) {
  const { rows } = await pool().query<{ id: string }>(
    `SELECT id FROM compute_volumes
     WHERE deleted_at IS NULL AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY updated_at ASC LIMIT $1`,
    [limit],
  );
  for (const { id } of rows) {
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: id,
      action: "reconcile_volume",
      idempotency_key: `reconcile-volume:${id}:${Date.now()}`,
    });
  }
  return rows.length;
}
