/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { noFundingReasons } from "./funding-policy";

const prepaid = { prepaid_host_usage_limit_5h_usd: 10 };
const credit = { credit_spend_limit_7d_usd: 10 };
const paying = { has_payment_method: true, has_usage_subscription: true };
const trusted = {
  admin_override: {
    dedicated_hosts: { funding_mode: { value: "account-postpaid" } },
  },
};

it.each([
  ["prepaid", { effective_limits: prepaid, balance: 0 }, ["balance"]],
  // (what is left doesn't last for an hour)
  ["prepaid", { effective_limits: prepaid, balance: 0.5 }, ["balance"]],
  [
    "prepaid",
    { effective_limits: prepaid, balance: 9, prepaid_spendable_balance: 0 },
    ["balance"],
  ],
  ["prepaid", { effective_limits: prepaid, balance: 9 }, ["limit"]],
  // a membership that ended: credit alone doesn't help
  ["prepaid", { effective_limits: {}, balance: 9 }, ["membership"]],
  [
    "prepaid",
    { effective_limits: credit, balance: 0 },
    ["membership", "balance"],
  ],
  ["credit", { effective_limits: credit, ...paying }, ["limit"]],
  [
    "credit",
    { effective_limits: credit, ...paying, has_usage_subscription: false },
    ["payment"],
  ],
  ["credit", { effective_limits: credit, ...trusted }, ["limit"]],
  ["credit", { effective_limits: prepaid, ...paying }, ["membership"]],
  ["credit", {}, ["membership", "payment"]],
] as const)("%s, %j: %j", (lane, snapshot, reasons) => {
  expect(noFundingReasons(snapshot as any, lane, "1")).toEqual(reasons);
});
