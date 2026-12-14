/*
UPCOMING NOTIFICATIONS:
  For each subscription that has status not 'canceled' and current_period_end
  is within the next 7 days, send a message that the subscription will renew on
  its current period end date. Include a link to cancel or edit the subscription.

CREATE PAYMENTS:
  For each subscription that has status not 'canceled', current_period_end is
  due, and there isn't already a renewal process happening for that
  subscription, we do the following:

  - Create a payment intent for the amount to renew the subscription for the next
    period. The metadata says what this payment is for and what should happen
    when payment is processed.  If user has selected to pay from credit on file
    and they have enough to covert the entire renewal, subscription is immediately
    renewed using available credit.

  - Send message about subscription renewal payment.  Including invoice
    payment link from stripe in that message.


PROCESS PAYMENT:
  - When processed, add a 'subscription-credit' line item saying
    "this is for renewal of this subscription". Then create a
    "subscription-payment" service line item taking that money back.
  - Extend the subscription period and save the payment intent id with the subscription.
  - The frontend UI clearly surfaces this payment state and blocks membership
    changes until it reaches a terminal outcome.
  - Users have an account setting to apply any balance on their account
    first toward subscriptions.


PAYMENT FOLLOW-UP:

  - While CoCalc has not reached a terminal payment outcome, the subscription
    stays active and membership benefits continue. A delayed attempt is an
    operational failure, not customer nonpayment, and is surfaced to admins by
    the aggregate renewal health alert.

  - If automatic payment needs the customer (declined card, or the bank asks
    them to authenticate), the payment stays open and payable from its hosted
    invoice, membership benefits continue, and the customer is told once.
    This grace period lasts RENEWAL_PAYMENT_GRACE_MS (7 days) after the
    paid-through boundary; the payment is rechecked every few hours.

  - A payment that is canceled, or still unpaid when the grace period ends,
    cancels the subscription and stops membership benefits. The user can
    resume it later with a new renewal period.

  - In particular, if a user doesn't pay their monthly subscription for 90 days (say),
    then their membership benefits would have not worked during the last 90 days and we didn't
    try to charge them during the second two periods, and moreover their payment
    got canceled/expired.  They can start their canceled subscription, paying for a
    full subscription period at this point, and the billing day for this subscription
    changes to the day when they resume the subscription.

MANUAL PAYMENTS:

- The legacy manual payment route uses the same durable attempt and cannot
  collect payment before the exact paid-through boundary.

*/

import maintainSubscriptionRenewals from "./subscription-renewal-worker";
import send, { url } from "@cocalc/server/messages/send";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import getPool from "@cocalc/database/pool";
import getLogger from "@cocalc/backend/logger";
import { getUser } from "@cocalc/server/purchases/statements/email-statement";
import { moneyToCurrency } from "@cocalc/util/money";
import {
  formatRenewalDate,
  getRenewalPaymentNotice,
} from "./subscription-renewal-notice";
import { alertDelayedSubscriptionRenewals } from "./subscription-renewal-health";

const logger = getLogger("purchases:maintain-subscriptions");

export default async function maintainSubscriptions({
  max_notifications = Number.POSITIVE_INFINITY,
  max_renewals = Number.POSITIVE_INFINITY,
}: {
  max_notifications?: number;
  max_renewals?: number;
} = {}) {
  logger.debug("maintaining subscriptions");
  try {
    await sendUpcomingRenewalNotifications({ limit: max_notifications });
  } catch (err) {
    logger.debug("nonfatal ERROR in sendUpcomingRenewalNotifications- ", err);
    adminAlert({
      subject: `ERROR in sendUpcomingRenewalNotifications`,
      body: err,
    });
  }
  try {
    await createPayments({ max_attempts: max_renewals });
  } catch (err) {
    logger.debug("nonfatal ERROR in createPayments - ", err);
    adminAlert({
      subject: `nonfatal ERROR in createPayments`,
      body: err,
    });
  }
  try {
    await alertDelayedSubscriptionRenewals();
  } catch (err) {
    logger.debug("nonfatal ERROR in renewal health check - ", err);
    adminAlert({
      subject: "ERROR checking personal membership renewal health",
      body: err,
      dedupBySubject: true,
      dedupMinutes: 24 * 60,
    });
  }
}

