import type { GcpCatalogPrices } from "@cocalc/util/project-host-pricing";

export type GcpRegion = {
  name: string;
  status?: string | null;
  zones: string[];
};

export type GcpZone = {
  name: string;
  status?: string | null;
  region?: string | null;
  location?: string | null;
  lowC02?: boolean | null;
};

export type GcpMachineType = {
  name?: string | null;
  guestCpus?: number | null;
  memoryMb?: number | null;
  isSharedCpu?: boolean | null;
  deprecated?: any;
};

export type GcpGpuType = {
  name?: string | null;
  maximumCardsPerInstance?: number | null;
  description?: string | null;
  deprecated?: any;
};

export type GcpCatalog = {
  regions: GcpRegion[];
  zones: GcpZone[];
  machine_types_by_zone: Record<string, GcpMachineType[]>;
  gpu_types_by_zone: Record<string, GcpGpuType[]>;
  images?: GcpImage[];
  prices?: GcpCatalogPrices;
};

export type GcpImage = {
  project: string;
  name?: string | null;
  family?: string | null;
  selfLink?: string | null;
  architecture?: string | null;
  status?: string | null;
  deprecated?: any;
  diskSizeGb?: string | null;
  creationTimestamp?: string | null;
  gpuReady?: boolean;
};

export type CatalogEntry = {
  kind: string;
  scope: string;
  payload: any;
};

export type NebiusInstanceType = {
  name: string;
  platform: string;
  platform_label: string;
  regions?: string[];
  allowed_for_preemptibles?: boolean;
  vcpus?: number;
  memory_gib?: number;
  gpus?: number;
  gpu_label?: string;
};

export type NebiusImage = {
  id: string;
  name?: string | null;
  family?: string | null;
  version?: string | null;
  architecture?: string | null;
  recommended_platforms?: string[];
  region?: string | null;
  minimum_disk_size_gb?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
};

export type NebiusPriceItem = {
  service: string;
  product: string;
  region: string;
  price_usd: string;
  unit: string;
  valid_from: string;
};

export type NebiusCapacityAvailability = {
  available: number;
  limit: number;
  availability_level: "high" | "medium" | "low" | "limit_reached" | "unknown";
  data_state: "fresh" | "stale" | "unknown";
  effective_at?: string;
};

/** One Nebius quota allowance of the tenant in one region, e.g.
 * compute.instance.non-gpu.vcpu in eu-north1: limit 0, usage 0. */
export type NebiusQuotaAllowance = {
  /** e.g. "compute.instance.non-gpu.vcpu" or "compute.instance.gpu.h100" */
  name: string;
  region: string;
  /** undefined when Nebius reports no limit */
  limit?: number;
  usage: number;
  /** "active", "provisioning", "frozen", "deleted" or "unspecified" */
  state: string;
  /** e.g. "used", "not_used", "unknown" */
  usage_state: string;
  /** e.g. "byte"; empty for counts */
  unit: string;
  service: string;
  description: string;
};

export type NebiusCapacityAdvice = {
  region: string;
  fabric: string;
  platform: string;
  machine_type: string;
  gpu_count?: number;
  spot?: NebiusCapacityAvailability;
  on_demand?: NebiusCapacityAvailability;
};
