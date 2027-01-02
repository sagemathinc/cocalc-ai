import {
  authFirstRequireAccount,
  authFirstRequireAccountOrBoundAgentProject,
  authFirstRequireAccountWithBoundSession,
  authFirstRequireHostWithAccountTarget,
  authFirstRequireProject,
} from "./util";
import {
  type CourseInfo,
  type CreateProjectOptions,
  type ProjectTheme,
} from "@cocalc/util/db-schema/projects";
import type { AccountFeedProjectRow } from "@cocalc/conat/hub/api/account-feed";
import type {
  MembershipPackageDetails,
  ProjectDefaultOverrides,
} from "./purchases";
import { type SnapshotSchedule } from "@cocalc/util/consts/snapshots";
import type {
  PersistStorageAction,
  PersistStorageApplyResult,
  PersistStorageList,
} from "@cocalc/conat/project/persist-storage";
import { type CopyOptions } from "@cocalc/conat/files/fs";
import {
  type FileTextPreview,
  type SnapshotUsage,
  type RestoreMode,
  type RestoreStagingHandle,
  type SnapshotRestoreMode,
} from "@cocalc/conat/files/file-server";
import type { ProjectState } from "@cocalc/util/db-schema/projects";
import type { ProjectRuntimeConfiguration } from "@cocalc/util/project-runtime";
import type {
  ProjectRootfsPublishLroRef,
  RootfsConfigExport,
} from "@cocalc/util/rootfs-images";
import type { CodexUsageStatusInfo } from "./system";
import type { LroSummary } from "./lro";
import type {
  ProjectUserRole,
  ProjectViewerReadPolicy,
} from "@cocalc/util/project-access";
import type {
  ExecuteCodeOptions,
  ExecuteCodeOutput,
} from "@cocalc/util/types/execute-code";
import type { LroStatus } from "./lro";
import type {
  ProjectSecretSshKeySetupResult,
  ProjectSecretsRuntimeRefreshResult,
} from "@cocalc/util/project-secrets";
import type {
  HostRootfsBuildCancelResponse,
  HostRootfsBuildLogResponse,
  HostRootfsBuildStartRequest,
  HostRootfsBuildStatusResponse,
} from "@cocalc/conat/project-host/api";
import type { ProjectBackupIndexStoreConfig } from "./hosts";

// One project's outcome in leaveOrDeleteProjects.
export interface LeaveOrDeleteProjectResult {
  project_id: string;
  action:
    | "removed_self"
    | "transferred"
    | "hard_deleted"
    | "hard_delete_queued"
    | "error";
  new_owner_account_id?: string;
  op_id?: string;
  error?: string;
  // With an error, e.g. OUTCOME_UNKNOWN (its bay did not answer: it may or
  // may not have happened) or fresh_auth_required.
  code?: string | number;
}

// One project's outcome in stopProjects or restartProjects.
export interface BulkProjectControlResult {
  project_id: string;
  ok: boolean;
  error?: string;
  // The error's code, e.g. "OUTCOME_UNKNOWN" if its bay did not answer.
  code?: string | number;
  // restartProjects: the project's restart operation.
  op_id?: string;
}

export const MAX_BULK_PROJECT_CONTROL = 100;
// Stops run three at a time and one takes up to about 15 s on its host.
export const BULK_PROJECT_CONTROL_CONCURRENCY = 3;
const BULK_PROJECT_STOP_MS_PER_PROJECT = 15_000;

/** A client timeout for stopProjects or restartProjects of n projects. */
export function bulkProjectControlTimeout(n: number): number {
  return (
    30_000 +
    Math.ceil(Math.max(0, n) / BULK_PROJECT_CONTROL_CONCURRENCY) *
      BULK_PROJECT_STOP_MS_PER_PROJECT
  );
}

export interface ProjectOwnershipTransferRequest {
  project_id: string;
  // Expected current owner; rejects stale confirmations and retries.
  from_account_id: string;
  to_account_id: string;
}

export interface ProjectOwnershipTransferResult extends ProjectOwnershipTransferRequest {
  usage_account_id: string | null;
  runtime_sponsor_account_id: string | null;
}

export interface ProjectRecoveryStatus {
  project_id: string;
  storage_service_class: "paying" | "free" | "unclassified";
  host_id: string | null;
  last_backup: string | null;
  last_changed: string | null;
  host_last_seen: string | null;
  snapshot_due_at: string | null;
  backup_due_at: string | null;
  snapshot_disabled: boolean;
  backup_disabled: boolean;
  host_maintenance_block?: {
    reason:
      | "available_memory"
      | "memory_pressure"
      | "memory_measurement_unavailable";
    checked_at: string;
    memory_psi_full_avg10?: number;
  };
  snapshot?: {
    observed_at: string;
    outcome: string;
    reason: string | null;
    due_at: string | null;
    latest_snapshot_at: string | null;
  };
  backup?: {
    observed_at: string;
    outcome: string;
    reason: string | null;
    due_at: string | null;
    latest_backup_id: string | null;
  };
}

export type ProjectCopyState =
  | "queued"
  | "applying"
  | "done"
  | "failed"
  | "canceled"
  | "expired";

export interface ProjectCopyRow {
  copy_id: string;
  src_project_id: string;
  src_path: string;
  dest_project_id: string;
  dest_path: string;
  op_id: string | null;
  snapshot_id: string;
  // True only if this copy made the backup itself (NULL on older rows).
  snapshot_created?: boolean | null;
  options: CopyOptions | null;
  exact: boolean;
  status: ProjectCopyState;
  last_error: string | null;
  attempt: number;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
  last_attempt_at: Date | null;
}

export interface ProjectCopyDestination {
  project_id: string;
  path: string;
  metadata?: {
    student_id?: string;
    course_item_id?: string;
    [key: string]: string | undefined;
  };
}

export interface ProjectCopySource {
  project_id: string;
  path: string | string[];
  base_path?: string;
}

export interface ProjectDirectorySummaryEntry {
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size?: number | null;
  mtime?: string | null;
}

export interface ProjectDirectorySummary {
  project_id: string;
  root: string;
  max_depth: number;
  limit: number;
  truncated: boolean;
  entries: ProjectDirectorySummaryEntry[];
}

export interface ProjectEntitlementOverride {
  project_id: string;
  enabled: boolean;
  project_defaults?: ProjectDefaultOverrides;
  reason?: string | null;
  source?: string | null;
  metadata?: Record<string, unknown>;
  expires_at?: Date | string | null;
  updated_by?: string | null;
  updated_at: Date | string;
}

export interface CourseCollectAssignmentItem {
  student_id: string;
  student_project_id: string;
  src_path: string;
  dest_path: string;
  student_account_id?: string;
  student_name?: string;
  assignment_title?: string;
}

export interface CourseCollectAssignmentResult {
  op_id: string;
  scope_type: "project";
  scope_id: string;
  service: string;
  stream_name: string;
}

export type CourseReconfigureManagedProjectType =
  | "student"
  | "shared"
  | "nbgrader";

export interface CourseReconfigureStudentItem {
  student_id: string;
  project_id?: string;
  name: string;
  account_id?: string;
  email_address?: string;
  deleted?: boolean;
  send_email_invite?: boolean;
}

export interface CourseReconfigureSettings {
  title: string;
  description: string;
  allow_collabs: boolean;
  datastore: CourseInfo["datastore"];
  student_pay?: boolean;
  institute_pay?: boolean;
  site_license_pay?: boolean;
  required_membership_class?: string;
  student_membership_required_at?: string;
  student_membership_grace_days?: number;
  course_ends_at?: string;
  require_invite_email_match?: boolean;
  student_project_functionality?: CourseInfo["student_project_functionality"];
  envvars?: CourseInfo["envvars"];
  inherited_env?: ProjectEnv;
  student_project_host_id?: string;
  student_project_rootfs_image?: string;
  student_project_rootfs_image_id?: string;
  shared_project_id?: string;
  nbgrader_project_id?: string;
  invite: {
    subject: string;
    message: string;
    email_html: string;
    reply_to?: string;
    reply_to_name?: string;
    base_url?: string;
  };
}

export interface CourseReconfigureRequest {
  account_id?: string;
  course_project_id: string;
  course_path: string;
  settings: CourseReconfigureSettings;
  students: CourseReconfigureStudentItem[];
}

export interface CourseReconfigureItemResult {
  key: string;
  type: CourseReconfigureManagedProjectType;
  student_id?: string;
  project_id: string;
  status: "queued" | "running" | "done" | "failed" | "canceled";
  // this operation created the project, also if a later step failed
  created?: boolean;
  email_invited_at?: string;
  error?: string;
}

export interface CourseReconfigureResult extends CourseCollectAssignmentResult {
  requested_snapshot_hash: string;
  operation_snapshot_hash: string;
}

export interface CourseAssignmentPatchDestination {
  student_id: string;
  student_project_id: string;
}

export type CourseAssignmentPatchResult = CourseCollectAssignmentResult;

export interface BackupFindResult {
  id: string;
  time: Date;
  path: string;
  isDir: boolean;
  mtime: number;
  size: number;
}

export interface ProjectRuntimeLog {
  project_id: string;
  host_id: string | null;
  container: string;
  lines: number;
  text: string;
  found: boolean;
  running: boolean;
  available: boolean;
  reason?: string;
}

export interface ProjectHiddenResult {
  project_id: string;
  success: boolean;
  error?: string;
}

export interface ProjectRuntimeSponsorActiveProject {
  project_id: string;
  title?: string;
  state: "starting" | "running";
  visible: boolean;
  can_stop: boolean;
}

export interface ProjectRuntimeSponsorStatus {
  sponsor_account_id: string;
  sponsor_display_name?: string;
  limit?: number | null;
  current: number;
  active_projects: ProjectRuntimeSponsorActiveProject[];
  allow_collaborator_starts_using_sponsor: boolean;
  autostart_enabled: boolean;
}

export interface AccountRuntimeSponsorStatus {
  sponsor_account_id: string;
  sponsor_display_name?: string;
  limit?: number | null;
  current: number;
  active_projects: ProjectRuntimeSponsorActiveProject[];
  can_upgrade: boolean;
  can_change_sponsor: false;
}

