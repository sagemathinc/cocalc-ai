/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// When the hold for a course's stopped storage ends, the hold is released
// (vm-settlement) and the disk is kept. From then on the site pays, for a
// limited time (course-retention). That cost is not booked anywhere: it is
// estimated from the resources themselves, and admins are told about it once a
// day.
//
// The same goes for what its owner continued on their own money before it was asked
// what happens then (personal-stopped.ts). It has no date, since nobody was told one
// that still holds: an admin decides, after warning the owner.

import { getLogger } from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import getAdmins from "@cocalc/server/accounts/admins";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { toDecimal } from "@cocalc/util/money";
import { vmHasBootStorage } from "../boot-storage";
import { getCourseRetentionSettings } from "../config";
import { vmDeletedAt } from "../contract";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { effectiveComputeVolumeSizeGb } from "../volume-size";

const logger = getLogger("compute:funding:retained-course-storage");

const ALERT_INTERVAL_MINUTES = 24 * 60;
const ALERT_MAX_LISTED = 200;
const OVERDUE_MS = 60 * 60_000;
// Longer than any reservation of a new VM or volume can still be made: it is
// refused 25 minutes after its creation.
const RESERVING_MS = 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const HOURS_PER_MONTH = 730;

/** The rate of a stopped VM's disk or of a volume, and for which part of it the
 * provider confirmed the storage: a volume's rate is that of the wanted size, also if
 * it never grew to it. */
export function storageRate(
  kind: "vm" | "volume",
  { ready_at, metadata, ...row }: any,
): {
  hourly_cost_usd: string | number;
  provider_hourly_cost_usd?: string | number;
  confirmed: ReturnType<typeof toDecimal>;
} {
  const { stopped_rate, rate: volumeRate } = metadata.billing;
  const rate = kind === "vm" ? stopped_rate : volumeRate;
  if (rate?.hourly_cost_usd == null) throw new Error("it has no rate");
  let confirmed = toDecimal(1);
  if (kind === "volume" && ready_at) {
    const billed = (size_gb: number) =>
      effectiveComputeVolumeSizeGb(row.provider, size_gb);
    confirmed = toDecimal(
      billed(metadata.provider?.size_gb ?? row.effective_size_gb),
    ).div(billed(row.desired_size_gb));
  }
  return { ...rate, confirmed };
}

/** What the provider takes for it. */
const hourlyCost = ({
  provider_hourly_cost_usd,
  hourly_cost_usd,
  confirmed,
}: ReturnType<typeof storageRate>) =>
  toDecimal(provider_hourly_cost_usd ?? hourly_cost_usd).mul(confirmed);

export interface RetainedCourseResource {
  kind: "VM" | "Volume";
  id: string;
  name: string;
  owner_account_id: string;
  /** the end of its first hold: a grown volume has one for each growth.
   * Undefined if its funding can't be read. */
  since?: Date;
  hourly: ReturnType<typeof toDecimal>;
  /** the funding that ended, at least in part, or that never began; undefined if
   * it can't be read */
  funding_epoch?: string;
  /** how long it is kept (course-retention) */
  retention?: {
    id: string;
    state: string;
    switched_on: string | null;
    delete_at: Date;
    hold?: string;
    reason?: string;
  };
  /** what an admin has to look at */
  problems: string[];
}

interface Kept {
  problems: string[];
  hourly: () => ReturnType<typeof toDecimal>;
}

type Row = { now: Date; create_attempted: boolean } & (
  | ComputeVmRow
  | ComputeVolumeRow
);

/** The storage and what it costs, whatever its funding says. Undefined if there
 * is none. */
