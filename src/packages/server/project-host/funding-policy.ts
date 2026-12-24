/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { AccountLocalDedicatedHostPolicySnapshot } from "@cocalc/conat/inter-bay/api";
import type { NoFundingReason } from "@cocalc/util/compute-unfunded-deletion";
import { toDecimal, type MoneyValue } from "@cocalc/util/money";
import type { DedicatedHostFundingLane } from "./spend";

/**
 * An explicit account-postpaid admin override authorizes manual collection.
 * Normal postpaid accounts must still have Stripe automatic billing enabled.
 */
export function isTrustedAdminPostpaid(
  snapshot: AccountLocalDedicatedHostPolicySnapshot,
): boolean {
  return (
    snapshot.admin_override?.dedicated_hosts?.funding_mode?.value ===
    "account-postpaid"
  );
}

/** Why its account can't pay for something in this lane that costs this much per
 * hour. */
export function noFundingReasons(
  snapshot: AccountLocalDedicatedHostPolicySnapshot,
  lane: DedicatedHostFundingLane,
  hourly_cost_usd: MoneyValue,
): NoFundingReason[] {
  const limits = snapshot.effective_limits ?? {};
  const reasons: NoFundingReason[] = [];
  if (
    !(
      lane === "prepaid"
        ? [
            limits.prepaid_host_usage_limit_5h_usd,
            limits.prepaid_host_usage_limit_7d_usd,
          ]
        : [limits.credit_spend_limit_5h_usd, limits.credit_spend_limit_7d_usd]
    ).some((limit) => Number(limit) > 0)
  )
    reasons.push("membership");
  if (lane === "prepaid") {
    // (what is left for less than an hour counts as none)
    const balance = toDecimal(
      snapshot.prepaid_spendable_balance ?? snapshot.balance ?? 0,
    );
    if (balance.lte(0) || balance.lte(toDecimal(hourly_cost_usd)))
      reasons.push("balance");
  } else if (
    !isTrustedAdminPostpaid(snapshot) &&
    !(snapshot.has_payment_method && snapshot.has_usage_subscription)
  )
    reasons.push("payment");
  return reasons.length ? reasons : ["limit"];
}
