/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type {
  CloudHomeRepairHold,
  CloudHomeSaveOutcomeRange,
} from "@cocalc/util/compute/cloud-home-save";
import {
  authFirstRequireAccount,
  authFirstRequireHost,
  authFirstRequireComputeProject,
  authFirstRequireAccountOrComputeProject,
  authFirstRequireAccountOrComputeAgent,
} from "./util";
import type { HostCatalog } from "./hosts";
import type {
  CourseVmFundingSource,
  ComputeVmFundingStatus,
} from "@cocalc/util/compute-vm-funding";
import type { VmPersonalFundingApi } from "@cocalc/util/compute-vm-funding";
import type { VolumePersonalFundingApi } from "@cocalc/util/compute-volume-personal-funding";
import type { ComputeVolumeFundingStatus } from "@cocalc/util/compute-volume-funding";

export const COMPUTE_AGENT_GRANTS_PROJECT_DETAIL_FIELD = "compute_agent_grants";

export type ComputeVmPricingModel = "spot" | "on_demand";
export type ComputeVmDesiredState = "running" | "stopped" | "deleted";
export type ComputeVmProviderState =
  | "missing"
  | "starting"
  | "running"
  | "stopped"
  | "error"
  | "unknown";
export type { ManagedComputeProviderId } from "@cocalc/util/compute-vm-providers";
import type { ManagedComputeProviderId } from "@cocalc/util/compute-vm-providers";
export type ManagedComputeOperatingSystem = "linux" | "windows";
export type ManagedComputeVolumeDiskType =
  | "balanced"
  | "ssd"
  | "ssd_io_m3"
  | "standard";
export type ManagedComputeFundingMode =
  | "site-funded"
  | "account-postpaid"
  | "account-prepaid";

export interface ComputeEgressSummary {
  current_month_bytes: number;
  current_month_cost_usd: string;
  lifetime_bytes: number;
  lifetime_cost_usd: string;
  unit_price_per_gb_usd: string;
  free: boolean;
  updated_at?: string | Date | null;
  complete_through?: string | Date | null;
  stale: boolean;
  error?: string | null;
}

/** A provider quota allowance in one region, e.g. Nebius
 * compute.instance.non-gpu.vcpu in eu-north1: limit 0, usage 0. */
export interface ComputeProviderQuota {
  provider: ManagedComputeProviderId;
  region: string;
  name: string;
  /** undefined when the provider reports no limit */
  limit?: number;
  usage: number;
  /** limit - usage, when there is a limit */
  available?: number;
  state: string;
  unit: string;
  description: string;
}

export interface ComputeOrphan {
  id: string;
  provider: ManagedComputeProviderId | "cloudflare";
  resource_type: "instance" | "boot_disk" | "address" | "dns_record";
  resource_id: string;
  resource_name?: string | null;
  region?: string | null;
  zone?: string | null;
  state: string;
  observation_count: number;
  first_seen_at: string | Date;
  last_seen_at: string | Date;
  stopped_at?: string | Date | null;
  eligible_delete_at?: string | Date | null;
  resolved_at?: string | Date | null;
  last_error?: string | null;
  metadata: Record<string, any>;
}

export interface ComputeAgentGrant {
  grant_id: string;
  owner_account_id: string;
  project_id: string;
  turn_id: string;
  session_id: string;
  issued_by_account_id: string;
  allowed_actions: string[];
  allowed_vm_ids: string[];
  allow_create: boolean;
  allowed_providers: string[];
  allowed_machine_classes: string[];
  funding_mode?: ManagedComputeFundingMode | null;
  max_active_vms: number;
  max_hourly_usd: number;
  max_total_authorized_usd: number;
  max_ttl_minutes: number;
  expires_at: string | Date;
  revoked_at?: string | Date | null;
  created_at: string | Date;
  last_used_at?: string | Date | null;
  metadata: Record<string, any>;
}