function retainedVm(
  vm: ComputeVmRow,
  create_attempted: boolean,
): Kept | undefined {
  // (deleted at the provider: only its cleanup is left)
  if (vmDeletedAt(vm)) return;
  const { billing, provider_create } = vm.metadata;
  const problems: string[] = [];
  if (!vmHasBootStorage(vm)) {
    // Without a create, or if the provider is known to have made nothing, there
    // is none.
    if (!create_attempted || provider_create?.state === "absent") return;
    problems.push("CREATION NOT CONFIRMED, it may have a disk");
  }
  const stopped = vm.stopped_at != null;
  if (!stopped) problems.push("NOT CONFIRMED AS STOPPED");
  return {
    problems,
    hourly: () => {
      if (stopped) return hourlyCost(storageRate("vm", vm));
      const rate = billing.running_rates?.[vm.effective_pricing_model];
      if (rate?.hourly_cost_usd == null) throw new Error("it has no rate");
      return hourlyCost({ ...rate, confirmed: toDecimal(1) });
    },
  };
}

function retainedVolume(volume: ComputeVolumeRow): Kept {
  const problems: string[] = [];
  if (!volume.ready_at)
    problems.push("CREATION NOT CONFIRMED, it may not exist");
  if (volume.ready_at && volume.state === "failed")
    problems.push(`FAILED: ${volume.error ?? "unknown error"}`);
  return {
    problems,
    hourly: () => hourlyCost(storageRate("volume", volume)),
  };
}

/** Is it certain that the provider has made it? */
export const surelyExists = (kind: "vm" | "volume", row: any): boolean =>
  kind === "vm" ? vmHasBootStorage(row) : row.ready_at != null;

/** When the holds for a course's stopped storage end. A growth that the provider
 * never confirmed pays for nothing. */
export const reserveEnds = (funding: any, unconfirmed = false): number[] =>
  [
    funding,
    ...(funding.growth ?? []).filter(
      (s) => s.binding && (unconfirmed || s.started_at),
    ),
  ].map(({ binding }) => {
    const end = Date.parse(binding.storage_delete_at);
    if (Number.isNaN(end)) throw new Error("invalid storage_delete_at");
    return end;
  });

/** Undefined if a hold still pays for all of it, or there is no storage. */
function retained(
  kind: RetainedCourseResource["kind"],
  row: Row,
):
  | Pick<
      RetainedCourseResource,
      "since" | "hourly" | "problems" | "funding_epoch"
    >
  | undefined {
  const funding = row.metadata.billing.course_funding;
  const now = row.now.valueOf();
  // Its reservation was never made, or the answer was lost, so nothing meters it.
  const unbound = !funding.binding;
  const created = row.created_at.valueOf();
  const exists = surelyExists(kind === "VM" ? "vm" : "volume", row);
  if (unbound && (now - created < RESERVING_MS || !exists)) return;
  const paid = unbound ? [created] : reserveEnds(funding);
  const since = Math.min(...paid);
  if (now < since) return;
  const allEnded = unbound ? created : Math.max(...reserveEnds(funding, true));
  let hourly = toDecimal(0);
  let storage: Kept | undefined = { problems: [], hourly: () => hourly };
  try {
    storage =
      kind === "VM"
        ? retainedVm(row as ComputeVmRow, row.create_attempted)
        : retainedVolume(row as ComputeVolumeRow);
    if (storage) hourly = storage.hourly();
  } catch (err) {
    // (e.g. it has no rate, or its provider was removed)
    storage!.problems.push(
      `COST UNKNOWN, so all disks of the same course pool may be kept without a limit: ${err}`,
    );
  }
  const problems: string[] = [];
  if (unbound) problems.push("NO RESERVATION, nobody was charged for it");
  else if (now - since >= OVERDUE_MS) {
    // A successful settlement sets billing_updated_at, and the worker settles
    // at every sweep.
    const settled = row.billing_updated_at;
    if (!settled || now - settled.valueOf() >= OVERDUE_MS)
      problems.push(
        `SETTLEMENT FAILING, last settled ${settled?.toISOString() ?? "never"}`,
      );
    else if (
      now - allEnded >= OVERDUE_MS &&
      !toDecimal(funding.committed_usd ?? 1).eq(0)
    )
      problems.push("HOLD STILL OPEN");
  }
  if (row.desired_state === "deleted" && storage)
    problems.push("DELETION NOT CONFIRMED");
  if (!storage && !problems.length) return;
  const last = Math.max(...paid);
  if (now < last)
    problems.push(
      `THE COURSE STILL PAYS FOR A PART until ${new Date(last).toISOString()}, so the cost is less`,
    );
  return {
    since: new Date(since),
    hourly,
    funding_epoch: funding.funding_epoch ?? row.id,
    problems: [...problems, ...(storage?.problems ?? [])],
  };
}

