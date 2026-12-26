/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What the cloud drives of a bay cost the site without being paid for: a list for admins,
// once a day, by account. It only reads.
//
// Of each drive, what is stored now (its last measured size, and what was saved since) is
// compared with what its owner is charged for today. The rest is in the list with the
// reason: also of a drive whose deletion was requested, until its objects are removed. And
// a drive that is charged, but to an account that can't pay, is in a list of its own.

import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { CLOUD_HOME_GB } from "@cocalc/util/consts/cloud-home-price";
import { maxAddedGbPerDay } from "./limits";
import { getCloudHomeUsdPerGbMonth } from "./storage-price";

export const UNCHARGED_SUBJECT = "Cloud drives that nobody pays for";
export const GROWN_SUBJECT =
  "A cloud drive grew by more than the limit of a day";
/** Accounts, and drives that can't be paid, named in one message. The totals are of all. */
const NAMED = 50;
/** An account with less than this isn't named: some is always added since the last
 * measurement. */
const NAMED_FROM_BYTES = CLOUD_HOME_GB;

/** In this order: the first that is true. */
const REASONS = {
  deleted: "deleted, and its objects aren't removed yet",
  "no-vm": "its VM was deleted, and it stayed",
  "account-closed": "its owner's account is closed",
  site: "the site pays for its VM",
  // (it has no price, or wasn't measured the day before, or is only hours old)
  "not-charged": "no part of it is charged today",
  grown: "added since the size that is charged today",
} as const;
export type UnchargedReason = keyof typeof REASONS;

export interface DriveCharge {
  id: string;
  owner_account_id: string;
  /** what is stored; null: nobody knows */
  bytes: number | null;
  /** of that, what nobody is charged for today */
  free_bytes: number;
  /** why; null: all of it is charged */
  reason: UnchargedReason | null;
  /** since when it is deleted, or without a VM */
  since: Date | null;
  /** since when its owner's account, which is charged for it, can't pay */
  unpaid_since: Date | null;
  /** when it is deleted for that, if its owner was told */
  delete_at: Date | null;
}

export async function driveCharges(): Promise<DriveCharge[]> {
  const { rows } = await getPool().query(
    `SELECT v.id, v.owner_account_id, v.stored_bytes, v.pushed_bytes_since_measured AS pushed,
            CASE
              WHEN v.state='deleting' THEN 'deleted'
              WHEN vm.id IS NULL OR v.vm_id IS NULL OR vm.deleted_at IS NOT NULL THEN 'no-vm'
              WHEN a.deleted IS TRUE THEN 'account-closed'
              WHEN vm.funding_mode='site-funded' THEN 'site'
              WHEN v.billing_state IS DISTINCT FROM 'open' OR d.billed_bytes IS NULL
                THEN 'not-charged'
            END AS reason,
            d.billed_bytes,
            COALESCE(v.delete_requested_at, v.detached_at, vm.deleted_at) AS since,
            vm.metadata#>>'{billing,enforcement,blocked_at}' AS unpaid_since,
            vm.metadata#>>'{billing,enforcement,deletion,delete_at}' AS delete_at
       FROM compute_cloud_volumes v
       LEFT JOIN compute_vms vm ON vm.id=COALESCE(v.vm_id, v.detached_from_vm_id)
       LEFT JOIN accounts a ON a.account_id=v.owner_account_id
       LEFT JOIN compute_cloud_volume_storage_days d
         ON d.volume_id=v.id AND d.day=(NOW() AT TIME ZONE 'UTC')::date
      WHERE v.owning_bay_id=$1
      ORDER BY v.id`,
    [getConfiguredBayId()],
  );
  return rows.map((row): DriveCharge => {
    const pushed = Number(row.pushed ?? 0);
    const known = row.stored_bytes != null || pushed > 0;
    const bytes = Number(row.stored_bytes ?? 0) + pushed;
    const billed = row.reason ? 0 : Number(row.billed_bytes);
    const free_bytes = Math.max(0, bytes - billed);
    const unpaid =
      row.unpaid_since && (!row.reason || row.reason === "not-charged");
    return {
      id: row.id,
      owner_account_id: row.owner_account_id,
      bytes: known ? bytes : null,
      free_bytes,
      reason: row.reason ?? (free_bytes ? "grown" : null),
      since: row.since,
      unpaid_since: unpaid ? new Date(row.unpaid_since) : null,
      delete_at: unpaid && row.delete_at ? new Date(row.delete_at) : null,
    };
  });
}

/** Those that are gone, with their row, since a day: they were stored until then. */
async function removedToday(): Promise<{ count: number; bytes: number }> {
  const { rows } = await getPool().query(
    `SELECT COUNT(*)::int AS count,
            COALESCE(SUM((details->>'stored_bytes')::numeric), 0) AS bytes
       FROM compute_resource_events
      WHERE resource_kind='cloud_volume' AND action='cloud_home_volume_purged'
        AND created_at > NOW() - interval '1 day'`,
  );
  return { count: rows[0].count, bytes: Number(rows[0].bytes) };
}

