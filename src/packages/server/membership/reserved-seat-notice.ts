/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
A team seat assigned by email address is only reserved: it gives no
membership until its holder claims it.  Tell an existing account whose
verified email is that address, in-app, so they know to claim it.
*/

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { createNotificationEventGraphInTransaction } from "@cocalc/database/postgres/notifications-core";
import { getVerifiedEmailAddressForAccount } from "@cocalc/server/accounts/verified-email-address";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getClusterAccountByEmail } from "@cocalc/server/inter-bay/accounts";

const logger = getLogger("server:membership:reserved-seat-notice");

// One notice per package and address in this window, however often a seat is
// revoked and reassigned to it.
export const RESERVED_SEAT_NOTICE_WINDOW_DAYS = 7;

export async function notifyReservedSeatBestEffort({
  package_id,
  email_address,
  membership_class,
  assigned_by_account_id,
}: {
  package_id: string;
  email_address: string;
  membership_class?: string | null;
  assigned_by_account_id?: string | null;
}): Promise<boolean> {
  try {
    const email = `${email_address ?? ""}`.trim().toLowerCase();
    const account = await getClusterAccountByEmail(email);
    if (account?.account_id == null) return false;
    const homeBayId =
      `${account.home_bay_id ?? ""}`.trim() || getConfiguredBayId();
    if (homeBayId !== getConfiguredBayId()) {
      // Verification is known precisely only on the account's home bay.  The
      // seat is still claimable there, and the claim banner shows it.
      return false;
    }
    // only the verified owner of the address may learn of the seat
    const verified = await getVerifiedEmailAddressForAccount({
      account_id: account.account_id,
    });
    if (verified !== email) return false;
    return await createNoticeOnce({
      package_id,
      email,
      account_id: account.account_id,
      home_bay_id: homeBayId,
      membership_class,
      assigned_by_account_id,
    });
  } catch (err) {
    // no upstream error text in logs: it can carry addresses or ids
    logger.warn("failed to notify a reserved seat", {
      package_id,
      error: (err as any)?.code ?? (err as Error)?.name ?? "error",
    });
    return false;
  }
}

async function createNoticeOnce({
  package_id,
  email,
  account_id,
  home_bay_id,
  membership_class,
  assigned_by_account_id,
}: {
  package_id: string;
  email: string;
  account_id: string;
  home_bay_id: string;
  membership_class?: string | null;
  assigned_by_account_id?: string | null;
}): Promise<boolean> {
  const dedupe_key = `reserved-seat:${package_id}:${email}`;
  const target_dedupe_key = `${dedupe_key}:${account_id}`;
  const db = await getPool().connect();
  try {
    await db.query("BEGIN");
    // Concurrent notices for the same package and address wait here, so the
    // check below and the insert are atomic.
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      target_dedupe_key,
    ]);
    const { rows } = await db.query(
      `SELECT 1 FROM notification_targets
        WHERE target_account_id=$1 AND dedupe_key=$2
          AND created_at > NOW() - make_interval(days => $3)
        LIMIT 1`,
      [account_id, target_dedupe_key, RESERVED_SEAT_NOTICE_WINDOW_DAYS],
    );
    if (rows.length > 0) {
      await db.query("COMMIT");
      return false;
    }
    const tier = `${membership_class ?? ""}`.trim();
    const title = `A ${tier ? `${tier} ` : ""}membership seat is reserved for you`;
    const body_markdown = `A seat was reserved for **${email}**. Claim it in Settings, Membership (or from the banner) to start using it.`;
    const action_link = "/settings/membership";
    const action_label = "Open membership";
    const origin_label = "Memberships";
    await createNotificationEventGraphInTransaction({
      db,
      input: {
        kind: "account_notice",
        source_bay_id: getConfiguredBayId(),
        actor_account_id: assigned_by_account_id ?? null,
        origin_kind: "admin",
        payload_json: {
          severity: "info",
          title,
          body_markdown,
          origin_label,
          action_link,
          action_label,
          dedupe_key,
          package_id,
        },
        targets: [
          {
            target_account_id: account_id,
            target_home_bay_id: home_bay_id,
            dedupe_key: target_dedupe_key,
            summary_json: {
              title,
              body_markdown,
              severity: "info",
              origin_label,
              action_link,
              action_label,
              package_id,
            },
          },
        ],
      },
    });
    await db.query("COMMIT");
    return true;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}
