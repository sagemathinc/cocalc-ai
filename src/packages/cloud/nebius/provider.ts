import type {
  CloudProvider,
  HostRuntime,
  HostSpec,
  RemoteInstance,
} from "../types";
import {
  assertNebiusSpotOffered,
  NEBIUS_SPOT_OFFERED,
  NEBIUS_SPOT_UNAVAILABLE_MESSAGE,
} from "@cocalc/util/consts/nebius-spot";
import getLogger from "@cocalc/backend/logger";
import { NebiusClient, type NebiusCreds } from "./client";
import {
  assertNebiusSpotStartable,
  ensureNebiusSpotPricingPolicy,
  getNebiusSpotPolicyStatus,
  NebiusSpotPriceAboveCapError,
  nebiusSpotPriceStopCap,
  quoteNebiusSpotPrice,
  type NebiusSpotQuote,
} from "./spot";
import { nebiusSpotPolicyName } from "@cocalc/util/nebius-spot-pricing";
import {
  AttachedDiskSpec,
  AttachedDiskSpec_AttachMode,
  CreateDiskRequest,
  CreateInstanceRequest,
  DeleteDiskRequest,
  DeleteInstanceRequest,
  DiskSpec,
  DiskSpec_DiskType,
  ExistingDisk,
  GetDiskRequest,
  GetInstanceRequest,
  InstanceRecoveryPolicy,
  InstanceSpec,
  InstanceStatus_InstanceState,
  IPAddress,
  ListDisksRequest,
  ListInstancesRequest,
  NetworkInterfaceSpec,
  PreemptibleSpec,
  PreemptibleSpec_PreemptionPolicy,
  PublicIPAddress,
  ResourcesSpec,
  SecurityGroup,
  SourceImageFamily,
  SpotPricingPolicySpec,
  StartInstanceRequest,
  StopInstanceRequest,
  UpdateDiskRequest,
  UpdateInstanceRequest,
} from "@nebius/js-sdk/api/nebius/compute/v1/index";
import { ResourceMetadata } from "@nebius/js-sdk/api/nebius/common/v1/index";
import {
  AllocationSpec,
  CreateAllocationRequest,
  DeleteAllocationRequest,
  GetAllocationByNameRequest,
  GetAllocationRequest,
  IPv4PublicAllocationSpec,
  ListSecurityRulesRequest,
  ListAllocationsRequest,
  CreateSecurityGroupRequest,
  CreateSecurityRuleRequest,
  GetSecurityGroupByNameRequest,
  GetSecurityRuleByNameRequest,
  GetSubnetRequest,
  RuleAccessAction,
  RuleEgress,
  RuleIngress,
  RuleProtocol,
  RuleType,
  SecurityGroupSpec,
  SecurityRuleSpec,
} from "@nebius/js-sdk/api/nebius/vpc/v1/index";
import { Long } from "@nebius/js-sdk/runtime/protos/index";
import {
  ListResourceAdviceRequest,
  ResourceAdviceStatus_Availability_AvailabilityLevel,
  ResourceAdviceStatus_Availability_DataState,
  type ResourceAdviceStatus_Availability,
} from "@nebius/js-sdk/api/nebius/capacity/v1/index";
import { GetProjectRequest } from "@nebius/js-sdk/api/nebius/iam/v2/index";
import {
  ListQuotaAllowancesRequest,
  type QuotaAllowance,
} from "@nebius/js-sdk/api/nebius/quotas/v1/index";
import type {
  NebiusCapacityAdvice,
  NebiusCapacityAvailability,
  NebiusQuotaAllowance,
} from "../catalog/types";

const logger = getLogger("cloud:nebius:provider");

export function normalizeNebiusInstanceStatus(
  state?: string,
): "starting" | "running" | "stopping" | "stopped" | "error" {
  switch (`${state ?? ""}`.toUpperCase()) {
    case InstanceStatus_InstanceState.RUNNING.name:
      return "running";
    case InstanceStatus_InstanceState.STOPPED.name:
      return "stopped";
    case InstanceStatus_InstanceState.CREATING.name:
    case InstanceStatus_InstanceState.UPDATING.name:
    case InstanceStatus_InstanceState.STARTING.name:
      return "starting";
    case InstanceStatus_InstanceState.STOPPING.name:
    case InstanceStatus_InstanceState.DELETING.name:
      return "stopping";
    default:
      return "error";
  }
}

type NebiusRuntimeMeta = {
  diskIds?: {
    boot?: string;
    data?: string;
    scratch?: string;
  };
  diskTypeCode?: number;
  scratchDiskTypeCode?: number;
  subnetId?: string;
  provisional_instance_id?: boolean;
};

function hasProvisionalInstanceId(runtime: HostRuntime): boolean {
  return (
    (runtime.metadata as NebiusRuntimeMeta | undefined)
      ?.provisional_instance_id === true
  );
}

// An existing preemptible instance has no pricing option either, so while
// Nebius Spot is off (#684) it is not started or restarted, except for a
// billing rescue's final backups.
// Once Spot is offered, a preemptible instance starts only under its pricing
// policy, and only while Nebius's live price is within its cap (#684).
async function assertPreemptibleStartAllowed(
  client: NebiusClient,
  runtime: HostRuntime,
  opts?: { allow_preemptible?: boolean },
): Promise<void> {
  if (opts?.allow_preemptible) return;
  const instance = await client.instances.get(
    GetInstanceRequest.create({ id: runtime.instance_id }),
  );
  if (!instanceIsPreemptible(instance as any)) return;
  assertNebiusSpotOffered("nebius", "spot");
  const policyId = instanceSpotPolicyId(instance as any);
  if (!policyId) {
    throw new Error(
      `Nebius Spot instance '${runtime.instance_id}' has no pricing policy; recreate it`,
    );
  }
  const region = `${runtime.zone ?? ""}`.trim();
  if (!region) {
    throw new Error(
      `Nebius Spot instance '${runtime.instance_id}' has no region`,
    );
  }
  const expected =
    `${runtime.metadata?.expected_spot_max_price_per_gpu_hour ?? ""}`.trim();
  await assertNebiusSpotStartable(client, {
    policy_id: policyId,
    region,
    expected_max_price_per_gpu_hour: expected || undefined,
  });
}

function instanceSpotPolicyId(instance: {
  spec?: {
    pricingModel?: { $case?: string; spotPricingPolicy?: { id?: string } };
  };
}): string | undefined {
  const model = instance.spec?.pricingModel;
  if (model?.$case !== "spotPricingPolicy") return undefined;
  const id = `${model.spotPricingPolicy?.id ?? ""}`.trim();
  return id || undefined;
}

/** A Spot spec's per-GPU cap, validated before any Nebius call. Specs without
 * one (project hosts, old callers) are refused: max-price mode only, never a
 * price-taker. */
function requireSpotMaxPrice(spec: HostSpec): string {
  const maxPrice = `${spec.metadata?.spot_max_price_per_gpu_hour ?? ""}`.trim();
  const platform = `${spec.metadata?.platform ?? ""}`.trim();
  if (!maxPrice) {
    throw new Error("Nebius Spot requires a max price per GPU-hour");
  }
  if (!(Number(spec.gpu?.count ?? 0) > 0)) {
    throw new Error("Nebius Spot is offered for GPU machines only");
  }
  // validates the platform and the canonical 3-decimal cap
  nebiusSpotPolicyName(platform, maxPrice);
  return maxPrice;
}

function instanceIsPreemptible(instance: {
  spec?: { preemptible?: PreemptibleSpec };
}): boolean {
  const preemptible = instance.spec?.preemptible;
  return (
    preemptible?.onPreemption === PreemptibleSpec_PreemptionPolicy.STOP ||
    Number(preemptible?.priority ?? 0) > 0
  );
}

function normalizeAvailabilityLevel(
  value: ResourceAdviceStatus_Availability["availabilityLevel"],
): NebiusCapacityAvailability["availability_level"] {
  if (
    value ===
    ResourceAdviceStatus_Availability_AvailabilityLevel.AVAILABILITY_LEVEL_HIGH
  ) {
    return "high";
  }
  if (
    value ===
    ResourceAdviceStatus_Availability_AvailabilityLevel.AVAILABILITY_LEVEL_MEDIUM
  ) {
    return "medium";
  }
  if (
    value ===
    ResourceAdviceStatus_Availability_AvailabilityLevel.AVAILABILITY_LEVEL_LOW
  ) {
    return "low";
  }
  if (
    value ===
    ResourceAdviceStatus_Availability_AvailabilityLevel.AVAILABILITY_LEVEL_LIMIT_REACHED
  ) {
    return "limit_reached";
  }
  return "unknown";
}

