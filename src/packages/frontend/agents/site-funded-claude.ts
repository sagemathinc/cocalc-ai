/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Whether this account can choose included Claude (CoCalc Membership).
// Claude Code runs only in the project's own container, and there is no
// launch path for CoCalc-funded Claude there (such a turn fails with
// "CoCalc-funded Claude is not available"), so it is never offered: every
// picker behaves exactly as on a site that does not offer it. A thread that
// already selected it still shows that selection, so its owner can see what
// to change.

export function siteFundedClaudeAvailable(
  _accountId?: string,
): Promise<boolean> {
  return Promise.resolve(false);
}

export function useSiteFundedClaudeAvailable(): boolean {
  return false;
}