/** compute_course_retentions doesn't exist yet if a hub starts before the schema
 * update. Only for showing: the sweep fails then. */
export function noneBeforeSchemaUpdate(err): { rows: any[] } {
  if (err?.code === "42P01") return { rows: [] };
  throw err;
}

/** Every VM and volume of a course that a hold has stopped paying for, and whose
 * deletion the provider has not confirmed. Doesn't depend on whether its
 * settlement works: that is one of the problems it reports. */
export async function listRetainedCourseStorage(): Promise<
  RetainedCourseResource[]
> {
  const result: RetainedCourseResource[] = [];
  const retentions = new Map(
    (
      await getPool()
        .query(
          `SELECT id,resource_id,state,delete_at,hold,reason,switched_on FROM compute_course_retentions
           WHERE owning_bay_id=$1 AND state IN ('active','held')`,
          [getConfiguredBayId()],
        )
        .catch(noneBeforeSchemaUpdate)
    ).rows.map((row) => [row.resource_id, row]),
  );
  for (const [kind, table] of [
    ["VM", "compute_vms"],
    ["Volume", "compute_volumes"],
  ] as const) {
    const { rows } = await getPool().query<Row>(
      `SELECT *,clock_timestamp() AS now,
         EXISTS (SELECT 1 FROM compute_vm_instances i WHERE i.vm_id=r.id) AS create_attempted
       FROM ${table} r WHERE owning_bay_id=$1 AND deleted_at IS NULL
         AND (COALESCE(metadata#>>'{billing,course_funding,binding,source,kind}',
             metadata#>>'{billing,course_funding,source,kind}')='course'
           OR (metadata#>>'{billing,course_funding,binding,source,kind}'='personal'
             AND metadata#>'{billing,course_funding,stopped_vm}' IS NULL
             AND metadata#>'{billing,course_funding,with_vm}' IS NULL
             AND metadata#>>'{billing,course_funding,alone}' IS DISTINCT FROM 'kept'))`,
      [getConfiguredBayId()],
    );
    for (const row of rows) {
      let found: ReturnType<typeof retained>;
      try {
        found = retained(kind, row);
      } catch (err) {
        // one bad row doesn't hide the rest
        found = {
          hourly: toDecimal(0),
          problems: [`FUNDING CAN'T BE READ, nothing is known: ${err}`],
        };
      }
      if (
        found &&
        row.metadata.billing.course_funding.binding?.source?.kind === "personal"
      )
        found.problems.unshift(
          "FUNDED BY ITS OWNER, WHOSE EARLIER APPROVAL ENDED THEN. Nothing deletes it: ask them to approve it again, or warn them before you delete it",
        );
      if (found)
        result.push({
          kind,
          id: row.id,
          name: row.name,
          owner_account_id: row.owner_account_id,
          retention: retentions.get(row.id),
          ...found,
        });
    }
  }
  return result;
}

/** At most one alert a day, listing what the site pays for now: first what an
 * admin has to decide, then problems.
 * Throws if it can't be delivered, so that the worker tries again. */
