/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Nebius managed compute: a managed security group instead of firewall tags,
// addresses and disks bound in the immutable instance spec (so pricing and
// preset changes replace the instance), SSH keys pushed over SSH, max-price
// Spot (#684), and unmetered egress.

import { NEBIUS_SPOT_OFFERED } from "@cocalc/util/consts/nebius-spot";
import {
  NebiusProvider,
  type HostSpec,
  type NebiusCapacityAdvice,
} from "@cocalc/cloud";
import { getProviderContext } from "@cocalc/server/cloud/provider-context";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getNebiusRegionKeys } from "@cocalc/server/cloud/nebius-credentials";
import { buildHostSpec } from "@cocalc/server/cloud/host-util";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import {
  managedVmSshHostIdentityBootstrapScript,
  managedVmSshKeySyncArgs,
  managedVmSshKeysBootstrapScript,
  syncManagedVmSshKeys,
} from "./shared-ssh";
import { getComputeVmConfig } from "../config";
import type { ComputeVmRow } from "../types";
import {
  detachNebiusComputeVmForIntentionalStop,
  inspectProviderComputeVm,
  runtimeFor,
} from "../provider";
import {
  ComputeCapacityError,
  ComputeQuotaError,
  type ManagedComputeProviderAdapter,
  type ProviderInventory,
  type ProviderInventoryRequest,
} from "./types";
import {
  markNebiusQuotaExhausted,
  nebiusQuotaExceededName,
  nebiusQuotaRefusalMessage,
} from "./nebius-quota";
import { invalidateNebiusQuotaCache } from "./nebius-quota-service";
import {
  describedNebiusError,
  isNebiusNoCapacityError,
  nebiusErrorReason,
} from "./nebius-errors";

/** Nebius, with a create or start that fails for a quota of ours
 * (RESOURCE_EXHAUSTED, e.g. compute.instance.non-gpu.vcpu) or for lack of
 * capacity classified as no capacity, so the worker leaves the VM stopped
 * with a clear reason instead of retrying. The quota is remembered (for
 * when quotas can't be read) and the cached quotas are read again. Any other
 * failed operation says why (its status code, message and details), never
 * just "Operation … failed: ". */
export class NebiusComputeCloud extends NebiusProvider {
  async createHost(...args: Parameters<NebiusProvider["createHost"]>) {
    const where = {
      region: args[0].region,
      machine_type: `${args[0].metadata?.machine_type ?? ""}`,
    };
    await refuseWithoutNebiusCapacity(args[0]);
    try {
      return await super.createHost(...args);
    } catch (err) {
      throw nebiusStartError(err, where);
    }
  }

  async startHost(...args: Parameters<NebiusProvider["startHost"]>) {
    try {
      return await super.startHost(...args);
    } catch (err) {
      throw nebiusStartError(err, {
        // a Nebius runtime's zone is its region (runtimeFor)
        region: `${args[0].zone ?? ""}`.trim(),
        machine_type: `${args[0].metadata?.machine_type ?? ""}`,
      });
    }
  }
}

/** Why a create or start failed, classified: a quota of ours
 * (ComputeQuotaError), no capacity (ComputeCapacityError), or the error
 * with its Nebius reason spelled out. */
export function nebiusStartError(
  err: unknown,
  where: { region: string; machine_type: string },
): unknown {
  const described = describedNebiusError(err);
  const quota = nebiusQuotaError(described, where);
  if (quota !== described) return quota;
  if (isNebiusNoCapacityError(err)) {
    return new ComputeCapacityError(
      where.machine_type,
      where.region,
      undefined,
      "nebius",
      nebiusErrorReason(err)?.slice(0, 300),
    );
  }
  return described;
}

/** Before creating an instance: Nebius's Capacity Advisor (read at most a
 * minute ago) reporting none of this preset available in the region, for
 * the pricing model, refuses the start with no capacity, rather than
 * creating an instance that waits in STARTING (seen in a pilot: L40S,
 * "0 available", a start that failed after 6 minutes). Only fresh advice
 * that says none counts; unknown or unreadable advice does not refuse. */
