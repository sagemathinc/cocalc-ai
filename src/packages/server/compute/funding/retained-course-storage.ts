/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Nothing that belongs to a course is deleted because its funding ended. When
// the hold for its stopped storage ends, the hold is released (vm-settlement)
// and the disk is kept. From then on the site pays. That cost is not booked
// anywhere: it is estimated from the resources themselves, and admins are told
// about it once a day.

import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import getAdmins from "@cocalc/server/accounts/admins";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { toDecimal } from "@cocalc/util/money";
import { vmHasBootStorage } from "../boot-storage";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { effectiveComputeVolumeSizeGb } from "../volume-size";

const ALERT_INTERVAL_MINUTES = 24 * 60;
const ALERT_MAX_LISTED = 50;
const OVERDUE_MS = 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const HOURS_PER_MONTH = 730;

const hourlyCost = (rate?: {
  hourly_cost_usd?: string | number;
  provider_hourly_cost_usd?: string | number;
}) => toDecimal(rate?.provider_hourly_cost_usd ?? rate?.hourly_cost_usd ?? 0);

export interface RetainedCourseResource {
  kind: "VM" | "Volume";
  id: string;
  name: string;
  owner_account_id: string;
  /** the end of its last hold */
  since: Date;
  hourly: ReturnType<typeof toDecimal>;
  /** what an admin has to look at */
  problems: string[];
}

type Row = { now: Date } & (ComputeVmRow | ComputeVolumeRow);

/** The storage and its cost, whatever its funding says. Undefined if there is
 * none. */
function retainedVm(vm: ComputeVmRow) {
  const { billing, provider_create } = vm.metadata;
  const problems: string[] = [];
  if (!vmHasBootStorage(vm)) {
    // An unanswered create may have made a disk. Without one there is none.
    if (provider_create?.state !== "pending") return;
    problems.push("CREATION NOT CONFIRMED, it may have a disk");
  }
  const stopped = vm.stopped_at != null;
  if (!stopped) problems.push("NOT CONFIRMED AS STOPPED");
  return {
    problems,
    hourly: hourlyCost(
      (!stopped && billing.running_rates?.[vm.effective_pricing_model]) ||
        billing.stopped_rate,
    ),
  };
}

function retainedVolume(volume: ComputeVolumeRow) {
  const { billing, provider } = volume.metadata;
  const problems: string[] = [];
  if (!volume.ready_at)
    problems.push("CREATION NOT CONFIRMED, it may not exist");
  // The rate is that of the wanted size, also if the volume never grew to it.
  const billed = (size_gb: number) =>
    effectiveComputeVolumeSizeGb(volume.provider, size_gb);
  const priced = billed(volume.desired_size_gb);
  const confirmed = volume.ready_at
    ? billed(provider?.size_gb ?? volume.effective_size_gb)
    : priced;
  if (volume.ready_at && volume.state === "failed")
    problems.push(`FAILED: ${volume.error ?? "unknown error"}`);
  return {
    problems,
    hourly: hourlyCost(billing.rate).mul(confirmed).div(priced),
  };
}

/** Every VM and volume of a course whose last hold has ended and whose deletion
 * the provider has not confirmed. Doesn't depend on whether its settlement
 * works: that is one of the problems it reports. */
export async function listRetainedCourseStorage(): Promise<
  RetainedCourseResource[]
> {
  const result: RetainedCourseResource[] = [];
  for (const [kind, table] of [
    ["VM", "compute_vms"],
    ["Volume", "compute_volumes"],
  ] as const) {
    const { rows } = await getPool().query<Row>(
      `SELECT *,clock_timestamp() AS now FROM ${table}
       WHERE owning_bay_id=$1 AND deleted_at IS NULL
         AND metadata#>>'{billing,course_funding,binding,source,kind}'='course'
         AND (metadata#>>'{billing,course_funding,binding,storage_delete_at}')::timestamptz<=clock_timestamp()`,
      [getConfiguredBayId()],
    );
    for (const row of rows) {
      const funding = row.metadata.billing.course_funding;
      // A grown volume has one more hold for each growth.
      const since = Math.max(
        ...[funding, ...(funding.growth ?? [])]
          .filter((slice) => slice.binding)
          .map((slice) => Date.parse(slice.binding.storage_delete_at)),
      );
      const ended = row.now.valueOf() - since;
      if (ended < 0) continue;
      let storage: ReturnType<typeof retainedVm>;
      try {
        storage =
          kind === "VM"
            ? retainedVm(row as ComputeVmRow)
            : retainedVolume(row as ComputeVolumeRow);
      } catch (err) {
        // one bad row (e.g. a provider that was removed) doesn't hide the rest
        storage = { hourly: toDecimal(0), problems: [`COST UNKNOWN: ${err}`] };
      }
      const problems: string[] = [];
      if (ended >= OVERDUE_MS) {
        // A successful settlement sets billing_updated_at, and the worker
        // settles at every sweep.
        const settled = row.billing_updated_at;
        if (!settled || row.now.valueOf() - settled.valueOf() >= OVERDUE_MS)
          problems.push(
            `SETTLEMENT FAILING, last settled ${settled?.toISOString() ?? "never"}`,
          );
        else if (toDecimal(funding.committed_usd ?? 0).gt(0))
          problems.push("HOLD STILL OPEN");
      }
      if (row.desired_state === "deleted" && storage)
        problems.push("DELETION NOT CONFIRMED");
      if (!storage && !problems.length) continue;
      result.push({
        kind,
        id: row.id,
        name: row.name,
        owner_account_id: row.owner_account_id,
        since: new Date(since),
        hourly: storage?.hourly ?? toDecimal(0),
        problems: [...problems, ...(storage?.problems ?? [])],
      });
    }
  }
  return result.sort(
    (a, b) =>
      Number(b.problems.length > 0) - Number(a.problems.length > 0) ||
      b.hourly.cmp(a.hourly),
  );
}