function normalizeDataState(
  value: ResourceAdviceStatus_Availability["dataState"],
): NebiusCapacityAvailability["data_state"] {
  if (value === ResourceAdviceStatus_Availability_DataState.DATA_STATE_FRESH) {
    return "fresh";
  }
  if (value === ResourceAdviceStatus_Availability_DataState.DATA_STATE_STALE) {
    return "stale";
  }
  return "unknown";
}

function normalizeCapacityAvailability(
  value?: ResourceAdviceStatus_Availability,
): NebiusCapacityAvailability | undefined {
  if (!value) return;
  return {
    available: Number(value.available ?? 0),
    limit: Number(value.limit ?? 0),
    availability_level: normalizeAvailabilityLevel(value.availabilityLevel),
    data_state: normalizeDataState(value.dataState),
    effective_at: value.effectiveAt?.toISOString(),
  };
}

// "STATE_ACTIVE" -> "active", "USAGE_STATE_NOT_USED" -> "not_used"
function enumName(value: unknown, prefix: string): string {
  const name = `${(value as any)?.name ?? value ?? ""}`;
  return (name.startsWith(prefix) ? name.slice(prefix.length) : name)
    .toLowerCase()
    .trim();
}

function optionalNumber(value: unknown): number | undefined {
  if (value == null) return undefined;
  const n = Number(`${value}`);
  return Number.isFinite(n) ? n : undefined;
}

export function normalizeNebiusQuotaAllowance(
  item: QuotaAllowance,
): NebiusQuotaAllowance | undefined {
  const name = `${item.metadata?.name ?? ""}`.trim();
  const region = `${item.spec?.region ?? ""}`.trim();
  if (!name) return undefined;
  return {
    name,
    region,
    limit: optionalNumber(item.spec?.limit),
    usage: optionalNumber(item.status?.usage) ?? 0,
    state: enumName(item.status?.state, "STATE_") || "unspecified",
    usage_state:
      enumName(item.status?.usageState, "USAGE_STATE_") || "unspecified",
    unit: `${item.status?.unit ?? ""}`,
    service: `${item.status?.service ?? ""}`,
    description: `${item.status?.description ?? ""}`,
  };
}

/** The tenant of the credentials' project: capacity advice and quotas are
 * the tenant's. */
async function nebiusTenantId(
  client: NebiusClient,
  creds: NebiusProviderCreds,
): Promise<string> {
  const project = await client.projects.get(
    GetProjectRequest.create({ id: creds.parentId }),
  );
  const tenantId = `${project.metadata?.parentId ?? ""}`.trim();
  if (!tenantId) {
    throw new Error(`Nebius project '${creds.parentId}' has no tenant parent`);
  }
  return tenantId;
}

const DISK_DELETE_MAX_ATTEMPTS = 12;
const DISK_DELETE_RETRY_DELAY_MS = 5000;
const MANAGED_VM_SECURITY_GROUP = "cocalc-managed-vm";
const MANAGED_VM_PRIVATE_EGRESS_RANGES = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "199.36.153.4/30",
  "199.36.153.8/30",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

function sanitizeName(base: string, maxLen = 63): string {
  const clean = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "");
  let safeBase = clean(base);
  if (!safeBase) return "cocalc";
  if (safeBase.length > maxLen) {
    safeBase = safeBase.slice(0, maxLen).replace(/-+$/g, "");
  }
  return safeBase || "cocalc";
}

function diskTypeForValue(diskType?: string): DiskSpec_DiskType {
  switch (diskType) {
    case "standard":
      return DiskSpec_DiskType.NETWORK_HDD;
    case "balanced":
      return DiskSpec_DiskType.NETWORK_SSD_NON_REPLICATED;
    case "ssd_io_m3":
      return DiskSpec_DiskType.NETWORK_SSD_IO_M3;
    case "ssd":
    default:
      return DiskSpec_DiskType.NETWORK_SSD;
  }
}

function diskTypeFor(spec: HostSpec): DiskSpec_DiskType {
  return diskTypeForValue(spec.disk_type);
}

function sharedScratchDiskTypeFor(spec: HostSpec): DiskSpec_DiskType {
  return diskTypeForValue(spec.shared_disk_type);
}

const NEBIUS_DISK_INCREMENT_GIB = 93;

function normalizeDiskSizeGib(sizeGib: number): {
  sizeGib: number;
  adjusted: boolean;
} {
  const min = NEBIUS_DISK_INCREMENT_GIB;
  const rounded =
    sizeGib <= min
      ? min
      : Math.ceil(sizeGib / NEBIUS_DISK_INCREMENT_GIB) *
        NEBIUS_DISK_INCREMENT_GIB;
  return { sizeGib: rounded, adjusted: rounded !== sizeGib };
}

function blockSizeBytes(): Long {
  return Long.fromNumber(4096);
}

function diskTypeFromCode(code?: number): DiskSpec_DiskType {
  if (code == null) return DiskSpec_DiskType.NETWORK_SSD;
  return DiskSpec_DiskType.fromNumber(code);
}

function numericLong(value: unknown): number | undefined {
  if (value == null) return undefined;
  const converted =
    typeof (value as { toNumber?: unknown }).toNumber === "function"
      ? (value as { toNumber: () => number }).toNumber()
      : Number(value);
  if (!Number.isFinite(converted)) return undefined;
  return converted;
}

function diskSizeGib(disk: any): number | undefined {
  const size = disk?.spec?.size;
  if (!size) return undefined;
  const value =
    numericLong(size.sizeGibibytes) ??
    (size.sizeMebibytes != null
      ? numericLong(size.sizeMebibytes)! / 1024
      : size.sizeKibibytes != null
        ? numericLong(size.sizeKibibytes)! / 1024 / 1024
        : size.sizeBytes != null
          ? numericLong(size.sizeBytes)! / 1024 / 1024 / 1024
          : undefined);
  if (!Number.isFinite(value)) return undefined;
  return value;
}

async function updateDiskSize({
  client,
  diskId,
  diskType,
  sizeGib,
  fallbackName,
}: {
  client: NebiusClient;
  diskId: string;
  diskType: DiskSpec_DiskType;
  sizeGib: number;
  fallbackName?: string;
}) {
  const disk = await client.disks.get(GetDiskRequest.create({ id: diskId }));
  const currentSizeGib = diskSizeGib(disk);
  if (currentSizeGib != null && currentSizeGib >= sizeGib) {
    return currentSizeGib;
  }
  const name = `${disk?.metadata?.name ?? fallbackName ?? ""}`.trim();
  const parentId = `${disk?.metadata?.parentId ?? ""}`.trim();
  const op = await client.disks.update(
    UpdateDiskRequest.create({
      metadata: ResourceMetadata.create({
        id: diskId,
        ...(parentId ? { parentId } : {}),
        ...(name ? { name } : {}),
        ...(disk?.metadata?.resourceVersion != null
          ? { resourceVersion: disk.metadata.resourceVersion }
          : {}),
      }),
      spec: DiskSpec.create({
        type: diskType,
        blockSizeBytes: blockSizeBytes(),
        size: {
          $case: "sizeGibibytes",
          sizeGibibytes: Long.fromNumber(sizeGib),
        },
      }),
    }),
  );
  await op.wait();
  const updated = await client.disks.get(GetDiskRequest.create({ id: diskId }));
  const actualSizeGib = diskSizeGib(updated);
  if (actualSizeGib != null && actualSizeGib < sizeGib) {
    throw new Error(
      `nebius: disk resize did not take effect for ${diskId}; requested ${sizeGib} GiB, provider reports ${actualSizeGib} GiB`,
    );
  }
  return actualSizeGib ?? sizeGib;
}

function normalizeIp(value?: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const [ip] = trimmed.split("/");
  return ip || undefined;
}

function isAlreadyExistsError(err: unknown): boolean {
  const message = String((err as any)?.message ?? err);
  const code = (err as any)?.code;
  return (
    message.includes("ALREADY_EXISTS") ||
    message.toLowerCase().includes("already exists") ||
    code === "ALREADY_EXISTS" ||
    code === 6
  );
}