async function refuseWithoutNebiusCapacity(spec: HostSpec): Promise<void> {
  const machine_type = `${spec.metadata?.machine_type ?? ""}`;
  if (!machine_type || !spec.region) return;
  let advice: NebiusCapacityAdvice[];
  try {
    advice = await getNebiusComputeCapacityAdvice();
  } catch {
    return;
  }
  const verdict = nebiusAdvisedNoCapacity(advice, {
    region: spec.region,
    machine_type,
    platform: `${spec.metadata?.platform ?? ""}` || undefined,
    pricing_model: spec.pricing_model === "spot" ? "spot" : "on_demand",
  });
  if (verdict) {
    throw new ComputeCapacityError(
      machine_type,
      spec.region,
      undefined,
      "nebius",
      verdict,
    );
  }
}

/** Why the Capacity Advisor says this machine can't be had now, or
 * undefined if it may: the best matching entry (any fabric) is fresh and
 * has none available, or has reached its limit. Pure. */
export function nebiusAdvisedNoCapacity(
  advice: NebiusCapacityAdvice[],
  want: {
    region: string;
    machine_type: string;
    platform?: string;
    pricing_model: "spot" | "on_demand";
  },
): string | undefined {
  const matches = advice
    .filter(
      (item) =>
        item.region === want.region &&
        item.machine_type === want.machine_type &&
        (!want.platform || item.platform === want.platform),
    )
    .map((item) => item[want.pricing_model])
    .filter((capacity): capacity is NonNullable<typeof capacity> => !!capacity);
  if (!matches.length) return undefined;
  const usable = matches.some(
    (capacity) =>
      capacity.availability_level !== "limit_reached" &&
      (capacity.data_state !== "fresh" || capacity.available > 0),
  );
  if (usable) return undefined;
  return "Nebius Capacity Advisor reports none available";
}

/** A Nebius quota error as a ComputeQuotaError; any other error as is. */
export function nebiusQuotaError(
  err: unknown,
  where: { region: string; machine_type: string },
): unknown {
  const quota = nebiusQuotaExceededName(err);
  if (!quota) return err;
  if (where.region) markNebiusQuotaExhausted(where.region, quota);
  invalidateNebiusQuotaCache();
  return new ComputeQuotaError(
    where.machine_type,
    where.region,
    quota,
    nebiusQuotaRefusalMessage(where.region || "this region"),
  );
}

const nebiusProvider = new NebiusComputeCloud();
let nebiusSecurityGroupCheck:
  | { key: string; checked_at: number; security_group_id: string }
  | undefined;
const NETWORK_CACHE_MS = 60_000;
const NEBIUS_CAPACITY_CACHE_MS = 60_000;
let nebiusCapacityCache:
  | { project_id: string; checked_at: number; advice: NebiusCapacityAdvice[] }
  | undefined;
const nebiusCapacityRequests = new Map<
  string,
  Promise<NebiusCapacityAdvice[]>
>();

async function context(region?: string) {
  const config = await getComputeVmConfig();
  const { creds } = await getProviderContext("nebius", { region });
  return { config, creds };
}

export function resetNebiusCapacityCacheForTesting(): void {
  nebiusCapacityCache = undefined;
  nebiusCapacityRequests.clear();
}

export async function getNebiusComputeCapacityAdvice(): Promise<
  NebiusCapacityAdvice[]
> {
  const settings = await getServerSettings();
  const region = getNebiusRegionKeys(settings)[0];
  if (!region) return [];
  const { creds } = await context(region);
  const cached = nebiusCapacityCache;
  if (
    cached &&
    cached.project_id === creds.parentId &&
    Date.now() - cached.checked_at < NEBIUS_CAPACITY_CACHE_MS
  ) {
    return cached.advice;
  }
  const pending = nebiusCapacityRequests.get(creds.parentId);
  if (pending) return await pending;
  const request = nebiusProvider.listCapacityAdvice(creds).then((advice) => {
    nebiusCapacityCache = {
      project_id: creds.parentId,
      checked_at: Date.now(),
      advice,
    };
    return advice;
  });
  nebiusCapacityRequests.set(creds.parentId, request);
  try {
    return await request;
  } finally {
    if (nebiusCapacityRequests.get(creds.parentId) === request) {
      nebiusCapacityRequests.delete(creds.parentId);
    }
  }
}

/** Max-price mode only (#684): a Nebius Spot instance is created with the
 * cap that its billed Spot rate was set from. Without one the provider
 * refuses to create it. */