/** At most one alert a day, listing what the site pays for now, problems first.
 * Throws if it can't be delivered, so that the worker tries again. */
export async function alertRetainedCourseStorage(): Promise<void> {
  const resources = await listRetainedCourseStorage();
  if (!resources.length) return;
  const to_ids = await getAdmins();
  if (!to_ids.length)
    throw new Error(
      `no admin to tell about ${resources.length} course VMs and volumes the site pays for`,
    );
  const now = Date.now();
  const soFar = (r: RetainedCourseResource) =>
    r.hourly.mul(Math.max(0, now - r.since.valueOf())).div(HOUR_MS);
  const sum = (f: (r: RetainedCourseResource) => typeof r.hourly) =>
    resources.reduce((total, r) => total.plus(f(r)), toDecimal(0)).toFixed(2);
  const monthly = (r: RetainedCourseResource) => r.hourly.mul(HOURS_PER_MONTH);
  const problems = resources.filter((r) => r.problems.length).length;
  const listed = resources.slice(0, ALERT_MAX_LISTED);
  await adminAlert({
    subject: `Course VMs and volumes without funding (bay ${getConfiguredBayId()})`,
    body: [
      `The site pays for ${resources.length} course VMs and volumes whose course funding ended: about $${sum(monthly)}/month, and about $${sum(soFar)} so far. They are not deleted automatically, and nobody else is charged. These are estimates; the cost is not booked anywhere.`,
      ...(problems
        ? [
            "",
            `${problems} of them, listed first, have a problem. If a settlement keeps failing or a hold is still open, the instructor's credit stays reserved and the last charges may be missing: run the payer funding audit, and check that the VM's network usage is being measured. For anything not confirmed, check the provider's console.`,
          ]
        : []),
      "",
      ...listed.map(
        (r) =>
          `- ${r.kind} ${r.name} (${r.id}), account ${r.owner_account_id}: $${monthly(r).toFixed(2)}/month since ${r.since.toISOString()}, $${soFar(r).toFixed(2)} so far${r.problems.map((p) => ` - ${p}`).join("")}`,
      ),
      ...(resources.length > listed.length
        ? [`- and ${resources.length - listed.length} more`]
        : []),
    ].join("\n"),
    to_ids,
    dedupMinutes: ALERT_INTERVAL_MINUTES,
    dedupBySubject: true,
    errorOnFail: true,
  });
}

const fundingDeletion = (kind: "vm" | "volume", id: string, epoch: string) =>
  `${kind === "vm" ? "course-delete" : "course-volume-delete"}:${id}:${epoch}`;

/** A worker from before this rule may have queued the deletion of a course's VM
 * or volume because its funding ended. That is taken back if no worker has
 * begun it, and if nothing else wants the deletion: a user's request (which is
 * not queued again while this one is, but is recorded as an event), or any
 * other queued deletion. An expiry is found again by the expiry sweep.
 * Returns whether it was taken back. */
export async function keepFromFundingDeletion(
  kind: "vm" | "volume",
  resource: ComputeVmRow | ComputeVolumeRow,
): Promise<boolean> {
  const funding = resource.metadata?.billing?.course_funding;
  if (
    resource.desired_state !== "deleted" ||
    resource.deleted_at ||
    funding?.binding?.source?.kind !== "course"
  )
    return false;
  const [table, action, kept] =
    kind === "vm"
      ? [
          "compute_vms",
          "delete",
          "desired_state='stopped',state=CASE WHEN r.stopped_at IS NULL THEN 'stopping' ELSE 'stopped' END",
        ]
      : [
          "compute_volumes",
          "delete_volume",
          "desired_state='ready',state=CASE WHEN r.ready_at IS NULL THEN 'failed' ELSE 'ready' END",
        ];
  const { rowCount } = await getPool().query(
    `UPDATE ${table} r SET ${kept},updated_at=NOW()
     WHERE r.id=$1 AND r.desired_state='deleted' AND r.deleted_at IS NULL
       AND r.metadata#>>'{billing,course_funding,funding_epoch}'=$2
       AND EXISTS (SELECT 1 FROM compute_resource_work WHERE resource_id=r.id AND action=$3
         AND idempotency_key=$4 AND payload->>'funding_epoch'=$2
         AND state IN ('queued','in_progress') AND attempt=0)
       AND NOT EXISTS (SELECT 1 FROM compute_resource_work WHERE resource_id=r.id AND action=$3
         AND idempotency_key<>$4 AND state IN ('queued','in_progress'))
       AND NOT EXISTS (SELECT 1 FROM compute_resource_events WHERE resource_id=r.id AND action='delete' AND status='requested')`,
    [
      resource.id,
      funding.funding_epoch,
      action,
      fundingDeletion(kind, resource.id, funding.funding_epoch),
    ],
  );
  return !!rowCount;
}

/** Whether this work is such a deletion, which no longer applies. */
export function isWithdrawnFundingDeletion(
  kind: "vm" | "volume",
  resource: ComputeVmRow | ComputeVolumeRow,
  idempotency_key: string,
): boolean {
  const funding = resource.metadata?.billing?.course_funding;
  return (
    resource.desired_state !== "deleted" &&
    funding?.binding?.source?.kind === "course" &&
    idempotency_key ===
      fundingDeletion(kind, resource.id, funding.funding_epoch)
  );
}