function isNotFoundError(err: unknown): boolean {
  const message = String((err as any)?.message ?? err);
  const code = (err as any)?.code;
  return (
    message.includes("NOT_FOUND") ||
    message.includes("ResourceNotFound") ||
    message.toLowerCase().includes("not found") ||
    code === "NOT_FOUND" ||
    code === 5
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDiskDeletionBlockedByError(err: unknown): boolean {
  const message = String((err as any)?.message ?? err).toLowerCase();
  return (
    message.includes("attached") ||
    message.includes("attachment") ||
    message.includes("reconcil") ||
    message.includes("lock") ||
    message.includes("busy") ||
    message.includes("in use")
  );
}

async function waitForDiskToDetach(
  client: NebiusClient,
  diskId: string,
  instanceId: string | undefined,
): Promise<"ready" | "missing"> {
  for (let attempt = 1; attempt <= DISK_DELETE_MAX_ATTEMPTS; attempt += 1) {
    let disk;
    try {
      disk = await client.disks.get(GetDiskRequest.create({ id: diskId }));
    } catch (err) {
      if (isNotFoundError(err)) return "missing";
      throw err;
    }
    const status = disk.status;
    const attachedTo = status?.readWriteAttachment ?? "";
    const locked = !!status?.lockState?.images?.length;
    const reconciling = !!status?.reconciling;
    const attached =
      attachedTo.length > 0 &&
      (!instanceId || attachedTo === instanceId || attachedTo.length > 0);
    if (!attached && !reconciling && !locked) {
      return "ready";
    }
    logger.info("nebius: waiting for disk to become deletable", {
      diskId,
      attempt,
      attachedTo: attachedTo || undefined,
      reconciling,
      locked_images: status?.lockState?.images?.length ?? 0,
    });
    if (attempt < DISK_DELETE_MAX_ATTEMPTS) {
      await delay(DISK_DELETE_RETRY_DELAY_MS);
    }
  }
  return "ready";
}

async function deleteDiskWithRetry(
  client: NebiusClient,
  diskId: string,
  instanceId: string | undefined,
): Promise<void> {
  const readiness = await waitForDiskToDetach(client, diskId, instanceId);
  if (readiness === "missing") return;
  let lastError: unknown;
  for (let attempt = 1; attempt <= DISK_DELETE_MAX_ATTEMPTS; attempt += 1) {
    try {
      const diskOp = await client.disks.delete(
        DeleteDiskRequest.create({ id: diskId }),
      );
      await diskOp.wait();
      return;
    } catch (err) {
      if (isNotFoundError(err)) return;
      lastError = err;
      logger.warn("nebius: disk delete attempt failed", {
        diskId,
        attempt,
        err,
      });
      if (
        attempt < DISK_DELETE_MAX_ATTEMPTS &&
        isDiskDeletionBlockedByError(err)
      ) {
        await delay(DISK_DELETE_RETRY_DELAY_MS);
        continue;
      }
      throw err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`nebius: failed deleting disk ${diskId}`);
}

async function findDiskIdByName(
  client: NebiusClient,
  parentId: string,
  name: string,
): Promise<string | undefined> {
  let pageToken = "";
  for (;;) {
    const res = await client.disks.list(
      ListDisksRequest.create({
        parentId,
        pageSize: Long.fromNumber(999),
        pageToken,
      }),
    );
    const match = (res.items ?? []).find(
      (disk) =>
        (disk.metadata?.name ?? "").toLowerCase() === name.toLowerCase(),
    );
    if (match?.metadata?.id) return match.metadata.id;
    const nextToken = res.nextPageToken ?? "";
    if (!nextToken) return undefined;
    pageToken = nextToken;
  }
}

async function createDiskOrReuse(
  client: NebiusClient,
  parentId: string,
  name: string,
  spec: DiskSpec,
  opts?: { reuse?: boolean },
): Promise<string> {
  try {
    const op = await client.disks.create(
      CreateDiskRequest.create({
        metadata: ResourceMetadata.create({ parentId, name }),
        spec,
      }),
    );
    await op.wait();
    return op.resourceId();
  } catch (err) {
    if (!isAlreadyExistsError(err) || opts?.reuse === false) throw err;
    const existingId = await findDiskIdByName(client, parentId, name);
    if (!existingId) {
      logger.warn("nebius: disk already exists but not found", {
        name,
        parentId,
        err,
      });
      throw err;
    }
    logger.info("nebius: reusing existing disk", { name, diskId: existingId });
    return existingId;
  }
}

/** Before a boot disk that must be new (spec.metadata.fresh_boot_disk, a
 * cloud /home VM whose stop deleted its disk): a disk left with its name
 * (a start that failed after creating it, or a stop that could not delete
 * it) holds nothing the VM needs, since /home is restored from cloud
 * storage, and is deleted rather than reused. One attached to an instance
 * is in use by something else: refuse rather than take it away. */
async function deleteLeftoverBootDisk(
  client: NebiusClient,
  parentId: string,
  name: string,
): Promise<void> {
  const id = await findDiskIdByName(client, parentId, name);
  if (!id) return;
  let disk;
  try {
    disk = await client.disks.get(GetDiskRequest.create({ id }));
  } catch (err) {
    if (isNotFoundError(err)) return;
    throw err;
  }
  const attachedTo = disk.status?.readWriteAttachment ?? "";
  if (attachedTo) {
    throw new Error(
      `nebius: a boot disk named '${name}' already exists and is attached to instance '${attachedTo}'; refusing to reuse or delete it`,
    );
  }
  logger.info("nebius: deleting a leftover boot disk before a fresh one", {
    name,
    diskId: id,
  });
  await deleteDiskWithRetry(client, id, undefined);
}

function buildUserData(spec: HostSpec): string | undefined {
  const direct = spec.metadata?.user_data;
  if (direct) return direct;
  const script = spec.metadata?.startup_script;
  if (script) return script;
  const url = spec.metadata?.bootstrap_url;
  if (!url) return undefined;
  return `#!/bin/bash\nset -e\ncurl -fsSL ${url} | bash`;
}

function normalizeSshKeys(
  raw?: string[] | string,
  fallback?: string,
): string[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    items.push(...raw);
  } else if (typeof raw === "string") {
    items.push(...raw.split(/\r?\n|,/g));
  }
  if (fallback) items.push(fallback);
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const entry of items) {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
  }
  return cleaned;
}

export type NebiusProviderCreds = NebiusCreds & {
  sshPublicKey: string;
  prefix?: string;
  subnetId?: string;
};

export class NebiusProvider implements CloudProvider {
  async ensurePublicAddress(
    spec: { id?: string; name: string },
    creds: NebiusProviderCreds,
  ): Promise<{ id: string; ip: string }> {
    await using client = new NebiusClient(creds);
    const parentId = client.parentId();
    if (!parentId) throw new Error("nebius parentId is required");
    if (!creds.subnetId) throw new Error("nebius subnetId is required");
    let allocation;
    if (spec.id) {
      try {
        allocation = await client.allocations.get(
          GetAllocationRequest.create({ id: spec.id }),
        );
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
      }
    }
    if (!allocation) {
      try {
        allocation = await client.allocations.getByName(
          GetAllocationByNameRequest.create({
            parentId,
            name: sanitizeName(spec.name),
          }),
        );
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
      }
    }
    if (!allocation) {
      const operation = await client.allocations.create(
        CreateAllocationRequest.create({
          metadata: ResourceMetadata.create({
            parentId,
            name: sanitizeName(spec.name),
          }),
          spec: AllocationSpec.create({
            ipSpec: {
              $case: "ipv4Public",
              ipv4Public: IPv4PublicAllocationSpec.create({
                cidr: "/32",
                pool: {
                  $case: "subnetId",
                  subnetId: creds.subnetId,
                },
              }),
            },
          }),
        }),
      );
      await operation.wait();
      allocation = await client.allocations.get(
        GetAllocationRequest.create({ id: operation.resourceId() }),
      );
    }
    const id = allocation.metadata?.id;
    const ip = allocation.status?.details?.allocatedCidr?.replace(/\/32$/, "");
    if (!id || !ip) {
      throw new Error(`nebius allocation '${spec.name}' is incomplete`);
    }
    if (allocation.status?.static !== true) {
      throw new Error(`nebius allocation '${spec.name}' is not static`);
    }
    return { id, ip };
  }

  async releasePublicAddress(
    id: string,
    creds: NebiusProviderCreds,
  ): Promise<void> {
    if (!id) return;
    try {
      await using client = new NebiusClient(creds);
      const operation = await client.allocations.delete(
        DeleteAllocationRequest.create({ id }),
      );
      await operation.wait();
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  }

  async ensureManagedComputeSecurityGroup(
    creds: NebiusProviderCreds,
  ): Promise<string> {
    await using client = new NebiusClient(creds);
    const parentId = client.parentId();
    if (!parentId) throw new Error("nebius parentId is required");
    if (!creds.subnetId) throw new Error("nebius subnetId is required");
    const subnet = await client.subnets.get(
      GetSubnetRequest.create({ id: creds.subnetId }),
    );
    const networkId = `${subnet.spec?.networkId ?? ""}`.trim();
    if (!networkId) {
      throw new Error(`nebius subnet '${creds.subnetId}' has no network`);
    }
    let group: any;
    try {
      group = await client.securityGroups.getByName(
        GetSecurityGroupByNameRequest.create({
          parentId,
          name: MANAGED_VM_SECURITY_GROUP,
        }),
      );
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
      const operation = await client.securityGroups.create(
        CreateSecurityGroupRequest.create({
          metadata: ResourceMetadata.create({
            parentId,
            name: MANAGED_VM_SECURITY_GROUP,
          }),
          spec: SecurityGroupSpec.create({ networkId }),
        }),
      );
      await operation.wait();
      group = await client.securityGroups.getByName(
        GetSecurityGroupByNameRequest.create({
          parentId,
          name: MANAGED_VM_SECURITY_GROUP,
        }),
      );
    }
    const groupId = `${group.metadata?.id ?? ""}`.trim();
    if (!groupId || group.spec?.networkId !== networkId) {
      throw new Error(
        `nebius security group '${MANAGED_VM_SECURITY_GROUP}' has unexpected network policy`,
      );
    }
    const rules: Array<{ name: string; spec: SecurityRuleSpec }> = [
      {
        name: "allow-ssh-https",
        spec: SecurityRuleSpec.create({
          access: RuleAccessAction.ALLOW,
          priority: 100,
          protocol: RuleProtocol.TCP,
          type: RuleType.STATEFUL,
          match: {
            $case: "ingress",
            ingress: RuleIngress.create({
              sourceSecurityGroupId: "",
              sourceCidrs: ["0.0.0.0/0"],
              destinationPorts: [22, 443],
            }),
          },
        }),
      },
      {
        name: "allow-instance-metadata",
        spec: SecurityRuleSpec.create({
          access: RuleAccessAction.ALLOW,
          priority: 100,
          protocol: RuleProtocol.ANY,
          type: RuleType.STATEFUL,
          match: {
            $case: "egress",
            egress: RuleEgress.create({
              destinationSecurityGroupId: "",
              destinationCidrs: ["169.254.169.254/32"],
              destinationPorts: [],
            }),
          },
        }),
      },
      ...Array.from(
        { length: Math.ceil(MANAGED_VM_PRIVATE_EGRESS_RANGES.length / 8) },
        (_, index) => ({
          name: `deny-private-egress-${index + 1}`,
          spec: SecurityRuleSpec.create({
            access: RuleAccessAction.DENY,
            priority: 200 + index,
            protocol: RuleProtocol.ANY,
            type: RuleType.STATEFUL,
            match: {
              $case: "egress" as const,
              egress: RuleEgress.create({
                destinationSecurityGroupId: "",
                destinationCidrs: MANAGED_VM_PRIVATE_EGRESS_RANGES.slice(
                  index * 8,
                  index * 8 + 8,
                ),
                destinationPorts: [],
              }),
            },
          }),
        }),
      ),
      {
        name: "allow-public-egress",
        spec: SecurityRuleSpec.create({
          access: RuleAccessAction.ALLOW,
          priority: 900,
          protocol: RuleProtocol.ANY,
          type: RuleType.STATEFUL,
          match: {
            $case: "egress",
            egress: RuleEgress.create({
              destinationSecurityGroupId: "",
              destinationCidrs: ["0.0.0.0/0"],
              destinationPorts: [],
            }),
          },
        }),
      },
    ];
    for (const expected of rules) {
      let observed: any;
      try {
        observed = await client.securityRules.getByName(
          GetSecurityRuleByNameRequest.create({
            parentId: groupId,
            name: expected.name,
          }),
        );
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
        const operation = await client.securityRules.create(
          CreateSecurityRuleRequest.create({
            metadata: ResourceMetadata.create({
              parentId: groupId,
              name: expected.name,
            }),
            spec: expected.spec,
          }),
        );
        await operation.wait();
        observed = await client.securityRules.getByName(
          GetSecurityRuleByNameRequest.create({
            parentId: groupId,
            name: expected.name,
          }),
        );
      }
      if (JSON.stringify(observed.spec) !== JSON.stringify(expected.spec)) {
        throw new Error(
          `nebius managed VM security rule '${expected.name}' has drifted`,
        );
      }
    }
    const observedRules = await client.securityRules.list(
      ListSecurityRulesRequest.create({
        parentId: groupId,
        pageSize: Long.fromNumber(999),
        pageToken: "",
      }),
    );
    const expectedRuleNames = new Set(rules.map(({ name }) => name));
    const unexpectedRuleNames = (observedRules.items ?? [])
      .map((rule) => `${rule.metadata?.name ?? ""}`.trim())
      .filter((name) => name && !expectedRuleNames.has(name));
    if (unexpectedRuleNames.length) {
      throw new Error(
        `nebius managed VM security group has unexpected rules: ${unexpectedRuleNames.join(", ")}`,
      );
    }
    return groupId;
  }

  async ensurePersistentDisk(
    spec: { name: string; size_gb: number; disk_type?: string },
    creds: NebiusProviderCreds,
  ): Promise<{ id: string; name: string; size_gb: number; users: string[] }> {
    await using client = new NebiusClient(creds);
    const parentId = client.parentId();
    if (!parentId) throw new Error("nebius parentId is required");
    const normalized = normalizeDiskSizeGib(spec.size_gb);
    const diskType = diskTypeForValue(spec.disk_type);
    const id = await createDiskOrReuse(
      client,
      parentId,
      sanitizeName(spec.name),
      DiskSpec.create({
        type: diskType,
        blockSizeBytes: blockSizeBytes(),
        size: {
          $case: "sizeGibibytes",
          sizeGibibytes: Long.fromNumber(normalized.sizeGib),
        },
      }),
    );
    const disk = await client.disks.get(GetDiskRequest.create({ id }));
    return {
      id,
      name: disk.metadata?.name ?? spec.name,
      size_gb: Number(disk.status?.sizeBytes ?? 0) / 2 ** 30,
      users: [
        disk.status?.readWriteAttachment,
        ...(disk.status?.readOnlyAttachments ?? []),
      ].filter((value): value is string => !!value),
    };
  }

  async inspectPersistentDisk(
    spec: { name: string },
    creds: NebiusProviderCreds,
  ): Promise<
    { id: string; name: string; size_gb: number; users: string[] } | undefined
  > {
    await using client = new NebiusClient(creds);
    const parentId = client.parentId();
    if (!parentId) throw new Error("nebius parentId is required");
    const id = await findDiskIdByName(
      client,
      parentId,
      sanitizeName(spec.name),
    );
    if (!id) return undefined;
    try {
      const disk = await client.disks.get(GetDiskRequest.create({ id }));
      return {
        id,
        name: disk.metadata?.name ?? spec.name,
        size_gb: Number(disk.status?.sizeBytes ?? 0) / 2 ** 30,
        users: [
          disk.status?.readWriteAttachment,
          ...(disk.status?.readOnlyAttachments ?? []),
        ].filter((value): value is string => !!value),
      };
    } catch (err) {
      if (isNotFoundError(err)) return undefined;
      throw err;
    }
  }

  async resizePersistentDisk(
    spec: { name: string; size_gb: number },
    creds: NebiusProviderCreds,
  ): Promise<void> {
    const observed = await this.inspectPersistentDisk(spec, creds);
    if (!observed) throw new Error(`nebius disk '${spec.name}' not found`);
    await using client = new NebiusClient(creds);
    await updateDiskSize({
      client,
      diskId: observed.id,
      diskType: DiskSpec_DiskType.NETWORK_SSD_NON_REPLICATED,
      sizeGib: normalizeDiskSizeGib(spec.size_gb).sizeGib,
      fallbackName: spec.name,
    });
  }

  async deletePersistentDisk(
    spec: { name: string },
    creds: NebiusProviderCreds,
  ): Promise<void> {
    const observed = await this.inspectPersistentDisk(spec, creds);
    if (!observed) return;
    await using client = new NebiusClient(creds);
    await deleteDiskWithRetry(client, observed.id, "managed-compute-volume");
  }

  /** Delete a disk by id once it is detached; a missing disk is deleted. */
  async deleteDiskById(id: string, creds: NebiusProviderCreds): Promise<void> {
    await using client = new NebiusClient(creds);
    await deleteDiskWithRetry(client, id, undefined);
  }

  async listPersistentDisks(
    creds: NebiusProviderCreds,
    opts?: { namePrefix?: string },
  ): Promise<Array<{ id: string; name: string; size_gb: number }>> {
    await using client = new NebiusClient(creds);
    const parentId = client.parentId();
    if (!parentId) return [];
    const response = await client.disks.list(
      ListDisksRequest.create({
        parentId,
        pageSize: Long.fromNumber(999),
        pageToken: "",
      }),
    );
    return (response.items ?? [])
      .map((disk) => ({
        id: disk.metadata?.id ?? "",
        name: disk.metadata?.name ?? "",
        size_gb: Number(disk.status?.sizeBytes ?? 0) / 2 ** 30,
      }))
      .filter(
        ({ id, name }) =>
          !!id && (!opts?.namePrefix || name.startsWith(opts.namePrefix)),
      );
  }

  async listPublicAddresses(
    creds: NebiusProviderCreds,
    opts?: { namePrefix?: string },
  ): Promise<Array<{ id: string; name: string; ip?: string }>> {
    await using client = new NebiusClient(creds);
    const parentId = client.parentId();
    if (!parentId) return [];
    const response = await client.allocations.list(
      ListAllocationsRequest.create({
        parentId,
        pageSize: Long.fromNumber(999),
        pageToken: "",
      }),
    );
    return (response.items ?? [])
      .map((allocation) => ({
        id: allocation.metadata?.id ?? "",
        name: allocation.metadata?.name ?? "",
        ip: normalizeIp(allocation.status?.details?.allocatedCidr),
      }))
      .filter(
        ({ id, name }) =>
          !!id && (!opts?.namePrefix || name.startsWith(opts.namePrefix)),
      );
  }

  private routingCodeFromId(id?: string): string | undefined {
    if (!id) return undefined;
    const match = id.match(/^[a-z]+-([a-z0-9]{3})/i);
    return match?.[1];
  }

  mapStatus(status?: string): string | undefined {
    if (!status) return undefined;
    const normalized = status.toLowerCase();
    if (normalized.includes("running")) return "running";
    if (normalized.includes("stopping") || normalized.includes("deleting"))
      return "stopping";
    if (normalized.includes("starting")) return "starting";
    if (normalized.includes("stopped")) return "off";
    return undefined;
  }

  async createHost(
    spec: HostSpec,
    creds: NebiusProviderCreds,
  ): Promise<HostRuntime> {
    // The execution boundary for every caller (API, workers, spot probes and
    // returns): no preemptible instance without a pricing option (#684).
    assertNebiusSpotOffered("nebius", spec.pricing_model);
    const spotMaxPrice =
      spec.pricing_model === "spot" ? requireSpotMaxPrice(spec) : undefined;
    await using client = new NebiusClient(creds);
    const parentId = creds.parentId;
    if (!parentId) {
      throw new Error("nebius parentId is required");
    }
    const name = sanitizeName(spec.name, 63);
    const subnetId =
      spec.metadata?.subnet_id ??
      spec.metadata?.nebius_subnet_id ??
      creds.subnetId;
    if (!subnetId) {
      throw new Error("nebius subnetId is required");
    }
    let existing;
    let pageToken = "";
    do {
      const response = await client.instances.list(
        ListInstancesRequest.create({
          parentId,
          pageSize: Long.fromNumber(999),
          pageToken,
        }),
      );
      existing = response.items?.find(
        (instance) => instance.metadata?.name === name,
      );
      pageToken = response.nextPageToken ?? "";
    } while (!existing && pageToken);
    if (existing) {
      const instanceId = `${existing.metadata?.id ?? ""}`.trim();
      if (!instanceId) {
        throw new Error(`existing Nebius instance '${name}' has no ID`);
      }
      const nic = existing.spec?.networkInterfaces?.[0];
      const observedAddressId =
        nic?.publicIpAddress?.allocation?.$case === "allocationId"
          ? nic.publicIpAddress.allocation.allocationId
          : undefined;
      if (
        spec.metadata?.public_address_id &&
        observedAddressId !== spec.metadata.public_address_id
      ) {
        throw new Error(
          `existing Nebius instance '${name}' has an unexpected public address`,
        );
      }
      const expectedSecurityGroups = Array.isArray(
        spec.metadata?.security_group_ids,
      )
        ? spec.metadata.security_group_ids
        : [];
      const observedSecurityGroups =
        nic?.securityGroups?.map((group) => group.id).filter(Boolean) ?? [];
      if (
        expectedSecurityGroups.length !== observedSecurityGroups.length ||
        expectedSecurityGroups.some(
          (id: string) => !observedSecurityGroups.includes(id),
        )
      ) {
        throw new Error(
          `existing Nebius instance '${name}' has unexpected security groups`,
        );
      }
      if (
        spec.metadata?.disable_service_account === true &&
        existing.spec?.serviceAccountId
      ) {
        throw new Error(
          `existing Nebius instance '${name}' has a cloud service account`,
        );
      }
      const requestedPreemptible = spec.pricing_model === "spot";
      const existingPolicyId = instanceSpotPolicyId(existing as any);
      const existingPolicy =
        requestedPreemptible && existingPolicyId
          ? await getNebiusSpotPolicyStatus(client, existingPolicyId)
          : undefined;
      if (
        instanceIsPreemptible(existing) !== requestedPreemptible ||
        (requestedPreemptible &&
          (existingPolicy?.platform !==
            `${spec.metadata?.platform ?? ""}`.trim() ||
            existingPolicy?.max_price_per_gpu_hour !== spotMaxPrice))
      ) {
        throw new Error(
          `existing Nebius instance '${name}' has an unexpected pricing model`,
        );
      }
      const bootDiskId =
        existing.spec?.bootDisk?.type?.$case === "existingDisk"
          ? existing.spec.bootDisk.type.existingDisk.id
          : undefined;
      const secondary = existing.spec?.secondaryDisks ?? [];
      const diskId = (deviceId: string) => {
        const attached = secondary.find((disk) => disk.deviceId === deviceId);
        return attached?.type?.$case === "existingDisk"
          ? attached.type.existingDisk.id
          : undefined;
      };
      logger.info("nebius: adopting existing instance after create retry", {
        name,
        instance_id: instanceId,
      });
      return {
        provider: "nebius",
        instance_id: instanceId,
        public_ip: normalizeIp(
          existing.status?.networkInterfaces?.[0]?.publicIpAddress?.address,
        ),
        ssh_user: spec.metadata?.ssh_user ?? "user",
        zone: spec.region,
        metadata: {
          diskIds: {
            boot: bootDiskId,
            data: diskId("data"),
            scratch: diskId(spec.metadata?.shared_disk_device_id ?? "scratch"),
          },
          subnetId: nic?.subnetId,
        },
      };
    }
    // Before any disk is created: the cap's policy must exist and Nebius's
    // price must be within it, or the instance would never be scheduled.
    let spotPolicyId: string | undefined;
    if (spotMaxPrice) {
      spotPolicyId = await ensureNebiusSpotPricingPolicy(client, {
        parentId,
        platform: `${spec.metadata?.platform}`.trim(),
        max_price_per_gpu_hour: spotMaxPrice,
      });
      const status = await getNebiusSpotPolicyStatus(client, spotPolicyId);
      if (status.scheduling === "blocked") {
        throw new NebiusSpotPriceAboveCapError(spotMaxPrice);
      }
    }
    const serviceAccountId =
      spec.metadata?.disable_service_account === true
        ? undefined
        : (spec.metadata?.service_account_id ??
          spec.metadata?.serviceAccountId ??
          spec.metadata?.nebius_service_account_id);
    let sourceImage =
      spec.metadata?.source_image ??
      spec.metadata?.image_id ??
      spec.metadata?.image;
    const sourceImageFamily =
      spec.metadata?.source_image_family ?? spec.metadata?.image_family;
    const routingCode =
      this.routingCodeFromId(subnetId) ?? this.routingCodeFromId(parentId);
    const imageRouting = this.routingCodeFromId(sourceImage);
    if (
      sourceImage &&
      routingCode &&
      imageRouting &&
      routingCode !== imageRouting
    ) {
      logger.warn("nebius: source image routing code mismatch; using family", {
        source_image: sourceImage,
        source_image_family: sourceImageFamily,
        routing_code: routingCode,
        image_routing: imageRouting,
        parentId,
        subnetId,
      });
      sourceImage = undefined;
    }
    logger.debug("nebius: source image selection", {
      source_image: sourceImage,
      source_image_family: sourceImageFamily,
      metadata_source_image: spec.metadata?.source_image,
      metadata_image_id: spec.metadata?.image_id,
      metadata_image: spec.metadata?.image,
      metadata_source_image_family: spec.metadata?.source_image_family,
      metadata_image_family: spec.metadata?.image_family,
    });
    if (!sourceImage && !sourceImageFamily) {
      throw new Error("nebius source_image or source_image_family is required");
    }

    const bootDiskGb =
      spec.metadata?.boot_disk_gb ??
      spec.metadata?.bootDiskGb ??
      (spec.gpu ? 20 : 10);

    const bootDiskType = DiskSpec_DiskType.NETWORK_SSD;
    const dataDiskType = diskTypeFor(spec);
    const diskIds: NebiusRuntimeMeta["diskIds"] = {};

    logger.info("nebius: creating boot disk", {
      name,
      size_gb: bootDiskGb,
      type: bootDiskType,
    });
    const bootDiskName = spec.metadata?.boot_disk_name ?? `${name}-boot`;
    const freshBootDisk =
      spec.metadata?.fresh_boot_disk === true &&
      !spec.metadata?.boot_disk_provider_id;
    if (freshBootDisk) {
      await deleteLeftoverBootDisk(client, parentId, bootDiskName);
    }
    diskIds.boot = spec.metadata?.boot_disk_provider_id
      ? spec.metadata.boot_disk_provider_id
      : await createDiskOrReuse(
          client,
          parentId,
          bootDiskName,
          DiskSpec.create({
            type: bootDiskType,
            blockSizeBytes: blockSizeBytes(),
            size: {
              $case: "sizeGibibytes",
              sizeGibibytes: Long.fromNumber(bootDiskGb),
            },
            source: sourceImage
              ? { $case: "sourceImageId", sourceImageId: sourceImage }
              : {
                  $case: "sourceImageFamily",
                  sourceImageFamily: SourceImageFamily.create({
                    imageFamily: sourceImageFamily!,
                  }),
                },
          }),
          // a fresh disk is never one that appeared since the delete above
          freshBootDisk ? { reuse: false } : undefined,
        );

    const storageMode = spec.metadata?.storage_mode;
    if (storageMode === "persistent") {
      const existingDataDiskId =
        spec.metadata?.data_disk_id ?? spec.metadata?.dataDiskId ?? undefined;
      const normalized = normalizeDiskSizeGib(spec.disk_gb);
      if (normalized.adjusted) {
        logger.info("nebius: adjusting data disk size to provider increment", {
          name,
          from_gb: spec.disk_gb,
          to_gb: normalized.sizeGib,
        });
      }
      logger.info("nebius: creating data disk", {
        name,
        size_gb: normalized.sizeGib,
        type: dataDiskType,
      });
      const dataDiskName = `${name}-data`;
      if (existingDataDiskId) {
        diskIds.data = existingDataDiskId;
      } else {
        diskIds.data = await createDiskOrReuse(
          client,
          parentId,
          dataDiskName,
          DiskSpec.create({
            type: dataDiskType,
            blockSizeBytes: blockSizeBytes(),
            size: {
              $case: "sizeGibibytes",
              sizeGibibytes: Long.fromNumber(normalized.sizeGib),
            },
          }),
        );
      }
    }
    const sharedDiskGb = Number(spec.shared_disk_gb ?? 0);
    const wantsSharedScratch =
      Number.isFinite(sharedDiskGb) && sharedDiskGb > 0;
    let scratchDiskType: DiskSpec_DiskType | undefined;
    if (wantsSharedScratch) {
      const existingScratchDiskId =
        spec.metadata?.shared_disk_id ??
        spec.metadata?.sharedDiskId ??
        undefined;
      scratchDiskType = sharedScratchDiskTypeFor(spec);
      const normalized = normalizeDiskSizeGib(sharedDiskGb);
      if (normalized.adjusted) {
        logger.info(
          "nebius: adjusting shared scratch disk size to provider increment",
          {
            name,
            from_gb: sharedDiskGb,
            to_gb: normalized.sizeGib,
          },
        );
      }
      logger.info("nebius: creating shared scratch disk", {
        name,
        size_gb: normalized.sizeGib,
        type: scratchDiskType,
      });
      const scratchDiskName =
        spec.metadata?.shared_disk_name ?? `${name}-scratch`;
      if (existingScratchDiskId) {
        diskIds.scratch = existingScratchDiskId;
      } else {
        diskIds.scratch = await createDiskOrReuse(
          client,
          parentId,
          scratchDiskName,
          DiskSpec.create({
            type: scratchDiskType,
            blockSizeBytes: blockSizeBytes(),
            size: {
              $case: "sizeGibibytes",
              sizeGibibytes: Long.fromNumber(normalized.sizeGib),
            },
          }),
        );
      }
    }

    const userData = buildUserData(spec) ?? "";
    const sshKeys = normalizeSshKeys(
      spec.metadata?.ssh_public_keys,
      creds.sshPublicKey,
    );
    const cloudInit = [
      "#cloud-config",
      "users:",
      `  - name: ${spec.metadata?.ssh_user ?? "user"}`,
      "    sudo: ALL=(ALL) NOPASSWD:ALL",
      "    shell: /bin/bash",
      "    ssh_authorized_keys:",
      ...sshKeys.map((key) => `      - ${key}`),
      userData ? "runcmd:" : "",
      userData ? `  - [ bash, -lc, ${JSON.stringify(userData)} ]` : "",
    ]
      .filter((line) => line !== "")
      .join("\n");

    logger.info("nebius: creating instance", { name, subnetId });
    logger.debug("nebius: network interface", {
      subnetId,
      privateIp: "auto",
      publicIp: true,
    });
    const machineType = spec.metadata?.machine_type;
    if (!machineType) {
      throw new Error("nebius machine_type is required");
    }
    const platform = spec.metadata?.platform;
    if (!platform) {
      throw new Error("nebius platform is required");
    }

    const createOp = await client.instances.create(
      CreateInstanceRequest.create({
        metadata: ResourceMetadata.create({
          parentId,
          name,
        }),
        spec: InstanceSpec.create({
          ...(serviceAccountId ? { serviceAccountId } : {}),
          resources: ResourcesSpec.create({
            platform,
            size: { $case: "preset", preset: machineType },
          }),
          networkInterfaces: [
            NetworkInterfaceSpec.create({
              subnetId,
              name: "eth0",
              // Nebius requires ipAddress to be present even when auto-assigning.
              ipAddress: IPAddress.create({}),
              publicIpAddress: PublicIPAddress.create({
                // Project hosts use a provider-managed dynamic address. Managed
                // compute VMs pass an explicit allocation so their controller
                // can safely recreate the instance around a persistent disk.
                static: !!spec.metadata?.public_address_id,
                ...(spec.metadata?.public_address_id
                  ? {
                      allocation: {
                        $case: "allocationId" as const,
                        allocationId: spec.metadata.public_address_id,
                      },
                    }
                  : {}),
              }),
              aliases: [],
              securityGroups: Array.isArray(spec.metadata?.security_group_ids)
                ? spec.metadata.security_group_ids.map((id: string) =>
                    SecurityGroup.create({ id }),
                  )
                : [],
            }),
          ],
          bootDisk: AttachedDiskSpec.create({
            attachMode: AttachedDiskSpec_AttachMode.READ_WRITE,
            deviceId: "boot",
            type: {
              $case: "existingDisk",
              existingDisk: ExistingDisk.create({ id: diskIds.boot! }),
            },
          }),
          secondaryDisks: [
            ...(diskIds.data
              ? [
                  AttachedDiskSpec.create({
                    attachMode: AttachedDiskSpec_AttachMode.READ_WRITE,
                    deviceId: "data",
                    type: {
                      $case: "existingDisk",
                      existingDisk: ExistingDisk.create({ id: diskIds.data }),
                    },
                  }),
                ]
              : []),
            ...(diskIds.scratch
              ? [
                  AttachedDiskSpec.create({
                    attachMode: AttachedDiskSpec_AttachMode.READ_WRITE,
                    deviceId: spec.metadata?.shared_disk_device_id ?? "scratch",
                    type: {
                      $case: "existingDisk",
                      existingDisk: ExistingDisk.create({
                        id: diskIds.scratch,
                      }),
                    },
                  }),
                ]
              : []),
          ],
          filesystems: [],
          cloudInitUserData: cloudInit,
          stopped: false,
          recoveryPolicy:
            spec.pricing_model === "spot"
              ? InstanceRecoveryPolicy.FAIL
              : InstanceRecoveryPolicy.RECOVER,
          preemptible:
            spec.pricing_model === "spot"
              ? PreemptibleSpec.create({
                  onPreemption: PreemptibleSpec_PreemptionPolicy.STOP,
                })
              : undefined,
          ...(spotPolicyId
            ? {
                pricingModel: {
                  $case: "spotPricingPolicy" as const,
                  spotPricingPolicy: SpotPricingPolicySpec.create({
                    id: spotPolicyId,
                  }),
                },
              }
            : {}),
          hostname: name,
        }),
      }),
    );
    await createOp.wait();

    const runtime: HostRuntime = {
      provider: "nebius",
      instance_id: createOp.resourceId(),
      ssh_user: spec.metadata?.ssh_user ?? "user",
      zone: spec.region,
      metadata: {
        diskIds,
        diskTypeCode: dataDiskType.code,
        ...(scratchDiskType
          ? {
              scratchDiskTypeCode: scratchDiskType.code,
              shared_disk_id: diskIds.scratch,
              shared_disk_name:
                spec.metadata?.shared_disk_name ?? `${name}-scratch`,
            }
          : {}),
        subnetId,
        ...(spotPolicyId
          ? {
              spot_pricing_policy_id: spotPolicyId,
              spot_max_price_per_gpu_hour: spotMaxPrice,
            }
          : {}),
      },
    };
    return runtime;
  }

  /** Nebius's live spot price for a new Spot VM's cap (#684). */
  async quoteSpotPrice(
    creds: NebiusProviderCreds,
    opts: { region: string; platform: string },
  ): Promise<NebiusSpotQuote> {
    await using client = new NebiusClient(creds);
    return await quoteNebiusSpotPrice(client, opts);
  }

  /** For a Spot instance Nebius stopped: its cap when the stop was for price,
   * else undefined. A missing instance or policy is not a price stop. */
  async spotPriceStopCap(
    runtime: HostRuntime,
    creds: NebiusProviderCreds,
  ): Promise<string | undefined> {
    if (hasProvisionalInstanceId(runtime)) return undefined;
    await using client = new NebiusClient(creds);
    let instance;
    try {
      instance = await client.instances.get(
        GetInstanceRequest.create({ id: runtime.instance_id }),
      );
    } catch (err) {
      if (isNotFoundError(err)) return undefined;
      throw err;
    }
    const policyId = instanceSpotPolicyId(instance as any);
    if (!policyId) return undefined;
    return await nebiusSpotPriceStopCap(client, policyId);
  }

  /** The per-GPU cap of the policy an existing Spot instance runs under, or
   * undefined when it has none. */
  async spotPolicyCap(
    policyId: string,
    creds: NebiusProviderCreds,
  ): Promise<string | undefined> {
    await using client = new NebiusClient(creds);
    return (await getNebiusSpotPolicyStatus(client, policyId))
      .max_price_per_gpu_hour;
  }

  async startHost(
    runtime: HostRuntime,
    creds: NebiusProviderCreds,
    opts?: { allow_preemptible?: boolean },
  ) {
    await using client = new NebiusClient(creds);
    await assertPreemptibleStartAllowed(client, runtime, opts);
    const op = await client.instances.start(
      StartInstanceRequest.create({ id: runtime.instance_id }),
    );
    await op.wait();
  }

  async stopHost(runtime: HostRuntime, creds: NebiusProviderCreds) {
    if (hasProvisionalInstanceId(runtime)) return;
    await using client = new NebiusClient(creds);
    try {
      const op = await client.instances.stop(
        StopInstanceRequest.create({ id: runtime.instance_id }),
      );
      await op.wait();
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
      logger.info("nebius: stop ignored; instance missing", {
        instance_id: runtime.instance_id,
      });
    }
  }

  async setPricingModel(
    runtime: HostRuntime,
    pricingModel: "spot" | "on_demand",
    _creds: NebiusProviderCreds,
  ) {
    // Nebius defines preemptible as immutable. Callers must preserve the disks,
    // replace the instance, and create the replacement with the new class.
    throw new Error(
      `Nebius pricing model is immutable; replace instance '${runtime.instance_id}' to use '${pricingModel}'`,
    );
  }

  async listCapacityAdvice(
    creds: NebiusProviderCreds,
  ): Promise<NebiusCapacityAdvice[]> {
    await using client = new NebiusClient(creds);
    const tenantId = await nebiusTenantId(client, creds);
    const advice: NebiusCapacityAdvice[] = [];
    let pageToken = "";
    const seenPageTokens = new Set<string>();
    do {
      if (seenPageTokens.has(pageToken)) {
        throw new Error("Nebius Capacity Advisor repeated a page token");
      }
      seenPageTokens.add(pageToken);
      const response = await client.resourceAdvice.list(
        ListResourceAdviceRequest.create({
          parentId: tenantId,
          pageSize: Long.fromNumber(200),
          pageToken,
        }),
      );
      for (const item of response.items ?? []) {
        const details =
          item.spec?.resourceDetails?.$case === "computeInstance"
            ? item.spec.resourceDetails.computeInstance
            : undefined;
        const machineType = `${details?.preset?.name ?? ""}`.trim();
        if (!details || !machineType) continue;
        advice.push({
          region: item.spec?.region ?? "",
          fabric: item.spec?.fabric ?? "",
          platform: details.platform,
          machine_type: machineType,
          gpu_count: details.preset?.resources?.gpuCount,
          spot: normalizeCapacityAvailability(item.status?.preemptible),
          on_demand: normalizeCapacityAvailability(item.status?.onDemand),
        });
      }
      pageToken = response.nextPageToken ?? "";
      if (advice.length > 5_000) {
        throw new Error("Nebius Capacity Advisor returned too many entries");
      }
    } while (pageToken);
    return advice;
  }

  /** The tenant's quota allowances in every region (Nebius quotas are the
   * tenant's, e.g. compute.instance.non-gpu.vcpu per region), with their
   * current usage. */
  async listQuotaAllowances(
    creds: NebiusProviderCreds,
  ): Promise<NebiusQuotaAllowance[]> {
    await using client = new NebiusClient(creds);
    const tenantId = await nebiusTenantId(client, creds);
    const allowances: NebiusQuotaAllowance[] = [];
    let pageToken = "";
    const seenPageTokens = new Set<string>();
    do {
      if (seenPageTokens.has(pageToken)) {
        throw new Error("Nebius quota allowances repeated a page token");
      }
      seenPageTokens.add(pageToken);
      const response = await client.quotaAllowances.list(
        ListQuotaAllowancesRequest.create({
          parentId: tenantId,
          pageSize: Long.fromNumber(1000),
          pageToken,
        }),
      );
      for (const item of response.items ?? []) {
        const allowance = normalizeNebiusQuotaAllowance(item);
        if (allowance) allowances.push(allowance);
      }
      pageToken = response.nextPageToken ?? "";
      if (allowances.length > 20_000) {
        throw new Error("Nebius returned too many quota allowances");
      }
    } while (pageToken);
    return allowances;
  }

  async startRefusal(
    runtime: HostRuntime,
    creds: NebiusProviderCreds,
  ): Promise<string | undefined> {
    if (NEBIUS_SPOT_OFFERED) return undefined;
    await using client = new NebiusClient(creds);
    // a failed lookup throws (and the work retries); only an instance that
    // really is preemptible is refused
    const instance = await client.instances.get(
      GetInstanceRequest.create({ id: runtime.instance_id }),
    );
    return instanceIsPreemptible(instance as any)
      ? NEBIUS_SPOT_UNAVAILABLE_MESSAGE
      : undefined;
  }

  async restartHost(runtime: HostRuntime, creds: NebiusProviderCreds) {
    await using client = new NebiusClient(creds);
    // refuse before stopping: a refused restart leaves the instance running
    await assertPreemptibleStartAllowed(client, runtime);
    const stopOp = await client.instances.stop(
      StopInstanceRequest.create({ id: runtime.instance_id }),
    );
    await stopOp.wait();
    const startOp = await client.instances.start(
      StartInstanceRequest.create({ id: runtime.instance_id }),
    );
    await startOp.wait();
  }

  async deleteHost(
    runtime: HostRuntime,
    creds: NebiusProviderCreds,
    opts?: { preserveDataDisk?: boolean },
  ) {
    if (hasProvisionalInstanceId(runtime)) return;
    await using client = new NebiusClient(creds);
    try {
      const op = await client.instances.delete(
        DeleteInstanceRequest.create({ id: runtime.instance_id }),
      );
      await op.wait();
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
      logger.info("nebius: instance already deleted", {
        instance_id: runtime.instance_id,
      });
    }
    const diskIds = (runtime.metadata as NebiusRuntimeMeta | undefined)
      ?.diskIds;
    const disksToDelete = opts?.preserveDataDisk
      ? [diskIds?.boot]
      : [diskIds?.scratch, diskIds?.data, diskIds?.boot];
    for (const diskId of disksToDelete.filter(Boolean) as string[]) {
      await deleteDiskWithRetry(client, diskId, runtime.instance_id);
    }
  }

  async deleteInstanceOnly(
    runtime: HostRuntime,
    creds: NebiusProviderCreds,
  ): Promise<void> {
    if (hasProvisionalInstanceId(runtime)) return;
    await using client = new NebiusClient(creds);
    try {
      const op = await client.instances.delete(
        DeleteInstanceRequest.create({ id: runtime.instance_id }),
      );
      await op.wait();
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  }

  async resizeDisk(
    runtime: HostRuntime,
    newSizeGb: number,
    creds: NebiusProviderCreds,
  ) {
    await using client = new NebiusClient(creds);
    const diskIds = (runtime.metadata as NebiusRuntimeMeta | undefined)
      ?.diskIds;
    if (!diskIds?.data) {
      throw new Error("nebius: no data disk to resize");
    }
    const diskTypeCode = (runtime.metadata as NebiusRuntimeMeta | undefined)
      ?.diskTypeCode;
    return await updateDiskSize({
      client,
      diskId: diskIds.data,
      diskType: diskTypeFromCode(diskTypeCode),
      sizeGib: newSizeGb,
    });
  }

  async resizeSharedScratchDisk(
    runtime: HostRuntime,
    newSizeGb: number,
    creds: NebiusProviderCreds,
  ) {
    await using client = new NebiusClient(creds);
    const meta = runtime.metadata as NebiusRuntimeMeta | undefined;
    const diskId =
      meta?.diskIds?.scratch ?? (runtime.metadata as any)?.shared_disk_id;
    if (!diskId) {
      throw new Error("nebius: no shared scratch disk to resize");
    }
    const diskType = diskTypeFromCode(meta?.scratchDiskTypeCode);
    const normalized = normalizeDiskSizeGib(newSizeGb);
    await updateDiskSize({
      client,
      diskId,
      diskType,
      sizeGib: normalized.sizeGib,
      fallbackName: (runtime.metadata as any)?.shared_disk_name,
    });
  }

  async ensureSharedScratchDisk(
    runtime: HostRuntime,
    spec: HostSpec,
    creds: NebiusProviderCreds,
  ): Promise<HostRuntime> {
    const sharedDiskGb = Number(spec.shared_disk_gb ?? 0);
    if (!Number.isFinite(sharedDiskGb) || sharedDiskGb <= 0) {
      throw new Error("nebius: shared scratch disk size is required");
    }
    const parentId = creds.parentId;
    if (!parentId) {
      throw new Error("nebius parentId is required");
    }
    await using client = new NebiusClient(creds);
    const meta = runtime.metadata as NebiusRuntimeMeta | undefined;
    const scratchDiskType = sharedScratchDiskTypeFor(spec);
    const normalized = normalizeDiskSizeGib(sharedDiskGb);
    const scratchDiskName =
      spec.metadata?.shared_disk_name ??
      (runtime.metadata as any)?.shared_disk_name ??
      `${spec.name}-scratch`;
    const existingScratchDiskId =
      meta?.diskIds?.scratch ??
      (runtime.metadata as any)?.shared_disk_id ??
      spec.metadata?.shared_disk_id ??
      spec.metadata?.sharedDiskId ??
      undefined;
    const scratchDiskId =
      existingScratchDiskId ??
      (await createDiskOrReuse(
        client,
        parentId,
        scratchDiskName,
        DiskSpec.create({
          type: scratchDiskType,
          blockSizeBytes: blockSizeBytes(),
          size: {
            $case: "sizeGibibytes",
            sizeGibibytes: Long.fromNumber(normalized.sizeGib),
          },
        }),
      ));
    const instance = await client.instances.get(
      GetInstanceRequest.create({ id: runtime.instance_id }),
    );
    const secondaryDisks = [...(instance.spec?.secondaryDisks ?? [])];
    const hasScratchAttachment = secondaryDisks.some((disk: any) => {
      const existingDisk =
        disk.type?.$case === "existingDisk"
          ? disk.type.existingDisk?.id
          : undefined;
      return disk.deviceId === "scratch" || existingDisk === scratchDiskId;
    });
    if (!hasScratchAttachment) {
      secondaryDisks.push(
        AttachedDiskSpec.create({
          attachMode: AttachedDiskSpec_AttachMode.READ_WRITE,
          deviceId: "scratch",
          type: {
            $case: "existingDisk",
            existingDisk: ExistingDisk.create({ id: scratchDiskId }),
          },
        }),
      );
      const op = await client.instances.update(
        UpdateInstanceRequest.create({
          metadata: ResourceMetadata.create({
            id: runtime.instance_id,
            name:
              instance.metadata?.name ??
              (runtime.metadata as any)?.instance_name ??
              spec.name,
          }),
          spec: InstanceSpec.create({
            ...(instance.spec ?? {}),
            secondaryDisks,
          }),
        }),
      );
      await op.wait();
    }
    return {
      ...runtime,
      metadata: {
        ...(runtime.metadata ?? {}),
        diskIds: {
          ...(meta?.diskIds ?? {}),
          scratch: scratchDiskId,
        },
        scratchDiskTypeCode: scratchDiskType.code,
        shared_disk_id: scratchDiskId,
        shared_disk_name: scratchDiskName,
      },
    };
  }

  async deleteSharedScratchDisk(
    runtime: HostRuntime,
    creds: NebiusProviderCreds,
  ) {
    await using client = new NebiusClient(creds);
    const diskId =
      (runtime.metadata as NebiusRuntimeMeta | undefined)?.diskIds?.scratch ??
      (runtime.metadata as any)?.shared_disk_id;
    if (!diskId) return;
    await deleteDiskWithRetry(client, diskId, runtime.instance_id);
  }

  async getInstance(
    runtime: HostRuntime,
    creds: NebiusProviderCreds,
  ): Promise<RemoteInstance | undefined> {
    if (hasProvisionalInstanceId(runtime)) return undefined;
    await using client = new NebiusClient(creds);
    let instance;
    try {
      instance = await client.instances.get(
        GetInstanceRequest.create({ id: runtime.instance_id }),
      );
    } catch (err) {
      if (isNotFoundError(err)) {
        logger.info("nebius: instance not found", {
          instance_id: runtime.instance_id,
        });
        return undefined;
      }
      throw err;
    }
    const status = instance.status?.state?.name;
    const publicIp = normalizeIp(
      instance.status?.networkInterfaces?.[0]?.publicIpAddress?.address,
    );
    const resources = instance.spec?.resources;
    const machineType =
      resources?.size?.$case === "preset" ? resources.size.preset : undefined;
    const platform = resources?.platform || undefined;
    const preemptible = instanceIsPreemptible(instance);
    const securityGroupIds =
      instance.spec?.networkInterfaces?.[0]?.securityGroups
        ?.map((group) => `${group.id ?? ""}`.trim())
        .filter(Boolean) ?? [];
    return {
      instance_id: runtime.instance_id,
      name: instance.metadata?.name,
      status,
      public_ip: publicIp,
      metadata: {
        ...(machineType ? { machine_type: machineType } : {}),
        ...(platform ? { platform } : {}),
        pricing_model: preemptible ? "spot" : "on_demand",
        preemptible,
        ...(instanceSpotPolicyId(instance as any)
          ? { spot_pricing_policy_id: instanceSpotPolicyId(instance as any) }
          : {}),
        provider_state: status,
        reconciling: instance.status?.reconciling ?? false,
        maintenance_event_id: instance.status?.maintenanceEventId || undefined,
        reservation_id: instance.status?.reservationId || undefined,
        disk_attachments:
          instance.status?.diskAttachments?.map((attachment) => ({
            id: attachment.id,
            name: attachment.name,
            managed: attachment.isManaged,
          })) ?? [],
        security_group_ids: securityGroupIds,
        service_account_id: instance.spec?.serviceAccountId || undefined,
      },
    };
  }

  async getStatus(
    runtime: HostRuntime,
    creds: NebiusProviderCreds,
  ): Promise<"starting" | "running" | "stopped" | "error"> {
    const instance = await this.getInstance(runtime, creds);
    if (!instance) {
      return "stopped";
    }
    const status = normalizeNebiusInstanceStatus(instance.status);
    return status === "stopping" ? "starting" : status;
  }

  async listInstances(
    creds: NebiusProviderCreds,
    opts?: { namePrefix?: string },
  ): Promise<RemoteInstance[]> {
    await using client = new NebiusClient(creds);
    const parentId = client.parentId();
    if (!parentId) return [];
    const res = await client.instances.list(
      ListInstancesRequest.create({
        parentId,
        pageSize: Long.fromNumber(999),
        pageToken: "",
      }),
    );
    const items = res.items ?? [];
    return items
      .filter((item) => {
        const name = item.metadata?.name ?? "";
        return opts?.namePrefix ? name.startsWith(opts.namePrefix) : true;
      })
      .map((item) => ({
        instance_id: item.metadata?.id ?? "",
        name: item.metadata?.name ?? "",
        status: item.status?.state?.name,
        public_ip: normalizeIp(
          item.status?.networkInterfaces?.[0]?.publicIpAddress?.address,
        ),
      }))
      .filter((item) => !!item.instance_id);
  }
}