export interface ComputeVm {
  funding_status?: ComputeVmFundingStatus;
  id: string;
  name: string;
  owner_account_id: string;
  owning_bay_id: string;
  project_id?: string | null;
  provider: ManagedComputeProviderId;
  operating_system: ManagedComputeOperatingSystem;
  operating_system_version: string;
  os_license_hourly_price: string;
  region: string;
  zone?: string | null;
  architecture: "x86_64" | "arm64";
  machine_type: string;
  cpu: number;
  ram_gb: number;
  gpu_type?: string | null;
  gpu_count: number;
  provider_spec: Record<string, any>;
  funding_mode: ManagedComputeFundingMode;
  desired_pricing_model: ComputeVmPricingModel;
  effective_pricing_model: ComputeVmPricingModel;
  boot_disk_gb: number;
  boot_disk_id: string;
  home_volume_id?: string | null;
  state: string;
  desired_state: ComputeVmDesiredState;
  provider_state?: ComputeVmProviderState;
  provider_observed_at?: string | Date | null;
  provider_checked_at?: string | Date | null;
  provider_observation_error?: string | null;
  instance_generation: number;
  current_instance_timing?: ComputeVmInstanceTiming | null;
  provider_instance_id: string;
  public_address_id?: string | null;
  public_address_state: string;
  public_ip?: string | null;
  /** SSH port at public_ip; null means 22 */
  public_ssh_port?: number | null;
  public_hostname: string;
  dns_state: string;
  dns_error?: string | null;
  public_ports: number[];
  ssh_alias: string;
  egress_summary: ComputeEgressSummary;
  private_ip?: string | null;
  internal_hostname?: string | null;
  ssh_user: string;
  created_at: string | Date;
  updated_at: string | Date;
  ready_at?: string | Date | null;
  expires_at?: string | Date | null;
  stop_at?: string | Date | null;
  stop_after_minutes?: number | null;
  stop_generation?: number;
  stopped_at?: string | Date | null;
  deleted_at?: string | Date | null;
  allow_on_demand_fallback: boolean;
  authorized_fallback_hours: number;
  spot_hourly_price: string;
  on_demand_hourly_price: string;
  authorized_cost: string;
  accrued_cost: string;
  billing_state: string;
  spot_recovery_policy: Record<string, any>;
  spot_recovery_state: Record<string, any>;
  error?: string | null;
  metadata: Record<string, any>;
  /** Only for a VM whose /home is in cloud storage (metadata.cloud_home). */
  cloud_home_status?: ComputeVmCloudHomeStatus | null;
  /** Only in saveCloudHome's result: the save request's sequence number.
   * The request is done once cloud_home_status.save_done_seq reaches it;
   * cloud_home_status.save_done_ok then says whether that save succeeded. */
  cloud_home_save_seq?: number;
}

/** A safe summary of a cloud /home VM's home volume: times, sizes and a
 * short sanitized error; never credentials, bucket or repository details. */
