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
import { createNotificationEventGraph } from "@cocalc/database/postgres/notifications-core";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getClusterAccountByEmail } from "@cocalc/server/inter-bay/accounts";
import { getVerifiedEmailAddressForAccount } from "@cocalc/server/accounts/verified-email-address";

const logger = getLogger("server:membership:reserved-seat-notice");

export async function notifyReservedSeatBestEffort({
  package_id,
  assignment_id,
  email_address,
  membership_class,
  assigned_by_account_id,
}: {
  package_id: string;
  assignment_id: string;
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
      logger.debug("not notifying a reserved seat for a remote account", {
        package_id,
        assignment_id,
      });
      return false;
    }
    // only the verified owner of the address may learn of the seat
    const verified = await getVerifiedEmailAddressForAccount({
      account_id: account.account_id,
    });
    if (verified !== email) return false;
    const tier = `${membership_class ?? ""}`.trim();
    const title = `A ${tier ? `${tier} ` : ""}membership seat is reserved for you`;
    const body_markdown = `A seat was reserved for **${email}**. Claim it in Settings, Membership (or from the banner) to start using it.`;
    const action_link = "/settings/membership";
    const action_label = "Open membership";
    const origin_label = "Memberships";
    const dedupe_key = `reserved-seat:${assignment_id}`;
    await createNotificationEventGraph({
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
          target_account_id: account.account_id,
          target_home_bay_id: homeBayId,
          dedupe_key: `${dedupe_key}:${account.account_id}`,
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
    });
    return true;
  } catch (err) {
    logger.warn("failed to notify a reserved seat", {
      package_id,
      assignment_id,
      error: `${(err as Error)?.message ?? err}`,
    });
    return false;
  }
}