export interface ImportPublicUrlResult {
  project_id: string;
  path: string;
  bytes: number;
  source_url: string;
}

export interface PublicPathInspectionResult {
  source_project_id: string;
  host_id: string;
  app_id: string;
  static_root: string;
  requested: {
    kind: "file" | "directory";
    relative_path: string;
    container_path: string;
    bytes?: number;
    truncated?: boolean;
  };
  containing_directory: {
    relative_path: string;
    container_path: string;
    bytes?: number;
    truncated?: boolean;
  };
}

export interface ImportPublicPathResult {
  project_id: string;
  path: string;
  source_project_id: string;
  source_path: string;
  mode: "file" | "directory";
  op_id: string;
  scope_type: "project";
  scope_id: string;
  service: string;
  stream_name: string;
}

export type ProjectCourseInfo = CourseInfo | null;
export type CourseStudentAccessStatus =
  | { status: "not-required"; course?: ProjectCourseInfo }
  | {
      status: "active";
      source:
        | "membership"
        | "course-seat"
        | "student-course-purchase"
        | "site-license";
      required_membership_class: string;
      required_label?: string;
      current_membership_class: string;
      current_expires?: Date | string | null;
      course?: ProjectCourseInfo;
    }
  | {
      status: "site-license-claimable";
      required_membership_class: string;
      required_label?: string;
      package_id: string;
      membership_class: string;
      matched_email_address: string;
      expires_at?: Date | string | null;
      course?: ProjectCourseInfo;
    }
  | {
      status: "grace";
      required_membership_class: string;
      required_label?: string;
      deadline: Date | string;
      course?: ProjectCourseInfo;
    }
  | {
      status: "blocked";
      required_membership_class: string;
      required_label?: string;
      deadline?: Date | string | null;
      course?: ProjectCourseInfo;
    };

export interface CourseStudentPaymentStatus {
  project_id: string;
  account_id?: string;
  status: "paid" | "must-pay" | "not-required" | "error";
  required_membership_class?: string;
  required_label?: string;
  current_membership_class?: string;
  current_expires?: Date | string | null;
  source?: string;
  error?: string;
}

export interface CoursePaymentOverview {
  course_project_id: string;
  course_title: string;
  manager_account_ids: string[];
  packages: MembershipPackageDetails[];
  package_errors: { owner_account_id: string; error: string }[];
  students: CourseStudentPaymentStatus[];
}

// "cloudflare-access-tcp" is kept temporarily for compatibility with older
// servers/clients. The route is a Cloudflare-published SSH/TCP endpoint; it
// may still use the `cloudflared access ssh` client shim, but it is not
// modeled as an interactive Access login flow in CoCalc anymore.
export type WorkspaceSshTransport =
  | "cloudflare-tcp"
  | "cloudflare-access-tcp"
  | "direct";

export interface WorkspaceSshConnectionInfo {
  workspace_id: string;
  host_id: string;
  transport: WorkspaceSshTransport;
  ssh_username: string;
  ssh_server: string | null;
  cloudflare_hostname: string | null;
}

export interface ProjectAddress {
  host: string;
  port: number;
  secret_token: string;
}

export interface ProjectActiveOperationSummary {
  project_id: string;
  op_id: string | null;
  kind: string;
  action: "start" | "restart" | "stop";
  status: LroStatus;
  started_by_account_id: string | null;
  source_bay_id: string | null;
  phase: string | null;
  message: string | null;
  progress: number | null;
  detail: any;
  started_at: Date;
  updated_at: Date;
}

export type ProjectCollabInviteStatus =
  | "pending"
  | "accepted"
  | "declined"
  | "blocked"
  | "expired"
  | "canceled";

export type ProjectCollabInviteAction =
  | "accept"
  | "decline"
  | "block"
  | "revoke";

export type ProjectCollabInviteDirection = "inbound" | "outbound" | "all";
export type ProjectCollabInviteSource = "account" | "email" | "course_email";
export type ProjectInviteEmailBlockedReason =
  | "email_not_configured"
  | "tier_disallows_email"
  | "cooldown"
  | "send_disabled_by_request";

export interface ProjectCollabInviteRow {
  invite_id: string;
  project_id: string;
  project_title?: string | null;
  project_description?: string | null;
  inviter_account_id: string;
  inviter_name?: string | null;
  inviter_first_name?: string | null;
  inviter_last_name?: string | null;
  inviter_email_address?: string | null;
  invitee_account_id?: string | null;
  invitee_name?: string | null;
  invitee_first_name?: string | null;
  invitee_last_name?: string | null;
  invitee_email_address?: string | null;
  invite_source?: ProjectCollabInviteSource | null;
  accepted_account_id?: string | null;
  target_email?: string | null;
  token_hint?: string | null;
  last_sent?: Date | null;
  resend_count?: number | null;
  scope?: string | null;
  context?: Record<string, unknown> | null;
  invite_role?: Exclude<ProjectUserRole, "owner"> | null;
  read_policy?: ProjectViewerReadPolicy | null;
  invite_url?: string | null;
  status: ProjectCollabInviteStatus;
  message?: string | null;
  responder_action?: ProjectCollabInviteAction | null;
  created: Date;
  updated: Date;
  responded?: Date | null;
  expires?: Date | null;
  shared_projects_count?: number;
  shared_projects_sample?: string[] | null;
  prior_invites_accepted?: number;
  prior_invites_declined?: number;
}

export interface CourseStudentInviteAccountRepairInput {
  student_id: string;
  student_project_id: string;
}

export interface CourseStudentInviteAccountRepairRow extends CourseStudentInviteAccountRepairInput {
  accepted_account_id: string;
  invite_id: string;
}

// What removing a collaborator returns if nobody was removed for a reason that
// the caller should tell the user.  An older hub never says so.
export interface RemoveCollaboratorResult {
  not_removed: "owner";
}

export interface CourseManagerAccessResult {
  project_id: string;
  added_account_ids: string[];
  error?: string;
  // Why this course can't use the project, when that is certain:
  //   "not-found": every bay answered, and none has the project
  //   "deleted": the project is (soft-)deleted
  //   "unchecked": not found, but some bay didn't answer, so it may exist
  //   "other-course": the project's course link names another course's project
  // Any other error, such as no access, has no reason.
  reason?: "not-found" | "deleted" | "unchecked" | "other-course";
}

export interface ProjectCollabInviteBlockRow {
  blocker_account_id: string;
  blocker_name?: string | null;
  blocked_account_id: string;
  blocked_name?: string | null;
  blocked_first_name?: string | null;
  blocked_last_name?: string | null;
  blocked_email_address?: string | null;
  created: Date;
  updated: Date;
}

export type ProjectAccessRequestStatus =
  | "pending"
  | "approved"
  | "denied"
  | "blocked"
  | "canceled";

export type ProjectAccessRequestAction =
  | "approve"
  | "deny"
  | "block"
  | "cancel";

export type ProjectAccessRequestSource =
  | "project-url"
  | "viewer-read-only"
  | "rail-menu"
  | "api";

export interface ProjectAccessRequester {
  account_id: string;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  profile?: Record<string, any> | null;
}

export interface ProjectAccessRequestRow {
  request_id: string;
  project_id: string;
  project_title?: string | null;
  requester_account_id: string;
  requester_name?: string | null;
  requester_first_name?: string | null;
  requester_last_name?: string | null;
  requester_profile?: Record<string, any> | null;
  requested_role: Exclude<ProjectUserRole, "owner">;
  read_policy?: ProjectViewerReadPolicy | null;
  message?: string | null;
  status: ProjectAccessRequestStatus;
  source: ProjectAccessRequestSource | string;
  created: Date;
  updated: Date;
  decided?: Date | null;
  decided_by_account_id?: string | null;
  decision_message?: string | null;
}

export interface ProjectAccessRequestBlockRow {
  project_id: string;
  blocker_account_id: string;
  blocker_name?: string | null;
  blocked_account_id: string;
  blocked_name?: string | null;
  blocked_first_name?: string | null;
  blocked_last_name?: string | null;
  blocked_profile?: Record<string, any> | null;
  created: Date;
  updated: Date;
}

export interface ProjectAccessLandingInfo {
  project_id: string;
  title: string | null;
  owner?: {
    account_id: string;
    name?: string | null;
    first_name?: string | null;
    last_name?: string | null;
    profile?: Record<string, any> | null;
  };
  relationship: "none" | "viewer" | "collaborator" | "owner" | "admin";
  pending_invite?: {
    invite_id: string;
    invite_role: Exclude<ProjectUserRole, "owner">;
    read_policy?: ProjectViewerReadPolicy | null;
  } | null;
  pending_request?: {
    request_id: string;
    requested_role: Exclude<ProjectUserRole, "owner">;
    status: "pending";
  } | null;
  blocked?: boolean;
}

export interface ProjectCollaboratorInviteUsage {
  current: number;
  limit: number | null;
  remaining: number | null;
}

export interface ProjectCollaboratorRow {
  account_id: string;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  email_address?: string | null;
  last_active?: Date | null;
  group: ProjectUserRole;
  read_policy?: ProjectViewerReadPolicy | null;
}

export interface MyCollaboratorRow {
  account_id: string;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  email_address?: string | null;
  last_active?: Date | null;
  shared_projects: number;
}

export interface ProjectLogCursor {
  id: string;
  time: Date | null;
}

export interface ProjectLogRow {
  id: string;
  project_id: string;
  account_id: string | null;
  time: Date | null;
  event: Record<string, any> | string | null;
}

export interface ProjectLogPage {
  entries: ProjectLogRow[];
  has_more: boolean;
}

export const PROJECT_LOG_STREAM_NAME = "project-log";

export type ProjectRehomeOperationStage =
  | "requested"
  | "destination_accepted"
  | "source_flipped"
  | "portable_state_copied"
  | "projected"
  | "complete";

export type ProjectRehomeOperationStatus = "running" | "succeeded" | "failed";