export interface ComputeVmCloudHomeStatus {
  /** the last successful save (a save that found nothing new counts) */
  last_save_at: string | Date | null;
  /** how long it took */
  last_save_ms: number | null;
  /** bytes it added */
  last_save_bytes: number | null;
  last_restore_at: string | Date | null;
  /** a save work item is queued or running */
  saving: boolean;
  /** the last save or restore failed with this (sanitized, short) message;
   * cleared by the next success */
  error: string | null;
  /** a stop of the current server waits for the owner, because its final
   * save of /home: kept failing for 30 minutes ("budget", still retried),
   * found someone else's save ("stale"), needs an operator ("repair"), or
   * can't be done safely ("unsaved"). The VM keeps running and billed; the
   * owner may choose compute.stopVmDiscardUnsaved. */
  stop_waiting_for_owner?: "stale" | "repair" | "unsaved" | "budget" | null;
  /** restoring /home failed on the current server: the VM was stopped,
   * and starting it again retries */
  restore_failed?: boolean;
  /** failed restores since the last successful one */
  restore_failures?: number;
  /** "Save /home now" requests so far (a sequence number per VM's home
   * volume; saveCloudHome returns the one it made) */
  save_request_seq?: number;
  /** the latest request that a finished save covered (a save covers every
   * request made before it started reading /home) */
  save_done_seq?: number;
  /** whether the save that covered save_done_seq succeeded (null: none yet) */
  save_done_ok?: boolean | null;
  /** the outcomes of the last finished saves, by the requests each covered
   * (a request's outcome is the one of the save that first covered it; see
   * cloudHomeSaveRequestOutcome in @cocalc/util/compute/cloud-home-save) */
  save_outcomes?: CloudHomeSaveOutcomeRange[];
  /** saving /home is held until CoCalc repairs its saved copy (a save
   * never ends this); the owner's text is cloudHomeRepairHoldText */
  save_held?: CloudHomeRepairHold | null;
  /** the VM is running and /home hasn't been saved successfully for more
   * than two periodic save intervals (since the later of the last save and
   * the last restore): work since then is at risk if the server is lost */
  save_overdue?: boolean;
}

/** An admin's dry run of a cloud /home volume's HEAD repair. */
export interface CloudVolumeRepairPlan {
  plan_id: string;
  volume_id: string;
  vm_id: string;
  owning_bay_id: string;
  state: "queued" | "running" | "done";
  outcome:
    | "ok"
    | "nothing-to-repair"
    | "unverified"
    | "ambiguous"
    | "verify-failed"
    | "refused"
    | "error"
    | null;
  /** the volume's repair revision at the request (a decimal string) */
  revision: string;
  head_found: {
    state: string;
    snapshot_id?: string;
    generation?: number;
  } | null;
  /** how the candidates were verified ("full") */
  verify: "full" | null;
  chosen: { snapshot_id: string; time: string } | null;
  candidates: { snapshot_id: string; time: string }[] | null;
  would_set: { snapshot_id: string; generation: number } | null;
  error: string | null;
  created: string | Date;
  finished_at: string | Date | null;
  expires: string | Date | null;
  /** applying a plan isn't available in this version */
  apply: "unavailable";
}

/** A cloud /home volume without a live VM, as listed for its owner: kept
 * when its VM was deleted, or being deleted. Never credentials, bucket or
 * repository details. */
export interface ComputeCloudVolume {
  id: string;
  role: "home" | "ckpt" | "base";
  /** kept: detached and readable, billed as storage; deleting:
   * crypto-shredded (the hub's copy of its key deleted), its stored bytes
   * removed within 7 days */
  state: "kept" | "deleting";
  owning_bay_id: string;
  /** the VM it belonged to */
  vm_id: string | null;
  vm_name: string | null;
  detached_at: string | Date | null;
  /** its last save */
  last_save_at: string | Date | null;
  created_at: string | Date | null;
  delete_requested_at: string | Date | null;
  /** deleting, but some stored bytes are still locked (retried daily) */
  cleanup_waiting: boolean;
  /** Legacy: kept volumes no longer expire (see docs: Deletion), so this
   * is always null now. */
  expires_at?: string | Date | null;
  /** Legacy: always null (nothing to renew). */
  renew_days?: number | null;
  /** its place in the list (opaque): `after` for the next page */
  cursor?: string;
}

export interface ComputeVmInstanceTiming {
  generation: number;
  created_at: string | Date;
  running_at?: string | Date | null;
  ready_at?: string | Date | null;
}

