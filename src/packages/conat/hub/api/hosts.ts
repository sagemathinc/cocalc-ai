import {
  authFirstRequireAccount,
  authFirstRequireAccountWithBoundSession,
  authFirstRequireHost,
  authFirstRequireHostWithAccountTarget,
} from "./util";
import type { MembershipEffectiveLimits } from "@cocalc/conat/hub/api/purchases";
import type {
  ProjectApiRelayTarget,
  ApiRelayUsageRequest,
  ApiRelayAllowance,
} from "@cocalc/conat/project-host/api-relay";
import type {
  HostManagedComponentRolloutResponse,
  HostManagedComponentStatus,
  HostRuntimeLogSource,
  HostRuntimeArtifactRetentionPolicy,
  ManagedComponentKind,
  ManagedComponentRuntimeState,
  ManagedComponentUpgradePolicy,
  ManagedComponentVersionState,
  HostProjectMaintenanceSchedule,
  HostProjectMaintenanceAssignment,
  ProjectMaintenanceReport,
} from "@cocalc/conat/project-host/api";
import {
  type ProjectCopyRow,
  type ProjectCopyState,
  type ProjectEnv,
} from "@cocalc/conat/hub/api/projects";
import type { ProjectSecretsRuntimeCache } from "@cocalc/util/project-secrets";
import type {
  RootfsReleaseArtifactAccess,
  RootfsReleaseGcStatus,
  RootfsUploadedArtifactResult,
} from "@cocalc/util/rootfs-images";
import type {
  SiteFundedCodexAdmission,
  SiteFundedCodexPoolStatus,
  SiteFundedCodexReservation,
  SiteFundedCodexUsageEvent,
  SiteFundedCodexExtension,
} from "@cocalc/util/ai/site-funded-codex";

export type HostStatus =
  | "deprovisioned"
  | "deprovisioning"
  | "draining"
  | "off"
  | "error"
  | "starting"
  | "restarting"
  | "running"
  | "stopping";

export type HostAccessRole = "user" | "manager";
export type HostEffectiveAccessRole =
  | "owner"
  | "manager"
  | "user"
  | "pool"
  | "shared"
  | "admin";

export type AcpAdmissionDenialLimit =
  | "queued_per_account"
  | "queued_per_thread"
  // Retired limits; only hosts that are not yet upgraded still report them.
  | "created_5h_per_account"
  | "created_7d_per_account"
  | "running_per_account"
  | "running_per_project";

export type AcpAdmissionDenialSource =
  | "chat"
  | "claim"
  | "recovery"
  | "resend"
  | "unknown";

export interface AcpAdmissionDenialRecord {
  host_id?: string;
  account_id?: string;
  project_id: string;
  path?: string;
  thread_id?: string;
  limit: AcpAdmissionDenialLimit;
  current: number;
  maximum: number;
  source?: AcpAdmissionDenialSource;
  time?: number;
}

export interface ServiceAdmissionDenialRecord {
  host_id?: string;
  account_id?: string;
  project_id?: string;
  surface: string;
  limit: string;
  current: number;
  maximum: number;
  source?: string;
  reason?: string;
  subject?: string;
  path?: string;
  key?: string;
  time?: number;
}

export interface HostAccessEntry {
  host_id: string;
  account_id: string;
  role: HostAccessRole;
  created_by?: string | null;
  created_at?: string | Date | null;
  updated_by?: string | null;
  updated_at?: string | Date | null;
  revoked_at?: string | Date | null;
  revoked_by?: string | null;
}

export type HostPricingModel = "on_demand" | "spot";
export type HostInterruptionRestorePolicy = "none" | "immediate";
export type HostFundingMode =
  | "account-prepaid"
  | "account-postpaid"
  | "site-funded";
export type HostBillingEnforcementState =
  | "ok"
  | "at_risk"
  | "draining"
  | "stopped_billing_blocked"
  | "deprovision_pending"
  | "deprovisioned_recoverable";
export type HostBillingRecoveryAction =
  | "add_funds"
  | "fix_payment"
  | "support_limit_increase";
export type HostSpotRecoveryPhase =
  | "idle"
  | "retrying_spot"
  | "running_standard_fallback"
  | "probing_spot"
  | "returning_to_spot";

export interface HostSpotRecoveryPolicy {
  spot_restore_retry_window_minutes?: number;
  spot_restore_backoff_seconds?: number;
  standard_fallback_enabled?: boolean;
  standard_fallback_min_minutes?: number;
  rapid_preemption_window_minutes?: number;
  rapid_preemption_standard_hold_minutes?: number;
  spot_probe_interval_minutes?: number;
  spot_return_requires_probe?: boolean;
  max_restore_attempts_before_fallback?: number;
  max_standard_runtime_minutes?: number;
  alternate_spot_machine_types?: string[];
}

export interface HostSpotRecoveryState {
  phase: HostSpotRecoveryPhase;
  outage_started_at?: string;
  last_recovered_at?: string;
  attempt?: number;
  next_retry_at?: string;
  fallback_started_at?: string;
  last_preempted_at?: string;
  standard_hold_until?: string;
  last_probe_at?: string;
  last_probe_result?: "success" | "failure";
  last_probe_error?: string;
  verification_started_at?: string;
  verification_deadline_at?: string;
  active_machine_type?: string;
  machine_type_attempt_started_at?: string;
  spot_machine_types_tried?: string[];
  // Recovery options ("spot:n2d-standard-32", "on_demand:t2d-standard-16")
  // that already failed during this outage, and full passes over all of them.
  fallback_rungs_tried?: string[];
  fallback_ladder_cycle?: number;
  // Consecutive transient failures while retrying a fallback option.
  transient_retries?: number;
  // The option ("pricing:machine_type") that transient_retries counts for.
  transient_rung?: string;
}

export interface HostBillingEnforcement {
  state: HostBillingEnforcementState;
  reason_code?: string;
  reason?: string;
  first_detected_at?: string;
  at_risk_at?: string;
  drain_requested_at?: string;
  drain_completed_at?: string;
  final_backup_status?: "unknown" | "running" | "succeeded" | "failed";
  final_backup_completed_at?: string;
  stopped_at?: string;
  grace_until?: string;
  deprovision_after?: string;
  deprovision_requested_at?: string;
  deprovisioned_at?: string;
  recovery_actions?: HostBillingRecoveryAction[];
  hourly_cost_usd?: string | number;
  limiting_runway_hours?: number;
  limiting_window?: string;
}

export const HOST_LRO_KINDS = [
  "host-start",
  "host-stop",
  "host-restart",
  "host-drain",
  "host-backup-all",
  "host-stop-projects",
  "host-restart-projects",
  "host-reconcile-software",
  "host-reconcile-runtime-deployments",
  "host-rollback-runtime-deployments",
  "host-upgrade-software",
  "host-runtime-fleet-rollout",
  "host-rollout-managed-components",
  "host-public-route",
  "host-relocate",
  "host-deprovision",
  "host-delete",
  "host-force-deprovision",
  "host-remove-connector",
] as const;

export type HostLroKind = (typeof HOST_LRO_KINDS)[number];

export type HostLroResponse = {
  op_id: string;
  scope_type: "host";
  scope_id: string;
  service: string;
  stream_name: string;
  kind: HostLroKind;
};

export interface HostRuntimeFleetRolloutRequest {
  host_ids: string[];
  artifact: "project-host";
  version: string;
  components?: ManagedComponentKind[];
  base_url?: string;
  canary_host_id?: string;
  max_concurrent?: number;
  canary_stabilize_seconds?: number;
  stabilize_seconds?: number;
  promote_global?: boolean;
  reason?: string;
  // "enforce" (default) stops the campaign when browser latency gets worse;
  // "advisory" records the regression and continues. Other gates always block.
  latency_gate?: HostRuntimeFleetLatencyGate;
}

export type HostRuntimeFleetLatencyGate = "enforce" | "advisory";

export interface HostRuntimeFleetRolloutResponse {
  op_id: string;
  scope_type: "hub";
  scope_id: string;
  service: string;
  stream_name: string;
  kind: "host-runtime-fleet-rollout";
  host_ids: string[];
}

export type HostDrainOptions = {
  id: string;
  dest_host_id?: string;
  force?: boolean;
  allow_offline?: boolean;
  parallel?: number;
};

export type HostDrainResult = {
  host_id: string;
  mode: "move" | "force";
  total: number;
  moved: number;
  unassigned: number;
  failed: number;
  dest_host_id?: string;
  parallel?: number;
};

export type HostBackupAllProjectStatus = "succeeded" | "failed" | "skipped";

export type HostBackupAllResultRow = {
  project_id: string;
  status: HostBackupAllProjectStatus;
  state?: string;
  reason?: string;
  backup_op_id?: string;
  error?: string;
};

export type HostBackupAllResult = {
  host_id: string;
  total: number;
  backup_total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  projects: HostBackupAllResultRow[];
};

export type HostRehomeOperationStage =
  | "requested"
  | "destination_prepared"
  | "destination_accepted"
  | "source_flipped"
  | "host_reconnected"
  | "complete";

export type HostRehomeOperationStatus = "running" | "succeeded" | "failed";

export interface HostRehomeOperationSummary {
  op_id: string;
  host_id: string;
  source_bay_id: string;
  dest_bay_id: string;
  requested_by?: string | null;
  reason?: string | null;
  campaign_id?: string | null;
  status: HostRehomeOperationStatus;
  stage: HostRehomeOperationStage;
  attempt: number;
  last_error?: string | null;
  created_at?: string;
  updated_at?: string;
  finished_at?: string | null;
  duration_ms?: number;
}

export interface HostRehomeResponse {
  op_id?: string;
  host_id: string;
  previous_bay_id: string;
  owning_bay_id: string;
  operation_stage?: HostRehomeOperationStage;
  operation_status?: HostRehomeOperationStatus;
  status: "rehomed" | "already-home";
}

export interface HostOwnerSshTrustResult {
  host_id: string;
  bay_id: string;
  public_key: string;
  host_control_attempted: boolean;
  host_control_succeeded: boolean;
  cloud_provider_attempted: boolean;
  cloud_provider_succeeded: boolean;
}

export interface HostCloudRefreshResult {
  host_id: string;
  provider: string;
  scope: "provider";
  refreshed_at: string;
  ran: boolean;
  passes?: number;
  skipped?: "locked" | "not_due";
  next_at?: string;
  status?: HostStatus | string | null;
  deleted?: boolean;
  runtime_provider_status?: string | null;
  runtime_missing_count?: number | null;
  runtime_observed_at?: string | null;
  public_ip?: string | null;
}

export interface HostCloudOrphanInstance {
  provider: string;
  category: "untracked" | "deleted-host" | "deprovisioned-host";
  instance_id: string;
  name?: string;
  status?: string;
  zone?: string;
  public_ip?: string;
  matched_host_id?: string;
  matched_host_name?: string;
  matched_host_status?: string;
  matched_host_deleted?: string | Date | null;
}

export interface HostCloudOrphansResult {
  provider: string;
  refreshed_at: string;
  count: number;
  instances: HostCloudOrphanInstance[];
  // Regions that gave no answer: they may have such instances, too.
  regions_without_answer?: string[];
}

export interface ProjectBackupIndexStoreConfig {
  kind: "r2-object-store";
  endpoint: string;
  bucket: string;
  access_key_id: string;
  secret_access_key: string;
  key_prefix: string;
  compression: "gzip";
}

export interface ProjectBackupConfig {
  toml: string;
  ttl_seconds: number;
  index_store?: ProjectBackupIndexStoreConfig | null;
}