export interface ProjectRehomeOperationSummary {
  op_id: string;
  project_id: string;
  source_bay_id: string;
  dest_bay_id: string;
  requested_by: string | null;
  reason: string | null;
  campaign_id: string | null;
  status: ProjectRehomeOperationStatus;
  stage: ProjectRehomeOperationStage;
  attempt: number;
  last_error: string | null;
  created_at?: Date | string | null;
  updated_at?: Date | string | null;
  finished_at?: Date | string | null;
}

export interface ProjectRehomeResponse {
  op_id?: string;
  project_id: string;
  previous_bay_id: string;
  owning_bay_id: string;
  operation_stage?: ProjectRehomeOperationStage;
  operation_status?: ProjectRehomeOperationStatus;
  status: "rehomed" | "already-home";
}

export type ChatStoreScope = "chat" | "before_date" | "thread" | "messages";

export interface ChatStoreStats {
  chat_id: string;
  chat_path: string;
  db_path: string;
  head_bytes: number;
  head_rows: number;
  head_chat_rows: number;
  archived_rows: number;
  archived_bytes: number;
  segments: number;
  keep_recent_messages: number;
  max_head_bytes: number;
  max_head_messages: number;
  last_rotated_at_ms?: number;
  pending_rotate_op_id?: string;
  pending_rotate_status?: string;
  pending_rotate_error?: string;
}

export interface ChatStoreRotateResult {
  rotated: boolean;
  reason?: string;
  dry_run?: boolean;
  chat_id: string;
  maintenance_op_id?: string;
  maintenance_status?: string;
  segment_id?: string;
  segment_seq?: number;
  archived_rows?: number;
  archived_bytes?: number;
  kept_chat_rows?: number;
  head_bytes_before?: number;
  head_bytes_after?: number;
  head_rows_before?: number;
  head_rows_after?: number;
  generating_rows?: number;
  rewrite_warning?: string;
}

export interface ChatStoreSegment {
  segment_id: string;
  seq: number;
  created_at_ms: number;
  from_date_ms?: number;
  to_date_ms?: number;
  from_message_id?: string;
  to_message_id?: string;
  row_count: number;
  payload_sha256: string;
  payload_codec: string;
  payload_bytes: number;
}

export interface ChatStoreArchivedRow {
  row_id: number;
  segment_id: string;
  message_id?: string;
  thread_id?: string;
  sender_id?: string;
  event?: string;
  date_ms?: number;
  excerpt?: string;
  row: Record<string, any>;
}

export interface ChatStoreSearchHit {
  artifact_id?: string;
  artifact_title?: string;
  artifact_kind?: string;
  operation_id?: string;
  row_id: number;
  segment_id: string;
  message_id?: string;
  thread_id?: string;
  date_ms?: number;
  excerpt?: string;
  snippet?: string;
}

export interface ChatStoreDeleteResult {
  chat_id: string;
  scope: ChatStoreScope;
  deleted_rows: number;
  deleted_segments: number;
}

export type ProjectRegion = string | null;
export type ProjectCreated = Date | string | null;
export type ProjectEnv = Record<string, string> | null;
export type AccountProjectListWindowSort = "last_edited" | "title" | "state";
export interface AccountProjectListWindowRow {
  project_id: string;
  title: string;
  description: string;
  theme: Record<string, any> | null;
  labels: Record<string, string>;
  host_id: string | null;
  rootfs_image_id: string | null;
  owning_bay_id: string;
  is_hidden: boolean;
  deletion_protection: boolean;
  state_summary: Record<string, any>;
  users_summary: Record<string, any>;
  last_activity_at: Date | string | null;
  last_edited: Date | string | null;
  last_backup: Date | string | null;
  sort_key: Date | string | null;
  updated_at: Date | string | null;
}

export interface ApiProjectSummary {
  project_id: string;
  title: string;
  description: string;
  host_id: string | null;
  state: string | null;
  last_edited: string | null;
}

export interface ApiProjectSummaryPage {
  projects: ApiProjectSummary[];
  next_offset: number | null;
}
export interface ProjectSecretMetadata {
  project_id: string;
  name: string;
  value_bytes: number;
  allow_course_sharing: boolean;
  revision: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  runtime_refresh?: ProjectSecretsRuntimeRefreshResult;
}
export interface CourseSecretPolicy {
  policy_id: string;
  course_project_id: string;
  course_id: string;
  course_path: string;
  enabled: boolean;
  generation: number;
  created_by: string;
  updated_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  revoked_at: Date | string | null;
}
export interface CourseSecretGrant {
  grant_id: string;
  name: string;
  enabled: boolean;
  created_at: Date | string;
  updated_at: Date | string;
  revoked_at: Date | string | null;
}
export interface CourseSecretRecipient {
  target_project_id: string;
  student_account_id: string | null;
  approved_by: string;
  approved_at: Date | string;
  revoked_by: string | null;
  revoked_at: Date | string | null;
}
export interface CourseSecretPolicyState {
  policy: CourseSecretPolicy;
  grants: CourseSecretGrant[];
  recipients: CourseSecretRecipient[];
}
export type CourseSecretSyncStatus =
  | "pending"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled";
export interface CourseSecretSyncRun {
  run_id: string;
  policy_id: string;
  policy_generation: number;
  mode: "sync" | "cleanup";
  status: CourseSecretSyncStatus;
  requested_secret_names: string[];
  requested_target_count: number;
  copied_count: number;
  unchanged_count: number;
  conflict_count: number;
  skipped_count: number;
  failed_count: number;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  error_code: string | null;
}
export interface CourseSecretSyncResult {
  run_id: string;
  target_project_id: string;
  secret_name: string;
  source_revision: number | null;
  status:
    | "copied"
    | "unchanged"
    | "removed"
    | "conflict"
    | "skipped"
    | "failed";
  error_code: string | null;
  runtime_status: ProjectSecretsRuntimeRefreshResult["status"] | null;
  created_at: Date | string;
  updated_at: Date | string;
}
export interface CourseSecretSyncStatusResult {
  run: CourseSecretSyncRun;
  results: CourseSecretSyncResult[];
}
export interface CourseSecretRecipientPreview {
  target_project_id: string;
  approved: boolean;
  eligible: boolean;
  reason:
    | "eligible"
    | "not_approved"
    | "not_found"
    | "not_collaborator"
    | "not_student_project"
    | "wrong_course_project"
    | "wrong_course_path";
}
export interface CourseSecretSyncPreview {
  policy: CourseSecretPolicy | null;
  grants: CourseSecretGrant[];
  recipients: CourseSecretRecipientPreview[];
}
export interface CopyProjectSecretsResult {
  copied: string[];
  conflicts: string[];
  missing: string[];
  runtime_refresh?: ProjectSecretsRuntimeRefreshResult;
}
export interface GenerateProjectSshKeySecretResult {
  secret: ProjectSecretMetadata;
  secret_name: string;
  public_key: string;
  setup:
    | (ProjectSecretSshKeySetupResult & { ok: true })
    | (ProjectSecretSshKeySetupResult & {
        ok: false;
        error: string;
      });
  restart_required: boolean;
  runtime_refresh: ProjectSecretsRuntimeRefreshResult;
}
export interface ProjectRootfsConfig {
  image: string;
  image_id?: string | null;
}
export interface ProjectRootfsPublishConfig {
  kind: "cocalc-project-rootfs-publish-config";
  version: 1;
  updated_at: Date | string;
  recipe?: {
    name?: string;
    recipe_path?: string;
  };
  config: RootfsConfigExport;
}
export type ProjectRootfsBuildStatusResponse = HostRootfsBuildStatusResponse & {
  host_id: string;
  op_id?: string | null;
  publish_op_id?: string | null;
  publish_status?: string | null;
  publish_image_id?: string | null;
  publish_error?: string | null;
  publish_started_at?: string;
  publish_finished_at?: string;
};
export type ProjectRootfsBuildLogResponse = HostRootfsBuildLogResponse & {
  host_id: string;
};
export type ProjectRootfsBuildCancelResponse = HostRootfsBuildCancelResponse & {
  host_id: string;
  op_id?: string | null;
};
export type ProjectRootfsBuildStartRequest = Omit<
  HostRootfsBuildStartRequest,
  "project_id"
> & {
  account_id?: string;
  project_id: string;
};
export interface ProjectRootfsBuildStatusRequest {
  account_id?: string;
  project_id: string;
  build_id: string;
}
export interface ProjectRootfsBuildLogRequest extends ProjectRootfsBuildStatusRequest {
  lines?: number;
  byte_offset?: number;
  max_bytes?: number;
}
export type ProjectRootfsBuildCancelRequest = ProjectRootfsBuildStatusRequest;
export type ProjectRootfsBuildRecord = Omit<
  ProjectRootfsBuildStatusResponse,
  "paths"
> & {
  paths?: HostRootfsBuildStatusResponse["paths"];
  account_id?: string | null;
  publish_op_id?: string | null;
  publish_status?: string | null;
  publish_image_id?: string | null;
  publish_error?: string | null;
  publish_started_at?: string;
  publish_finished_at?: string;
  updated?: string;
};
export interface ProjectRootfsBuildListRequest {
  account_id?: string;
  project_id: string;
  limit?: number;
}
export interface ProjectRootfsBuildPublishRecordRequest {
  account_id?: string;
  project_id: string;
  build_id: string;
  publish_op_id: string;
}
export interface ProjectRootfsBuildPublishRecordResponse {
  build: ProjectRootfsBuildRecord;
  publish: ProjectRootfsPublishLroRef;
}
export type ProjectSnapshotSchedule = SnapshotSchedule | null;
export type ProjectBackupSchedule = SnapshotSchedule | null;
export type ProjectRunQuota = Record<string, any> | null;
export type ProjectLabels = Record<string, string>;
export type ProjectLabelPatch = Record<string, string | null | undefined>;
export interface ProjectMetadataPatch {
  title?: string;
  description?: string;
  theme?: ProjectTheme | null;
}

export type ProjectSiteMigrationStatus =
  | "prepared"
  | "source-backup-running"
  | "source-backup-failed"
  | "backup-written"
  | "finalized"
  | "restore-running"
  | "restored"
  | "failed"
  | "cancelled";