export interface CreateComputeVmRequest {
  funding_source?: CourseVmFundingSource;
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  project_id?: string;
  name: string;
  provider: ManagedComputeProviderId;
  operating_system?: ManagedComputeOperatingSystem;
  architecture?: "x86_64" | "arm64";
  region: string;
  zone?: string;
  machine_type: string;
  gpu_type?: string;
  gpu_count?: number;
  provider_spec?: Record<string, any>;
  pricing_model: ComputeVmPricingModel;
  allow_on_demand_fallback?: boolean;
  ttl_minutes?: number | null;
  // Omitted: six hours for new VMs. Null: explicitly disable scheduled stop.
  stop_after_minutes?: number | null;
  boot_disk_gb?: number;
  home_volume?: string;
  /** no /home volume on a provider whose stop deletes the boot disk: /home
   * is erased at every stop. Must be explicit (homeVolume "recommended"). */
  temporary_home?: boolean;
  /** no /home volume: /home is saved to the site's cloud storage every 15
   * minutes and before every stop, and restored at every start. Its stop
   * deletes the server and its boot disk on every provider (on Nebius too,
   * whose other VMs keep the boot disk). Only for providers in the
   * catalog's cloud_home_providers. */
  cloud_home?: boolean;
  /** cloud /home only: the Cloudflare R2 region its storage is in (one of
   * the catalog's cloud_home_regions). Omitted: the region nearest the VM.
   * Fixed for the volume's life. */
  cloud_home_region?: string;
  expected_home_volume_funding_version?: string;
  funding_mode?: ManagedComputeFundingMode;
  ssh_public_key?: string;
  configure_project_ssh?: boolean;
  idempotency_key: string;
}

export interface ComputeVmProjectAccess {
  vm_id: string;
  project_id: string;
  owner_account_id: string;
  owning_bay_id: string;
  access_level: "connect";
  state: "pending" | "ready" | "degraded" | "revoking" | "revoked";
  created_by_account_id?: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  revoked_at?: string | Date | null;
  error?: string | null;
  metadata: Record<string, any>;
}

export interface ComputeVmSshKey {
  fingerprint: string;
  key_type: string;
  comment?: string;
  ssh_public_key: string;
}

export interface ComputeVolume {
  funding_source?: ComputeVolumeFundingStatus["source"];
  funding_status?: ComputeVolumeFundingStatus;
  id: string;
  name: string;
  owner_account_id: string;
  owning_bay_id: string;
  project_id?: string | null;
  provider: ManagedComputeProviderId;
  region: string;
  zone?: string | null;
  role: "home";
  funding_mode: ManagedComputeFundingMode;
  provider_spec: Record<string, any>;
  disk_type: ManagedComputeVolumeDiskType;
  filesystem: "ext4";
  size_gb: number;
  desired_size_gb: number;
  effective_size_gb: number;
  provider_disk_id: string;
  state: string;
  desired_state: "ready" | "deleted";
  attached_vm_id?: string | null;
  attachment_generation: number;
  attachment_state: "detached" | "reserved" | "attached" | "unknown";
  created_at: string | Date;
  updated_at: string | Date;
  ready_at?: string | Date | null;
  resized_at?: string | Date | null;
  detached_at?: string | Date | null;
  deleted_at?: string | Date | null;
  monthly_price_per_gb: string;
  authorized_monthly_cost: string;
  billing_state: string;
  error?: string | null;
  metadata: Record<string, any>;
}

export interface CreateComputeVolumeRequest {
  funding_source?: CourseVmFundingSource;
  accept_course_retention?: boolean;
  account_id?: string;
  browser_id?: string;
  session_hash?: string;
  project_id?: string;
  name: string;
  provider: ManagedComputeProviderId;
  region: string;
  zone?: string;
  size_gb: number;
  funding_mode?: ManagedComputeFundingMode;
  provider_spec?: Record<string, any>;
  idempotency_key: string;
}