export function nebiusSpotSpecMetadata(
  vm: Pick<ComputeVmRow, "metadata">,
  pricingModel: string,
): { spot_max_price_per_gpu_hour?: string } {
  if (pricingModel !== "spot") return {};
  const cap = vm.metadata?.billing?.nebius_spot?.max_price_per_gpu_hour;
  return cap ? { spot_max_price_per_gpu_hour: `${cap}` } : {};
}

export function mergeManagedNebiusSpec(
  base: HostSpec,
  managed: HostSpec,
  securityGroupId: string,
): HostSpec {
  return {
    ...base,
    ...managed,
    metadata: {
      ...(base.metadata ?? {}),
      ...(managed.metadata ?? {}),
      security_group_ids: [securityGroupId],
    },
  };
}

/** Nebius's live spot price for a dedicated VM's cap (#684). */
export async function quoteNebiusComputeSpotPrice(opts: {
  region: string;
  platform: string;
}) {
  const { creds } = await context(opts.region);
  return await nebiusProvider.quoteSpotPrice(creds, opts);
}

/** Why a stopped Nebius instance no longer matches its VM and must be
 * replaced before it starts (its disks and address are kept): Nebius can't
 * change an instance's preset, platform or pricing in place. Undefined when
 * it matches. */
export function nebiusInstanceReplacementReason(
  vm: Pick<
    ComputeVmRow,
    | "provider"
    | "machine_type"
    | "provider_spec"
    | "effective_pricing_model"
    | "metadata"
  >,
  observed: { machine_type?: string; platform?: string; spot_cap?: string },
): string | undefined {
  if (vm.provider !== "nebius") return undefined;
  if (observed.machine_type && observed.machine_type !== vm.machine_type) {
    return "machine_type";
  }
  const platform = vm.provider_spec?.platform;
  if (observed.platform && platform && observed.platform !== platform) {
    return "platform";
  }
  if (vm.effective_pricing_model === "spot") {
    const billed = vm.metadata?.billing?.nebius_spot?.max_price_per_gpu_hour;
    if (!billed || observed.spot_cap !== `${billed}`) return "spot_cap";
  }
  return undefined;
}

async function ensureNebiusManagedComputeSecurityGroup(region: string) {
  const { creds } = await context(region);
  const securityKey = `${creds.parentId ?? ""}:${creds.subnetId ?? ""}`;
  if (
    !nebiusSecurityGroupCheck ||
    nebiusSecurityGroupCheck.key !== securityKey ||
    Date.now() - nebiusSecurityGroupCheck.checked_at > NETWORK_CACHE_MS
  ) {
    nebiusSecurityGroupCheck = {
      key: securityKey,
      checked_at: Date.now(),
      security_group_id:
        await nebiusProvider.ensureManagedComputeSecurityGroup(creds),
    };
  }
  return nebiusSecurityGroupCheck.security_group_id;
}

/** The key sync's ssh arguments (shared with other "ssh" providers). */
export const nebiusManagedSshKeySyncArgs = managedVmSshKeySyncArgs;

async function listNebiusInventory(
  opts: ProviderInventoryRequest,
): Promise<ProviderInventory | undefined> {
  const settings = await getServerSettings();
  const nebiusRegions = new Set([
    ...getNebiusRegionKeys(settings),
    ...opts.vms
      .filter(({ provider }) => provider === "nebius")
      .map(({ region }) => region),
    ...opts.volumes
      .filter(({ provider }) => provider === "nebius")
      .map(({ region }) => region),
  ]);
  const inventory: ProviderInventory = {
    instances: [],
    disks: [],
    addresses: [],
    observed: false,
  };
  for (const region of nebiusRegions) {
    const { creds } = await context(region);
    for (const instance of await nebiusProvider.listInstances(creds, {
      namePrefix: "cocalc-",
    })) {
      if (!opts.includeVmName(instance.name)) continue;
      inventory.instances.push({
        provider: "nebius",
        instance_id: instance.instance_id,
        name: instance.name,
        status: instance.status,
        region,
      });
    }
    for (const disk of await nebiusProvider.listPersistentDisks(creds, {
      namePrefix: "cocalc-",
    })) {
      if (!opts.includeDiskName(disk.name)) continue;
      inventory.disks.push({
        provider: "nebius",
        id: disk.id,
        name: disk.name,
        region,
      });
    }
    for (const address of await nebiusProvider.listPublicAddresses(creds, {
      namePrefix: "cocalc-",
    })) {
      if (!opts.includeAddress({ name: address.name, id: address.id })) {
        continue;
      }
      inventory.addresses.push({
        provider: "nebius",
        id: address.id,
        name: address.name,
        ip: address.ip,
        region,
      });
    }
    inventory.observed = true;
  }
  return inventory;
}

