/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack managed compute (design v3, William Dec 11 2026): a stop
// deletes the instance and its boot disk; /home lives on a network volume
// that is attached to each new instance once it runs (capabilities
// homeVolumeAttach "after-create", homeVolume "required"). Stock Ubuntu
// 24.04 (CUDA for GPU flavors), ingress tcp 22 and 443 only, SSH keys synced
// over SSH with the VM's own identity, on-demand only, unmetered egress.
// Volumes can't be resized. Every Hyperstack resource CoCalc creates is
// named in the managed namespace; nothing else in the account is touched.

import {
  HyperstackManagedVmCloud,
  type HostSpec,
  type HyperstackManagedVmCreds,
  type HostRuntime,
} from "@cocalc/cloud";
import {
  getVirtualMachines,
  getVolumes,
} from "@cocalc/cloud/hyperstack/client";
import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";
import { findVolumeConfirmed } from "@cocalc/cloud/hyperstack/volume-lookup";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import type { VolumeDetails } from "@cocalc/util/compute/cloud/hyperstack/api-types";
import { getComputeVmConfig } from "../config";
import { managedComputeVmProviderPrefix } from "../resource-names";
import { assertManagedVmDevicePath } from "../provider";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import {
  getHyperstackComputeSettings,
  loadHyperstackMachines,
} from "./hyperstack-catalog";
import {
  managedVmSshHostIdentityBootstrapScript,
  managedVmSshKeysBootstrapScript,
  syncManagedVmSshKeys,
} from "./shared-ssh";
import {
  assertProviderSwitchedOn,
  guardHyperstackAdapter,
} from "./hyperstack-switch";
import {
  ComputeCapacityError,
  type ManagedComputeProviderAdapter,
  type ProviderInventory,
  type ProviderInventoryRequest,
} from "./types";

const ALLOWED_INGRESS = new Set(["tcp:22", "tcp:443"]);

async function context(_region?: string) {
  const config = await getComputeVmConfig();
  const { apiKey } = await getHyperstackComputeSettings();
  // Not gated on compute_vm_hyperstack_enabled: an admin who turns Hyperstack
  // off must still be able to stop and delete existing VMs. New VMs are
  // gated by the catalog, which is empty while it is off. (The temporary
  // code block in ./hyperstack-block overrides this: while it is on, this
  // is never reached; see guardHyperstackAdapter.)
  if (!apiKey) {
    throw new Error("the Hyperstack API key is not configured");
  }
  const creds: HyperstackManagedVmCreds = {
    apiKey,
    prefix: managedComputeVmProviderPrefix(config.environment).replace(
      /-$/,
      "",
    ),
  };
  return { config, creds };
}

function useApiKey(creds: HyperstackManagedVmCreds) {
  setHyperstackConfig({ apiKey: creds.apiKey });
}

// Hyperstack's create errors that mean "no capacity", e.g. "Insufficient
// stock for flavor" or "not enough resources available".
const NO_CAPACITY_RE =
  /(out of stock|insufficient (stock|capacity|resources)|not enough (stock|capacity|resources)|no (available )?(stock|capacity|hosts?)|capacity (is )?(not available|unavailable)|flavor is (currently )?(not available|unavailable))/i;

export function isHyperstackNoCapacityError(err: unknown): boolean {
  return NO_CAPACITY_RE.test(`${(err as any)?.message ?? err ?? ""}`);
}

/** The managed VM cloud, plus a stock pre-check and capacity classification
 * at create, so the worker can leave the VM stopped with a clear error. */
export class HyperstackComputeCloud extends HyperstackManagedVmCloud {
  // Every entry point that creates, starts or attaches a paid resource
  // refuses first while Hyperstack is turned off (stop and delete don't).
  async createHost(
    spec: HostSpec,
    creds: HyperstackManagedVmCreds,
  ): Promise<HostRuntime> {
    await assertProviderSwitchedOn("hyperstack");
    const flavor = `${spec.metadata?.machine_type ?? ""}`;
    const machines = await loadHyperstackMachines().catch(() => undefined);
    const machine = machines?.find(
      (m) => m.name === flavor && m.region === spec.region,
    );
    if (machine && !machine.in_stock) {
      throw new ComputeCapacityError(flavor, spec.region);
    }
    try {
      return await super.createHost(spec, creds);
    } catch (err) {
      if (isHyperstackNoCapacityError(err)) {
        throw new ComputeCapacityError(flavor, spec.region);
      }
      throw err;
    }
  }

