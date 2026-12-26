/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** Why an account can't pay for its VMs or home volumes. */
export const NO_FUNDING_REASONS = [
  "membership",
  "balance",
  "payment",
  "limit",
] as const;
export type NoFundingReason = (typeof NO_FUNDING_REASONS)[number];

/** The deletion of a stopped VM or a home volume that its owner's account can't
 * pay for: metadata.billing.enforcement.deletion. It begins with the first notice. */
export interface UnfundedDeletion {
  /** The value of unfunded_deletion_switch that it began under: it counts only while
   * that is the same. Null: nothing was to be deleted, and its owner was only told that
   * it isn't paid. None: "" (from before there was a switch). */
  switched_on?: string | null;
  /** between the first notice and delete_at, if no notice is late */
  days: number;
  /** what its owner was told: not before the first notice is delivered */
  delete_at?: string;
  notices: {
    [name in "start" | "week" | "day"]?: {
      sent_at: string;
      /** the last try to send it */
      tried_at: string;
      delivered_at?: string;
    };
  };
}

/** When CoCalc deletes it because its owner's account can't pay for it, once they
 * were told. */
export function unfundedDeleteAt(
  resource: { metadata?: Record<string, any> | null } | undefined,
): Date | undefined {
  const deletion: UnfundedDeletion | undefined =
    resource?.metadata?.billing?.enforcement?.deletion;
  return deletion?.delete_at ? new Date(deletion.delete_at) : undefined;
}
