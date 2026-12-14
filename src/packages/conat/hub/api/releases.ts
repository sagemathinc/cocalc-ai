/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type {
  ReleaseApproval,
  ReleaseFreshAuthEvidence,
} from "./release-approvals";
import {
  authFirstRequireAccount,
  authFirstRequireAccountWithBoundSession,
} from "./util";

export type ReleaseStatus =
  | "draft"
  | "approved"
  | "running"
  | "completed"
  | "stopped";

export type ReleaseEventKind =
  | "created"
  | "approved"
  | "run_started"
  | "step_started"
  | "step_finished"
  | "run_completed"
  | "run_stopped"
  | "verified"
  | "note";

// Events a caller may append. "created" and "approved" are written only by
// the hub, by create and approve.
export const APPENDABLE_RELEASE_EVENT_KINDS: ReleaseEventKind[] = [
  "run_started",
  "step_started",
  "step_finished",
  "run_completed",
  "run_stopped",
  "verified",
  "note",
];

export interface ReleaseRecord {
  number: number;
  title: string;
  site: string;
  action: string;
  plan_sha256: string;
  commits: Record<string, string>;
  digests: Record<string, string>;
  // SHA-256 of the approval binding this release's approval must carry.
  binding_sha256: string;
  status: ReleaseStatus;
  supersedes: number | null;
  approval_id: string | null;
  created_by: string;
  created: string;
}

export interface ReleaseEvent {
  seq: number;
  kind: ReleaseEventKind;
  actor_account_id: string;
  detail: Record<string, unknown> | null;
  created: string;
}

export interface CreateReleaseRequest {
  title: string;
  site: string;
  action: string;
  // The full resolved plan; the hub computes its SHA-256.
  plan: Record<string, unknown>;
  commits: Record<string, string>;
  digests: Record<string, string>;
  // A previous release this one replaces (a changed plan is a new release).
  supersedes?: number;
}

export interface ApproveReleaseRequest {
  number: number;
  // The plan hash the approver was shown. Refused unless it is the stored one.
  plan_sha256: string;
  // The only account that may consume the approval (the runner's account).
  consumer_account_id: string;
  reason: string;
  expires_in_seconds?: number;
}

export interface ReleasesApi {
  // Admin. Stores a draft release with its plan.
  create(opts: CreateReleaseRequest): Promise<ReleaseRecord>;
  // Admin. The release, its plan and its event timeline.
  get(opts: { number: number }): Promise<{
    release: ReleaseRecord;
    plan: Record<string, unknown>;
    events: ReleaseEvent[];
  }>;
  // Admin. Newest first, without plans.
  list(opts?: { limit?: number }): Promise<ReleaseRecord[]>;
  // Admin, fresh auth with a second factor, from the caller's own session.
  approve(opts: ApproveReleaseRequest): Promise<{
    release: ReleaseRecord;
    approval: ReleaseApproval;
    fresh_auth: ReleaseFreshAuthEvidence;
  }>;
  // Admin. Run events only by the approval's consumer account (the runner).
  appendEvent(opts: {
    number: number;
    kind: ReleaseEventKind;
    detail?: Record<string, unknown>;
  }): Promise<ReleaseEvent>;
}

export const releases = {
  create: authFirstRequireAccount,
  get: authFirstRequireAccount,
  list: authFirstRequireAccount,
  approve: authFirstRequireAccountWithBoundSession,
  appendEvent: authFirstRequireAccount,
};
