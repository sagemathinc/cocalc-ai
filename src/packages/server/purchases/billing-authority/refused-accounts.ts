/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { billingAccountsTable } from "@cocalc/server/purchases/billing-account";

// The one definition of an account the billing authority refuses: its billing
// is frozen (a fence), or it is banned or deleted in the billing accounts
// table.  `accountId` is a SQL expression for the account's id.  Both the
// authority's check (assertBillingAccountsAllowed) and the statement queue use
// this, so the queue never offers an account the authority would refuse.
export function billingAccountRefusedSql(accountId: string): string {
  return `(EXISTS (SELECT 1 FROM billing_authority_account_fences refused_fence
            WHERE refused_fence.account_id=${accountId} AND refused_fence.frozen)
        OR EXISTS (SELECT 1 FROM ${billingAccountsTable()} refused_account
            WHERE refused_account.account_id=${accountId}
              AND (refused_account.banned IS TRUE OR refused_account.deleted IS TRUE)))`;
}