export const nebiusComputeProviderAdapter: ManagedComputeProviderAdapter = {
  id: "nebius",
  capabilities: MANAGED_COMPUTE_PROVIDER_CAPABILITIES.nebius,
  cloud: nebiusProvider,

  getContext: async (region) => await context(region),

  specTags: () => undefined,
  specMetadata: (vm, pricingModel) => ({
    public_address_id: vm.public_address_id,
    shared_disk_device_id: "home",
    ...nebiusSpotSpecMetadata(vm, pricingModel),
  }),
  resolveSpec: async (vm, managed, pricingModel, volume) => {
    const securityGroupId = await ensureNebiusManagedComputeSecurityGroup(
      vm.region,
    );
    const base = await buildHostSpec({
      id: vm.id,
      name: vm.name,
      region: vm.region,
      metadata: {
        machine: {
          cloud: "nebius",
          machine_type: vm.machine_type,
          disk_gb: 0,
          disk_type: "balanced",
          shared_disk_gb: volume?.effective_size_gb,
          shared_disk_type: volume?.disk_type,
          gpu_type: vm.gpu_type ?? undefined,
          gpu_count: vm.gpu_count,
          metadata: {
            ...vm.provider_spec,
            ssh_user: "user",
            architecture: vm.architecture,
          },
        },
        pricing_model: pricingModel,
      },
    });
    return mergeManagedNebiusSpec(base, managed, securityGroupId);
  },
  // cloud-init user_data, which Nebius does not return
  carriesInstanceHostKey: true,
  // a Spot start under any other cap than the billed one is refused
  runtimeMetadata: (vm) =>
    vm.effective_pricing_model === "spot"
      ? {
          expected_spot_max_price_per_gpu_hour:
            vm.metadata?.billing?.nebius_spot?.max_price_per_gpu_hour,
        }
      : {},
  bootstrapSshKeysScript: managedVmSshKeysBootstrapScript,
  bootstrapSshHostIdentityScript: managedVmSshHostIdentityBootstrapScript,
  homeVolumeDevicePath: () => "/dev/disk/by-id/virtio-home",

  resolveSubnetwork: async () => undefined,
  assertNetworkSecurity: async () => {},
  assertInstanceSecurity: async (vm, instance) => {
    const expectedSecurityGroupId =
      await ensureNebiusManagedComputeSecurityGroup(vm.region);
    const observedSecurityGroupIds = Array.isArray(
      instance.metadata?.security_group_ids,
    )
      ? instance.metadata.security_group_ids
      : [];
    if (
      observedSecurityGroupIds.length !== 1 ||
      observedSecurityGroupIds[0] !== expectedSecurityGroupId
    ) {
      throw new Error(
        `Nebius managed VM '${vm.id}' has invalid security groups`,
      );
    }
    if (instance.metadata?.service_account_id) {
      throw new Error(
        `Nebius managed VM '${vm.id}' has a cloud service account`,
      );
    }
  },
  deleteVm: async (runtime, creds) => {
    await nebiusProvider.deleteHost(runtime, creds, {
      preserveDataDisk: true,
    });
  },
  // Nebius preemptibility is immutable. Preserve the boot/home disks and
  // static address, then let the worker provision the replacement instance.
  setPricingModel: async (runtime, _pricingModel, creds) => {
    await nebiusProvider.deleteInstanceOnly(runtime, creds);
  },
  deleteInstanceOnly: async (runtime, creds) => {
    await nebiusProvider.deleteInstanceOnly(runtime, creds);
  },
  // A cloud /home VM's stop (stopDeletesKeptBootDisk): by the recorded id,
  // then by name (a disk whose id was never recorded, e.g. from a start that
  // failed after creating it), then make sure none is left. An instance
  // left with the VM's name (a start that gave up before its id was
  // recorded) would hold the disk: it is deleted first.
  deleteBootDisk: async (vm, creds) => {
    const instanceName = `${
      vm.metadata?.provider_instance_name ?? vm.provider_instance_id ?? ""
    }`;
    if (instanceName) {
      const instances = await nebiusProvider.listInstances(creds, {
        namePrefix: instanceName,
      });
      for (const instance of instances) {
        if (instance.name !== instanceName) continue;
        await nebiusProvider.deleteInstanceOnly(
          {
            ...runtimeFor(vm),
            instance_id: instance.instance_id,
            metadata: {},
          },
          creds,
        );
      }
    }
    const id = vm.metadata?.runtime?.diskIds?.boot;
    if (id) await nebiusProvider.deleteDiskById(`${id}`, creds);
    await nebiusProvider.deletePersistentDisk({ name: vm.boot_disk_id }, creds);
    if (
      await nebiusProvider.inspectPersistentDisk(
        { name: vm.boot_disk_id },
        creds,
      )
    ) {
      throw new Error(`Nebius boot disk '${vm.boot_disk_id}' still exists`);
    }
  },
  ensureSshAccess: async (vm, _creds, controller) =>
    await syncManagedVmSshKeys(vm, controller),

  ensurePublicAddress: async (vm) => {
    const { creds } = await context(vm.region);
    return await nebiusProvider.ensurePublicAddress(
      {
        id: vm.public_address_id ?? undefined,
        name: `${vm.metadata?.provider_instance_name ?? vm.provider_instance_id}-ip`,
      },
      creds,
    );
  },
  // Nebius binds the preallocated address in the immutable instance spec.
  ensurePublicAddressAttached: async () => {},
  releasePublicAddress: async (vm) => {
    if (!vm.public_address_id) return;
    const { creds } = await context(vm.region);
    await nebiusProvider.releasePublicAddress(vm.public_address_id, creds);
  },

  // While Nebius Spot is off (#684) there is no Spot to return to: report it
  // unavailable, so the worker keeps the Standard VM and deletes nothing.
  probeSpot: async () => NEBIUS_SPOT_OFFERED,
  spotPriceStopCap: async (vm) => {
    const { creds } = await context(vm.region);
    return await nebiusProvider.spotPriceStopCap(runtimeFor(vm), creds);
  },
  instanceReplacementReason: async (vm, instance) => {
    const metadata = instance.metadata ?? {};
    let spotCap: string | undefined;
    if (
      vm.effective_pricing_model === "spot" &&
      metadata.spot_pricing_policy_id
    ) {
      const { creds } = await context(vm.region);
      spotCap = await nebiusProvider.spotPolicyCap(
        `${metadata.spot_pricing_policy_id}`,
        creds,
      );
    }
    return nebiusInstanceReplacementReason(vm, {
      machine_type: metadata.machine_type,
      platform: metadata.platform,
      spot_cap: spotCap,
    });
  },

  // Nebius egress is not metered.
  publicEgressBytes: async () => 0,

  volumes: {
    ensure: async (_volume, spec, creds, beforeCreate) => {
      // (one call looks up and creates: recorded before it)
      await beforeCreate();
      return await nebiusProvider.ensurePersistentDisk(spec, creds);
    },
    inspect: async (volume, creds) =>
      await nebiusProvider.inspectPersistentDisk(
        { name: volume.provider_disk_id },
        creds,
      ),
    resize: async (_volume, spec, creds) => {
      await nebiusProvider.resizePersistentDisk(spec, creds);
    },
    delete: async (volume, creds) => {
      await nebiusProvider.deletePersistentDisk(
        { name: volume.provider_disk_id },
        creds,
      );
    },
    detachFromStoppedVm: async (vm) => {
      const observed = await inspectProviderComputeVm(vm);
      if (observed.status === "missing") return;
      if (observed.status !== "stopped")
        throw new Error(
          "Provider has not confirmed VM shutdown for volume detach",
        );
      await detachNebiusComputeVmForIntentionalStop(vm);
    },
  },

  listInventory: listNebiusInventory,
  deleteOrphanAddress: async (resource) => {
    const { creds } = await context(resource.region);
    await nebiusProvider.releasePublicAddress(resource.resource_id, creds);
  },
  deleteOrphanBootDisk: async (resource, _config, name) => {
    const { creds } = await context(resource.region);
    await nebiusProvider.deletePersistentDisk({ name }, creds);
  },
};