export interface PrepareIncomingProjectBackupMigrationOptions {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  source_site: string;
  source_project_id: string;
  owner: string;
  title?: string;
  description?: string;
  disk_mb?: number | "auto";
  source_usage_bytes?: number | null;
  restore_after_finalize?: boolean;
}

export interface PrepareIncomingProjectBackupMigrationResult {
  migration_id: string;
  destination_project_id: string;
  destination_backup_repo_id: string;
  destination_project_url?: string;
  rustic_repo_toml: string;
  backup_index_store?: ProjectBackupIndexStoreConfig | null;
  expires_at: string;
  warnings: string[];
}

export interface ProjectSiteMigrationRecord {
  id: string;
  source_site: string;
  source_project_id: string;
  destination_project_id: string;
  destination_owner_account_id: string;
  destination_backup_repo_id: string | null;
  status: ProjectSiteMigrationStatus;
  source_backup_op_id: string | null;
  destination_restore_op_id: string | null;
  snapshot_id: string | null;
  backup_index_key: string | null;
  source_project_title: string | null;
  source_project_description: string | null;
  source_usage_bytes: number | null;
  backup_summary: Record<string, unknown>;
  metadata: Record<string, unknown>;
  error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface GetProjectSiteMigrationStatusOptions {
  account_id?: string;
  migration_id: string;
}

export interface GetProjectSiteMigrationSourceProjectOptions {
  account_id?: string;
  project_id: string;
}

export interface GetProjectSiteMigrationSourceProjectResult {
  project_id: string;
  title: string | null;
  description: string | null;
}

export interface FinalizeIncomingProjectBackupMigrationOptions {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  migration_id: string;
  destination_project_id: string;
  snapshot_id: string;
  backup_index_key?: string | null;
  source_backup_result?: Record<string, unknown> | null;
  restore?: boolean;
}

export interface FinalizeIncomingProjectBackupMigrationResult {
  migration_id: string;
  destination_project_id: string;
  snapshot_id: string;
  status: "finalized" | "restore-running" | "restored";
  restore_op_id?: string;
  warnings: string[];
}

export interface BackupProjectToExternalRepositoryOptions {
  account_id?: string;
  browser_id?: string | null;
  session_hash?: string | null;
  project_id: string;
  destination_site: string;
  destination_project_id: string;
  migration_id: string;
  rustic_repo_toml: string;
  backup_index_store?: ProjectBackupIndexStoreConfig | null;
  exclude_rootfs_state: true;
  stop_source?: boolean;
  require_source_stopped?: boolean;
  tags?: string[];
}

export interface BackupProjectToExternalRepositoryResponse {
  op_id: string;
  scope_type: "project";
  scope_id: string;
  service: string;
  stream_name: string;
}

export const projects = {
  createProject: authFirstRequireAccount,
  createProjectWithBootstrap: authFirstRequireAccount,
  copyPathBetweenProjects: authFirstRequireAccount,
  collectAssignment: authFirstRequireAccount,
  addScheduledCollectionStudents: authFirstRequireAccount,
  getCourseCollectionOperation: authFirstRequireAccount,
  cancelCourseCollectionOperation: authFirstRequireAccount,
  reconfigureCourseProjects: authFirstRequireAccount,
  getCourseReconfigureOperation: authFirstRequireAccount,
  cancelCourseReconfigureOperation: authFirstRequireAccount,
  sendCourseAssignmentPatch: authFirstRequireAccount,
  inspectPublicPath: authFirstRequireAccount,
  importPublicUrl: authFirstRequireAccount,
  importPublicPath: authFirstRequireAccount,
  listPendingCopies: authFirstRequireAccount,
  listCopyRowsByOpId: authFirstRequireAccount,
  cancelPendingCopy: authFirstRequireAccount,
  removeCollaborator: authFirstRequireAccount,
  setProjectUserRole: authFirstRequireAccount,
  addCollaborator: authFirstRequireAccount,
  createCollabInvite: authFirstRequireAccount,
  listCollabInvites: authFirstRequireAccount,
  repairAcceptedCourseStudentInviteAccounts: authFirstRequireAccount,
  ensureCourseManagerAccess: authFirstRequireAccount,
  respondCollabInvite: authFirstRequireAccount,
  getProjectAccessLandingInfo: authFirstRequireAccount,
  requestProjectAccess: authFirstRequireAccount,
  listProjectAccessRequests: authFirstRequireAccount,
  respondProjectAccessRequest: authFirstRequireAccount,
  listProjectAccessRequestBlocks: authFirstRequireAccount,
  unblockProjectAccessRequester: authFirstRequireAccount,
  listCollabInviteBlocks: authFirstRequireAccount,
  unblockCollabInviteSender: authFirstRequireAccount,
  listCollaborators: authFirstRequireAccount,
  getProjectCollaboratorInviteUsage: authFirstRequireAccount,
  listMyCollaborators: authFirstRequireAccount,
  listAccountProjectWindow: authFirstRequireAccount,
  listProjectSummaries: authFirstRequireAccount,
  getProjectRegion: authFirstRequireAccount,
  getProjectCreated: authFirstRequireAccount,
  getProjectEnv: authFirstRequireAccount,
  getAdminProjectDirectorySummary: authFirstRequireAccount,
  getAdminProjectEntitlementOverride: authFirstRequireAccount,
  setAdminProjectEntitlementOverride: authFirstRequireAccount,
  clearAdminProjectEntitlementOverride: authFirstRequireAccount,
  prepareIncomingProjectBackupMigration: authFirstRequireAccount,
  getProjectSiteMigrationSourceProject: authFirstRequireAccount,
  getProjectSiteMigrationStatus: authFirstRequireAccount,
  finalizeIncomingProjectBackupMigration: authFirstRequireAccount,
  backupProjectToExternalRepository: authFirstRequireAccount,
  setProjectEnv: authFirstRequireAccount,
  setProjectMetadata: authFirstRequireAccount,
  setProjectManageUsersOwnerOnly: authFirstRequireAccount,
  listProjectSecrets: authFirstRequireAccount,
  refreshProjectSecretsRuntime: authFirstRequireAccount,
  listCourseShareableSecrets: authFirstRequireAccount,
  getCourseSecretPolicy: authFirstRequireAccount,
  previewCourseSecretSync: authFirstRequireAccount,
  setProjectSecretCourseSharing: authFirstRequireAccount,
  setCourseSecretPolicy: authFirstRequireAccount,
  setCourseSecretGrants: authFirstRequireAccount,
  approveCourseSecretRecipients: authFirstRequireAccount,
  revokeCourseSecretRecipients: authFirstRequireAccount,
  startCourseSecretSync: authFirstRequireAccount,
  startCourseSecretCleanup: authFirstRequireAccount,
  getCourseSecretSyncStatus: authFirstRequireAccount,
  revokeCourseSecretPolicy: authFirstRequireAccount,
  setProjectSecret: authFirstRequireAccount,
  deleteProjectSecret: authFirstRequireAccount,
  copyProjectSecrets: authFirstRequireAccount,
  generateProjectSshKeySecret: authFirstRequireAccount,
  getProjectRootfs: authFirstRequireAccount,
  getProjectRootfsPublishConfig: authFirstRequireAccount,
  setProjectRootfsPublishConfig: authFirstRequireAccount,
  getProjectLabels: authFirstRequireAccount,
  setProjectLabels: authFirstRequireAccount,
  startProjectRootfsBuild: authFirstRequireAccount,
  getProjectRootfsBuildStatus: authFirstRequireAccount,
  getProjectRootfsBuildLog: authFirstRequireAccount,
  listProjectRootfsBuilds: authFirstRequireAccount,
  recordProjectRootfsBuildPublish: authFirstRequireAccount,
  cancelProjectRootfsBuild: authFirstRequireAccount,
  getProjectCourseInfo: authFirstRequireAccount,
  getProjectRuntimeSponsorStatus: authFirstRequireAccount,
  getAccountRuntimeSponsorStatus: authFirstRequireAccount,
  getCourseStudentAccess: authFirstRequireAccount,
  getCoursePaymentOverview: authFirstRequireAccount,
  getProjectSnapshotSchedule: authFirstRequireAccount,
  getProjectBackupSchedule: authFirstRequireAccount,
  // Fresh-auth gated: bind the caller's own session.
  setProjectSnapshotSchedule: authFirstRequireAccountWithBoundSession,
  setProjectBackupSchedule: authFirstRequireAccountWithBoundSession,
  getProjectRunQuota: authFirstRequireAccount,
  setProjectDeletionProtection: authFirstRequireAccount,
  inviteCollaborator: authFirstRequireAccount,
  inviteCollaboratorWithoutAccount: authFirstRequireAccount,
  copyEmailProjectInviteLink: authFirstRequireAccount,
  redeemEmailProjectInvite: authFirstRequireAccount,
  previewEmailProjectInvite: authFirstRequireAccount,
  respondEmailProjectInvite: authFirstRequireAccount,

  exec: authFirstRequireAccount,
  getRuntimeLog: authFirstRequireAccount,
  resolveWorkspaceSshConnection: authFirstRequireAccount,
  resolveProjectSshConnection: authFirstRequireAccount,

  createBackup: authFirstRequireAccount,
  deleteBackup: authFirstRequireAccount,
  restoreBackup: authFirstRequireAccount,
  beginRestoreStaging: authFirstRequireAccount,
  ensureRestoreStaging: authFirstRequireAccount,
  finalizeRestoreStaging: authFirstRequireAccount,
  releaseRestoreStaging: authFirstRequireAccount,
  cleanupRestoreStaging: authFirstRequireAccount,
  getBackups: authFirstRequireAccount,
  getBackupFiles: authFirstRequireAccount,
  findBackupFiles: authFirstRequireAccount,
  getBackupFileText: authFirstRequireAccount,
  getBackupQuota: authFirstRequireAccount,
  getRecoveryStatus: authFirstRequireAccount,

  createSnapshot: authFirstRequireAccount,
  deleteSnapshot: authFirstRequireAccount,
  pruneSnapshotPath: authFirstRequireAccount,
  restoreSnapshot: authFirstRequireAccount,
  getSnapshotQuota: authFirstRequireAccount,
  allSnapshotUsage: authFirstRequireAccount,
  getSnapshotFileText: authFirstRequireAccount,

  listProjectPersistStorage: authFirstRequireAccount,
  applyProjectPersistStorage: authFirstRequireAccount,

  start: authFirstRequireAccount,
  startFromHost: authFirstRequireHostWithAccountTarget,
  stop: authFirstRequireAccount,
  stopProjects: authFirstRequireAccount,
  status: authFirstRequireAccountOrBoundAgentProject,
  restart: authFirstRequireAccount,
  restartProjects: authFirstRequireAccount,
  archiveProject: authFirstRequireAccount,
  reopenStuckProjectArchive: authFirstRequireAccount,
  getProjectState: authFirstRequireAccount,
  getProjectAddress: authFirstRequireAccount,
  ensureProjectScratchVolume: authFirstRequireAccount,
  getProjectActiveOperation: authFirstRequireAccount,
  updateAuthorizedKeysOnHost: authFirstRequireAccount,
  hardDeleteProject: authFirstRequireAccount,
  leaveOrDeleteProjects: authFirstRequireAccount,
  transferProjectOwnership: authFirstRequireAccountWithBoundSession,
  setProjectHidden: authFirstRequireAccount,
  setProjectsHidden: authFirstRequireAccount,
  setProjectSshKey: authFirstRequireAccount,
  deleteProjectSshKey: authFirstRequireAccount,

  getSshKeys: authFirstRequireProject,

  moveProject: authFirstRequireAccount,
  assignProjectHost: authFirstRequireAccount,
  rehomeProject: authFirstRequireAccount,
  getProjectRehomeOperation: authFirstRequireAccount,
  reconcileProjectRehome: authFirstRequireAccount,
  drainProjectRehome: authFirstRequireAccount,
  codexDeviceAuthStart: authFirstRequireAccount,
  codexDeviceAuthStartV2: authFirstRequireAccount,
  getCodexCredentialSelectionCapability: authFirstRequireAccount,
  codexDeviceAuthStatus: authFirstRequireAccount,
  codexDeviceAuthCancel: authFirstRequireAccount,
  claudeSubscriptionLoginStart: authFirstRequireAccount,
  claudeSubscriptionLoginStatus: authFirstRequireAccount,
  claudeSubscriptionLoginSubmitCode: authFirstRequireAccount,
  claudeSubscriptionLoginCancel: authFirstRequireAccount,
  codexUploadAuthFile: authFirstRequireAccount,
  codexUploadAuthFileV2: authFirstRequireAccount,
  getCodexUsageStatus: authFirstRequireAccount,
  chatStoreStats: authFirstRequireAccount,
  chatStoreRotate: authFirstRequireAccount,
  chatStoreListSegments: authFirstRequireAccount,
  chatStoreReadArchived: authFirstRequireAccount,
  chatStoreReadArchivedHit: authFirstRequireAccount,
  chatStoreSearch: authFirstRequireAccount,
  chatStoreDelete: authFirstRequireAccount,
  chatStoreVacuum: authFirstRequireAccount,
};

export type AddCollaborator =
  | {
      project_id: string;
      account_id: string;
    }
  | { project_id: string[]; account_id: string[] }; // for adding more than one at once

export interface CreatedProjectBootstrap {
  project_id: string;
  project: AccountFeedProjectRow;
}

export interface Projects {
  // request to have conat permissions to project subjects.
  createProject: (opts: CreateProjectOptions) => Promise<string>;
  createProjectWithBootstrap: (
    opts: CreateProjectOptions,
  ) => Promise<CreatedProjectBootstrap>;