export async function alertRetainedCourseStorage(): Promise<void> {
  const resources = await listRetainedCourseStorage();
  if (!resources.length) return;
  const to_ids = await getAdmins();
  if (!to_ids.length)
    throw new Error(
      `no admin to tell about ${resources.length} course VMs and volumes the site pays for`,
    );
  const { enabled, switched_on, alert_usd } =
    await getCourseRetentionSettings();
  const now = Date.now();
  const soFar = (r: RetainedCourseResource) =>
    r.since
      ? r.hourly.mul(Math.max(0, now - r.since.valueOf())).div(HOUR_MS)
      : toDecimal(0);
  const sum = (f: (r: RetainedCourseResource) => typeof r.hourly) =>
    resources.reduce((total, r) => total.plus(f(r)), toDecimal(0)).toFixed(2);
  const monthly = (r: RetainedCourseResource) => r.hourly.mul(HOURS_PER_MONTH);
  const held = (r: RetainedCourseResource) =>
    Number(r.retention?.state === "held");
  // (a date under another turning on of the setting doesn't count)
  const dated = ({ retention }: RetainedCourseResource) =>
    enabled &&
    retention?.state === "active" &&
    retention.switched_on === switched_on;
  for (const r of resources) {
    if (soFar(r).gt(alert_usd)) r.problems.push(`COST MORE THAN $${alert_usd}`);
    if (
      dated(r) &&
      now - r.retention!.delete_at.valueOf() >= ALERT_INTERVAL_MINUTES * 60_000
    )
      r.problems.push(
        'DELETION OVERDUE, search this bay\'s hub log for "course disk not deleted" and "course retention unchanged"',
      );
  }
  resources.sort(
    (a, b) =>
      held(b) - held(a) ||
      Number(b.problems.length > 0) - Number(a.problems.length > 0) ||
      b.hourly.cmp(a.hourly),
  );
  const kept = (r: RetainedCourseResource) =>
    r.retention?.state === "held"
      ? `HELD, YOU HAVE TO DECIDE (retention ${r.retention.id}, ${r.retention.hold}): ${r.retention.reason}`
      : dated(r)
        ? `to be deleted ${r.retention!.delete_at.toISOString()}`
        : enabled
          ? "no deletion date (the course can pay, or its time hasn't started)"
          : "no deletion date";
  const problems = resources.filter((r) => r.problems.length).length;
  const listed = resources.slice(0, ALERT_MAX_LISTED);
  if (resources.length > listed.length)
    logger.warn("all course storage without funding", { resources });
  await adminAlert({
    subject: `Course VMs and volumes without funding (bay ${getConfiguredBayId()})`,
    body: [
      `The site pays for ${resources.length} course VMs and volumes whose course funding ended: about $${sum(monthly)}/month, and about $${sum(soFar)} so far. Nobody else is charged. ${enabled ? "A disk that its course can't pay for is deleted at the date shown, after three CoCalc notices to the student and the instructor." : "NOTHING LIMITS HOW LONG: the admin setting that deletes such disks after some time and three notices is off."} One marked HELD, listed first, is not deleted before an admin decides: see "Course Resources Kept After Funding Ends" in docs/course-sponsored-compute-operations.md. The cost is not booked anywhere. "So far" is today's full monthly cost for all the time since the first hold ended, so it is too high for a volume that grew or was partly paid by the course. A cost that is unknown counts as 0.`,
      ...(problems
        ? [
            "",
            `${problems} of them, listed first, have a problem. If a settlement keeps failing or a hold is still open, the instructor's credit stays reserved and the last charges may be missing: run the payer funding audit, and check that the VM's network usage is being measured. For anything not confirmed, check the provider's console.`,
          ]
        : []),
      "",
      ...listed.map(
        (r) =>
          `- ${r.kind} ${r.name} (${r.id}), account ${r.owner_account_id}: $${monthly(r).toFixed(2)}/month since ${r.since?.toISOString() ?? "unknown"}, $${soFar(r).toFixed(2)} so far, ${kept(r)}${r.problems.map((p) => ` - ${p}`).join("")}`,
      ),
      ...(resources.length > listed.length
        ? [
            `- and ${resources.length - listed.length} more; all of them are in this bay's hub log ("all course storage without funding")`,
          ]
        : []),
    ].join("\n"),
    to_ids,
    dedupMinutes: ALERT_INTERVAL_MINUTES,
    dedupBySubject: true,
    errorOnFail: true,
  });
}
