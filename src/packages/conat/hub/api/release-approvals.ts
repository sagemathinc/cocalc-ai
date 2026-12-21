/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ReleaseApprovalBinding } from "@cocalc/util/release-approval-binding";
import {
  authFirstRequireAccount,
  authFirstRequireAccountWithBoundSession,
} from "./util";

export type { ReleaseApprovalBinding } from "@cocalc/util/release-approval-binding";

export type ReleaseApprovalState =
  | "active"
  | "consumed"
  | "revoked"
  | "expired";

export interface ReleaseApproval {
  approval_id: string;
  binding: ReleaseApprovalBinding;
  binding_sha256: string;
  state: ReleaseApprovalState;
  reason: string;
  created_by: string;
  created: string;
  expires: string;
  // The only account that may consume the approval (the runner's account).
  consumer_account_id: string;
  consumed_at: string | null;
  consumed_by: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  revoke_reason: string | null;
}

// Evidence of the fresh-auth check, recorded in the audit (never the session
// hash, IP address or user agent).
export interface ReleaseFreshAuthEvidence {
  authenticated_at: string | null;
  factor_verified_at: string | null;
  fresh_auth_until: string | null;
  factor_level: string | null;
  primary_auth_method: string | null;
}

export interface ReleaseApprovalEvent {
  id: string;
  approval_id: string;
  event: "created" | "consumed" | "consume_rejected" | "revoked";
  actor_account_id: string;
  detail: Record<string, unknown> | null;
  created: string;
}

// Why a consume was refused. Admins see the class so an operator can tell a
// stale binding from an expired or already used approval.
export type ReleaseApprovalRejection =
  | "not_found"
  | "binding_mismatch"
  | "consumer_mismatch"
  | "expired"
  | "consumed"
  | "revoked";

export interface CreateReleaseApprovalRequest {
  binding: ReleaseApprovalBinding;
  reason: string;
  // Seconds until the approval expires (default 4 hours, at most 24 hours).
  expires_in_seconds?: number;
  consumer_account_id: string;
}

export interface ReleaseApprovalsApi {
  // Admin, fresh auth with a second factor, from the caller's own session.
  create(opts: CreateReleaseApprovalRequest): Promise<ReleaseApproval>;
  // Admin. Succeeds at most once per approval, and only for the exact binding.
  consume(opts: {
    approval_id: string;
    binding: ReleaseApprovalBinding;
  }): Promise<ReleaseApproval>;
  // Admin, fresh auth with a second factor, from the caller's own session.
  revoke(opts: {
    approval_id: string;
    reason: string;
  }): Promise<ReleaseApproval>;
  // Admin.
  get(opts: {
    approval_id: string;
  }): Promise<{ approval: ReleaseApproval; events: ReleaseApprovalEvent[] }>;
  // Admin. Newest first.
  list(opts?: {
    state?: ReleaseApprovalState;
    limit?: number;
  }): Promise<ReleaseApproval[]>;
}

export const releaseApprovals = {
  create: authFirstRequireAccountWithBoundSession,
  consume: authFirstRequireAccount,
  revoke: authFirstRequireAccountWithBoundSession,
  get: authFirstRequireAccount,
  list: authFirstRequireAccount,
};