  copyPathBetweenProjects: (opts: {
    src: ProjectCopySource;
    src_home?: string;
    dest?: ProjectCopyDestination;
    dests?: ProjectCopyDestination[];
    options?: CopyOptions;
    request_id?: string;
    timeout?: number;
    // The user confirmed that files over the source project's backup file
    // size limit may be left out of copies to projects on other hosts.
    allow_oversized_skip?: boolean;
  }) => Promise<{
    op_id: string;
    scope_type: "project";
    scope_id: string;
    service: string;
    stream_name: string;
  }>;

  collectAssignment: (opts: {
    account_id?: string;
    course_project_id: string;
    assignment_id: string;
    items: CourseCollectAssignmentItem[];
    options?: CopyOptions;
    run_at?: string;
  }) => Promise<CourseCollectAssignmentResult>;

  // Add students to a scheduled collection that has not started yet; a no-op
  // (updated: false) once it has started, finished or been canceled.
  addScheduledCollectionStudents: (opts: {
    account_id?: string;
    course_project_id: string;
    assignment_id: string;
    op_id: string;
    items: CourseCollectAssignmentItem[];
  }) => Promise<{ updated: boolean; item_count?: number }>;

  // A collection operation of this course (collectAssignment), read on the
  // course project's owning bay. Undefined if that bay has no such operation.
  getCourseCollectionOperation: (opts: {
    account_id?: string;
    course_project_id: string;
    op_id: string;
    timeout?: number;
  }) => Promise<LroSummary | undefined>;

  // Cancel a collection operation of this course on the course project's
  // owning bay; found is false if that bay has no such operation.
  cancelCourseCollectionOperation: (opts: {
    account_id?: string;
    course_project_id: string;
    op_id: string;
  }) => Promise<{ found: boolean }>;

  reconfigureCourseProjects: (
    opts: CourseReconfigureRequest,
  ) => Promise<CourseReconfigureResult>;

  getCourseReconfigureOperation: (opts: {
    account_id?: string;
    course_project_id: string;
    op_id: string;
  }) => Promise<LroSummary | undefined>;

  cancelCourseReconfigureOperation: (opts: {
    account_id?: string;
    course_project_id: string;
    op_id: string;
  }) => Promise<void>;

  sendCourseAssignmentPatch: (opts: {
    account_id?: string;
    course_project_id: string;
    assignment_id: string;
    src_base_path: string;
    dest_base_path: string;
    relative_paths: string[];
    dests: CourseAssignmentPatchDestination[];
    options?: CopyOptions;
  }) => Promise<CourseAssignmentPatchResult>;

  inspectPublicPath: (opts: {
    account_id?: string;
    public_url: string;
  }) => Promise<PublicPathInspectionResult>;

  importPublicUrl: (opts: {
    account_id?: string;
    project_id: string;
    public_url: string;
    path?: string;
  }) => Promise<ImportPublicUrlResult>;

  importPublicPath: (opts: {
    account_id?: string;
    project_id: string;
    public_url: string;
    mode: "file" | "directory";
    path?: string;
  }) => Promise<ImportPublicPathResult>;

  listPendingCopies: (opts: {
    account_id?: string;
    project_id: string;
    include_completed?: boolean;
  }) => Promise<ProjectCopyRow[]>;

  listCopyRowsByOpId: (opts: {
    account_id?: string;
    op_id: string;
    timeout?: number;
  }) => Promise<ProjectCopyRow[]>;

  getProjectRegion: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectRegion>;

  getProjectCreated: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectCreated>;

  getProjectEnv: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectEnv>;

  setProjectEnv: (opts: {
    account_id?: string;
    project_id: string;
    env: ProjectEnv;
  }) => Promise<void>;

  setProjectMetadata: (opts: {
    account_id?: string;
    project_id: string;
    patch: ProjectMetadataPatch;
  }) => Promise<void>;

  setProjectManageUsersOwnerOnly: (opts: {
    account_id?: string;
    project_id: string;
    manage_users_owner_only: boolean;
  }) => Promise<void>;

  listProjectSecrets: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectSecretMetadata[]>;

  listCourseShareableSecrets: (opts: {
    account_id?: string;
    course_project_id: string;
  }) => Promise<ProjectSecretMetadata[]>;

  getCourseSecretPolicy: (opts: {
    account_id?: string;
    course_project_id: string;
    course_id: string;
    course_path: string;
  }) => Promise<CourseSecretPolicyState | null>;

  previewCourseSecretSync: (opts: {
    account_id?: string;
    course_project_id: string;
    course_id: string;
    course_path: string;
    target_project_ids: string[];
  }) => Promise<CourseSecretSyncPreview>;