const sum = (drives: DriveCharge[], of: "bytes" | "free_bytes") =>
  drives.reduce((total, drive) => total + (drive[of] ?? 0), 0);

/** Saves wait once a drive has got the limit of a day (limits.ts), so a drive that has
 * grown by more had one very large save, or something else writes to it. */
async function alertGrownCloudDrives(drives: DriveCharge[]): Promise<void> {
  const limit = await maxAddedGbPerDay();
  if (limit === undefined) return;
  const grown = drives
    .filter(
      ({ reason, free_bytes }) =>
        reason === "grown" && free_bytes > limit * CLOUD_HOME_GB,
    )
    .sort((a, b) => b.free_bytes - a.free_bytes);
  if (!grown.length) return;
  await adminAlert({
    subject: GROWN_SUBJECT,
    body: [
      `On bay ${getConfiguredBayId()}, more than ${limit} GB was added since the size that is charged today to:`,
      ...grown
        .slice(0, NAMED)
        .map(
          ({ id, owner_account_id, bytes, free_bytes }) =>
            `- drive ${id} (account ${owner_account_id}): ${(free_bytes / CLOUD_HOME_GB).toFixed(0)} GB, now ${(bytes! / CLOUD_HOME_GB).toFixed(0)} GB`,
        ),
      ...(grown.length > NAMED ? [`- and ${grown.length - NAMED} more`] : []),
      "",
      "One very large save can do that, since a save that has begun is finished. See if it goes on. What was added is charged from tomorrow on.",
    ].join("\n"),
    dedupMinutes: 24 * 60,
    dedupBySubject: true,
    errorOnFail: true,
  });
}

/** For a maintenance task of every bay. Returns whether admins have something to see. */
export async function alertUnchargedCloudDrives(): Promise<boolean> {
  const drives = await driveCharges();
  await alertGrownCloudDrives(drives);
  const free = drives.filter(
    ({ reason, bytes }) =>
      reason && reason !== "site" && (reason !== "not-charged" || bytes),
  );
  const accounts = [
    ...Map.groupBy(free, ({ owner_account_id }) => owner_account_id),
  ]
    .map(([id, of]) => ({ id, of, bytes: sum(of, "free_bytes") }))
    .filter(({ bytes }) => bytes >= NAMED_FROM_BYTES)
    .sort((a, b) => b.bytes - a.bytes);
  const unpaid = drives.filter(({ unpaid_since }) => unpaid_since);
  if (!accounts.length && !unpaid.length) return false;
  const price = Number((await getCloudHomeUsdPerGbMonth()) ?? NaN);
  const size = (bytes: number | null) => {
    if (bytes === null) return "size unknown";
    const gb = bytes / CLOUD_HOME_GB;
    const cost = Number.isNaN(price)
      ? ""
      : ` ($${(gb * price).toFixed(2)} a month)`;
    return `${gb.toFixed(1)} GB${cost}`;
  };
  const named = <T>(all: T[], line: (one: T) => string[]) => [
    ...all.slice(0, NAMED).flatMap(line),
    ...(all.length > NAMED ? [`- and ${all.length - NAMED} more`] : []),
  ];
  const removed = await removedToday();
  const site = drives.filter(({ reason }) => reason === "site");
  await adminAlert({
    subject: UNCHARGED_SUBJECT,
    body: [
      `On bay ${getConfiguredBayId()}: ${drives.length} drives with ${size(sum(drives, "bytes"))}. Of that, nobody is charged for ${size(sum(free, "free_bytes"))}, and ${size(sum(unpaid, "bytes"))} is of accounts that can't pay.`,
      "",
      "Stored and not charged, by account:",
      ...named(accounts, ({ id, of, bytes }) => [
        `- account ${id}: ${size(bytes)}`,
        ...of
          .sort((a, b) => b.free_bytes - a.free_bytes)
          .slice(0, NAMED)
          .map(
            ({ id, free_bytes, reason, since }) =>
              `  - drive ${id}: ${size(free_bytes)}, ${REASONS[reason!]}${since ? `, since ${since.toISOString()}` : ""}`,
          ),
      ]),
      "",
      "Charged to an account that can't pay:",
      ...named(unpaid, (drive) => [
        `- drive ${drive.id} (account ${drive.owner_account_id}): ${size(drive.bytes)}, since ${drive.unpaid_since!.toISOString()}; ${drive.delete_at ? `will be deleted ${drive.delete_at.toISOString()}` : "no date for its deletion"}`,
      ]),
      "",
      `Removed within the last day, and not charged since their deletion was requested: ${removed.count}, ${size(removed.bytes)}. The site pays on purpose for ${site.length}, ${size(sum(site, "bytes"))}.`,
      `See docs/managed-vm-cloud-home.md, "Storage: size and price".`,
    ].join("\n"),
    // (its numbers change all the time)
    dedupMinutes: 24 * 60,
    dedupBySubject: true,
    errorOnFail: true,
  });
  return true;
}