export interface ComputeCatalog {
  // True only when sponsored volume creation, retention and review fencing work.
  sponsored_home_volumes?: boolean;
  providers: ManagedComputeProviderId[];
  provider_catalogs: Partial<Record<ManagedComputeProviderId, HostCatalog>>;
  /** Providers whose catalog failed to load (e.g. a rejected API key): they
   * are left out of providers, and the others still work. */
  provider_errors?: Partial<Record<ManagedComputeProviderId, string>>;
  /** Providers on which a VM may keep /home in the site's cloud storage
   * (empty unless the site has cloud /home set up). */
  cloud_home_providers?: ManagedComputeProviderId[];
  /** The R2 regions whose cloud /home storage is verified: where a new
   * cloud /home may be kept (a VM's default is the one nearest it). */
  cloud_home_regions?: string[];
  funding_modes: Array<{
    value: ManagedComputeFundingMode;
    label: string;
    allowed: boolean;
    reason?: string;
  }>;
  default_funding_mode: ManagedComputeFundingMode;
  operating_systems: Array<{
    value: ManagedComputeOperatingSystem;
    label: string;
    providers: ManagedComputeProviderId[];
    architectures: Array<"x86_64" | "arm64">;
    versions: string[];
    minimum_boot_disk_gb: number;
    license_per_vcpu_hourly_usd: string;
  }>;
  defaults: {
    provider: ManagedComputeProviderId;
    operating_system: ManagedComputeOperatingSystem;
    architecture: "x86_64" | "arm64";
    region: string;
    zone: string;
    machine_type: string;
    ttl_minutes?: number | null;
    boot_disk_gb: number;
  };
  limits: {
    max_active_per_account: number;
    max_ttl_minutes: number;
    max_boot_disk_gb: number;
    max_volume_gb: number;
  };
}

export interface PrepareComputeWindowsRdpResult {
  id: string;
  name: string;
  hostname: string;
  ssh_user: string;
  windows_user: string;
  windows_password: string;
  remote_port: 3389;
}

export const compute = {
  previewVolumePersonalFunding: authFirstRequireAccount,
  proposeVolumePersonalFunding: authFirstRequireAccount,
  getVolumePersonalFunding: authFirstRequireAccount,
  switchVolumePersonalFunding: authFirstRequireAccount,
  clearVolumePersonalFunding: authFirstRequireAccount,
  previewVmPersonalFunding: authFirstRequireAccount,
  proposeVmPersonalFunding: authFirstRequireAccount,
  getVmPersonalFunding: authFirstRequireAccount,
  clearVmPersonalFunding: authFirstRequireAccount,
  switchVmPersonalFunding: authFirstRequireAccount,
  getCatalog: authFirstRequireAccountOrComputeAgent,
  createVm: authFirstRequireAccountOrComputeAgent,
  listVms: authFirstRequireAccount,
  getVm: authFirstRequireAccount,
  listProjectVms: authFirstRequireAccountOrComputeProject,
  getProjectVm: authFirstRequireAccountOrComputeProject,
  authorizeSshKey: authFirstRequireAccount,
  listVmSshKeys: authFirstRequireAccount,
  revokeSshKey: authFirstRequireAccount,
  listVmProjectAccess: authFirstRequireAccount,
  grantVmProjectAccess: authFirstRequireAccount,
  revokeVmProjectAccess: authFirstRequireAccount,
  prepareWindowsRdp: authFirstRequireAccount,
  authorizeProjectSshKey: authFirstRequireComputeProject,
  authorizeProjectSshKeyFromHost: authFirstRequireHost,
  startVm: authFirstRequireAccountOrComputeAgent,
  stopVm: authFirstRequireAccountOrComputeAgent,
  saveCloudHome: authFirstRequireAccount,
  stopVmDiscardUnsaved: authFirstRequireAccount,
  deleteVm: authFirstRequireAccountOrComputeAgent,
  listCloudVolumes: authFirstRequireAccount,
  deleteCloudVolume: authFirstRequireAccount,
  planCloudVolumeRepair: authFirstRequireAccount,
  settleNeverCreatedCloudVolume: authFirstRequireAccount,
  getCloudVolumeRepairPlan: authFirstRequireAccount,
  applyCloudVolumeRepairPlan: authFirstRequireAccount,
  renewCloudVolume: authFirstRequireAccount,
  setVmTtl: authFirstRequireAccountOrComputeAgent,
  recoverCourseVmDeadline: authFirstRequireAccount,
  setVmFundingMode: authFirstRequireAccountOrComputeAgent,
  setVmMachineType: authFirstRequireAccountOrComputeAgent,
  setVmPricingModel: authFirstRequireAccountOrComputeAgent,
  createVolume: authFirstRequireAccountOrComputeAgent,
  listVolumes: authFirstRequireAccount,
  getVolume: authFirstRequireAccount,
  listProjectVolumes: authFirstRequireAccountOrComputeProject,
  getProjectVolume: authFirstRequireAccountOrComputeProject,
  resizeVolume: authFirstRequireAccountOrComputeAgent,
  setVolumeFundingMode: authFirstRequireAccountOrComputeAgent,
  deleteVolume: authFirstRequireAccountOrComputeAgent,
  listAgentGrants: authFirstRequireAccount,
  approveAgentGrant: authFirstRequireAccount,
  revokeAgentGrant: authFirstRequireAccount,
  listOrphans: authFirstRequireAccount,
  resolveOrphan: authFirstRequireAccount,
  listProviderQuotas: authFirstRequireAccount,
};