  setProjectSecretCourseSharing: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    name: string;
    allow: boolean;
  }) => Promise<ProjectSecretMetadata>;

  setCourseSecretPolicy: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    course_project_id: string;
    course_id: string;
    course_path: string;
    enabled: boolean;
  }) => Promise<CourseSecretPolicyState>;

  setCourseSecretGrants: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    course_project_id: string;
    course_id: string;
    course_path: string;
    names: string[];
  }) => Promise<CourseSecretPolicyState>;

  approveCourseSecretRecipients: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    course_project_id: string;
    course_id: string;
    course_path: string;
    recipients: Array<{
      target_project_id: string;
      student_account_id?: string | null;
    }>;
  }) => Promise<CourseSecretPolicyState>;

  revokeCourseSecretRecipients: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    course_project_id: string;
    course_id: string;
    course_path: string;
    target_project_ids: string[];
  }) => Promise<CourseSecretPolicyState>;

  startCourseSecretSync: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    course_project_id: string;
    course_id: string;
    course_path: string;
  }) => Promise<CourseSecretSyncRun>;

  startCourseSecretCleanup: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    course_project_id: string;
    course_id: string;
    course_path: string;
  }) => Promise<CourseSecretSyncRun>;

  getCourseSecretSyncStatus: (opts: {
    account_id?: string;
    course_project_id: string;
    course_id: string;
    run_id?: string;
  }) => Promise<CourseSecretSyncStatusResult | null>;

  revokeCourseSecretPolicy: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    course_project_id: string;
    course_id: string;
    course_path: string;
  }) => Promise<CourseSecretPolicyState>;

  setProjectSecret: (opts: {
    account_id?: string;
    project_id: string;
    name: string;
    value: string;
  }) => Promise<ProjectSecretMetadata>;

  refreshProjectSecretsRuntime: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectSecretsRuntimeRefreshResult>;

  deleteProjectSecret: (opts: {
    account_id?: string;
    project_id: string;
    name: string;
  }) => Promise<{
    deleted: boolean;
    runtime_refresh?: ProjectSecretsRuntimeRefreshResult;
  }>;

  copyProjectSecrets: (opts: {
    account_id?: string;
    source_project_id: string;
    target_project_id: string;
    names?: string[];
    overwrite?: boolean;
  }) => Promise<CopyProjectSecretsResult>;

  generateProjectSshKeySecret: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    secret_name?: string;
  }) => Promise<GenerateProjectSshKeySecretResult>;

  getProjectRootfs: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectRootfsConfig | null>;

  getAdminProjectDirectorySummary: (opts: {
    account_id?: string;
    project_id: string;
    path?: string;
    max_depth?: number;
    limit?: number;
  }) => Promise<ProjectDirectorySummary>;

  getAdminProjectEntitlementOverride: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectEntitlementOverride | null>;

  setAdminProjectEntitlementOverride: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    disk_quota_mb: number;
    reason: string;
    expires_at?: Date | string | null;
  }) => Promise<ProjectEntitlementOverride>;

  clearAdminProjectEntitlementOverride: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    reason: string;
  }) => Promise<void>;

  prepareIncomingProjectBackupMigration: (
    opts: PrepareIncomingProjectBackupMigrationOptions,
  ) => Promise<PrepareIncomingProjectBackupMigrationResult>;

  getProjectSiteMigrationSourceProject: (
    opts: GetProjectSiteMigrationSourceProjectOptions,
  ) => Promise<GetProjectSiteMigrationSourceProjectResult>;

  getProjectSiteMigrationStatus: (
    opts: GetProjectSiteMigrationStatusOptions,
  ) => Promise<ProjectSiteMigrationRecord>;

  finalizeIncomingProjectBackupMigration: (
    opts: FinalizeIncomingProjectBackupMigrationOptions,
  ) => Promise<FinalizeIncomingProjectBackupMigrationResult>;

  backupProjectToExternalRepository: (
    opts: BackupProjectToExternalRepositoryOptions,
  ) => Promise<BackupProjectToExternalRepositoryResponse>;

  getProjectRootfsPublishConfig: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectRootfsPublishConfig | null>;

  setProjectRootfsPublishConfig: (opts: {
    account_id?: string;
    project_id: string;
    config: ProjectRootfsPublishConfig | null;
  }) => Promise<void>;

  getProjectLabels: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectLabels>;

  setProjectLabels: (opts: {
    account_id?: string;
    project_id: string;
    labels: ProjectLabelPatch;
  }) => Promise<ProjectLabels>;

  startProjectRootfsBuild: (
    opts: ProjectRootfsBuildStartRequest,
  ) => Promise<ProjectRootfsBuildStatusResponse>;

  getProjectRootfsBuildStatus: (
    opts: ProjectRootfsBuildStatusRequest,
  ) => Promise<ProjectRootfsBuildStatusResponse>;

  getProjectRootfsBuildLog: (
    opts: ProjectRootfsBuildLogRequest,
  ) => Promise<ProjectRootfsBuildLogResponse>;

  listProjectRootfsBuilds: (
    opts: ProjectRootfsBuildListRequest,
  ) => Promise<ProjectRootfsBuildRecord[]>;

  recordProjectRootfsBuildPublish: (
    opts: ProjectRootfsBuildPublishRecordRequest,
  ) => Promise<ProjectRootfsBuildPublishRecordResponse>;

  cancelProjectRootfsBuild: (
    opts: ProjectRootfsBuildCancelRequest,
  ) => Promise<ProjectRootfsBuildCancelResponse>;

  getProjectCourseInfo: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectCourseInfo>;

  getProjectRuntimeSponsorStatus: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectRuntimeSponsorStatus>;

  getAccountRuntimeSponsorStatus: (opts: {
    account_id?: string;
  }) => Promise<AccountRuntimeSponsorStatus>;

  getCourseStudentAccess: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<CourseStudentAccessStatus>;

  getCoursePaymentOverview: (opts: {
    account_id?: string;
    course_project_id: string;
    student_project_ids: string[];
  }) => Promise<CoursePaymentOverview>;

  getProjectRunQuota: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectRunQuota>;

  cancelPendingCopy: (opts: {
    account_id?: string;
    src_project_id: string;
    src_path: string;
    dest_project_id: string;
    dest_path: string;
  }) => Promise<void>;

  removeCollaborator: ({
    account_id,
    opts,
  }: {
    account_id?: string;
    opts: {
      account_id;
      project_id;
    };
  }) => Promise<RemoveCollaboratorResult | undefined>;

  setProjectUserRole: ({
    account_id,
    opts,
  }: {
    account_id?: string;
    opts: {
      project_id: string;
      target_account_id: string;
      role: Exclude<ProjectUserRole, "owner">;
      read_policy?: ProjectViewerReadPolicy | null;
    };
  }) => Promise<void>;

  addCollaborator: ({
    account_id,
    opts,
  }: {
    account_id?: string;
    opts: AddCollaborator;
  }) => Promise<{ project_id?: string | string[] }>;

  createCollabInvite: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    invitee_account_id: string;
    message?: string;
    direct?: boolean;
  }) => Promise<{
    created: boolean;
    invite: ProjectCollabInviteRow;
  }>;

  listCollabInvites: (opts: {
    account_id?: string;
    project_id?: string;
    direction?: ProjectCollabInviteDirection;
    status?: ProjectCollabInviteStatus;
    limit?: number;
    projectWide?: boolean;
  }) => Promise<ProjectCollabInviteRow[]>;

  repairAcceptedCourseStudentInviteAccounts: (opts: {
    account_id?: string;
    course_project_id: string;
    students: CourseStudentInviteAccountRepairInput[];
  }) => Promise<CourseStudentInviteAccountRepairRow[]>;

  ensureCourseManagerAccess: (opts: {
    account_id?: string;
    course_project_id: string;
    course_path?: string;
    project_ids: string[];
  }) => Promise<CourseManagerAccessResult[]>;

  respondCollabInvite: (opts: {
    account_id?: string;
    invite_id: string;
    project_id?: string;
    action: ProjectCollabInviteAction;
  }) => Promise<ProjectCollabInviteRow>;

  getProjectAccessLandingInfo: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectAccessLandingInfo>;

  requestProjectAccess: (opts: {
    account_id?: string;
    project_id: string;
    requested_role: Exclude<ProjectUserRole, "owner">;
    read_policy?: ProjectViewerReadPolicy | null;
    message?: string;
    source?: ProjectAccessRequestSource | string;
  }) => Promise<ProjectAccessRequestRow>;

  listProjectAccessRequests: (opts: {
    account_id?: string;
    project_id: string;
    status?: ProjectAccessRequestStatus;
    limit?: number;
  }) => Promise<ProjectAccessRequestRow[]>;

  respondProjectAccessRequest: (opts: {
    account_id?: string;
    project_id: string;
    request_id: string;
    action: ProjectAccessRequestAction;
    role?: Exclude<ProjectUserRole, "owner">;
    read_policy?: ProjectViewerReadPolicy | null;
    message?: string;
  }) => Promise<ProjectAccessRequestRow>;

  listProjectAccessRequestBlocks: (opts: {
    account_id?: string;
    project_id: string;
    limit?: number;
  }) => Promise<ProjectAccessRequestBlockRow[]>;

  unblockProjectAccessRequester: (opts: {
    account_id?: string;
    project_id: string;
    blocked_account_id: string;
  }) => Promise<{
    unblocked: boolean;
    project_id: string;
    blocked_account_id: string;
  }>;

  listCollabInviteBlocks: (opts: {
    account_id?: string;
    limit?: number;
  }) => Promise<ProjectCollabInviteBlockRow[]>;

  unblockCollabInviteSender: (opts: {
    account_id?: string;
    blocked_account_id: string;
  }) => Promise<{
    unblocked: boolean;
    blocker_account_id: string;
    blocked_account_id: string;
  }>;

  listCollaborators: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectCollaboratorRow[]>;

  getProjectCollaboratorInviteUsage: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectCollaboratorInviteUsage>;

  listMyCollaborators: (opts: {
    account_id?: string;
    limit?: number;
  }) => Promise<MyCollaboratorRow[]>;

  listAccountProjectWindow: (opts: {
    account_id?: string;
    limit?: number;
    offset?: number;
    hidden?: boolean;
    search?: string;
    sort?: AccountProjectListWindowSort;
  }) => Promise<AccountProjectListWindowRow[]>;

  listProjectSummaries: (opts: {
    account_id?: string;
    project_id?: string;
    limit?: number;
    offset?: number;
    search?: string;
  }) => Promise<ApiProjectSummaryPage>;

  inviteCollaborator: ({
    account_id,
    opts,
  }: {
    account_id?: string;
    opts: {
      project_id: string;
      account_id: string;
      title?: string;
      link2proj?: string;
      replyto?: string;
      replyto_name?: string;
      email?: string;
      subject?: string;
      message?: string;
      invite_context?: Record<string, unknown>;
      invite_scope?: string;
      invite_role?: Exclude<ProjectUserRole, "owner">;
      read_policy?: ProjectViewerReadPolicy | null;
    };
  }) => Promise<{
    email_sent: boolean;
    email_available: boolean;
    manual_delivery_required: boolean;
    email_blocked_reason?: ProjectInviteEmailBlockedReason | null;
    in_app_notification_sent: boolean;
  }>;

  inviteCollaboratorWithoutAccount: ({
    account_id,
    opts,
  }: {
    account_id?: string;
    opts: {
      project_id: string;
      title: string;
      link2proj: string;
      replyto?: string;
      replyto_name?: string;
      to: string;
      email: string; // body in HTML format
      subject?: string;
      message?: string;
      send_email?: boolean;
      invite_context?: Record<string, unknown>;
      invite_scope?: string;
      require_email_match?: boolean;
      invite_role?: Exclude<ProjectUserRole, "owner">;
      invite_base_url?: string;
      read_policy?: ProjectViewerReadPolicy | null;
    };
  }) => Promise<{
    invites: ProjectCollabInviteRow[];
    email_sent: boolean;
    email_available: boolean;
    manual_delivery_required: boolean;
    email_blocked_reason?: ProjectInviteEmailBlockedReason | null;
  }>;

  copyEmailProjectInviteLink: (opts: {
    account_id?: string;
    invite_id: string;
    project_id?: string;
    invite_base_url?: string;
  }) => Promise<{
    invite_id: string;
    invite_url: string;
    expires?: Date | null;
  }>;

  redeemEmailProjectInvite: (opts: {
    account_id?: string;
    invite_id?: string;
    token: string;
    project_id?: string;
  }) => Promise<ProjectCollabInviteRow>;

  previewEmailProjectInvite: (opts: {
    account_id?: string;
    invite_id?: string;
    token: string;
    project_id?: string;
  }) => Promise<ProjectCollabInviteRow>;

  respondEmailProjectInvite: (opts: {
    account_id?: string;
    action: ProjectCollabInviteAction;
    invite_id?: string;
    token: string;
    project_id?: string;
  }) => Promise<ProjectCollabInviteRow>;

  exec: (opts: {
    account_id?: string;
    project_id: string;
    execOpts: ExecuteCodeOptions;
  }) => Promise<ExecuteCodeOutput>;

  getRuntimeLog: (opts: {
    account_id?: string;
    project_id: string;
    lines?: number;
  }) => Promise<ProjectRuntimeLog>;

  resolveWorkspaceSshConnection: (opts: {
    account_id?: string;
    project_id: string;
    direct?: boolean;
  }) => Promise<WorkspaceSshConnectionInfo>;

  resolveProjectSshConnection: (opts: {
    account_id?: string;
    project_id: string;
    direct?: boolean;
  }) => Promise<WorkspaceSshConnectionInfo>;

  /////////////
  // BACKUPS
  /////////////
  createBackup: (opts: { account_id?: string; project_id: string }) => Promise<{
    op_id: string;
    scope_type: "project";
    scope_id: string;
    service: string;
    stream_name: string;
  }>;

  deleteBackup: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    id: string;
  }) => Promise<void>;

  restoreBackup: (opts: {
    account_id?: string;
    session_hash?: string | null;
    project_id: string;
    path?: string;
    dest?: string;
    remote_only?: boolean;
    id: string;
  }) => Promise<{
    op_id: string;
    scope_type: "project";
    scope_id: string;
    service: string;
    stream_name: string;
  }>;

  beginRestoreStaging: (opts: {
    account_id?: string;
    project_id: string;
    home?: string;
    restore?: RestoreMode;
  }) => Promise<RestoreStagingHandle | null>;

  ensureRestoreStaging: (opts: {
    account_id?: string;
    handle: RestoreStagingHandle;
  }) => Promise<void>;

  finalizeRestoreStaging: (opts: {
    account_id?: string;
    session_hash?: string | null;
    handle: RestoreStagingHandle;
  }) => Promise<void>;

  releaseRestoreStaging: (opts: {
    account_id?: string;
    handle: RestoreStagingHandle;
    cleanupStaging?: boolean;
  }) => Promise<void>;

  cleanupRestoreStaging: (opts: {
    account_id?: string;
    project_id: string;
    root?: string;
  }) => Promise<void>;

  getProjectBackupSchedule: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectBackupSchedule>;

  // Change the automatic snapshot / backup schedule: the fields given replace
  // the stored ones (defaults fill the rest). Requires fresh auth and the
  // schedule dialogs' permission (owner, admin, or a collaborator when the
  // owner allows collaborators to manage storage history). Returns the
  // stored schedule.
  setProjectSnapshotSchedule: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    schedule: Partial<SnapshotSchedule>;
  }) => Promise<SnapshotSchedule>;

  setProjectBackupSchedule: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    schedule: Partial<SnapshotSchedule>;
  }) => Promise<SnapshotSchedule>;

  getBackups: (opts: {
    account_id?: string;
    project_id: string;
    indexed_only?: boolean;
  }) => Promise<
    {
      id: string;
      time: Date;
      summary: { [key: string]: string | number };
    }[]
  >;

  getBackupFiles: (opts: {
    account_id?: string;
    project_id: string;
    id: string;
    path?: string;
  }) => Promise<
    { name: string; isDir: boolean; mtime: number; size: number }[]
  >;

  findBackupFiles: (opts: {
    account_id?: string;
    project_id: string;
    glob?: string[];
    iglob?: string[];
    path?: string;
    ids?: string[];
  }) => Promise<BackupFindResult[]>;

  getBackupFileText: (opts: {
    account_id?: string;
    project_id: string;
    id: string;
    path: string;
    max_bytes?: number;
  }) => Promise<FileTextPreview>;

  getBackupQuota: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<{ limit: number }>;

  getRecoveryStatus: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectRecoveryStatus>;

  /////////////
  // SNAPSHOTS
  /////////////

  createSnapshot: (opts: {
    account_id?: string;
    project_id: string;
    name?: string;
  }) => Promise<void>;

  restoreSnapshot: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    snapshot: string;
    mode?: SnapshotRestoreMode;
    safety_snapshot_name?: string;
  }) => Promise<{
    op_id: string;
    scope_type: "project";
    scope_id: string;
    service: string;
    stream_name: string;
  }>;

  deleteSnapshot: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    name: string;
    timeout?: number;
  }) => Promise<void>;

  pruneSnapshotPath: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    path: string;
    snapshots?: string[];
    timeout?: number;
  }) => Promise<{ path: string; snapshots: string[] }>;

  getProjectSnapshotSchedule: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectSnapshotSchedule>;

  // A project's edit history and logs (conat/project/persist-storage.ts):
  // what they take, for any collaborator ...
  listProjectPersistStorage: (opts: {
    account_id?: string;
    project_id: string;
    limit?: number;
    timeout?: number;
  }) => Promise<PersistStorageList>;
  // ... and deleting or trimming them, a destructive storage action (owners,
  // unless they allow collaborators), with a fresh sign-in
  applyProjectPersistStorage: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    actions: PersistStorageAction[];
    timeout?: number;
  }) => Promise<PersistStorageApplyResult>;

  getSnapshotQuota: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<{
    limit: number;
    manual?: {
      limit: number;
      current: number;
      rolling_reserved: number;
    };
  }>;

  allSnapshotUsage: (opts: { project_id: string }) => Promise<SnapshotUsage[]>;

  getSnapshotFileText: (opts: {
    account_id?: string;
    project_id: string;
    snapshot: string;
    path: string;
    max_bytes?: number;
  }) => Promise<FileTextPreview>;

  /////////////
  // Project Control
  /////////////
  start: (opts: {
    account_id?: string;
    project_id: string;
    authorized_keys?: string;
    run_quota?: any;
    run_quota_revision?: number;
    image?: string;
    restore?: "none" | "auto" | "recover" | "required";
    restore_backup_id?: string;
    lro_op_id?: string;
    autostart?: boolean;
    // When false, enqueue start and return immediately; callers can watch
    // LRO/changefeed for progress.
    wait?: boolean;
    // With wait=false, keep the request open for at most this many
    // milliseconds so ordinary warm starts can return a terminal ack while
    // long preparation continues through the LRO.
    foreground_wait_ms?: number;
  }) => Promise<{
    op_id: string;
    scope_type: "project";
    scope_id: string;
    service: string;
    stream_name: string;
    terminal_status?: "succeeded";
  }>;
  startFromHost: (opts: {
    host_id?: string;
    account_id: string;
    project_id: string;
    autostart?: boolean;
    wait?: boolean;
    foreground_wait_ms?: number;
  }) => Promise<{
    op_id: string;
    scope_type: "project";
    scope_id: string;
    service: string;
    stream_name: string;
    terminal_status?: "succeeded";
  }>;
  stop: (opts: {
    account_id?: string;
    project_id: string;
    force?: boolean;
    runtime_exit_reason?: ProjectState["runtime_exit_reason"];
    resume_agent_turns?: boolean;
  }) => Promise<void>;
  status?: (opts: { account_id?: string; project_id: string }) => Promise<{
    runtime: ProjectRuntimeConfiguration;
    state?: string;
    http_port?: number;
    ssh_port?: number;
    project_bundle_version?: string;
    tools_version?: string;
    phase_timings_ms?: Record<string, number>;
  }>;
  restart: (opts: {
    account_id?: string;
    project_id: string;
    // Stable across retries of one logical restart action. A later explicit
    // restart must use a new id so it cannot join an older policy boundary.
    restart_request_id: string;
    wait?: boolean;
  }) => Promise<{
    op_id: string;
    scope_type: "project";
    scope_id: string;
    service: string;
    stream_name: string;
  }>;
  // Stop several projects (at most MAX_BULK_PROJECT_CONTROL), each with its
  // own ordinary stop, a few at a time. Resolves when all have finished, so
  // allow about BULK_PROJECT_STOP_MS_PER_PROJECT per project (see
  // bulkProjectControlTimeout).
  stopProjects: (opts: {
    account_id?: string;
    project_ids: string[];
    timeout?: number;
  }) => Promise<BulkProjectControlResult[]>;
  // Restart several projects. Each restart is queued as its own operation
  // (as restart with wait: false), so this returns once all are queued.
  // request_id is stable across retries of this one bulk action.
  restartProjects: (opts: {
    account_id?: string;
    project_ids: string[];
    request_id: string;
    timeout?: number;
  }) => Promise<BulkProjectControlResult[]>;
  archiveProject: (opts: {
    account_id?: string;
    project_id: string;
    timeout?: number;
    // The user confirmed that files over the backup file size limit, which
    // the archive cannot include, may be lost.
    allow_oversized_skip?: boolean;
    // Archive only if the project is still placed on this host and the host
    // is deprovisioned, checked on the owning bay (the caller skipped its
    // host-side checks because it saw that host deprovisioned).
    require_deprovisioned_host_id?: string;
  }) => Promise<void>;
  // Admin only: reopen a project stuck in state "archiving" under an
  // automatic archive job that cannot finish. Refused unless the project's
  // host confirms its volume is not frozen; the reason is recorded.
  reopenStuckProjectArchive: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    reason: string;
  }) => Promise<{
    job_id: string;
    freeze_status: "already-writable" | "released";
  }>;
  getProjectState: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectState>;
  getProjectAddress: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectAddress>;
  ensureProjectScratchVolume: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<void>;
  getProjectActiveOperation: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<ProjectActiveOperationSummary | null>;
  updateAuthorizedKeysOnHost: (opts: {
    project_id: string;
    account_id?: string;
  }) => Promise<void>;
  hardDeleteProject: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    backup_retention_days?: number;
    purge_backups_now?: boolean;
  }) => Promise<{
    op_id: string;
    scope_type: "account";
    scope_id: string;
    service: string;
    stream_name: string;
  }>;
  setProjectDeletionProtection: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    enabled: boolean;
  }) => Promise<{ project_id: string; deletion_protection: boolean }>;
  // Explicit transfer keeps the former owner as a collaborator.
  transferProjectOwnership: (
    opts: ProjectOwnershipTransferRequest & {
      browser_id?: string;
    },
  ) => Promise<ProjectOwnershipTransferResult>;

  leaveOrDeleteProjects: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_ids: string[];
  }) => Promise<LeaveOrDeleteProjectResult[]>;
  setProjectHidden: (opts: {
    account_id?: string;
    project_id: string;
    hide: boolean;
  }) => Promise<void>;
  setProjectsHidden: (opts: {
    account_id?: string;
    project_ids: string[];
    hide: boolean;
  }) => Promise<ProjectHiddenResult[]>;
  setProjectSshKey: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    fingerprint: string;
    title: string;
    value: string;
    creation_date?: number;
    last_use_date?: number;
  }) => Promise<void>;
  deleteProjectSshKey: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    fingerprint: string;
  }) => Promise<void>;

  // get a list if all public ssh authorized keys that apply to
  // the given project.
  // this is ALL global public keys for all collabs on the project,
  // along with all project specific keys. This is called by the project
  // on startup to configure itself.
  getSshKeys: (opts?: { project_id?: string }) => Promise<string[]>;

  moveProject: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    project_id: string;
    dest_host_id?: string;
    allow_offline?: boolean;
    backup_region_cutover?: boolean;
    // The user confirmed that files over the backup file size limit may be
    // left out. Without it, a move that would leave files out is refused.
    allow_oversized_skip?: boolean;
  }) => Promise<{
    op_id: string;
    scope_type: "project";
    scope_id: string;
    service: string;
    stream_name: string;
  }>;
  assignProjectHost: (opts: {
    account_id?: string;
    project_id: string;
    dest_host_id: string;
  }) => Promise<void>;

  rehomeProject: (opts: {
    account_id?: string;
    session_hash?: string | null;
    project_id: string;
    dest_bay_id: string;
    reason?: string | null;
    campaign_id?: string | null;
  }) => Promise<ProjectRehomeResponse>;

  getProjectRehomeOperation: (opts: {
    account_id?: string;
    op_id: string;
  }) => Promise<ProjectRehomeOperationSummary | null>;

  reconcileProjectRehome: (opts: {
    account_id?: string;
    session_hash?: string | null;
    op_id: string;
  }) => Promise<ProjectRehomeResponse>;

  drainProjectRehome: (opts: {
    account_id?: string;
    session_hash?: string | null;
    source_bay_id?: string;
    dest_bay_id: string;
    limit?: number;
    dry_run?: boolean;
    campaign_id?: string | null;
    reason?: string | null;
  }) => Promise<{
    source_bay_id: string;
    dest_bay_id: string;
    dry_run: boolean;
    limit: number;
    campaign_id: string | null;
    candidate_count: number;
    candidates: string[];
    side_table_preflight: {
      portable_tables: string[];
      ignored_tables: string[];
      non_portable_tables: Array<{
        table: string;
        status: string;
        reason: string;
      }>;
      summary: string;
    };
    rehomed: ProjectRehomeResponse[];
    errors: Array<{ project_id: string; error: string }>;
  }>;

  codexDeviceAuthStart: (opts: {
    account_id?: string;
    project_id: string;
    credential_id?: string;
    create?: boolean;
  }) => Promise<{
    id: string;
    accountId: string;
    state: "pending" | "syncing" | "completed" | "failed" | "canceled";
    verificationUrl?: string;
    userCode?: string;
    output: string;
    startedAt: number;
    updatedAt: number;
    exitCode?: number | null;
    signal?: string | null;
    error?: string;
    syncedToRegistry?: boolean;
    syncError?: string;
    credentialId?: string;
    create?: boolean;
  }>;

  codexDeviceAuthStartV2: (opts: {
    account_id?: string;
    project_id: string;
    credential_id?: string;
    create?: boolean;
  }) => Promise<{
    id: string;
    accountId: string;
    state: "pending" | "syncing" | "completed" | "failed" | "canceled";
    verificationUrl?: string;
    userCode?: string;
    output: string;
    startedAt: number;
    updatedAt: number;
    exitCode?: number | null;
    signal?: string | null;
    error?: string;
    syncedToRegistry?: boolean;
    syncError?: string;
    credentialId?: string;
    create?: boolean;
  }>;

  getCodexCredentialSelectionCapability: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<{
    version: number;
    credentialLifecycle?: boolean;
  }>;

  codexDeviceAuthStatus: (opts: {
    account_id?: string;
    project_id: string;
    id: string;
  }) => Promise<{
    id: string;
    accountId: string;
    state: "pending" | "syncing" | "completed" | "failed" | "canceled";
    verificationUrl?: string;
    userCode?: string;
    output: string;
    startedAt: number;
    updatedAt: number;
    exitCode?: number | null;
    signal?: string | null;
    error?: string;
    syncedToRegistry?: boolean;
    syncError?: string;
    credentialId?: string;
    create?: boolean;
  }>;

  codexDeviceAuthCancel: (opts: {
    account_id?: string;
    project_id: string;
    id: string;
  }) => Promise<{ id: string; canceled: boolean }>;

  claudeSubscriptionLoginStart: (opts: {
    account_id?: string;
    project_id: string;
    credential_id?: string;
  }) => Promise<{
    id: string;
    state: "pending" | "verifying" | "completed" | "failed" | "canceled";
    verificationUrl?: string;
    credentialId?: string;
    error?: string;
  }>;
  claudeSubscriptionLoginStatus: (opts: {
    account_id?: string;
    project_id: string;
    id: string;
  }) => Promise<{
    id: string;
    state: "pending" | "verifying" | "completed" | "failed" | "canceled";
    verificationUrl?: string;
    credentialId?: string;
    error?: string;
  }>;
  claudeSubscriptionLoginSubmitCode: (opts: {
    account_id?: string;
    project_id: string;
    id: string;
    code: string;
  }) => Promise<{ accepted: true }>;
  claudeSubscriptionLoginCancel: (opts: {
    account_id?: string;
    project_id: string;
    id: string;
  }) => Promise<{ canceled: true }>;

  codexUploadAuthFile: (opts: {
    account_id?: string;
    project_id: string;
    filename?: string;
    content: string;
  }) => Promise<{ ok: true; synced: true; bytes: number }>;

  codexUploadAuthFileV2: (opts: {
    account_id?: string;
    project_id: string;
    filename?: string;
    content: string;
    credential_id?: string;
    create?: boolean;
  }) => Promise<{
    ok: true;
    synced: true;
    bytes: number;
    credentialId: string;
  }>;

  getCodexUsageStatus: (opts: {
    account_id?: string;
    project_id: string;
    include_models?: boolean;
    refresh_models?: boolean;
    timeout?: number;
    credential_id?: string;
  }) => Promise<CodexUsageStatusInfo>;

  chatStoreStats: (opts: {
    account_id?: string;
    project_id: string;
    chat_path: string;
    db_path?: string;
  }) => Promise<ChatStoreStats>;

  chatStoreRotate: (opts: {
    account_id?: string;
    project_id: string;
    chat_path: string;
    db_path?: string;
    keep_recent_messages?: number;
    max_head_bytes?: number;
    max_head_messages?: number;
    require_idle?: boolean;
    force?: boolean;
    dry_run?: boolean;
  }) => Promise<ChatStoreRotateResult>;

  chatStoreListSegments: (opts: {
    account_id?: string;
    project_id: string;
    chat_path: string;
    db_path?: string;
    limit?: number;
    offset?: number;
  }) => Promise<{ chat_id: string; segments: ChatStoreSegment[] }>;

  chatStoreReadArchived: (opts: {
    account_id?: string;
    project_id: string;
    chat_path: string;
    db_path?: string;
    before_date_ms?: number;
    thread_id?: string;
    limit?: number;
    offset?: number;
  }) => Promise<{
    chat_id: string;
    rows: ChatStoreArchivedRow[];
    offset: number;
    next_offset?: number;
  }>;

  chatStoreReadArchivedHit: (opts: {
    account_id?: string;
    project_id: string;
    chat_path: string;
    db_path?: string;
    row_id?: number;
    message_id?: string;
    thread_id?: string;
  }) => Promise<{ chat_id: string; row?: ChatStoreArchivedRow }>;

  chatStoreSearch: (opts: {
    artifacts?: boolean;
    include_head?: boolean;
    account_id?: string;
    project_id: string;
    chat_path: string;
    query: string;
    db_path?: string;
    thread_id?: string;
    exclude_thread_ids?: string[];
    limit?: number;
    offset?: number;
  }) => Promise<{
    includes_head?: boolean;
    includes_artifacts?: boolean;
    chat_id: string;
    hits: ChatStoreSearchHit[];
    offset: number;
    total_hits: number;
    next_offset?: number;
  }>;

  chatStoreDelete: (opts: {
    account_id?: string;
    project_id: string;
    chat_path: string;
    db_path?: string;
    scope: ChatStoreScope;
    before_date_ms?: number;
    thread_id?: string;
    message_ids?: string[];
  }) => Promise<ChatStoreDeleteResult>;

  chatStoreVacuum: (opts: {
    account_id?: string;
    project_id: string;
    chat_path: string;
    db_path?: string;
  }) => Promise<{
    chat_id: string;
    db_path: string;
    before_bytes: number;
    after_bytes: number;
  }>;
}
