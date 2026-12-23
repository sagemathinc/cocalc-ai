/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Nothing that belongs to a course is deleted because its funding ended. When
// the hold for its stopped storage ends, the hold is released (vm-settlement)
// and the disk is kept. From then on the site pays: the cost is recorded as
// site-funded usage, never charged to the student or the instructor, and
// admins are told about it once a day.

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { toDecimal } from "@cocalc/util/money";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";

const RECORD_INTERVAL_MS = 5 * 60_000;
const ALERT_INTERVAL_MINUTES = 24 * 60;
const ALERT_MAX_LISTED = 50;
const SETTLEMENT_FAILING_MINUTES = 60;
const HOURS_PER_MONTH = 730;

interface Rate {
  hourly_cost_usd?: string | number;
  provider_hourly_cost_usd?: string | number;
  pricing_snapshot?: unknown;
}

const hourlyCost = (rate?: Rate) =>
  toDecimal(rate?.provider_hourly_cost_usd ?? rate?.hourly_cost_usd ?? 0);

/** Called under the resource's meter lock. It doesn't depend on settlement: a
 * hold that can't be closed doesn't hide what the site pays. The end of the
 * recorded usage is kept with the funding epoch, so new funding (a restart or
 * a personal agreement) ends the site's part, and is written in the same
 * statement as the usage. */
export async function recordRetainedCourseStorage(opts: {
  kind: "vm" | "volume";
  resource: ComputeVmRow | ComputeVolumeRow;
  /** the end of what the course paid for */
  held_until: Date;
  /** the deletion, or now */
  until: Date;
  rate?: Rate;
}): Promise<void> {
  const { kind, resource, until, rate } = opts;
  const funding = resource.metadata.billing.course_funding;
  if (funding.binding.source.kind !== "course") return;
  const recorded: string | undefined = funding.site_funded_through;
  const from = recorded ? new Date(recorded) : opts.held_until;
  const ms = until.valueOf() - from.valueOf();
  if (ms <= 0) return;
  if (recorded && !resource.deleted_at && ms < RECORD_INTERVAL_MS) return;
  await getPool().query(
    `WITH resource AS (
       UPDATE ${kind === "vm" ? "compute_vms" : "compute_volumes"}
       SET metadata=jsonb_set(metadata,'{billing,course_funding,site_funded_through}',to_jsonb($5::text))
       WHERE id=$2 AND metadata#>>'{billing,course_funding,funding_epoch}'=$3
         AND metadata#>>'{billing,course_funding,site_funded_through}' IS NOT DISTINCT FROM $4::text
       RETURNING id,owner_account_id,project_id,provider,region)
     INSERT INTO compute_site_funded_usage (id,resource_kind,resource_id,owner_account_id,project_id,
       provider,region,usage_kind,quantity,unit,provider_cost_usd,started_at,ended_at,metadata,created_at)
     SELECT $1,$6,id,owner_account_id,project_id,provider,region,$7,$8,'seconds',$9,$10,$5::timestamptz,$11,NOW()
     FROM resource
     ON CONFLICT (resource_kind,resource_id,usage_kind,started_at,ended_at) DO NOTHING`,
    [
      randomUUID(),
      resource.id,
      funding.funding_epoch,
      recorded ?? null,
      until.toISOString(),
      kind,
      kind === "vm" ? "stopped" : "storage",
      ms / 1000,
      hourlyCost(rate).mul(ms).div(3600_000).toFixed(9),
      from,
      {
        reason: "course-funding-ended",
        pricing_snapshot: rate?.pricing_snapshot,
      },
    ],
  );
}

/** At most one alert a day, listing what the site pays for now. A successful
 * settlement sets billing_updated_at, and the worker settles at every sweep, so
 * an old one means that settlement keeps failing (for any reason, also if
 * nothing could be recorded): these are marked and listed first. */
export async function alertRetainedCourseStorage(): Promise<void> {
  const { rows } = await getPool().query<{
    kind: string;
    id: string;
    name: string;
    owner_account_id: string;
    since: string;
    rate: Rate | null;
    settled_at: Date | null;
    failing: boolean;
  }>(
    `SELECT kind,id,name,owner_account_id,since,rate,billing_updated_at AS settled_at,failing
     FROM (SELECT *,metadata#>>'{billing,course_funding,binding,storage_delete_at}' AS since,
       COALESCE(billing_updated_at<=NOW()-$2*interval '1 minute',TRUE) AS failing FROM (
       SELECT 'VM' AS kind,id,name,owner_account_id,owning_bay_id,metadata,desired_state,deleted_at,billing_updated_at,
         metadata#>'{billing,stopped_rate}' AS rate FROM compute_vms
       UNION ALL
       SELECT 'Volume',id,name,owner_account_id,owning_bay_id,metadata,desired_state,deleted_at,billing_updated_at,
         metadata#>'{billing,rate}' FROM compute_volumes) r) resources
     WHERE owning_bay_id=$1 AND deleted_at IS NULL AND desired_state<>'deleted'
       AND (metadata#>>'{billing,course_funding,site_funded_through}' IS NOT NULL
         OR (failing AND metadata#>>'{billing,course_funding,binding,source,kind}'='course'
           AND since::timestamptz<=NOW()))`,
    [getConfiguredBayId(), SETTLEMENT_FAILING_MINUTES],
  );
  if (!rows.length) return;
  const resources = rows
    .map((row) => ({
      ...row,
      monthly: hourlyCost(row.rate ?? undefined).mul(HOURS_PER_MONTH),
    }))
    .sort(
      (a, b) =>
        Number(b.failing) - Number(a.failing) || b.monthly.cmp(a.monthly),
    );
  const failing = resources.filter((r) => r.failing).length;
  const total = resources.reduce((sum, r) => sum.plus(r.monthly), toDecimal(0));
  const listed = resources.slice(0, ALERT_MAX_LISTED);
  await adminAlert({
    subject: `Course VMs and volumes without funding (bay ${getConfiguredBayId()})`,
    body: [
      `The site pays for ${resources.length} stopped course VMs and volumes whose course funding ended: about $${total.toFixed(2)}/month in total. They are not deleted automatically, and nobody else is charged.`,
      ...(failing
        ? [
            "",
            `Settlement keeps failing for ${failing} of them, so their course hold may still be open and their last charges missing. Run the payer funding audit.`,
          ]
        : []),
      "",
      ...listed.map(
        (r) =>
          `- ${r.kind} ${r.name} (${r.id}), account ${r.owner_account_id}: $${r.monthly.toFixed(2)}/month since ${r.since}${r.failing ? ` - SETTLEMENT FAILING, last settled ${r.settled_at?.toISOString() ?? "never"}` : ""}`,
      ),
      ...(resources.length > listed.length
        ? [`- and ${resources.length - listed.length} more`]
        : []),
    ].join("\n"),
    dedupMinutes: ALERT_INTERVAL_MINUTES,
    dedupBySubject: true,
  });
}