export interface ComputeApi
  extends VmPersonalFundingApi, VolumePersonalFundingApi {
  getCatalog: (opts: { account_id?: string }) => Promise<ComputeCatalog>;
  createVm: (opts: CreateComputeVmRequest) => Promise<ComputeVm>;
  listVms: (opts: {
    account_id?: string;
    project_id?: string;
    include_deleted?: boolean;
  }) => Promise<ComputeVm[]>;
  getVm: (opts: {
    account_id?: string;
    id_or_name: string;
  }) => Promise<ComputeVm>;
  listProjectVms: (opts: {
    account_id?: string;
    host_id?: string;
    project_id?: string;
    include_deleted?: boolean;
  }) => Promise<ComputeVm[]>;
  getProjectVm: (opts: {
    account_id?: string;
    host_id?: string;
    project_id?: string;
    id_or_name: string;
  }) => Promise<ComputeVm>;
  authorizeSshKey: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    ssh_public_key: string;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  listVmSshKeys: (opts: {
    account_id?: string;
    id_or_name: string;
  }) => Promise<ComputeVmSshKey[]>;
  revokeSshKey: (opts: {
    account_id?: string;
    id_or_name: string;
    ssh_public_key: string;
    idempotency_key: string;
  }) => Promise<ComputeVmSshKey[]>;
  listVmProjectAccess: (opts: {
    account_id?: string;
    id_or_name?: string;
    include_revoked?: boolean;
  }) => Promise<ComputeVmProjectAccess[]>;
  grantVmProjectAccess: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    project_id: string;
    ssh_public_key?: string;
    idempotency_key: string;
  }) => Promise<ComputeVmProjectAccess>;
  revokeVmProjectAccess: (opts: {
    account_id?: string;
    id_or_name: string;
    project_id: string;
    idempotency_key: string;
  }) => Promise<ComputeVmProjectAccess>;
  prepareWindowsRdp: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
  }) => Promise<PrepareComputeWindowsRdpResult>;
  authorizeProjectSshKey: (opts: {
    project_id?: string;
    id_or_name: string;
    ssh_public_key: string;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  authorizeProjectSshKeyFromHost: (opts: {
    host_id?: string;
    project_id: string;
    id_or_name: string;
    ssh_public_key: string;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  startVm: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    // Omitted: reuse the saved choice; explicit values also update it.
    stop_after_minutes?: number | null;
    /** the boot disk size for this start: only for a stopped VM that gets a
     * new boot disk at every start, of a size it chooses (a cloud /home VM
     * on Nebius); it is kept for later starts and repriced */
    boot_disk_gb?: number;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  stopVm: (opts: {
    account_id?: string;
    id_or_name: string;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  /** Save a running cloud /home VM's /home now (queues the same save as the
   * periodic one, never deferred for a checkpoint; a save already queued
   * takes the request, one requested while a save runs runs after it).
   * Refused within 60 s of the last save attempt. Agents can't call it.
   * The result's cloud_home_save_seq identifies the request (see
   * ComputeVmCloudHomeStatus.save_done_seq). */
  saveCloudHome: (opts: {
    account_id?: string;
    id_or_name: string;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  /** "Stop and discard unsaved changes": for a cloud /home VM whose stop
   * waits for the owner (its final save of /home failed for 30 minutes,
   * found someone else's save, or needs an operator), delete its server
   * without saving. Changes to /home since the last save are lost. Owner
   * only, fresh auth required, recorded as an audit event. */
  stopVmDiscardUnsaved: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  /** Delete a VM. Deleting a VM with a cloud drive (/home in cloud
   * storage) deletes the drive: `cloud_home: "delete"` is required, from
   * the owner and from agents alike (an omitted value is refused). It
   * removes the live database's copy of the drive's key at once (in the
   * same transaction as the deletion); the stored bytes are cleaned up
   * afterward. "keep" was removed (Dec 2026) and is refused before
   * anything changes; it is still in the type only so that old clients get
   * that refusal. The same request again is a no-op; a delete of a VM whose
   * Keep was recorded before the removal is refused. */
  deleteVm: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    idempotency_key: string;
    cloud_home?: "delete" | "keep";
  }) => Promise<ComputeVm>;
  /** The caller's cloud /home volumes without a live VM (kept, or being
   * deleted), from every bay that owns one (each volume's owning bay is
   * authoritative). One page, newest first: pass the last volume's
   * `cursor` as `after` for the next (fewer than `limit` returned: the
   * end). `id`: just that volume. */
  listCloudVolumes: (opts: {
    account_id?: string;
    id?: string;
    after?: string;
    /** at most 500 (the default) */
    limit?: number;
  }) => Promise<ComputeCloudVolume[]>;
  /** Delete a kept cloud /home volume (owner only, fresh auth): the hub's
   * copy of its key is deleted at once, its stored bytes within 7 days.
   * Returns the first page of the new list. */
  deleteCloudVolume: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    idempotency_key: string;
  }) => Promise<ComputeCloudVolume[]>;
  /** Site admins only, fresh auth with a second factor: settle a volume
   * that never became ready and failed, and that the provider never
   * reported (no pending provider state, no recorded provider id), after the
   * admin has checked the provider that no disk was made for it. The volume
   * is recorded deleted and its funding settles (a course reservation is
   * released; nothing is charged). On the bay that owns it, addressed by
   * that bay and the volume's id; audited with the evidence. */
  settleNeverCreatedCloudVolume: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    bay_id: string;
    volume_id: string;
    /** what the admin checked: the volume's provider, region and provider
     * name, and when (ISO time, within the last 7 days) */
    evidence: {
      provider: string;
      region: string;
      searched: string;
      checked_at: string;
      note?: string;
    };
  }) => Promise<{
    volume_id: string;
    state: string;
    /** false: settled, its funding left to the recovery sweep */
    billing_closed: boolean;
  }>;
  /** Site admins only, fresh auth with a second factor: a dry run of the
   * repair of a cloud /home volume's saved copy (HEAD), on the bay that owns
   * it, addressed by that bay and the volume's id. Returns the plan
   * (queued); poll getCloudVolumeRepairPlan. */
  planCloudVolumeRepair: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    bay_id: string;
    volume_id: string;
  }) => Promise<CloudVolumeRepairPlan>;
  /** Site admins only, fresh auth with a second factor: a repair plan
   * (only the admin who asked for it). */
  getCloudVolumeRepairPlan: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    bay_id: string;
    volume_id: string;
    plan_id: string;
  }) => Promise<CloudVolumeRepairPlan>;
  /** Applying a repair plan: refused ("apply-unavailable") in this version. */
  applyCloudVolumeRepairPlan: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    bay_id: string;
    volume_id: string;
    plan_id: string;
  }) => Promise<never>;
  /** Legacy (owner only, fresh auth): kept volumes no longer expire (see
   * docs: Deletion); this only clears an expiry set before that. Returns
   * the first page of the list. */
  renewCloudVolume: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    idempotency_key: string;
  }) => Promise<ComputeCloudVolume[]>;
  setVmTtl: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    ttl_minutes?: number | null;
    extend_minutes?: number;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  /** A course VM whose deletion deadline passed: its course payer (or an
   * admin) gives it a new deadline within the course funding. On the VM's
   * owning bay only, for now. */
  recoverCourseVmDeadline: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id: string;
    until?: string | null;
    idempotency_key: string;
  }) => Promise<{ id: string; expires_at: string | null }>;
  setVmFundingMode: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    funding_mode: ManagedComputeFundingMode;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  setVmMachineType: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    machine_type: string;
    /** another region: only for a stopped VM whose /home is in cloud
     * storage (nothing of it is tied to a location) */
    region?: string;
    /** another provider: only for such a VM, and only among the providers
     * that offer cloud /home on this site; machine_type and region are then
     * the new provider's */
    provider?: ManagedComputeProviderId;
    /** the boot disk size: only for a VM that gets a new boot disk at
     * every start, of a size it chooses (a cloud /home VM on Nebius) */
    boot_disk_gb?: number;
    /** the machine type's provider platform (a Nebius preset name can be
     * offered on several): only for such a VM; otherwise a VM keeps its
     * platform */
    provider_platform?: string;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  setVmPricingModel: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    pricing_model: ComputeVmPricingModel;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  createVolume: (opts: CreateComputeVolumeRequest) => Promise<ComputeVolume>;
  listVolumes: (opts: {
    account_id?: string;
    project_id?: string;
    include_deleted?: boolean;
  }) => Promise<ComputeVolume[]>;
  getVolume: (opts: {
    account_id?: string;
    id_or_name: string;
  }) => Promise<ComputeVolume>;
  listProjectVolumes: (opts: {
    account_id?: string;
    host_id?: string;
    project_id?: string;
    include_deleted?: boolean;
  }) => Promise<ComputeVolume[]>;
  getProjectVolume: (opts: {
    account_id?: string;
    host_id?: string;
    project_id?: string;
    id_or_name: string;
  }) => Promise<ComputeVolume>;
  resizeVolume: (opts: {
    expected_funding_version?: string;
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    size_gb: number;
    funding_mode?: ManagedComputeFundingMode;
    idempotency_key: string;
  }) => Promise<ComputeVolume>;
  setVolumeFundingMode: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    funding_mode: ManagedComputeFundingMode;
    idempotency_key: string;
  }) => Promise<ComputeVolume>;
  deleteVolume: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    confirm_name: string;
    idempotency_key: string;
  }) => Promise<ComputeVolume>;
  listAgentGrants: (opts: {
    account_id?: string;
    project_id: string;
    include_expired?: boolean;
  }) => Promise<ComputeAgentGrant[]>;
  // operation_id and request_revision name the pending request the owner
  // reviewed (metadata.pending_request); a replaced request is refused
  approveAgentGrant: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    grant_id: string;
    operation_id: string;
    request_revision: string;
  }) => Promise<ComputeAgentGrant>;
  revokeAgentGrant: (opts: {
    account_id?: string;
    grant_id: string;
  }) => Promise<void>;
  listOrphans: (opts: {
    account_id?: string;
    include_resolved?: boolean;
  }) => Promise<ComputeOrphan[]>;
  resolveOrphan: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    orphan_id: string;
    action: "stop" | "delete" | "ignore";
  }) => Promise<ComputeOrphan>;
  // admin only: the provider's quota allowances of this site's account, read
  // now (e.g. Nebius compute.instance.non-gpu.vcpu per region)
  listProviderQuotas: (opts: {
    account_id?: string;
    provider: ManagedComputeProviderId;
  }) => Promise<ComputeProviderQuota[]>;
}
