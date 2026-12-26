/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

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

export interface ComputeOrphan {
  id: string;
  provider: "gcp" | "nebius" | "cloudflare";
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

/** A VM's server that nobody may touch before an admin has looked at it */
export interface HeldComputeServer {
  vm_id: string;
  vm_name: string;
  owner_account_id: string;
  provider: string;
  region: string;
  volume_id: string;
  /** "deleting": it can't be saved any more */
  volume_state: string;
  /** `<vm id>:g<generation>` */
  instance: string;
  since: string;
  /** what on the server isn't as recorded */
  why: string;
  /** an admin has said so, and it isn't done yet */
  decided: "keep" | null;
  /** by the provider's last answer: then only its disk costs something */
  off: boolean;
  /** while it isn't off */
  usd_per_hour: number | null;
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

/** The /home of a VM whose files are kept in CoCalc's storage: how its saves go. */
export interface ComputeVmCloudHome {
  /** null: nothing was ever saved */
  last_good_save_at: string | Date | null;
  /** the VM runs with it now. The rest is about that server, except changes_lost. */
  on_server: boolean;
  /** from the first failed save on; null: the last one worked */
  failing_since: string | Date | null;
  why: string | null;
  /** who has to do something before a save is worth another try */
  waits_for: "owner" | "operator" | null;
  /** that doesn't pass by itself, or hasn't, or nothing was saved for hours */
  lasting: boolean;
  /** the owner asked for a save, and none has been tried since */
  save_requested: boolean;
  /** null: not by itself */
  next_save_at: string | Date | null;
  /** the VM is to be stopped, and /home is saved before that */
  stop: {
    /** for stopVmWithoutSaving */
    id: string;
    /** that save fails, or doesn't get done: the VM runs on, and is charged */
    fails: boolean;
    /** it failed, but /home was saved since, and it is tried again now */
    saved: boolean;
    /** the owner has agreed to a stop without it */
    agreed: boolean;
    /** nobody pays for the VM: it will be stopped in any case */
    unpaid: boolean;
  } | null;
  /** it was stopped without that save */
  changes_lost: boolean;
  /** its files are copied to a new server, or that failed: the VM is stopped then, and
   * the files that were saved are as they were */
  restore: "running" | "failed" | null;
  /** what it was charged for last, with all saves that are kept; null: not measured yet */
  stored_bytes: number | null;
  stored_bytes_at: string | Date | null;
  /** for that size, at the present price; null: it isn't measured, or there is no price */
  usd_per_month: string | null;
  /** the next start would need a larger disk */
  needs_larger_disk: {
    home_bytes: number;
    needed_bytes: number;
    room_bytes: number;
  } | null;
}

export interface ComputeVm {
  /** only if it has one */
  cloud_home?: ComputeVmCloudHome;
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
  /** asked to stop long ago, but the provider hasn't confirmed it: it can be
   * stopped again */
  stop_unconfirmed?: boolean;
  /** to be deleted automatically, but the provider hasn't stopped it, and a
   * volume is kept: it waits, unless someone deletes it */
  delete_waits_for_stop?: boolean;
  /** to be deleted, but at the last try the provider refused, or didn't confirm it:
   * `error` says so, and what its owner is charged */
  delete_failed?: boolean;
  /** ... for so long that its owner is asked to make a support request */
  delete_needs_support?: boolean;
  /** ... and its owner can start it instead, which ends the delete */
  delete_cancelable?: boolean;
  instance_generation: number;
  current_instance_timing?: ComputeVmInstanceTiming | null;
  provider_instance_id: string;
  public_address_id?: string | null;
  public_address_state: string;
  public_ip?: string | null;
  public_hostname: string;
  dns_state: string;
  dns_error?: string | null;
  public_ports: number[];
  ssh_alias: string;
  /** listProjectVms only: whether this project's SSH access is set up */
  project_access_state?: "pending" | "ready" | "degraded" | null;
  egress_summary: ComputeEgressSummary;
  private_ip?: string | null;
  internal_hostname?: string | null;
  ssh_user: string;
  created_at: string | Date;
  updated_at: string | Date;
  ready_at?: string | Date | null;
  expires_at?: string | Date | null;
  /** When CoCalc deletes it: at expires_at, or before if its owner's account can't
   * pay for it and they were told. */
  deletes_at?: string | null;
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
}

export interface ComputeVmInstanceTiming {
  generation: number;
  created_at: string | Date;
  running_at?: string | Date | null;
  ready_at?: string | Date | null;
}

export interface CreateComputeVmRequest {
  funding_source?: CourseVmFundingSource;
  /** With funding_source: the version of the terms (COURSE_RETENTION_AGREEMENT)
   * that was shown and accepted. */
  accept_course_retention?: number;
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
  expected_home_volume_funding_version?: string;
  /** Keep /home/user on a cloud drive, and nothing else: a stop deletes the VM's server
   * with its disk. Only as the catalog offers it (ComputeCatalog.cloud_home). */
  cloud_home?: boolean;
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
  /** When CoCalc deletes it, as its owner's account can't pay for it and they were
   * told. */
  deletes_at?: string | null;
  deleted_at?: string | Date | null;
  monthly_price_per_gb: string;
  authorized_monthly_cost: string;
  billing_state: string;
  error?: string | null;
  metadata: Record<string, any>;
}

export interface CreateComputeVolumeRequest {
  funding_source?: CourseVmFundingSource;
  /** as for a VM */
  accept_course_retention?: number;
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

/** A cloud drive for the /home of a new VM, as this account may have it. */
export interface ComputeCloudHomeOffer {
  providers: ManagedComputeProviderId[];
  /** of what is stored: compressed, with the older saves that are kept */
  usd_per_gb_month: string;
  /** of the files in /home, as they are on the VM's disk (1 GB = 10^9 bytes) */
  max_gb: number;
  /** also of stopped VMs */
  max_volumes: number;
}

export interface ComputeCatalog {
  /** undefined: not offered to this account */
  cloud_home?: ComputeCloudHomeOffer;
  // True only when sponsored volume creation, retention and review fencing work.
  sponsored_home_volumes?: boolean;
  providers: ManagedComputeProviderId[];
  provider_catalogs: Partial<Record<ManagedComputeProviderId, HostCatalog>>;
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
  saveVmHome: authFirstRequireAccount,
  stopVmWithoutSaving: authFirstRequireAccount,
  extendVmAutoStop: authFirstRequireAccount,
  deleteVm: authFirstRequireAccountOrComputeAgent,
  setVmTtl: authFirstRequireAccountOrComputeAgent,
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
  listHeldServers: authFirstRequireAccount,
  decideHeldServer: authFirstRequireAccount,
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
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  stopVm: (opts: {
    account_id?: string;
    id_or_name: string;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  /** Save a cloud /home now, not only when it is due. It returns before that is done:
   * see cloud_home.save_requested. */
  saveVmHome: (opts: {
    account_id?: string;
    id_or_name: string;
  }) => Promise<ComputeVm>;
  /** Let a stop that waits for the save of a cloud /home (cloud_home.stop) go on without
   * it: what changed since the last good save is lost. It is refused if this isn't the
   * stop, or the last good save, that the owner was shown. */
  stopVmWithoutSaving: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    stop_id: string;
    last_good_save_at: string | Date | null;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  /** Move a running VM's auto-stop later. It never starts a VM: it is refused
   * if the VM isn't running, or was stopped or started again since the caller
   * saw it (stop_generation). */
  extendVmAutoStop: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    extend_minutes: number;
    stop_generation: number;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  /** With `delete_home` for a VM with a cloud drive, as the drive is deleted with it, and
   * that can't be undone. To keep the files, the VM is stopped instead. */
  deleteVm: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    delete_home?: boolean;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
  setVmTtl: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    id_or_name: string;
    ttl_minutes?: number | null;
    extend_minutes?: number;
    idempotency_key: string;
  }) => Promise<ComputeVm>;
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
  /** (admins) those of this bay */
  listHeldServers: (opts: {
    account_id?: string;
  }) => Promise<HeldComputeServer[]>;
  /** (admins) keep: its files are right, and are saved from now on. give-up: nothing on it
   * is needed, and it is deleted. instance, since and decided are those in the list that the
   * admin saw: if they aren't the present ones any more, nothing is done */
  decideHeldServer: (opts: {
    account_id?: string;
    browser_id?: string;
    session_hash?: string;
    vm_id: string;
    instance: string;
    since: string;
    decided: "keep" | null;
    decision: "keep" | "give-up";
  }) => Promise<void>;
}