  async startHost(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<void> {
    await assertProviderSwitchedOn("hyperstack");
    return await super.startHost(runtime, creds);
  }

  async createVolume(
    opts: Parameters<HyperstackManagedVmCloud["createVolume"]>[0],
    creds: HyperstackManagedVmCreds,
  ) {
    await assertProviderSwitchedOn("hyperstack");
    return await super.createVolume(opts, creds);
  }

  async attachVolume(
    opts: Parameters<HyperstackManagedVmCloud["attachVolume"]>[0],
    creds: HyperstackManagedVmCreds,
  ) {
    await assertProviderSwitchedOn("hyperstack");
    return await super.attachVolume(opts, creds);
  }
}

const hyperstackCloud = new HyperstackComputeCloud();

/** Ingress may only be tcp 22 and tcp 443 (egress is unrestricted).
 *
 * A missing rule is not a problem: it only closes a port. Hyperstack applies
 * the rules requested at creation a few seconds after the VM is already
 * ACTIVE with an empty rule list (seen live, Dec 2026), so requiring them
 * here failed every first start; a VM whose port 22 never opens fails its
 * SSH readiness wait instead. */
export function hyperstackIngressProblem(rules: unknown): string | undefined {
  const ingress = (Array.isArray(rules) ? rules : []).filter(
    (rule: any) => `${rule?.direction ?? "ingress"}` === "ingress",
  );
  for (const rule of ingress as any[]) {
    const min = Number(rule.port_range_min);
    const max = Number(rule.port_range_max);
    const key = `${rule.protocol}:${min}`;
    if (min !== max || !ALLOWED_INGRESS.has(key)) {
      return `unexpected ingress ${rule.protocol} ${min}-${max}`;
    }
  }
  return undefined;
}

/** Why an observed instance must be replaced, not started: a machine change
 * while stopped (replace-instance), or an instance that should not exist
 * while the VM is stopped (shut off or hibernated, e.g. from the console). */
export function hyperstackInstanceReplacementReason(
  vm: Pick<ComputeVmRow, "machine_type">,
  instance: { metadata?: Record<string, any> },
): string | undefined {
  const metadata = instance.metadata ?? {};
  if (metadata.machine_type && metadata.machine_type !== vm.machine_type) {
    return "machine_type";
  }
  const state =
    `${metadata.hyperstack_status ?? metadata.provider_state ?? ""}`.toUpperCase();
  if (state === "SHUTOFF" || state === "HIBERNATED") return "stopped_instance";
  return undefined;
}

async function findVolume(
  name: string,
  creds: HyperstackManagedVmCreds,
): Promise<VolumeDetails | undefined> {
  useApiKey(creds);
  return await findVolumeConfirmed((v) => v.name === name);
}

/** A Hyperstack volume in the shape the generic volume code records. */
export function hyperstackVolumeObservation(volume: VolumeDetails) {
  return {
    id: String(volume.id),
    name: volume.name,
    size_gb: Number(volume.size),
    status: volume.status,
    users: ((volume as any).attachments ?? [])
      .map((a: any) => `${a?.instance_id ?? ""}`)
      .filter(Boolean),
  };
}

async function requireVolume(
  volume: Pick<ComputeVolumeRow, "provider_disk_id">,
  creds: HyperstackManagedVmCreds,
) {
  const found = await findVolume(volume.provider_disk_id, creds);
  if (!found) {
    throw new Error(
      `Hyperstack volume '${volume.provider_disk_id}' is missing`,
    );
  }
  return found;
}

/** Entries of either read, once each (by id; the later read's copy). */
export function unionById<T extends { id: unknown }>(a: T[], b: T[]): T[] {
  const byId = new Map<unknown, T>();
  for (const entry of [...a, ...b]) byId.set(entry.id, entry);
  return [...byId.values()];
}

async function listHyperstackInventory(
  request: ProviderInventoryRequest,
): Promise<ProviderInventory | undefined> {
  const { apiKey } = await getHyperstackComputeSettings();
  if (!apiKey) return undefined;
  setHyperstackConfig({ apiKey });
  // two complete reads, united: what the inventory leaves out is taken as
  // gone, and a paged list isn't a snapshot, so absence needs both reads
  const read = () => Promise.all([getVirtualMachines(), getVolumes(false)]);
  const [first, second] = [await read(), await read()];
  const vms = unionById(first[0], second[0]);
  const volumes = unionById(first[1], second[1]);
  return {
    instances: vms
      .filter((vm) => request.includeVmName(vm.name))
      .map((vm) => ({
        provider: "hyperstack" as const,
        instance_id: String(vm.id),
        name: vm.name,
        status: vm.status,
        region: (vm as any).environment?.region,
      })),
    disks: volumes
      .filter((v) => request.includeDiskName(v.name))
      .map((v) => ({
        provider: "hyperstack" as const,
        id: String(v.id),
        name: v.name,
        region: (v as any).environment?.region,
      })),
    addresses: [],
    observed: true,
  };
}

const unguardedHyperstackAdapter: ManagedComputeProviderAdapter = {
  id: "hyperstack",
  capabilities: MANAGED_COMPUTE_PROVIDER_CAPABILITIES.hyperstack,
  cloud: hyperstackCloud,

  getContext: async (region) => await context(region),

  specTags: () => undefined,
  specMetadata: () => ({}),
  // The generic spec already carries the flavor (machine_type), region, GPU
  // and the bootstrap script; Hyperstack picks the stock Ubuntu image.
  resolveSpec: async (_vm, managed) => managed,
  runtimeMetadata: () => ({}),
  bootstrapSshKeysScript: managedVmSshKeysBootstrapScript,
  bootstrapSshHostIdentityScript: managedVmSshHostIdentityBootstrapScript,
  // The path Hyperstack reported when the volume was attached; there is no
  // fixed path to guess, so a volume that was never attached has none.
  homeVolumeDevicePath: (volume) => {
    const device = (volume as any).metadata?.attached_device;
    if (!device) {
      throw new Error(
        `Hyperstack volume '${volume.provider_disk_id}' has no recorded device path; it has not been attached yet`,
      );
    }
    return assertManagedVmDevicePath(device);
  },

  resolveSubnetwork: async () => undefined,
  assertNetworkSecurity: async () => {},
  assertInstanceSecurity: async (vm, instance) => {
    const problem = hyperstackIngressProblem(instance.metadata?.security_rules);
    if (problem) {
      throw new Error(`Hyperstack managed VM '${vm.id}' has ${problem}`);
    }
  },
  // Both detach every volume (confirmed) before deleting the instance.
  deleteVm: async (runtime, creds) => {
    await hyperstackCloud.deleteHost(runtime, creds);
  },
  setPricingModel: async () => {
    throw new Error("Hyperstack VMs cannot change their pricing model");
  },
  deleteInstanceOnly: async (runtime, creds) => {
    await hyperstackCloud.stopHost(runtime, creds);
  },
  ensureSshAccess: async (vm, _creds, controller) =>
    await syncManagedVmSshKeys(vm, controller),

  // The address comes with each instance (it changes on every start).
  ensurePublicAddress: async () => {
    throw new Error("Hyperstack assigns the public address with the instance");
  },
  ensurePublicAddressAttached: async () => {},
  releasePublicAddress: async () => {},

  probeSpot: async () => false,
  instanceReplacementReason: async (vm, instance) =>
    hyperstackInstanceReplacementReason(vm, instance),

  // Hyperstack egress is not metered.
  publicEgressBytes: async () => 0,

  volumes: {
    ensure: async (volume, spec, creds) =>
      hyperstackVolumeObservation(
        await hyperstackCloud.createVolume(
          { name: spec.name, size_gb: spec.size_gb, region: volume.region },
          creds,
        ),
      ),
    inspect: async (volume, creds) => {
      const found = await findVolume(volume.provider_disk_id, creds);
      return found ? hyperstackVolumeObservation(found) : undefined;
    },
    resize: async () => {
      throw new Error("Hyperstack volumes can't be enlarged");
    },
    delete: async (volume, creds) => {
      const found = await findVolume(volume.provider_disk_id, creds);
      if (found) await hyperstackCloud.deleteVolume(found.id, creds);
    },
    // A stopped Hyperstack VM has no instance to detach from.
    detachFromStoppedVm: async () => {},
    attachToRunningVm: async (vm, volume, creds) => {
      const found = await requireVolume(volume, creds);
      return await hyperstackCloud.attachVolume(
        { instance_id: `${vm.provider_instance_id}`, volume_id: found.id },
        creds,
      );
    },
  },

  listInventory: listHyperstackInventory,
  // Addresses come with instances; volumes are deleted through `volumes`.
  deleteOrphanAddress: async () => {},
  deleteOrphanBootDisk: async () => {},
};

// Every entry point checks the temporary code block first (see
// ./hyperstack-block): while it is on, nothing in this adapter reaches
// Hyperstack (read-only price estimates elsewhere still may; see there).
export const hyperstackComputeProviderAdapter: ManagedComputeProviderAdapter =
  guardHyperstackAdapter(unguardedHyperstackAdapter);