export interface ProjectBackupIndexRecord {
  backup_id: string;
  backup_time: string;
  status: "complete" | "failed";
  storage_backend: "r2-object-store";
  bucket_id?: string | null;
  object_key?: string | null;
  compression?: string | null;
  sqlite_bytes?: number | null;
  object_bytes?: number | null;
  sha256?: string | null;
  error?: string | null;
  host_id?: string | null;
  created?: string | null;
  updated?: string | null;
}

export interface HostMachine {
  cloud?: string; // e.g., gcp, lambda, nebius, self-host, local
  machine_type?: string; // e.g., n2-standard-4, custom specs
  gpu_type?: string;
  gpu_count?: number;
  storage_mode?: "ephemeral" | "persistent";
  disk_gb?: number;
  disk_type?: "ssd" | "balanced" | "standard" | "ssd_io_m3";
  shared_disk_gb?: number;
  shared_disk_type?: "ssd" | "balanced" | "standard" | "ssd_io_m3";
  zone?: string;
  source_image?: string;
  bootstrap_url?: string;
  startup_script?: string;
  metadata?: Record<string, any>;
}

export interface HostAutoGrowConfig {
  enabled?: boolean;
  max_disk_gb?: number;
  growth_step_gb?: number;
  min_grow_interval_minutes?: number;
  last_grow_at?: string;
  last_grow_from_disk_gb?: number;
  last_grow_to_disk_gb?: number;
}

export interface HostCatalogRegion {
  name: string;
  status?: string | null;
  zones: string[];
}

export interface HostCatalogZone {
  name: string;
  status?: string | null;
  region?: string | null;
  location?: string | null;
  lowC02?: boolean | null;
}

export interface HostCatalogMachineType {
  name?: string | null;
  guestCpus?: number | null;
  memoryMb?: number | null;
  isSharedCpu?: boolean | null;
  deprecated?: any;
}

export interface HostCatalogGpuType {
  name?: string | null;
  maximumCardsPerInstance?: number | null;
  description?: string | null;
  deprecated?: any;
}

export interface HostCatalogEntry {
  kind: string;
  scope: string;
  payload: any;
}

export interface HostProviderCapabilities {
  supportsStop: boolean;
  supportsRestart?: boolean;
  supportsHardRestart?: boolean;
  supportsDiskType: boolean;
  supportsDiskResize: boolean;
  diskResizeRequiresStop?: boolean;
  supportsCustomImage: boolean;
  supportsGpu: boolean;
  supportsZones: boolean;
  persistentStorage: {
    supported: boolean;
    growable: boolean;
  };
  sharedScratchDisk?: {
    supported: boolean;
    growable: boolean;
    autoGrowable?: boolean;
    disk_types: Array<{
      value: "ssd" | "balanced" | "standard" | "ssd_io_m3";
      label: string;
      durability: "single-copy" | "replicated" | "highly-replicated";
      default?: boolean;
      help_url?: string;
    }>;
  };
  hasRegions?: boolean;
  hasZones?: boolean;
  hasImages?: boolean;
  hasGpus?: boolean;
  supportsPersistentStorage?: boolean;
  supportsEphemeral?: boolean;
  supportsLocalDisk?: boolean;
  supportsGpuImages?: boolean;
  requiresRegion?: boolean;
  requiresZone?: boolean;
}

export interface HostBackupStatus {
  total: number;
  provisioned: number;
  running: number;
  provisioned_up_to_date: number;
  provisioned_needs_backup: number;
  backup_exposure_grace_minutes?: number;
}

export interface HostBootstrapStatus {
  status?: string;
  updated_at?: string;
  message?: string;
}

export type HostBootstrapLifecycleSummaryStatus =
  | "in_sync"
  | "drifted"
  | "reconciling"
  | "error"
  | "unknown";

export type HostBootstrapLifecycleItemStatus =
  | "match"
  | "drift"
  | "missing"
  | "disabled"
  | "unknown";

export interface HostBootstrapLifecycleItem {
  key: string;
  label: string;
  desired?: string | boolean | number | null;
  installed?: string | boolean | number | null;
  status: HostBootstrapLifecycleItemStatus;
  message?: string;
}

export interface HostBootstrapLifecycle {
  bootstrap_dir?: string;
  desired_recorded_at?: string;
  installed_recorded_at?: string;
  current_operation?: string;
  last_provision_result?: string;
  last_provision_started_at?: string;
  last_provision_finished_at?: string;
  last_reconcile_result?: string;
  last_reconcile_started_at?: string;
  last_reconcile_finished_at?: string;
  last_error?: string;
  summary_status: HostBootstrapLifecycleSummaryStatus;
  summary_message?: string;
  drift_count: number;
  items: HostBootstrapLifecycleItem[];
}

export interface HostProjectRow {
  project_id: string;
  title: string;
  state: string;
  provisioned: boolean | null;
  last_edited: string | null;
  last_changed: string | null;
  last_backup: string | null;
  needs_backup: boolean;
  collab_count: number;
}

export type HostProjectStateFilter =
  | "all"
  | "running"
  | "stopped"
  | "unprovisioned";

export interface HostProjectsResponse {
  rows: HostProjectRow[];
  summary: HostBackupStatus;
  next_cursor?: string;
  host_last_seen?: string;
}

export interface HostProjectsActionRequest {
  id: string;
  state_filter?: HostProjectStateFilter;
  project_state?: string;
  risk_only?: boolean;
  free_only?: boolean;
  parallel?: number;
}

export interface HostProjectsActionResultRow {
  project_id: string;
  status: "succeeded" | "failed" | "skipped";
  state?: string;
  error?: string;
}

export interface HostProjectsActionResult {
  host_id: string;
  action: "stop" | "restart";
  state_filter: HostProjectStateFilter;
  project_state?: string;
  risk_only?: boolean;
  free_only?: boolean;
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  projects: HostProjectsActionResultRow[];
}

export interface HostRootfsImage {
  image: string;
  cache_path: string;
  inspect_path?: string;
  digest?: string;
  size_bytes?: number;
  cached_at?: string;
  project_count: number;
  running_project_count: number;
  project_ids: string[];
  running_project_ids: string[];
  managed?: boolean;
  release_id?: string;
  release_gc_status?: RootfsReleaseGcStatus;
  centrally_deleted?: boolean;
  host_gc_eligible?: boolean;
}

export type HostExamNetworkMode = "disabled";
export type HostExamCleanupMode = "scheduled" | "manual";

export type HostExamRunStatus =
  | "preparing"
  | "ready"
  | "open"
  | "closing"
  | "cleaning"
  | "stopped"
  | "error";