// UPCOMING NOTIFICATIONS (see above)

export async function sendUpcomingRenewalNotifications({
  limit = Number.POSITIVE_INFINITY,
}: { limit?: number } = {}) {
  logger.debug("sendUpcomingRenewalNotifications");
  const { site_name } = await getServerSettings();

  // Find each subscription that has status not 'canceled' and current_period_end
  // is within the next 7 days.

  const pool = getPool();
  const { billingAccountsTable } = await import("./billing-account");
  const accountTable = billingAccountsTable();
  const cutoff = "1 week";
  const bounded = Number.isFinite(limit);
  const query = `
    SELECT id, cost, interval, metadata, account_id, current_period_end
    FROM subscriptions
    WHERE
      status != 'canceled' AND
      NOT EXISTS (
        SELECT 1 FROM ${accountTable} AS account
        WHERE account.account_id=subscriptions.account_id
          AND (account.banned IS TRUE OR account.deleted IS TRUE)
      ) AND
      NOT EXISTS (
        SELECT 1 FROM billing_authority_account_fences AS fence
        WHERE fence.account_id=subscriptions.account_id AND fence.frozen
      ) AND
      current_period_end > NOW() AND
      current_period_end <= NOW() + INTERVAL '${cutoff}' AND
      (renewal_email IS NULL OR renewal_email < NOW() - INTERVAL '${cutoff}')
    ORDER BY current_period_end, id
    ${bounded ? "LIMIT $1" : ""}
  `;
  const { rows } = await pool.query(
    query,
    bounded ? [Math.max(0, Math.floor(limit))] : [],
  );
  logger.debug(
    "sendUpcomingRenewalNotifications -- ",
    rows.length,
    "subscriptions",
  );

  for (const {
    id,
    cost,
    interval,
    metadata,
    account_id,
    current_period_end,
  } of rows) {
    const subject = `Upcoming ${site_name} Subscription Renewal - Id ${id}`;
    const { name } = await getUser(account_id);
    const renewalDate = formatRenewalDate(current_period_end);
    const paymentNotice = await getRenewalPaymentNotice({
      account_id,
      cost,
      current_period_end,
    });
    const body = `
Hello ${name},

Your ${interval}ly subscription will **automatically renew** on ${renewalDate}.

${paymentNotice}

You can also cancel or change your subscription:

[Manage Membership](${await url(`/settings/membership`)})

### Details

- ${interval == "month" ? "Monthly" : "Yearly"} Subscription (id=${
      id
    }) for ${moneyToCurrency(cost)}/${interval}
- ${await describeSubscription(metadata)}
`;

    logger.debug("sendUpcomingRenewalNotifications to ", name);
    //console.log(subject, "\n", body);
    // No from_id: that makes it a system notice (sent as the support
    // account), which is also delivered as a notification and emailed.  A
    // message with an explicit from_id is a plain inbox message only, so
    // renewal reminders never reached anyone's email.  It is a billing
    // notice, and its delivery is required: if the notice can't be created,
    // renewal_email isn't stamped, so the next run tries again.
    await send({
      to_ids: [account_id],
      subject,
      body,
      noticeType: "billing_subscription_renewal",
      requireAccountNoticeDelivery: true,
    });
    await pool.query(
      "UPDATE subscriptions SET renewal_email=NOW() WHERE id=$1",
      [id],
    );
  }
}

async function describeSubscription(metadata): Promise<string> {
  if (!metadata) {
    return "";
  }
  if (metadata.type == "membership") {
    return `Membership (${metadata.class ?? "unknown"})`;
  }
  return "";
}

// CREATE PAYMENTS (see above)

export async function createPayments({
  max_attempts = Number.POSITIVE_INFINITY,
}: { max_attempts?: number } = {}) {
  await maintainSubscriptionRenewals({ max_attempts });
}
