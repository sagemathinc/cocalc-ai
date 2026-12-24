export const PROVIDER_IDS = [
  "gcp",
  "hyperstack",
  "lambda",
  "local",
  "nebius",
  "self-host",
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export function normalizeProviderId(
  value?: string | null,
): ProviderId | undefined {
  if (!value) return undefined;
  const normalized = value.toLowerCase();
  if (PROVIDER_IDS.includes(normalized as ProviderId)) {
    return normalized as ProviderId;
  }
  return undefined;
}

export type HostSpec = {
  name: string;
  region: string;
  zone?: string;
  pricing_model?: "on_demand" | "spot";
  interruption_restore_policy?: "none" | "immediate";
  cpu: number;
  ram_gb: number;
  disk_gb: number;
  disk_type: "ssd" | "balanced" | "standard" | "ssd_io_m3";
  shared_disk_gb?: number;
  shared_disk_type?: "ssd" | "balanced" | "standard" | "ssd_io_m3";
  gpu?: { type: string; count: number };
  tags?: string[];
  metadata?: Record<string, any>;
};

export type HostRuntime = {
  provider: ProviderId;
  instance_id: string;
  public_ip?: string;
  private_ip?: string;
  internal_hostname?: string;
  ssh_user: string;
  zone?: string;
  dns_name?: string;
  metadata?: Record<string, any>;
};

export type RemoteInstance = {
  instance_id: string;
  name?: string;
  status?: string;
  zone?: string;
  public_ip?: string;
  private_ip?: string;
  internal_hostname?: string;
  metadata?: Record<string, any>;
};

export type PublicIngressSpec = {
  ports: number[];
  source_ranges: string[];
};

export type PublicIngressResult = {
  instance?: {
    network?: string;
    network_interface?: string;
    public_ip?: string;
    private_ip?: string;
    tags?: string[];
  };
  rule?: {
    name?: string;
    priority?: number;
    source_ranges?: string[];
    target_tags?: string[];
    allowed?: unknown[];
  };
  potential_conflicts?: Array<{
    name?: string;
    priority?: number;
    source_ranges?: string[];
    target_tags?: string[];
    denied?: unknown[];
  }>;
  effective_firewalls?: {
    firewalls?: Array<{
      name?: string;
      priority?: number;
      direction?: string;
      source_ranges?: string[];
      target_tags?: string[];
      allowed?: unknown[];
      denied?: unknown[];
    }>;
    policies?: Array<{
      name?: string;
      short_name?: string;
      type?: string;
      priority?: number;
      rules?: Array<{
        action?: string;
        direction?: string;
        disabled?: boolean;
        priority?: number;
        rule_name?: string;
        source_ranges?: string[];
        destination_ranges?: string[];
        layer4_configs?: unknown[];
        target_resources?: string[];
        target_service_accounts?: string[];
      }>;
    }>;
    error?: string;
  };
};

export interface DataDiskSnapshot {
  name: string;
  disk_name: string;
  disk_type?: string;
  disk_size_gb?: number;
  // Bytes stored by this snapshot (incremental on earlier snapshots).
  storage_bytes?: number;
}

/** `beforeSend` runs right before the provider's create request is sent
 * (not when an existing instance is adopted): from then on the provider may
 * make an instance even if the call fails. If it throws, nothing is sent. */
export interface CreateHostOptions {
  beforeSend?: () => Promise<void>;
}

export interface CloudProvider {
  createHost(
    spec: HostSpec,
    creds: any,
    opts?: CreateHostOptions,
  ): Promise<HostRuntime>;
  startHost(
    runtime: HostRuntime,
    creds: any,
    opts?: {
      allow_preemptible?: boolean;
      // The pricing model the host must run with. A provider that can
      // change it on a stopped instance applies it before starting.
      pricing_model?: NonNullable<HostSpec["pricing_model"]>;
    },
  ): Promise<void>;
  stopHost(runtime: HostRuntime, creds: any): Promise<void>;
  setPricingModel?(
    runtime: HostRuntime,
    pricingModel: NonNullable<HostSpec["pricing_model"]>,
    creds: any,
  ): Promise<void>;
  setMachineType?(
    runtime: HostRuntime,
    machineType: string,
    creds: any,
  ): Promise<void>;
  // Change the machine type and GPUs of a stopped instance in place, keeping
  // its boot disk. Throws an error with code
  // "machine_change_requires_new_instance" (before changing anything) when
  // the provider can't make the change in place.
  updateMachine?(
    runtime: HostRuntime,
    spec: Pick<HostSpec, "cpu" | "ram_gb" | "gpu" | "metadata">,
    creds: any,
  ): Promise<HostRuntime>;
  probeSpotAvailability?(
    spec: HostSpec,
    creds: any,
    opts?: { stableForMs?: number },
  ): Promise<boolean>;
  // Free regional quota by metric (limit - usage), e.g. T2D_CPUS. Used to
  // skip recovery options that would fail with QUOTA_EXCEEDED anyway.
  regionalQuotaHeadroom?(
    region: string,
    creds: any,
  ): Promise<Record<string, number>>;
  // Whether the instance's network interface is gVNIC, which some machine
  // families require and which cannot be changed on an existing instance.
  instanceUsesGvnic?(runtime: HostRuntime, creds: any): Promise<boolean>;
  // Every machine type offered in a zone (not just user-selectable ones),
  // so Spot recovery can look across machine families.
  listZoneMachineTypes?(
    zone: string,
    creds: any,
  ): Promise<
    Array<{
      name: string;
      guestCpus?: number;
      memoryMb?: number;
      isSharedCpu?: boolean;
    }>
  >;
  restartHost?(runtime: HostRuntime, creds: any): Promise<void>;
  hardRestartHost?(runtime: HostRuntime, creds: any): Promise<void>;
  // Why the provider would refuse to (re)start this instance now, if it
  // would; checked before the caller changes anything. No side effects.
  startRefusal?(runtime: HostRuntime, creds: any): Promise<string | undefined>;
  ensureStartupScript?(runtime: HostRuntime, creds: any): Promise<void>;
  ensureSshAccess?(runtime: HostRuntime, creds: any): Promise<void>;
  ensurePublicIngress?(
    runtime: HostRuntime,
    spec: PublicIngressSpec,
    creds: any,
  ): Promise<PublicIngressResult | void>;
  deleteHost(
    runtime: HostRuntime,
    creds: any,
    opts?: { preserveDataDisk?: boolean },
  ): Promise<void>;
  resizeDisk(
    runtime: HostRuntime,
    newSizeGb: number,
    creds: any,
  ): Promise<number | void>;
  // Host relocation: snapshot the data disk (resolves when READY), restore
  // it as a new disk in another zone, and clean up.
  snapshotDataDisk?(
    runtime: HostRuntime,
    snapshotName: string,
    creds: any,
  ): Promise<DataDiskSnapshot>;
  createDataDiskFromSnapshot?(
    opts: {
      zone: string;
      disk_name: string;
      snapshot_name: string;
      disk_type?: string;
      size_gb?: number;
      // Keep a disk that already exists under this name instead of failing.
      reuse_existing?: boolean;
    },
    creds: any,
  ): Promise<"created" | "exists">;
  deleteDataDisk?(
    opts: { zone: string; disk_name: string },
    creds: any,
  ): Promise<void>;
  deleteSnapshot?(snapshotName: string, creds: any): Promise<void>;
  ensureSharedScratchDisk?(
    runtime: HostRuntime,
    spec: HostSpec,
    creds: any,
  ): Promise<HostRuntime>;
  resizeSharedScratchDisk?(
    runtime: HostRuntime,
    newSizeGb: number,
    creds: any,
  ): Promise<void>;
  deleteSharedScratchDisk?(runtime: HostRuntime, creds: any): Promise<void>;
  getStatus(
    runtime: HostRuntime,
    creds: any,
  ): Promise<"starting" | "running" | "stopped" | "error">;
  mapStatus?(status?: string): string | undefined;
  /** `strict`: undefined only if the provider answers that the instance doesn't
   * exist, or, without asking, if its id is only provisional: no id was confirmed
   * yet, which doesn't prove that it was never created. Whatever else goes wrong
   * throws. */
  getInstance?(
    runtime: HostRuntime,
    creds: any,
    opts?: { strict?: boolean },
  ): Promise<RemoteInstance | undefined>;
  /** `strict`: a listing that cannot see its scope (e.g. no project
   * configured) throws instead of returning no instances, so that a caller
   * looking for one instance never takes "not configured" for "absent". */
  listInstances?(
    creds: any,
    opts?: { namePrefix?: string; strict?: boolean },
  ): Promise<RemoteInstance[]>;
}