export interface HostExamConfig {
  host_id: string;
  enabled: boolean;
  title: string;
  hostname: string;
  dns_record_id?: string | null;
  dns_target?: string | null;
  generation: number;
  max_projects: number;
  project_cpu: number;
  project_memory_mb: number;
  project_disk_mb: number;
  project_ttl_minutes: number;
  cleanup_grace_minutes: number;
  terminal_enabled: boolean;
  network_mode: HostExamNetworkMode;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

export interface HostExamRun {
  run_id: string;
  host_id: string;
  config_generation: number;
  status: HostExamRunStatus;
  rootfs_image: string;
  rootfs_digest: string;
  run_quota: {
    cpu_limit: number;
    memory_limit: number;
    disk_quota: number;
    pids_limit: number;
  };
  max_projects: number;
  terminal_enabled: boolean;
  network_mode: HostExamNetworkMode;
  cleanup_mode: HostExamCleanupMode;
  scheduled_stop_at: string;
  stop_host_at_deadline: boolean;
  owner_account_id: string;
  opened_at?: string | null;
  admission_closed_at?: string | null;
  cleanup_started_at?: string | null;
  cleaned_at?: string | null;
  stopped_at?: string | null;
  last_error?: string | null;
  created_at: string;
  updated_at: string;
  created_by: string;
}

export interface HostExamReadinessCheck {
  name:
    | "host_running"
    | "on_demand"
    | "public_route"
    | "rootfs"
    | "local_snapshot"
    | "network_policy"
    | "project_smoke"
    | "watchdog";
  ok: boolean;
  detail?: string;
}

export interface HostExamRuntimeStatus {
  run_id?: string;
  status?: HostExamRunStatus;
  config_generation?: number;
  admission_open: boolean;
  active_projects: number;
  max_projects?: number;
  cleanup_mode?: HostExamCleanupMode;
  scheduled_stop_at?: string;
  stop_host_at_deadline?: boolean;
  cleanup_deadline_at?: string;
  hostname?: string;
  title?: string;
  terminal_enabled?: boolean;
  network_mode?: HostExamNetworkMode;
  last_error?: string;
  updated_at?: string;
  readiness?: HostExamReadinessCheck[];
}

export interface HostExamState {
  eligible: boolean;
  eligibility_reason?: string;
  host_status?: string;
  config?: HostExamConfig;
  run?: HostExamRun;
  runtime?: HostExamRuntimeStatus;
  token?: string;
}

export interface HostExamConfigInput {
  enabled: boolean;
  title?: string;
  max_projects: number;
  project_cpu: number;
  project_memory_mb: number;
  project_disk_mb: number;
  project_ttl_minutes: number;
  cleanup_grace_minutes: number;
  terminal_enabled?: boolean;
  network_mode?: HostExamNetworkMode;
  admission_token?: string;
}

export interface HostRootfsGcItem {
  image: string;
  status: "removed" | "skipped" | "failed";
  reason?: string;
}

export interface HostRootfsGcResult {
  scanned: number;
  removed: number;
  skipped: number;
  failed: number;
  items: HostRootfsGcItem[];
}

export interface HostManagedRootfsReleaseLifecycle {
  image: string;
  release_id?: string;
  gc_status?: RootfsReleaseGcStatus;
}

export interface HostKernelSysctlMismatch {
  key: string;
  target: number;
  actual: number | null;
}

export interface HostKernelSysctlTextMismatch {
  key: string;
  target: string;
  actual: string | null;
}

export interface HostKernelHardeningCheck {
  key: string;
  // ">= 2", "= 0", ...
  expected: string;
  actual: number | null;
  ok: boolean;
  // Written by the host (sysctl.d); otherwise only checked.
  managed: boolean;
}

export interface HostKernelHardeningSnapshot {
  ok: boolean;
  config_path: string;
  checks: HostKernelHardeningCheck[];
}

export interface HostKernelSysctlSnapshot {
  collected_at?: string;
  config_path?: string;
  targets: Record<string, number>;
  values: Record<string, number | null>;
  text_targets?: Record<string, string>;
  text_values?: Record<string, string | null>;
  ok: boolean;
  mismatches: HostKernelSysctlMismatch[];
  text_mismatches?: HostKernelSysctlTextMismatch[];
  // Kernel attack-surface settings; not part of `ok`, which covers the
  // capacity limits above.
  hardening?: HostKernelHardeningSnapshot;
  apply_attempted?: boolean;
  apply_succeeded?: boolean;
  error?: string;
}

export interface HostResourcePressureProjectSummary {
  project_id: string;
  sampled_at_ms: number;
  age_ms: number;
  pids: number;
  threads: number;
  file_descriptors: number;
  sockets: number;
  inotify_instances: number;
  inotify_watches: number;
  truncated?: boolean;
  error?: string;
}

export interface HostResourcePressureMetrics {
  collected_at?: string;
  running_project_count: number;
  sampled_project_count: number;
  fresh_project_count: number;
  stale_project_count: number;
  missing_project_count: number;
  truncated_project_count: number;
  error_project_count: number;
  total_pids: number;
  total_threads: number;
  total_file_descriptors: number;
  total_sockets: number;
  total_inotify_instances: number;
  total_inotify_watches: number;
  last_scan_duration_ms?: number;
  last_scan_project_count?: number;
  last_scan_truncated?: boolean;
  last_scan_error_count?: number;
  largest_file_descriptors?: HostResourcePressureProjectSummary;
  largest_sockets?: HostResourcePressureProjectSummary;
  largest_inotify_instances?: HostResourcePressureProjectSummary;
  largest_inotify_watches?: HostResourcePressureProjectSummary;
}

export type HostIoCapabilityState =
  | "available"
  | "enabled"
  | "validated"
  | "unsupported";

export interface HostIoDeviceMetrics {
  device: string;
  major_minor: string;
  scheduler?: string;
  size_bytes?: number;
  provider?: string;
  disk_type?: string;
  mountpoints?: string[];
  filesystems?: string[];
  limits?: {
    rbps: number;
    wbps: number;
    riops: number;
    wiops: number;
  };
  read_bytes_per_second?: number;
  write_bytes_per_second?: number;
  read_iops?: number;
  write_iops?: number;
  io_time_percent?: number;
}

export interface HostIoProjectMetrics {
  project_id: string;
  sampled_at: string;
  read_bytes_per_second?: number;
  write_bytes_per_second?: number;
  read_iops?: number;
  write_iops?: number;
}

export interface HostIoContainmentMetrics {
  collected_at: string;
  policy_mode: "disabled" | "observe" | "enforce" | "invalid";
  policy_version?: number;
  policy_profile?: string;
  capacity_source?: string;
  capacity_mode?: "static" | "gcp-pd-balanced";
  derived_capacity?: {
    total_bytes: number;
    device_count: number;
    physical_read_bps: number;
    physical_write_bps: number;
    physical_iops: number;
  };
  mountpoint: string;
  mountpoints?: string[];
  filesystem?: string;
  capability: HostIoCapabilityState;
  capability_reason?: string;
  pool_cgroup: string;
  pool_io_max?: string;
  pool_io_weight?: string;
  pressure_some_percent?: number;
  pressure_full_percent?: number;
  pressure_some_total?: number;
  pressure_full_total?: number;
  devices: HostIoDeviceMetrics[];
  top_projects: HostIoProjectMetrics[];
  sampled_project_count: number;
  total_project_count: number;
  stale_project_count: number;
  truncated: boolean;
  sampling_error?: string;
  legacy_process_count?: number;
  maintenance_cgroup?: string;
  maintenance_io_max?: string;
  maintenance_io_weight?: string;
  maintenance_pressure_some_percent?: number;
  maintenance_pressure_full_percent?: number;
  maintenance_pressure_some_total?: number;
  maintenance_pressure_full_total?: number;
  maintenance_process_count?: number;
  maintenance_cpu_max?: string;
  maintenance_memory_high?: string;
  maintenance_memory_max?: string;
  maintenance_pids_max?: string;
  last_reconcile_error?: string;
}

export type HostStorageAdmissionMode = "disabled" | "observe" | "enforce";

export type HostStoragePressureState =
  | "normal"
  | "contended"
  | "emergency"
  | "recovery";

export interface HostStorageAdmissionDecision {
  decided_at: string;
  operation_kind: string;
  priority: "lifecycle" | "interactive" | "scheduled" | "scavenger";
  project_id?: string;
  admitted: boolean;
  would_defer: boolean;
  reason?: string;
  pressure_state: HostStoragePressureState;
}

export interface HostStorageAdmissionMetrics {
  schema_version: 1;
  collected_at: string;
  mode: HostStorageAdmissionMode;
  pressure_state: HostStoragePressureState;
  state_since: string;
  host_io_full_avg10?: number;
  project_pool_io_full_avg10?: number;
  bees_io_full_avg10?: number;
  maintenance_io_full_avg10?: number;
  /** Whether that stall is under a finite io.max cap, so it is discounted. */
  maintenance_io_capped?: boolean;
  /** Whether the disks maintenance used were mostly idle; both are needed. */
  maintenance_disks_idle?: boolean;
  /** The same two facts for the project pool (per-project and pool io.max). */
  project_pool_io_capped?: boolean;
  project_pool_disks_idle?: boolean;
  /** Whether the pool's normal budget (read from the policy) was current. */
  project_pool_budget_source?: "policy" | "missing";
  /** How long that budget has been missing on an enforcing host (alert at >= 10 min). */
  project_pool_budget_missing_ms?: number;
  uncontained_io_full_avg10?: number;
  effective_io_full_avg10?: number;
  lifecycle_active: number;
  starting_projects: number;
  stopping_projects: number;
  active_by_priority: {
    lifecycle: number;
    interactive: number;
    scheduled: number;
    scavenger: number;
  };
  btrfs_mutation_locks: number;
  btrfs_mutation_waiters: number;
  admitted_total: number;
  deferred_total: number;
  observed_deferral_total: number;
  transition_count: number;
  /** Milliseconds spent in each pressure state since the host process started. */
  state_ms_total?: Record<HostStoragePressureState, number>;
  /** Scheduled snapshots admitted at the recovery pace. */
  recovery_paced_total?: number;
  /** In recovery: when the next scheduled snapshot may start. */
  recovery_snapshot_next_at?: string;
  starvation_override_total?: number;
  /** Deferred background operations, by reason. */
  deferred_by_reason?: Record<string, number>;
  last_transition_reason?: string;
  last_decision?: HostStorageAdmissionDecision;
  sample_error?: string;
}

export interface HostConatPersistMetrics {
  schema_version: number;
  collected_at: string;
  available: boolean;
  ready?: boolean;
  server_id?: string;
  pid?: number;
  uptime_seconds?: number;
  rss_bytes?: number;
  heap_total_bytes?: number;
  heap_used_bytes?: number;
  external_bytes?: number;
  array_buffers_bytes?: number;
  v8_heap_limit_bytes?: number;
  v8_large_object_space_used_bytes?: number;
  event_loop_utilization?: number;
  local_client_subscriptions?: number;
  opened_streams_total?: number;
  closed_streams_total?: number;
  open_streams?: number;
  open_ephemeral_streams?: number;
  open_disk_streams?: number;
  cached_streams?: number;
  cached_references?: number;
  max_cached_references?: number;
  maintenance_enabled?: boolean;
  maintenance_catalog_healthy?: boolean;
  maintenance_tracking_coverage?: boolean;
  maintenance_open_paths?: number;
  maintenance_present_databases?: number;
  maintenance_missing_databases?: number;
  maintenance_unverified_databases?: number;
  maintenance_present_file_bytes?: number;
  maintenance_present_wal_bytes?: number;
  maintenance_last_scan_completed_at_ms?: number;
  maintenance_scanned_files?: number;
  maintenance_pause_reason?: string;
  maintenance_last_error?: string;
  diagnostics_duration_ms?: number;
  error?: string;
}

export interface HostCurrentMetrics {
  collected_at?: string;
  cpu_percent?: number;
  load_1?: number;
  load_5?: number;
  load_15?: number;
  memory_total_bytes?: number;
  memory_used_bytes?: number;
  memory_available_bytes?: number;
  memory_used_percent?: number;
  swap_total_bytes?: number;
  swap_used_bytes?: number;
  root_disk_total_bytes?: number;
  root_disk_used_bytes?: number;
  root_disk_available_bytes?: number;
  root_disk_used_percent?: number;
  rustic_cache_bytes?: number;
  rustic_cache_repository_count?: number;
  rustic_cache_limit_bytes?: number;
  rustic_cache_target_bytes?: number;
  rustic_cache_hard_limit_bytes?: number;
  rustic_cache_last_sweep_at?: string;
  rustic_cache_last_cleanup_at?: string;
  rustic_cache_last_cleanup_freed_bytes?: number;
  rustic_cache_maintenance_status?:
    | "idle"
    | "measured"
    | "cleaned"
    | "skipped_active"
    | "blocked_recent"
    | "error";
  rustic_cache_maintenance_error?: string;
  disk_device_total_bytes?: number;
  disk_device_used_bytes?: number;
  disk_unallocated_bytes?: number;
  shared_scratch_total_bytes?: number;
  shared_scratch_used_bytes?: number;
  shared_scratch_available_bytes?: number;
  btrfs_data_total_bytes?: number;
  btrfs_data_used_bytes?: number;
  btrfs_metadata_total_bytes?: number;
  btrfs_metadata_used_bytes?: number;
  btrfs_system_total_bytes?: number;
  btrfs_system_used_bytes?: number;
  btrfs_global_reserve_total_bytes?: number;
  btrfs_global_reserve_used_bytes?: number;
  disk_available_conservative_bytes?: number;
  disk_available_for_admission_bytes?: number;
  reservation_bytes?: number;
  assigned_project_count?: number;
  running_project_count?: number;
  starting_project_count?: number;
  stopping_project_count?: number;
  kernel_sysctls?: HostKernelSysctlSnapshot;
  resource_pressure?: HostResourcePressureMetrics;
  io_containment?: HostIoContainmentMetrics;
  storage_admission?: HostStorageAdmissionMetrics;
  snapshot_backup_maintenance_gate?: {
    checked_at: string;
    blocked_reason?:
      | "available_memory"
      | "memory_pressure"
      | "memory_measurement_unavailable";
    memory_psi_full_avg10?: number;
    pressure_attribution?: "bees_cgroup";
  };
  conat_persist?: HostConatPersistMetrics;
  snapshot_lane?: HostSnapshotLaneMetrics;
}

/** The host's scheduled-snapshot lane: queue depth, parking and recent
 * outcomes. Counts, durations and fixed reason tokens only. */
export interface HostSnapshotLaneMetrics {
  pending: number;
  active: number;
  parked: boolean;
  /** Why the lane is parked (a fixed token such as lifecycle_active). */
  park_reason?: string;
  parked_ms_total: number;
  /** Operations put back in their place, by park reason. */
  requeued_total: Record<string, number>;
  /** The earliest due time (ms since the epoch) among pending items. */
  oldest_pending_due_ms?: number;
  /** Attempts in the last 10 minutes, by outcome. */
  completed_10m: Partial<
    Record<"succeeded" | "skipped" | "deferred" | "failed", number>
  >;
  /** Assignment checks that found only the content generation moved (a busy
   * project): accepted before the work from a fresh row, accepted after it
   * (a created snapshot or an interval wait), or refused after it. Since
   * project-host start. */
  generation_moved?: {
    accepted_r1: number;
    accepted_r2: number;
    refused: number;
  };
  /** Pending snapshots past their class's promote age (60 min paying, 4 h
   * free), which go first, oldest due first. */
  promoted_pending?: number;
  /** The most promoted pending snapshots that belong to one account. */
  promoted_largest_account_count?: number;
  /** Dispatches that went first by promotion, by class, since project-host
   * start. */
  promoted_dispatched_total?: { paying: number; free: number };
  /** Why each snapshot that was overdue in the host's last full inventory
   * still waits, by class (free: everything not paying). Absent until the
   * first full inventory. */
  waiting?: {
    /** How long ago that inventory was taken. */
    inventory_age_ms: number;
    paying: SnapshotLaneWaiting;
    free: SnapshotLaneWaiting;
  };
}

/** Why an overdue scheduled snapshot waits:
 * - running: its snapshot runs now;
 * - queued / queued_promoted: in the lane's queue (promoted: past the
 *   promote age, so it goes first in its class);
 * - parked: in the queue of a parked lane;
 * - deferred_retry: refused or put off, waiting for its retry;
 * - failure_backoff: failed, waiting out the failure backoff;
 * - limit_prune_deferred: at its snapshot limit, waiting for the prune;
 * - generation_moved: refused because the project kept changing;
 * - memory_gate: the host's memory gate holds all maintenance;
 * - not_dispatched: none of these (should be 0). */
export const SNAPSHOT_LANE_WAIT_CAUSES = [
  "running",
  "queued",
  "queued_promoted",
  "parked",
  "deferred_retry",
  "failure_backoff",
  "limit_prune_deferred",
  "generation_moved",
  "memory_gate",
  "not_dispatched",
] as const;
export type SnapshotLaneWaitCause = (typeof SNAPSHOT_LANE_WAIT_CAUSES)[number];

/** Per cause: how many, the oldest overdue age, and for failure_backoff the
 * most consecutive failures. */
export type SnapshotLaneWaiting = Partial<
  Record<
    SnapshotLaneWaitCause,
    { count: number; oldest_age_ms: number; max_failures?: number }
  >
>;

export type HostPressureZone = "normal" | "observe" | "pressure" | "emergency";

export interface HostPressureState {
  zone: HostPressureZone;
  reason?: string;
  since_ms?: number;
  evaluated_at_ms?: number;
  candidate_count?: number;
  settle_until_ms?: number;
  recent_pressure_stop_count?: number;
  last_action_at_ms?: number;
  last_action_project_id?: string;
  last_action_status?: "stopped" | "stop_failed" | "cooldown" | "no_candidates";
  last_action_reason?: string;
  // Running agent turns (counts only): projects left alone in this
  // evaluation, and whether the turn leases could not be read.
  agent_turn_protected_count?: number;
  agent_turns_unknown?: boolean;
  // Failed or refused refreshes of the bay's pressure policy since start.
  policy_refresh_failures?: number;
}

export interface HostMetricsHistoryPoint extends HostCurrentMetrics {
  disk_used_percent?: number;
  shared_scratch_used_percent?: number;
  metadata_used_percent?: number;
}

export interface HostMetricsHistoryGrowth {
  window_minutes: number;
  disk_used_bytes_per_hour?: number;
  shared_scratch_used_bytes_per_hour?: number;
  metadata_used_bytes_per_hour?: number;
}

export type HostMetricsRiskLevel = "healthy" | "warning" | "critical";

export interface HostMetricsRiskState {
  level: HostMetricsRiskLevel;
  reason?: string;
  used_percent?: number;
  available_bytes?: number;
  hours_to_exhaustion?: number;
}

export interface HostMetricsAlert {
  kind: "disk" | "metadata" | "shared_scratch";
  level: Exclude<HostMetricsRiskLevel, "healthy">;
  message: string;
}

export interface HostMetricsDerived {
  window_minutes: number;
  disk: HostMetricsRiskState;
  shared_scratch?: HostMetricsRiskState;
  metadata: HostMetricsRiskState;
  alerts: HostMetricsAlert[];
  admission_allowed: boolean;
  auto_grow_recommended: boolean;
}

export interface HostMetricsHistory {
  window_minutes: number;
  point_count: number;
  points: HostMetricsHistoryPoint[];
  growth?: HostMetricsHistoryGrowth;
  derived?: HostMetricsDerived;
}

export interface HostMetrics {
  current?: HostCurrentMetrics;
  history?: HostMetricsHistory;
}

export interface HostPressurePolicy {
  host_id: string;
  // true for a private host: measure and publish pressure, never stop projects
  watch_only: boolean;
  reason: "private_host" | "shared_pool";
  evaluated_at: string;
}

export interface HostPlacementSnapshot {
  observed_at: string;
  cached_rootfs_images: string[];
  rootfs_cache_truncated?: boolean;
}

export interface HostRuntimeExceptionSummary {
  host_override_count: number;
  host_override_targets: HostRuntimeDeploymentTarget[];
  host_overrides?: Array<{
    target_type: HostRuntimeDeploymentTargetType;
    target: HostRuntimeDeploymentTarget;
  }>;
}

export interface HostPublicRouteProbe {
  status: "running" | "passed" | "failed" | "recovering";
  claimed_at?: string;
  checked_at?: string;
  duration_ms?: number;
  consecutive_failures: number;
  consecutive_successes: number;
  quarantined: boolean;
  error?: string;
  health_status?: number;
  preflight_status?: number;
  session_status?: number;
  edge_server?: string;
  cf_ray?: string;
}

export type HostPublicRouteMode = "cloudflare-tunnel" | "cloudflare-proxy";

// The host integrity watcher (a root service on the host) and pending reboot
// for updates, as the project host reports them in its heartbeat.
export interface HostIntegrityFinding {
  rule: string;
  severity: string;
  comm: string;
  exe: string;
  uids: number[];
  userns: string;
  parents: string[];
  first_seen?: string;
  last_seen?: string;
  count: number;
  // the kind of host uid (e.g. "project-runtime"), when the watcher says
  uid_class?: string;
  // placement facts the watcher could not read (names only)
  unreadable?: string[];
  // for a project data layout finding: how many dirs it applies to
  affected?: number;
}

// What the integrity watcher checks on the host, as configured there.
export interface HostIntegrityDetection {
  // the project runtime uid mode the watcher was configured with
  runtime_uid_mode?: string;
  // its check for the runtime user inside project containers: keep-id,
  // partial or strict
  runtime_user_in_container?: string;
  // the exec monitor: its state (available, degraded, unavailable: ...,
  // starting or off), how many programs it watches, events it lost and
  // execs it could not attribute
  exec_monitor?: {
    state: string;
    marked: number;
    lost: number;
    unattributed: number;
    // execs it could not attribute, by program (the most frequent first)
    unattributed_programs?: Record<string, number>;
  };
  // the subordinate uid ranges it reads: ok, stale or unavailable
  ranges_state?: string;
  // project data layout mismatches it counted
  layout_problems?: number;
}

export interface HostIntegrityStatus {
  // running: a recent status; stale: the status stopped updating; missing:
  // no watcher installed (or not yet); unreadable: a broken status file.
  watcher: "running" | "stale" | "missing" | "unreadable";
  observed_at: string;
  schema?: string;
  heartbeat_at?: string;
  started_at?: string;
  scans?: number;
  errors?: number;
  findings?: HostIntegrityFinding[];
  finding_count?: number;
  // newest first (last_seen), capped; config_change_count counts them all
  config_changes?: { path: string; first_seen?: string; last_seen?: string }[];
  config_change_count?: number;
  config_baseline_at?: string;
  inventory?: Record<string, number>;
  // absent from watchers that predate it
  detection?: HostIntegrityDetection;
  // When the host started needing a reboot to apply updates (null: none).
  reboot_required_since: string | null;
}

export interface HostBeesStatus {
  enabled: boolean;
  running: boolean;
  pid?: number;
  external?: boolean;
  restartAttempts?: number;
  restartPending?: boolean;
  lastExit?: {
    code: number | null;
    signal: string | null;
    at: string;
  };
  telemetry?: {
    assessment:
      | "observing"
      | "active"
      | "idle"
      | "possible_stall"
      | "unavailable";
    sample?: Record<string, any>;
    previous_sampled_at?: string;
    interval_ms?: number;
    average_cpu_cores?: number;
    crawl_changed?: boolean;
    stats_changed?: boolean;
    counter_delta?: Record<string, number>;
    last_progress_at?: string;
    progress_age_ms?: number;
    stall_observation_ms: number;
    error?: string;
    error_at?: string;
  };
}

export interface HostCatalog {
  provider: string;
  entries: HostCatalogEntry[];
  provider_capabilities?: Record<string, HostProviderCapabilities>;
}

export interface Host {
  id: string;
  name: string;
  owner: string; // account_id
  bay_id?: string | null;
  region: string;
  size: string; // ui preset label/key
  host_cpu_count?: number;
  host_ram_gb?: number;
  gpu: boolean;
  status: HostStatus;
  updated?: string;
  reprovision_required?: boolean;
  version?: string;
  project_host_build_id?: string;
  project_bundle_version?: string;
  project_bundle_build_id?: string;
  tools_version?: string;
  container_runtime_version?: string;
  host_session_id?: string;
  host_session_started_at?: string;
  public_route_probe?: HostPublicRouteProbe;
  bees?: HostBeesStatus;
  host_integrity?: HostIntegrityStatus;
  metrics?: HostMetrics;
  pressure?: HostPressureState;
  placement?: HostPlacementSnapshot;
  machine?: HostMachine;
  provider_instance_id?: string;
  public_ip?: string;
  private_ip?: string;
  network_observed_at?: string;
  public_url?: string | null;
  internal_url?: string | null;
  ssh_server?: string | null;
  last_error?: string;
  last_error_at?: string;
  projects?: number;
  last_seen?: string;
  tier?: number;
  scope?: "owned" | "collab" | "shared" | "pool";
  access_role?: HostEffectiveAccessRole;
  can_manage_access?: boolean;
  can_view_host_projects?: boolean;
  billing_owner_account_id?: string;
  owner_display_name?: string;
  owner_email_address?: string;
  owner_home_bay_id?: string | null;
  // admin view only, as the host's last heartbeat reported them: its
  // project runtime uid mode and its OCI runtime check
  runtime_uid_mode?: unknown;
  oci_runtime?: unknown;
  project_ram_limit_mb?: number;
  host_ram_mb?: number;
  owner_spend_limit_5h_usd?: number;
  owner_spend_limit_7d_usd?: number;
  owner_spend_5h_usd?: string;
  owner_spend_7d_usd?: string;
  owner_spend_limit_state?: "ok" | "at_risk" | "stopped_limit_exceeded";
  can_start?: boolean;
  can_place?: boolean;
  online?: boolean;
  reason_unavailable?: string;
  starred?: boolean;
  funding_mode?: HostFundingMode;
  billing_enforcement?: HostBillingEnforcement;
  pricing_model?: HostPricingModel;
  desired_pricing_model?: HostPricingModel;
  effective_pricing_model?: HostPricingModel;
  interruption_restore_policy?: HostInterruptionRestorePolicy;
  spot_recovery_policy?: HostSpotRecoveryPolicy;
  spot_recovery_state?: HostSpotRecoveryState;
  recovery_phase?: HostSpotRecoveryPhase;
  desired_state?: "running" | "stopped";
  last_action?: string;
  last_action_at?: string;
  last_action_status?: string;
  last_action_error?: string;
  provider_observed_at?: string;
  observed_host_agent?: HostRuntimeHostAgentObservation;
  observed_components?: HostManagedComponentStatus[];
  runtime_exception_summary?: HostRuntimeExceptionSummary;
  deleted?: string;
  deletion_protection?: boolean;
  backup_status?: HostBackupStatus;
  bootstrap?: HostBootstrapStatus;
  bootstrap_lifecycle?: HostBootstrapLifecycle;
}

// A maintenance window announced to users of a host's projects. "scheduled"
// is shown in advance; "in_progress" while the host is down for it.
// scheduled: announced in advance. preparing: a relocation holds the host's
// lease and is backing up / snapshotting online (users keep working, host
// lifecycle changes are refused). in_progress: the host is down for it.
// failed: rollback did not complete; the host stays fenced until an admin
// clears it.
export type HostMaintenanceState =
  | "scheduled"
  | "preparing"
  | "in_progress"
  | "completed"
  | "failed";

export interface HostMaintenanceNotice {
  kind: "relocation" | "maintenance";
  state: HostMaintenanceState;
  scheduled_for?: string;
  started_at?: string;
  expected_duration_ms?: number;
  expected_end_at?: string;
  finished_at?: string;
  message?: string;
  op_id?: string;
  // Identifies the relocation that holds the host's lease (never shown).
  lease_id?: string;
  updated_at?: string;
}

export interface HostRelocationTarget {
  zone?: string;
  machine_type?: string;
}

export interface HostConnectionInfo {
  host_id: string;
  // What a project started now would run, so a running project can tell
  // whether a restart brings newer project code or tools.
  project_bundle_version?: string;
  tools_version?: string;
  bay_id?: string | null;
  name?: string | null;
  can_place?: boolean;
  region?: string | null;
  size?: string | null;
  ssh_server?: string | null;
  connect_url?: string | null;
  host_session_id?: string;
  local_proxy?: boolean;
  ready?: boolean;
  status?: HostStatus | null;
  tier?: number | null;
  pricing_model?: HostPricingModel;
  desired_pricing_model?: HostPricingModel;
  effective_pricing_model?: HostPricingModel;
  interruption_restore_policy?: HostInterruptionRestorePolicy;
  spot_recovery_state?: HostSpotRecoveryState;
  recovery_phase?: HostSpotRecoveryPhase;
  desired_state?: "running" | "stopped";
  last_seen?: string;
  online?: boolean;
  reason_unavailable?: string;
  unavailable_since?: string;
  recovery_duration_estimate_ms?: number;
  maintenance?: HostMaintenanceNotice;
}

export interface HostLogEntry {
  id: string;
  vm_id: string;
  ts?: string | null;
  action: string;
  status: string;
  provider?: string | null;
  spec?: Record<string, any> | null;
  error?: string | null;
}

export type HostAvailabilityState =
  | "online"
  | "unobserved"
  | "unavailable"
  | "recovering"
  | "degraded";

export type HostAvailabilityCategory =
  | "spot_interruption"
  | "provider_repair"
  | "provider_offline"
  | "host_reboot"
  | "maintenance"
  | "resize_disk"
  | "deploy"
  | "overload"
  | "user_stopped"
  | "host_stale"
  | "runtime_degraded"
  | "public_route_degraded"
  | "unknown";

export interface HostAvailabilityEvent {
  id: string;
  host_id: string;
  started_at: string;
  ended_at?: string;
  state: HostAvailabilityState;
  planned: boolean;
  category: HostAvailabilityCategory;
  source: string;
  summary?: string;
  details?: Record<string, any>;
  admin_note?: string;
  admin_note_visibility?: "private" | "public";
}

export interface HostAvailabilityDay {
  date: string;
  uptime_percent: number;
  online_ms: number;
  unobserved_ms: number;
  planned_downtime_ms: number;
  unplanned_downtime_ms: number;
  outage_count: number;
  events: HostAvailabilityEvent[];
}

export interface HostAvailabilitySummary {
  current_state: HostAvailabilityState;
  current_healthy_interval_ms: number;
  /** @deprecated Use current_healthy_interval_ms. */
  current_uptime_ms: number;
  machine_uptime_ms?: number;
  machine_boot_started_at?: string;
  project_host_session_uptime_ms?: number;
  project_host_session_started_at?: string;
  window_uptime_percent: number;
  reliability_percent: number;
  intended_online_ms: number;
  planned_downtime_ms: number;
  unplanned_downtime_ms: number;
  unobserved_ms: number;
  unplanned_outage_count: number;
  longest_outage_ms: number;
  current_event?: HostAvailabilityEvent;
  synthetic_probe?: {
    status: "running" | "passed" | "failed";
    checked_at?: string;
    consecutive_failures: number;
    quarantined: boolean;
    total_checks: number;
    passed_checks: number;
    failed_checks: number;
    pass_percent?: number;
    error?: string;
  };
}

export interface HostAvailabilityReport {
  host_id: string;
  generated_at: string;
  window_days: number;
  summary: HostAvailabilitySummary;
  days: HostAvailabilityDay[];
  events: HostAvailabilityEvent[];
}

export interface HostRuntimeLog {
  host_id: string;
  source: string;
  lines: number;
  text: string;
}

export interface HostSshAuthorizedKeys {
  host_id: string;
  user: string;
  home: string;
  path: string;
  keys: string[];
}

export interface HostSoftwareAvailableVersion {
  artifact: HostSoftwareArtifact;
  channel: HostSoftwareChannel;
  os: "linux" | "darwin";
  arch: "amd64" | "arm64";
  version?: string;
  url?: string;
  sha256?: string;
  size_bytes?: number;
  built_at?: string;
  message?: string;
  available: boolean;
  error?: string;
}

export type HostSoftwareArtifact =
  | "project-host"
  | "container-runtime"
  | "project"
  | "project-bundle"
  | "tools"
  | "bootstrap-environment";

export type HostSoftwareChannel = "latest" | "staging";
export type HostBootstrapReconcileScope = "full" | "helpers" | "environment";

export interface HostSoftwareUpgradeTarget {
  artifact: HostSoftwareArtifact;
  channel?: HostSoftwareChannel;
  version?: string;
}

export interface HostSoftwareUpgradeRequest {
  id: string;
  targets: HostSoftwareUpgradeTarget[];
  base_url?: string;
  align_runtime_stack?: boolean;
  record_runtime_deployments?: boolean;
}

export interface HostSoftwareUpgradeResponse {
  results: Array<{
    artifact: HostSoftwareArtifact;
    version: string;
    status: "updated" | "staged" | "noop";
  }>;
}

export const HOST_RUNTIME_ARTIFACTS = [
  "project-host",
  "container-runtime",
  "project-bundle",
  "tools",
  "bootstrap-environment",
] as const;

export type HostRuntimeArtifact = (typeof HOST_RUNTIME_ARTIFACTS)[number];
export type HostRuntimeDeploymentScopeType = "global" | "host";
export type HostRuntimeDeploymentTargetType = "component" | "artifact";
export type HostRuntimeDeploymentTarget =
  | ManagedComponentKind
  | HostRuntimeArtifact;
export type HostRuntimeDeploymentPolicy = ManagedComponentUpgradePolicy;

export interface HostRuntimeDeploymentRecord {
  scope_type: HostRuntimeDeploymentScopeType;
  scope_id: string;
  host_id?: string;
  target_type: HostRuntimeDeploymentTargetType;
  target: HostRuntimeDeploymentTarget;
  desired_version: string;
  rollout_policy?: HostRuntimeDeploymentPolicy;
  drain_deadline_seconds?: number;
  rollout_reason?: string;
  requested_by: string;
  requested_at: string;
  updated_at: string;
  metadata?: Record<string, any>;
}

export interface HostRuntimeDeploymentStatus {
  host_id: string;
  configured: HostRuntimeDeploymentRecord[];
  effective: HostRuntimeDeploymentRecord[];
  observed_artifacts?: HostRuntimeArtifactObservation[];
  observed_components?: HostManagedComponentStatus[];
  observed_host_agent?: HostRuntimeHostAgentObservation;
  observed_targets?: HostRuntimeDeploymentObservedTarget[];
  rollback_targets?: HostRuntimeRollbackTarget[];
  observation_error?: string;
}

export type HostRuntimeDeploymentObservedVersionState =
  | ManagedComponentVersionState
  | "unobserved"
  | "missing"
  | "unsupported";

export interface HostRuntimeArtifactObservation {
  artifact: HostRuntimeArtifact;
  current_version?: string;
  current_build_id?: string;
  installed_versions: string[];
  version_bytes?: Array<{
    version: string;
    bytes: number;
  }>;
  installed_bytes_total?: number;
  referenced_versions?: Array<{
    version: string;
    project_count: number;
  }>;
  retention_policy?: HostRuntimeArtifactRetentionPolicy;
}

export interface HostRuntimeHostAgentProjectHostPendingRollout {
  target_version: string;
  previous_version: string;
  started_at: string;
  deadline_at: string;
}

export interface HostRuntimeHostAgentProjectHostAutomaticRollback {
  target_version: string;
  rollback_version: string;
  started_at: string;
  finished_at: string;
  reason: "health_deadline_exceeded";
}

export type HostRuntimeHostAgentProjectHostRolloutPhase =
  | "stable"
  | "candidate_pending"
  | "restart_requested"
  | "candidate_starting"
  | "candidate_running_unhealthy"
  | "candidate_running_healthy"
  | "promoted"
  | "rollback_requested"
  | "rolled_back";

export type HostRuntimeHostAgentProjectHostRolloutFailureReason =
  "health_deadline_exceeded";

export interface HostRuntimeHostAgentProjectHostRolloutState {
  phase: HostRuntimeHostAgentProjectHostRolloutPhase;
  target_version?: string;
  previous_version?: string;
  started_at?: string;
  deadline_at?: string;
  running_pid?: number;
  running_version?: string;
  healthy?: boolean;
  accepted_at?: string;
  rollback_started_at?: string;
  rollback_finished_at?: string;
  failure_reason?: HostRuntimeHostAgentProjectHostRolloutFailureReason;
}

export interface HostRuntimeHostAgentProjectHostObservation {
  last_known_good_version?: string;
  rollout?: HostRuntimeHostAgentProjectHostRolloutState;
  pending_rollout?: HostRuntimeHostAgentProjectHostPendingRollout;
  last_automatic_rollback?: HostRuntimeHostAgentProjectHostAutomaticRollback;
}

export interface HostRuntimeHostAgentObservation {
  project_host?: HostRuntimeHostAgentProjectHostObservation;
}

export interface HostRuntimeDeploymentObservedTarget {
  target_type: HostRuntimeDeploymentTargetType;
  target: HostRuntimeDeploymentTarget;
  desired_version: string;
  rollout_policy?: HostRuntimeDeploymentPolicy;
  observed_runtime_state?: ManagedComponentRuntimeState;
  observed_version_state: HostRuntimeDeploymentObservedVersionState;
  current_version?: string;
  current_build_id?: string;
  installed_versions?: string[];
  running_versions?: string[];
  running_pids?: number[];
  enabled?: boolean;
  managed?: boolean;
}

export interface HostRuntimeRollbackTarget {
  target_type: HostRuntimeDeploymentTargetType;
  target: HostRuntimeDeploymentTarget;
  artifact: HostRuntimeArtifact;
  desired_version?: string;
  current_version?: string;
  previous_version?: string;
  last_known_good_version?: string;
  retained_versions: string[];
  referenced_versions?: Array<{
    version: string;
    project_count: number;
  }>;
  protected_versions: string[];
  prune_candidate_versions: string[];
  retained_bytes_total?: number;
  protected_bytes_total?: number;
  prune_candidate_bytes_total?: number;
  retention_policy?: HostRuntimeArtifactRetentionPolicy;
}

export interface HostRuntimeDeploymentReconcileDecision {
  component: ManagedComponentKind;
  decision: "rollout" | "skip";
  reason: string;
  artifact?: string;
  desired_version?: string;
  current_artifact_version?: string;
  observed_version_state?: HostRuntimeDeploymentObservedVersionState;
  running_versions?: string[];
}

export interface HostRuntimeDeploymentReconcileResult {
  host_id: string;
  requested_components?: ManagedComponentKind[];
  reconciled_components: ManagedComponentKind[];
  decisions: HostRuntimeDeploymentReconcileDecision[];
  rollout_results?: any[];
}

export interface HostRuntimeDeploymentRollbackResult {
  host_id: string;
  target_type: HostRuntimeDeploymentTargetType;
  target: HostRuntimeDeploymentTarget;
  artifact: HostRuntimeArtifact;
  rollback_version: string;
  rollback_source: "explicit_version" | "previous_version" | "last_known_good";
  deployment?: HostRuntimeDeploymentRecord;
  upgrade_results?: HostSoftwareUpgradeResponse["results"];
  reconcile_result?: HostRuntimeDeploymentReconcileResult;
  managed_component_rollout?: HostManagedComponentRolloutResponse["results"];
  project_host_rollback?: {
    host_id: string;
    rollback_version: string;
  };
}

export interface HostRuntimeDeploymentUpsert {
  target_type: HostRuntimeDeploymentTargetType;
  target: HostRuntimeDeploymentTarget;
  desired_version: string;
  rollout_policy?: HostRuntimeDeploymentPolicy;
  drain_deadline_seconds?: number;
  rollout_reason?: string;
  metadata?: Record<string, any>;
}

export interface HostManagedComponentRolloutRequest {
  id: string;
  components: ManagedComponentKind[];
  desired_version?: string;
  record_runtime_deployments?: boolean;
  reason?: string;
}

export type ExternalCredentialScope =
  | "account"
  | "project"
  | "organization"
  | "site";

export interface ExternalCredentialSelector {
  provider: string;
  kind: string;
  scope: ExternalCredentialScope;
  owner_account_id?: string;
  project_id?: string;
  organization_id?: string;
}

export interface ExternalCredentialRecord {
  id: string;
  payload: string;
  metadata: Record<string, any>;
  created: Date;
  updated: Date;
  revoked: Date | null;
  last_used: Date | null;
}

export const hosts = {
  listHosts: authFirstRequireAccount,
  listHostAccess: authFirstRequireAccount,
  setHostAccess: authFirstRequireAccount,
  removeHostAccess: authFirstRequireAccount,
  setHostProjectRamLimit: authFirstRequireAccount,
  setHostOwnerSpendLimits: authFirstRequireAccount,
  setHostPoolAccess: authFirstRequireAccount,
  listHostProjects: authFirstRequireAccount,
  stopHostProjects: authFirstRequireAccount,
  restartHostProjects: authFirstRequireAccount,
  backupHostProjects: authFirstRequireAccount,
  resolveHostConnection: authFirstRequireAccount,
  resolveProjectApiRelayTarget: authFirstRequireHost,
  resolveProjectApiRelayHub: authFirstRequireHost,
  updateProjectApiRelayUsage: authFirstRequireHost,
  getCatalog: authFirstRequireAccount,
  updateCloudCatalog: authFirstRequireAccount,
  getHostLog: authFirstRequireAccount,
  getHostAvailability: authFirstRequireAccount,
  annotateHostAvailabilityEvent: authFirstRequireAccount,
  getHostRuntimeLog: authFirstRequireAccount,
  getHostMetricsHistory: authFirstRequireAccount,
  listHostRootfsImages: authFirstRequireAccount,
  pullHostRootfsImage: authFirstRequireAccount,
  deleteHostRootfsImage: authFirstRequireAccount,
  gcDeletedHostRootfsImages: authFirstRequireAccount,
  getHostExamState: authFirstRequireAccount,
  setHostExamConfig: authFirstRequireAccount,
  createHostExamRun: authFirstRequireAccount,
  rotateHostExamToken: authFirstRequireAccount,
  openHostExamRun: authFirstRequireAccount,
  updateHostExamDeadline: authFirstRequireAccount,
  increaseHostExamCapacity: authFirstRequireAccount,
  stopAndEraseHostExamRun: authFirstRequireAccount,
  listHostSshAuthorizedKeys: authFirstRequireAccount,
  addHostSshAuthorizedKey: authFirstRequireAccount,
  removeHostSshAuthorizedKey: authFirstRequireAccount,
  listHostSoftwareVersions: authFirstRequireAccount,
  createHost: authFirstRequireAccount,
  startHost: authFirstRequireAccount,
  stopHost: authFirstRequireAccount,
  restartHost: authFirstRequireAccount,
  drainHost: authFirstRequireAccount,
  forceDeprovisionHost: authFirstRequireAccount,
  ensureHostOwnerSshTrust: authFirstRequireAccount,
  rehomeHost: authFirstRequireAccount,
  getHostRehomeOperation: authFirstRequireAccount,
  reconcileHostRehome: authFirstRequireAccount,
  refreshHostCloudState: authFirstRequireAccount,
  listHostCloudOrphans: authFirstRequireAccount,
  removeSelfHostConnector: authFirstRequireAccount,
  renameHost: authFirstRequireAccount,
  updateHostMachine: authFirstRequireAccount,
  setHostDeletionProtection: authFirstRequireAccount,
  deleteHost: authFirstRequireAccount,
  upgradeHostSoftware: authFirstRequireAccount,
  reconcileHostSoftware: authFirstRequireAccount,
  setHostPublicRouteMode: authFirstRequireAccount,
  relocateHost: authFirstRequireAccount,
  setHostMaintenanceNotice: authFirstRequireAccount,
  listHostRuntimeDeployments: authFirstRequireAccount,
  getHostRuntimeDeploymentStatus: authFirstRequireAccount,
  setHostRuntimeDeployments: authFirstRequireAccount,
  reconcileHostRuntimeDeployments: authFirstRequireAccount,
  rollbackHostRuntimeDeployments: authFirstRequireAccount,
  rolloutHostRuntimeFleet: authFirstRequireAccount,
  getHostManagedComponentStatus: authFirstRequireAccount,
  rolloutHostManagedComponents: authFirstRequireAccount,
  upgradeHostConnector: authFirstRequireAccount,
  setHostStar: authFirstRequireAccount,
  getBackupConfig: authFirstRequireHost,
  getPressurePolicy: authFirstRequireHost,
  listProjectMaintenanceSchedules: authFirstRequireHost,
  confirmProjectMaintenanceAssignment: authFirstRequireHost,
  reportProjectMaintenance: authFirstRequireHost,
  getProjectOwnerEffectiveLimits: authFirstRequireHost,
  getAccountEffectiveLimits: authFirstRequireHostWithAccountTarget,
  recordAcpAdmissionDenial: authFirstRequireHostWithAccountTarget,
  recordServiceAdmissionDenial: authFirstRequireHostWithAccountTarget,
  recordServiceAdmissionNearLimit: authFirstRequireHostWithAccountTarget,
  recordProjectBackup: authFirstRequireHost,
  recordProjectBackupIndex: authFirstRequireHost,
  getProjectBackupIndexes: authFirstRequireHost,
  syncProjectBackupIndexes: authFirstRequireHost,
  deleteProjectBackupIndex: authFirstRequireHost,
  touchProject: authFirstRequireHostWithAccountTarget,
  touchProjectActivity: authFirstRequireHost,
  markProjectChanged: authFirstRequireHost,
  claimPendingCopies: authFirstRequireHost,
  getProjectStartMetadata: authFirstRequireHost,
  updateCopyStatus: authFirstRequireHost,
  hasExternalCredential: authFirstRequireHost,
  getExternalCredential: authFirstRequireHost,
  getAgentMemoryContext: authFirstRequireHost,
  touchExternalCredential: authFirstRequireHost,
  recordClaudeSubscriptionUsage: authFirstRequireHost,
  recordCodexSubscriptionUsage: authFirstRequireHost,
  recordAgentTurnUsage: authFirstRequireHost,
  upsertExternalCredential: authFirstRequireHost,
  releaseCodexDeviceAuthLease: authFirstRequireHost,
  refreshCodexSubscriptionAuth: authFirstRequireHost,
  getSiteOpenAiApiKey: authFirstRequireHost,
  checkCodexSiteUsageAllowance: authFirstRequireHostWithAccountTarget,
  recordCodexSiteUsage: authFirstRequireHostWithAccountTarget,
  reserveSiteFundedCodexTurn: authFirstRequireHostWithAccountTarget,
  getSiteFundedClaudeKey: authFirstRequireHost,
  heartbeatSiteFundedCodexTurn: authFirstRequireHost,
  extendSiteFundedCodexTurn: authFirstRequireHostWithAccountTarget,
  recordSiteFundedCodexUsageEvent: authFirstRequireHost,
  finishSiteFundedCodexTurn: authFirstRequireHost,
  getSiteFundedCodexPoolStatus: authFirstRequireHost,
  issueProjectHostAgentAuthToken: authFirstRequireHostWithAccountTarget,
  getManagedRootfsReleaseArtifact: authFirstRequireHost,
  recordManagedRootfsReleaseReplica: authFirstRequireHost,
  listManagedRootfsReleaseLifecycle: authFirstRequireHost,
  issueProjectHostAuthToken: authFirstRequireAccountWithBoundSession,
  issueProjectContentUrl: authFirstRequireAccountWithBoundSession,
  issueProjectAppUrl: authFirstRequireAccountWithBoundSession,
  issueProjectAppFrameUrl: authFirstRequireAccountWithBoundSession,
  revokeProjectContentLinks: authFirstRequireAccount,
};

export interface HostConnectorUpgradeRequest {
  id: string;
  version?: string;
}

export interface Hosts {
  listHosts: (opts: {
    account_id?: string;
    admin_view?: boolean;
    include_deleted?: boolean;
    catalog?: boolean;
    show_all?: boolean;
    route_health?: boolean;
  }) => Promise<Host[]>;
  listHostAccess: (opts: {
    account_id?: string;
    id: string;
    include_revoked?: boolean;
  }) => Promise<HostAccessEntry[]>;
  setHostAccess: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    target_account_id?: string;
    target_email_address?: string;
    role: HostAccessRole;
  }) => Promise<HostAccessEntry>;
  removeHostAccess: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    target_account_id: string;
  }) => Promise<HostAccessEntry | undefined>;
  setHostProjectRamLimit: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    project_ram_limit_mb?: number | null;
  }) => Promise<Host>;
  setHostOwnerSpendLimits: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    owner_spend_limit_5h_usd?: number | null;
    owner_spend_limit_7d_usd?: number | null;
  }) => Promise<Host>;
  setHostPoolAccess: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    tier?: number | null;
  }) => Promise<Host>;
  listHostProjects: (opts: {
    account_id?: string;
    id: string;
    limit?: number;
    cursor?: string;
    risk_only?: boolean;
    free_only?: boolean;
    state_filter?: HostProjectStateFilter;
    project_state?: string;
  }) => Promise<HostProjectsResponse>;
  stopHostProjects: (opts: {
    account_id?: string;
    id: string;
    state_filter?: HostProjectStateFilter;
    project_state?: string;
    risk_only?: boolean;
    free_only?: boolean;
    parallel?: number;
  }) => Promise<HostLroResponse>;
  restartHostProjects: (opts: {
    account_id?: string;
    id: string;
    state_filter?: HostProjectStateFilter;
    project_state?: string;
    risk_only?: boolean;
    parallel?: number;
  }) => Promise<HostLroResponse>;
  backupHostProjects: (opts: {
    account_id?: string;
    id: string;
    parallel?: number;
  }) => Promise<HostLroResponse>;
  resolveHostConnection: (opts: {
    account_id?: string;
    host_id: string;
    project_id?: string;
    public_directory_share_id?: string;
  }) => Promise<HostConnectionInfo>;
  resolveProjectApiRelayTarget: (opts: {
    host_id?: string;
    target_host_id: string;
    target_project_id: string;
  }) => Promise<ProjectApiRelayTarget>;
  resolveProjectApiRelayHub: (opts: {
    host_id?: string;
    url?: string;
  }) => Promise<{ url: string }>;
  updateProjectApiRelayUsage: (
    opts: ApiRelayUsageRequest & { host_id?: string },
  ) => Promise<ApiRelayAllowance>;
  getCatalog: (opts: {
    account_id?: string;
    provider?: string;
  }) => Promise<HostCatalog>;
  updateCloudCatalog: (opts: {
    account_id?: string;
    provider?: string;
  }) => Promise<void>;
  getHostLog: (opts: {
    account_id?: string;
    id: string;
    limit?: number;
  }) => Promise<HostLogEntry[]>;
  getHostAvailability: (opts: {
    account_id?: string;
    id: string;
    days?: number;
  }) => Promise<HostAvailabilityReport>;
  annotateHostAvailabilityEvent: (opts: {
    account_id?: string;
    id: string;
    event_id: string;
    admin_note?: string | null;
    admin_note_visibility?: "private" | "public";
    category?: HostAvailabilityCategory;
    planned?: boolean;
    summary?: string | null;
  }) => Promise<HostAvailabilityEvent>;
  getHostRuntimeLog: (opts: {
    account_id?: string;
    id: string;
    lines?: number;
    source?: HostRuntimeLogSource;
  }) => Promise<HostRuntimeLog>;
  getHostMetricsHistory: (opts: {
    account_id?: string;
    id: string;
    window_minutes?: number;
    max_points?: number;
  }) => Promise<HostMetricsHistory>;
  listHostRootfsImages: (opts: {
    account_id?: string;
    id: string;
    timeout?: number;
  }) => Promise<HostRootfsImage[]>;
  pullHostRootfsImage: (opts: {
    account_id?: string;
    session_hash?: string | null;
    id: string;
    image: string;
  }) => Promise<HostRootfsImage>;
  deleteHostRootfsImage: (opts: {
    account_id?: string;
    session_hash?: string | null;
    id: string;
    image: string;
  }) => Promise<{ removed: boolean }>;
  gcDeletedHostRootfsImages: (opts: {
    account_id?: string;
    session_hash?: string | null;
    id: string;
  }) => Promise<HostRootfsGcResult>;
  getHostExamState: (opts: {
    account_id?: string;
    id: string;
    timeout?: number;
  }) => Promise<HostExamState>;
  setHostExamConfig: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    config: HostExamConfigInput;
    timeout?: number;
  }) => Promise<HostExamState>;
  createHostExamRun: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    rootfs_image: string;
    cleanup_mode?: HostExamCleanupMode;
    scheduled_stop_at?: string;
    stop_host_at_deadline?: boolean;
    idempotency_key: string;
    timeout?: number;
  }) => Promise<HostExamState & { token: string }>;
  rotateHostExamToken: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    run_id: string;
    idempotency_key: string;
    token?: string;
    timeout?: number;
  }) => Promise<HostExamState & { token: string }>;
  openHostExamRun: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    run_id: string;
    idempotency_key: string;
    timeout?: number;
  }) => Promise<HostExamState>;
  updateHostExamDeadline: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    run_id: string;
    cleanup_mode?: HostExamCleanupMode;
    scheduled_stop_at?: string;
    stop_host_at_deadline?: boolean;
    idempotency_key: string;
    timeout?: number;
  }) => Promise<HostExamState>;
  increaseHostExamCapacity: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    run_id: string;
    max_projects: number;
    idempotency_key: string;
    timeout?: number;
  }) => Promise<HostExamState>;
  stopAndEraseHostExamRun: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    run_id: string;
    stop_host?: boolean;
    idempotency_key: string;
    timeout?: number;
  }) => Promise<HostExamState>;
  listHostSshAuthorizedKeys: (opts: {
    account_id?: string;
    id: string;
  }) => Promise<HostSshAuthorizedKeys>;
  addHostSshAuthorizedKey: (opts: {
    account_id?: string;
    session_hash?: string | null;
    id: string;
    public_key: string;
    user?: string;
  }) => Promise<HostSshAuthorizedKeys & { added: boolean }>;
  removeHostSshAuthorizedKey: (opts: {
    account_id?: string;
    session_hash?: string | null;
    id: string;
    public_key: string;
  }) => Promise<HostSshAuthorizedKeys & { removed: boolean }>;
  listHostSoftwareVersions: (opts: {
    account_id?: string;
    base_url?: string;
    artifacts?: HostSoftwareArtifact[];
    channels?: HostSoftwareChannel[];
    os?: "linux" | "darwin";
    arch?: "amd64" | "arm64";
    history_limit?: number;
  }) => Promise<HostSoftwareAvailableVersion[]>;
  listHostRuntimeDeployments: (opts: {
    account_id?: string;
    scope_type: HostRuntimeDeploymentScopeType;
    id?: string;
  }) => Promise<HostRuntimeDeploymentRecord[]>;
  getHostRuntimeDeploymentStatus: (opts: {
    account_id?: string;
    id: string;
    // admin only: also measure installed artifact sizes on the host (slow)
    include_sizes?: boolean;
  }) => Promise<HostRuntimeDeploymentStatus>;
  setHostRuntimeDeployments: (opts: {
    account_id?: string;
    scope_type: HostRuntimeDeploymentScopeType;
    id?: string;
    deployments: HostRuntimeDeploymentUpsert[];
    replace?: boolean;
    align_runtime_stack?: boolean;
  }) => Promise<HostRuntimeDeploymentRecord[]>;
  reconcileHostRuntimeDeployments: (opts: {
    account_id?: string;
    id: string;
    components?: ManagedComponentKind[];
    reason?: string;
  }) => Promise<HostLroResponse>;
  rollbackHostRuntimeDeployments: (opts: {
    account_id?: string;
    id: string;
    target_type: HostRuntimeDeploymentTargetType;
    target: HostRuntimeDeploymentTarget;
    version?: string;
    last_known_good?: boolean;
    reason?: string;
  }) => Promise<HostLroResponse>;
  rolloutHostRuntimeFleet: (
    opts: HostRuntimeFleetRolloutRequest & { account_id?: string },
  ) => Promise<HostRuntimeFleetRolloutResponse>;

  // host calls getBackupConfig function to get backup configuration
  listProjectMaintenanceSchedules: (opts: {
    host_id?: string;
    active_days?: number;
    limit?: number;
    cursor_project_id?: string;
    project_ids?: string[];
  }) => Promise<HostProjectMaintenanceSchedule[]>;
  confirmProjectMaintenanceAssignment: (opts: {
    host_id?: string;
    project_id: string;
    kind: "snapshot" | "backup";
    schedule_revision: string;
    observed_change_at: string | null;
  }) => Promise<HostProjectMaintenanceAssignment>;
  reportProjectMaintenance: (report: ProjectMaintenanceReport) => Promise<void>;
  getBackupConfig: (opts: {
    host_id?: string;
    project_id?: string;
    host_region?: string | null;
    host_machine?: HostMachine | null;
  }) => Promise<ProjectBackupConfig>;
  // A host asks whether its pressure monitor is watch-only: the bay answers
  // from its own row for the calling host.
  getPressurePolicy: (opts?: {
    host_id?: string;
  }) => Promise<HostPressurePolicy>;
  getProjectOwnerEffectiveLimits: (opts: {
    host_id?: string;
    project_id?: string;
  }) => Promise<MembershipEffectiveLimits>;
  getAccountEffectiveLimits: (opts: {
    host_id?: string;
    account_id?: string;
  }) => Promise<MembershipEffectiveLimits>;
  recordAcpAdmissionDenial: (opts: AcpAdmissionDenialRecord) => Promise<void>;
  recordServiceAdmissionDenial: (
    opts: ServiceAdmissionDenialRecord,
  ) => Promise<void>;
  recordServiceAdmissionNearLimit: (
    opts: ServiceAdmissionDenialRecord,
  ) => Promise<void>;
  recordProjectBackup: (opts: {
    host_id?: string;
    project_id: string;
    time: Date;
    generation?: number | null;
  }) => Promise<void>;
  recordProjectBackupIndex: (opts: {
    host_id?: string;
    project_id: string;
    backup_id: string;
    backup_time: Date | string;
    status: "complete" | "failed";
    storage_backend?: "r2-object-store";
    object_key?: string | null;
    compression?: string | null;
    sqlite_bytes?: number | null;
    object_bytes?: number | null;
    sha256?: string | null;
    error?: string | null;
  }) => Promise<void>;
  getProjectBackupIndexes: (opts: {
    host_id?: string;
    project_id: string;
  }) => Promise<ProjectBackupIndexRecord[]>;
  syncProjectBackupIndexes: (opts: {
    host_id?: string;
    project_id: string;
    backup_ids: string[];
  }) => Promise<void>;
  deleteProjectBackupIndex: (opts: {
    host_id?: string;
    project_id: string;
    backup_id: string;
  }) => Promise<void>;
  touchProject: (opts: {
    host_id?: string;
    project_id: string;
    account_id?: string;
    account_ids?: string[];
  }) => Promise<void>;
  // An agent turn is running on the host: moves last_edited only (not
  // last_changed or last_active). With summary, the project's summary event
  // is queued in the same transaction so project lists see the new time.
  touchProjectActivity: (opts: {
    host_id?: string;
    project_id: string;
    summary?: boolean;
  }) => Promise<void>;
  markProjectChanged: (opts: {
    host_id?: string;
    project_id: string;
    changed_at?: Date | string | null;
    generation?: number | null;
  }) => Promise<void>;
  claimPendingCopies: (opts: {
    host_id?: string;
    project_id?: string;
    limit?: number;
  }) => Promise<ProjectCopyRow[]>;
  getProjectStartMetadata: (opts: {
    host_id?: string;
    project_id: string;
  }) => Promise<{
    title?: string;
    users?: any;
    image?: string;
    authorized_keys?: string;
    run_quota?: any;
    run_quota_revision?: number;
    runtime_lifecycle_revision?: number;
    /** runtime_authority_revision, read with users. */
    users_revision?: number;
    env?: ProjectEnv;
    autostart_enabled?: boolean | null;
    project_secrets_cache?: ProjectSecretsRuntimeCache;
  }>;
  updateCopyStatus: (opts: {
    host_id?: string;
    copy_id?: string;
    src_project_id?: string;
    src_path?: string;
    dest_project_id?: string;
    dest_path?: string;
    status: ProjectCopyState;
    last_error?: string;
  }) => Promise<void>;
  hasExternalCredential: (opts: {
    host_id?: string;
    project_id: string;
    selector: ExternalCredentialSelector;
    credential_id?: string;
  }) => Promise<boolean>;
  getExternalCredential: (opts: {
    host_id?: string;
    project_id: string;
    selector: ExternalCredentialSelector;
    credential_id?: string;
  }) => Promise<ExternalCredentialRecord | undefined>;
  // Saved-note index for a turn the account runs in this project; null when
  // the account has not enabled agent memory. The account is passed as
  // owner_account_id because host auth reserves account_id for the caller.
  // With the turn's chat path and thread, the index also lists that agent's
  // own scope.
  // With report_off, an account whose memory is off gets { off: true } (an
  // older hub ignores it and answers null).
  getAgentMemoryContext: (opts: {
    host_id?: string;
    project_id: string;
    owner_account_id: string;
    chat_path?: string;
    thread_id?: string;
    report_off?: boolean;
  }) => Promise<{
    notes: number;
    index: string;
    off?: true;
    /** The account's note limit (its membership may raise it). */
    max_notes?: number;
  } | null>;
  // Claude subscription limits reported during a turn, saved on the
  // credential. The owner is owner_account_id: host auth strips account_id.
  recordClaudeSubscriptionUsage: (opts: {
    host_id?: string;
    project_id: string;
    owner_account_id: string;
    credential_id: string;
    usage: unknown;
  }) => Promise<boolean>;
  // The same for ChatGPT Codex plan limits (util/ai/codex-usage.ts).
  recordCodexSubscriptionUsage: (opts: {
    host_id?: string;
    project_id: string;
    owner_account_id: string;
    credential_id: string;
    usage: unknown;
  }) => Promise<boolean>;
  // What agent turns on this host used (tokens by model, Claude and Codex),
  // kept on each owner's home bay for usage by agent. Telemetry only.
  recordAgentTurnUsage: (opts: {
    host_id?: string;
    reports: Array<{ owner_account_id: string; usage: unknown }>;
  }) => Promise<{ recorded: number }>;
  touchExternalCredential: (opts: {
    host_id?: string;
    project_id: string;
    selector: ExternalCredentialSelector;
    credential_id?: string;
  }) => Promise<boolean>;
  upsertExternalCredential: (opts: {
    host_id?: string;
    project_id: string;
    selector: ExternalCredentialSelector;
    payload: string;
    metadata?: Record<string, any>;
    credential_id?: string;
    create?: boolean;
    max_active?: number;
    deduplicate_metadata?: { key: string; value: string };
    // With credential_id: update only if the stored payload still has this
    // SHA-256 (hex); otherwise fail with EXTERNAL_CREDENTIAL_CONFLICT.
    expected_payload_sha256?: string;
  }) => Promise<{ id: string; created: boolean }>;
  releaseCodexDeviceAuthLease: (opts: {
    host_id?: string;
    project_id: string;
    owner_account_id: string;
    lease_id: string;
  }) => Promise<boolean>;
  refreshCodexSubscriptionAuth: (opts: {
    host_id?: string;
    project_id: string;
    owner_account_id: string;
    credential_id?: string;
    previous_access_token_hash: string;
  }) => Promise<{
    payload: string;
    updated: Date;
    refreshed: boolean;
  }>;
  getSiteOpenAiApiKey: (opts: { host_id?: string }) => Promise<{
    enabled: boolean;
    has_api_key: boolean;
    api_key?: string;
  }>;
  checkCodexSiteUsageAllowance: (opts: {
    host_id?: string;
    project_id: string;
    account_id: string;
    model?: string;
  }) => Promise<{
    allowed: boolean;
    reason?: string;
    window?: "5h" | "7d";
    reset_in?: string;
  }>;
  recordCodexSiteUsage: (opts: {
    host_id?: string;
    project_id: string;
    account_id: string;
    model?: string;
    path?: string;
    prompt_tokens: number;
    completion_tokens: number;
    total_time_s: number;
  }) => Promise<{
    usage_units: number;
  }>;
  reserveSiteFundedCodexTurn: (opts: {
    host_id?: string;
    project_id: string;
    account_id: string;
    funded_turn_id: string;
    idempotency_key: string;
    path?: string;
    /** "anthropic": a site-funded Claude turn. Default Codex. */
    provider?: "openai" | "anthropic";
    /** The host extends the reservation as the turn runs. */
    rolling?: boolean;
  }) => Promise<SiteFundedCodexAdmission>;
  /** The site key funding an active Claude turn this host runs. */
  getSiteFundedClaudeKey: (opts: {
    host_id?: string;
    reservation_id: string;
  }) => Promise<{ api_key: string }>;
  heartbeatSiteFundedCodexTurn: (opts: {
    host_id?: string;
    reservation_id: string;
  }) => Promise<{ active: boolean }>;
  /** Extends a rolling reservation of a turn this host runs. */
  extendSiteFundedCodexTurn: (opts: {
    host_id?: string;
    reservation_id: string;
    account_id: string;
    funded_turn_id: string;
    sequence: number;
  }) => Promise<SiteFundedCodexExtension>;
  recordSiteFundedCodexUsageEvent: (opts: {
    host_id?: string;
    event: SiteFundedCodexUsageEvent;
  }) => Promise<{ costMicrousd: number; inserted: boolean }>;
  finishSiteFundedCodexTurn: (opts: {
    host_id?: string;
    reservation_id: string;
    status: "committed" | "interrupted" | "failed" | "released";
    outcome?: string;
  }) => Promise<SiteFundedCodexReservation>;
  getSiteFundedCodexPoolStatus: (opts: {
    host_id?: string;
  }) => Promise<SiteFundedCodexPoolStatus[]>;
  getManagedRootfsReleaseArtifact: (opts: {
    host_id?: string;
    image: string;
  }) => Promise<RootfsReleaseArtifactAccess>;
  recordManagedRootfsReleaseReplica: (opts: {
    host_id?: string;
    image: string;
    upload: Extract<RootfsUploadedArtifactResult, { backend: "rustic" }>;
  }) => Promise<{
    artifact_id: string;
    release_id: string;
    content_key: string;
    backend: string;
    region?: string | null;
    artifact_path: string;
    artifact_sha256: string;
    artifact_bytes: number;
    status: string;
  }>;
  listManagedRootfsReleaseLifecycle: (opts: {
    host_id?: string;
    images: string[];
  }) => Promise<HostManagedRootfsReleaseLifecycle[]>;
  issueProjectHostAuthToken: (opts: {
    account_id?: string;
    host_id: string;
    project_id?: string;
    public_directory_share_id?: string;
    ttl_seconds?: number;
  }) => Promise<{
    host_id: string;
    token: string;
    expires_at: number;
  }>;
  // A short-lived link to a project file on the project's content origin,
  // or why there is none (then the caller falls back).
  issueProjectContentUrl: (opts: {
    account_id?: string;
    project_id: string;
    path: string;
  }) => Promise<
    | { url: string; expires_at: number }
    | {
        unavailable:
          | "off"
          | "no-host"
          | "host-not-ready"
          | "other-bay"
          | "no-access";
      }
  >;
  // A short-lived, single-use link that opens a project's web server or app
  // on its own app origin, or why there is none (then the caller falls back).
  issueProjectAppUrl: (opts: {
    account_id?: string;
    project_id: string;
    // /<project_id>/port/<n>/..., /proxy/..., /server/<name>/..., /apps/<id>/...
    // or an app's own base path (then app_id is required).
    path: string;
    app_id?: string;
    // The app runs without a base URL: open it at the root of its origin.
    root?: boolean;
  }) => Promise<
    | { url: string; expires_at: number }
    | {
        unavailable:
          | "off"
          | "no-host"
          | "host-not-ready"
          | "other-bay"
          | "no-access";
      }
  >;
  // The same for the app framed by the site (a chat card): a single-use
  // link to the app's /_af/, which sets a partitioned frame session.
  issueProjectAppFrameUrl: (opts: {
    account_id?: string;
    project_id: string;
    path: string;
    app_id?: string;
    // The app runs without a base URL: open it at the root of its origin.
    root?: boolean;
  }) => Promise<
    | { url: string; expires_at: number }
    | {
        unavailable:
          | "off"
          | "no-host"
          | "host-not-ready"
          | "other-bay"
          | "no-access";
      }
  >;
  // "Revoke content links": every content link of the project issued before
  // stops working.  Owners and collaborators.
  revokeProjectContentLinks: (opts: {
    account_id?: string;
    project_id: string;
  }) => Promise<{ content_epoch: number; host_synced: boolean }>;
  issueProjectHostAgentAuthToken: (opts: {
    host_id?: string;
    account_id: string;
    project_id: string;
    ttl_seconds?: number;
    session_id?: string;
  }) => Promise<{
    host_id: string;
    token: string;
    expires_at: number;
  }>;

  createHost: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    name: string;
    region: string;
    size: string;
    gpu?: boolean;
    funding_mode?: HostFundingMode;
    pricing_model?: HostPricingModel;
    interruption_restore_policy?: HostInterruptionRestorePolicy;
    start_after_create?: boolean;
    machine?: HostMachine;
  }) => Promise<Host>;

  startHost: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
  }) => Promise<HostLroResponse>;
  stopHost: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    skip_backups?: boolean;
  }) => Promise<HostLroResponse>;
  restartHost: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    mode?: "reboot" | "hard";
  }) => Promise<HostLroResponse>;
  drainHost: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    dest_host_id?: string;
    force?: boolean;
    allow_offline?: boolean;
    parallel?: number;
  }) => Promise<HostLroResponse>;
  forceDeprovisionHost: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
  }) => Promise<HostLroResponse>;
  ensureHostOwnerSshTrust: (opts: {
    account_id?: string;
    id: string;
  }) => Promise<HostOwnerSshTrustResult>;
  rehomeHost: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    dest_bay_id: string;
    reason?: string | null;
    campaign_id?: string | null;
  }) => Promise<HostRehomeResponse>;
  getHostRehomeOperation: (opts: {
    account_id?: string;
    op_id: string;
  }) => Promise<HostRehomeOperationSummary | null>;
  reconcileHostRehome: (opts: {
    account_id?: string;
    op_id: string;
  }) => Promise<HostRehomeResponse>;
  refreshHostCloudState: (opts: {
    account_id?: string;
    id: string;
    confirm_missing?: boolean;
  }) => Promise<HostCloudRefreshResult>;
  listHostCloudOrphans: (opts: {
    account_id?: string;
    provider: string;
  }) => Promise<HostCloudOrphansResult>;
  removeSelfHostConnector: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
  }) => Promise<HostLroResponse>;
  renameHost: (opts: {
    account_id?: string;
    id: string;
    name: string;
  }) => Promise<Host>;
  setHostStar: (opts: {
    account_id?: string;
    id: string;
    starred: boolean;
  }) => Promise<void>;
  updateHostMachine: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    cloud?: HostMachine["cloud"];
    cpu?: number;
    ram_gb?: number;
    disk_gb?: number;
    disk_type?: HostMachine["disk_type"];
    shared_disk_gb?: number;
    shared_disk_type?: HostMachine["shared_disk_type"];
    delete_shared_scratch?: boolean;
    machine_type?: HostMachine["machine_type"];
    gpu_type?: HostMachine["gpu_type"];
    gpu_count?: number;
    storage_mode?: HostMachine["storage_mode"];
    boot_disk_gb?: number;
    self_host_ssh_target?: string;
    region?: string;
    zone?: string;
    auto_grow_enabled?: boolean;
    auto_grow_max_disk_gb?: number;
    auto_grow_growth_step_gb?: number;
    auto_grow_min_grow_interval_minutes?: number;
    shared_scratch_auto_grow_enabled?: boolean;
    shared_scratch_auto_grow_max_disk_gb?: number;
    shared_scratch_auto_grow_growth_step_gb?: number;
    shared_scratch_auto_grow_min_grow_interval_minutes?: number;
    funding_mode?: HostFundingMode;
    pricing_model?: HostPricingModel;
    interruption_restore_policy?: HostInterruptionRestorePolicy;
    timeout?: number;
  }) => Promise<Host>;
  setHostDeletionProtection: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    enabled: boolean;
  }) => Promise<Host>;
  upgradeHostSoftware: (opts: {
    account_id?: string;
    id: string;
    targets: HostSoftwareUpgradeTarget[];
    base_url?: string;
    align_runtime_stack?: boolean;
    record_runtime_deployments?: boolean;
  }) => Promise<HostLroResponse>;
  reconcileHostSoftware: (opts: {
    account_id?: string;
    id: string;
    force_bootstrap?: boolean;
    bootstrap_scope?: HostBootstrapReconcileScope;
  }) => Promise<HostLroResponse>;
  setHostPublicRouteMode: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    mode: HostPublicRouteMode;
  }) => Promise<HostLroResponse>;
  // Admin: move a host to another zone and/or machine type, keeping its data
  // disk (snapshot and restore across zones). Projects see a maintenance banner.
  relocateHost: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    zone?: string;
    machine_type?: string;
    expected_minutes?: number;
    message?: string;
    skip_backups?: boolean;
    keep_snapshot?: boolean;
  }) => Promise<HostLroResponse>;
  // Admin: announce (or clear) a scheduled maintenance window for a host.
  // Clearing a relocation's fence requires fresh second-factor auth.
  setHostMaintenanceNotice: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    scheduled_for?: string;
    expected_minutes?: number;
    message?: string;
    clear?: boolean;
  }) => Promise<HostMaintenanceNotice | null>;
  getHostManagedComponentStatus: (opts: {
    account_id?: string;
    id: string;
  }) => Promise<HostManagedComponentStatus[]>;
  rolloutHostManagedComponents: (opts: {
    account_id?: string;
    id: string;
    components: ManagedComponentKind[];
    desired_version?: string;
    record_runtime_deployments?: boolean;
    base_url?: string;
    reason?: string;
  }) => Promise<HostLroResponse>;
  upgradeHostConnector: (opts: {
    account_id?: string;
    id: string;
    version?: string;
  }) => Promise<void>;
  deleteHost: (opts: {
    account_id?: string;
    browser_id?: string | null;
    session_hash?: string | null;
    id: string;
    skip_backups?: boolean;
  }) => Promise<HostLroResponse>;
}
