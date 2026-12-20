/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// RunPod managed compute (William, Dec 14 2026: "very similar to
// hyperstack"). A VM is a Secure Cloud pod; a stop deletes the pod; /home
// is a RunPod network volume in the pod's data center, which RunPod mounts
// at /home (capabilities homeVolumeAttach "provider-mount", homeVolume
// "required"). The pod's entrypoint is the container bootstrap, which runs
// sshd; SSH goes to the pod's public TCP mapping of port 22, whose port is
// recorded as the VM's public_ssh_port. On-demand only, unmetered egress.
// Every RunPod resource CoCalc creates is named in the managed namespace;
// nothing else in the account is touched.

import type { HostRuntime, HostSpec } from "@cocalc/cloud";
import {
  isRunpodNoCapacityError,
  listNetworkVolumes,
  listPods,
  type RunpodNetworkVolume,
} from "@cocalc/cloud/runpod/client";
import {
  RUNPOD_MANAGED_VM_PORTS,
  RunpodManagedVmCloud,
  type RunpodManagedVmCreds,
  type RunpodPodRequest,
} from "@cocalc/cloud/runpod/managed-vm";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import { getComputeVmConfig } from "../config";
import { managedVmAuthorizedKeysBase64 } from "../provider";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { managedContainerVmBootstrapScript } from "./container-bootstrap";
import {
  findRunpodMachine,
  getRunpodComputeSettings,
  loadRunpodMachines,
  RUNPOD_CONTAINER_DISK_GB,
  type RunpodMachine,
} from "./runpod-catalog";
import {
  managedVmSshHostIdentityBootstrapScript,
  managedVmSshKeysBootstrapScript,
  syncManagedVmSshKeys,
} from "./shared-ssh";
import {
  ComputeCapacityError,
  type ManagedComputeProviderAdapter,
  type ProviderInventory,
  type ProviderInventoryRequest,
} from "./types";

/** The image of every managed pod: Ubuntu 24.04 with CUDA 12.8, PyTorch,
 * sshd, sudo, git and uv (checked live, Dec 2026). Pinned by digest, so it
 * never changes under us: its Python has exactly the packages Reflect's
 * kernel environments pin (runpod-image.json), which makes a kernel setup
 * take seconds rather than minutes. Change it only together with
 * runpod-image.json (src/scripts/compute/runpod-image-record.py). */
export const RUNPOD_MANAGED_VM_IMAGE =
  "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404@sha256:0a360022e8de4375af99430f84e8b38951acc397252163a37ceac7204d01be35";

async function context(_region?: string) {
  const config = await getComputeVmConfig();
  const { apiKey } = await getRunpodComputeSettings();
  // Not gated on compute_vm_runpod_enabled: an admin who turns RunPod off
  // must still be able to stop and delete existing VMs. New VMs are gated by
  // the catalog, which is empty while it is off.
  if (!apiKey) throw new Error("the RunPod API key is not configured");
  const creds: RunpodManagedVmCreds = { apiKey };
  return { config, creds };
}

// RunPod's refusals of a pod create that mean "none of this machine here
// now", beyond the ones the client knows (isRunpodNoCapacityError), e.g.
// "This machine is not available" or "requested GPU type is unavailable".
const NOT_AVAILABLE_RE =
  /\b(gpu|gpus|machine|machines|instance|instances|pod|host|hosts|data ?center|resources?)\b[^.]{0,60}\b(is |are )?(currently |no longer )?(not available|unavailable)\b/i;

/** A pod create refused because there is no capacity for it now. */
export function isRunpodCapacityRefusal(err: unknown): boolean {
  if (isRunpodNoCapacityError(err)) return true;
  const status = (err as any)?.status;
  if (status != null && status !== 400 && status !== 409) return false;
  return NOT_AVAILABLE_RE.test(
    `${(err as any)?.detail ?? (err as any)?.message ?? err ?? ""}`,
  );
}

/** The managed VM cloud, with a live stock check before a create and
 * RunPod's no-capacity answers classified, so the worker leaves the VM
 * stopped with a clear reason instead of retrying. */
export class RunpodComputeCloud extends RunpodManagedVmCloud {
  async createHost(
    spec: HostSpec,
    creds: RunpodManagedVmCreds,
  ): Promise<HostRuntime> {
    const machineType = `${spec.metadata?.machine_type ?? ""}`;
    // stock read now, not from the catalog cache the user chose from
    const machine = await findRunpodMachine(machineType, spec.region, {
      fresh: true,
    }).catch(() => undefined);
    if (machine && !machine.in_stock) {
      throw new ComputeCapacityError(
        machineType,
        spec.region,
        undefined,
        "runpod",
        "RunPod reports none available",
      );
    }
    try {
      return await super.createHost(spec, creds);
    } catch (err) {
      if (isRunpodCapacityRefusal(err)) {
        throw new ComputeCapacityError(
          machineType,
          spec.region,
          undefined,
          "runpod",
          `${(err as any)?.detail ?? (err as any)?.message ?? err}`.slice(
            0,
            200,
          ),
        );
      }
      throw err;
    }
  }
}

const runpodCloud = new RunpodComputeCloud();

/** A managed pod may publish only 22/tcp. */
export function runpodPortsProblem(ports: unknown): string | undefined {
  const allowed = new Set(RUNPOD_MANAGED_VM_PORTS);
  for (const port of Array.isArray(ports) ? ports : []) {
    if (!allowed.has(`${port}`)) return `unexpected published port ${port}`;
  }
  return undefined;
}

/** The pod request for a machine (pure). */
export function runpodPodRequestFor(opts: {
  machine: Pick<RunpodMachine, "runpod">;
  /** undefined: a temporary /home (no volume) */
  homeVolumeId?: string;
  startupScript: string;
}): RunpodPodRequest {
  const { runpod } = opts.machine;
  return {
    ...(runpod.gpu_id
      ? { gpu: { id: runpod.gpu_id, count: Number(runpod.gpu_count ?? 1) } }
      : { cpu: { id: `${runpod.cpu_id}`, vcpuCount: Number(runpod.vcpu) } }),
    image: RUNPOD_MANAGED_VM_IMAGE,
    container_disk_gb: RUNPOD_CONTAINER_DISK_GB,
    ...(opts.homeVolumeId
      ? { home_volume_id: opts.homeVolumeId }
      : { temporary_home: true as const }),
    startup_script: opts.startupScript,
  };
}

/** Why an observed pod must be replaced, not started: a machine change while
 * stopped, or a pod that exited (a stop deletes the pod). */
export function runpodInstanceReplacementReason(
  machine: Pick<RunpodMachine, "runpod"> | undefined,
  instance: { metadata?: Record<string, any> },
): string | undefined {
  const metadata = instance.metadata ?? {};
  const observed = metadata.runpod_machine ?? {};
  if (machine) {
    const want = machine.runpod;
    const same = want.gpu_id
      ? observed.gpu_id === want.gpu_id &&
        Number(observed.gpu_count) === Number(want.gpu_count)
      : observed.cpu_id === want.cpu_id &&
        Number(observed.vcpu_count) === Number(want.vcpu);
    if (!same) return "machine_type";
  }
  const state = `${metadata.runpod_status ?? ""}`.toUpperCase();
  if (state === "EXITED") return "stopped_instance";
  return undefined;
}

async function requireMachine(
  vm: Pick<ComputeVmRow, "machine_type" | "region">,
) {
  const machine = await findRunpodMachine(vm.machine_type, vm.region);
  if (!machine) {
    throw new Error(
      `RunPod machine '${vm.machine_type}' is not offered in ${vm.region}`,
    );
  }
  return machine;
}

async function findVolume(
  volume: Pick<ComputeVolumeRow, "provider_disk_id" | "metadata">,
  creds: RunpodManagedVmCreds,
): Promise<RunpodNetworkVolume | undefined> {
  const volumes = await listNetworkVolumes(creds.apiKey);
  const id = (volume.metadata as any)?.provider?.id;
  return (
    (id ? volumes.find((v) => v.id === id) : undefined) ??
    volumes.find((v) => v.name === volume.provider_disk_id)
  );
}

/** A RunPod volume in the shape the generic volume code records; its users
 * are the pods that mount it. */
export function runpodVolumeObservation(
  volume: RunpodNetworkVolume,
  podsUsing: string[] = [],
) {
  return {
    id: volume.id,
    name: volume.name,
    size_gb: Number(volume.size),
    status: podsUsing.length ? "in-use" : "available",
    users: podsUsing,
  };
}

async function podsUsing(
  volumeId: string,
  creds: RunpodManagedVmCreds,
): Promise<string[]> {
  return (await listPods(creds.apiKey))
    .filter((pod) => `${pod.status}`.toUpperCase() !== "TERMINATED")
    .filter((pod) =>
      (pod.mounts?.network ?? []).some((m) => m.volumeId === volumeId),
    )
    .map((pod) => pod.id);
}

async function listRunpodInventory(
  request: ProviderInventoryRequest,
): Promise<ProviderInventory | undefined> {
  const { apiKey } = await getRunpodComputeSettings();
  if (!apiKey) return undefined;
  const [pods, volumes] = await Promise.all([
    listPods(apiKey),
    listNetworkVolumes(apiKey),
  ]);
  return {
    instances: pods
      .filter((pod) => `${pod.status}`.toUpperCase() !== "TERMINATED")
      .filter((pod) => request.includeVmName(pod.name))
      .map((pod) => ({
        provider: "runpod" as const,
        instance_id: pod.id,
        name: pod.name,
        status: pod.status,
        region: pod.dataCenterId ?? undefined,
      })),
    disks: volumes
      .filter((v) => request.includeDiskName(v.name))
      .map((v) => ({
        provider: "runpod" as const,
        id: v.id,
        name: v.name,
        region: v.dataCenter,
      })),
    addresses: [],
    observed: true,
  };
}

export const runpodComputeProviderAdapter: ManagedComputeProviderAdapter = {
  id: "runpod",
  capabilities: MANAGED_COMPUTE_PROVIDER_CAPABILITIES.runpod,
  cloud: runpodCloud,

  getContext: async (region) => await context(region),

  specTags: () => undefined,
  specMetadata: () => ({}),
  // The pod: the machine from the catalog, the /home network volume, and
  // the container bootstrap as its entrypoint (instead of the VM bootstrap
  // in the generic spec, which needs systemd).
  resolveSpec: async (vm, managed, _pricingModel, volume, bootstrap) => {
    // without a volume only if created with a temporary /home (also
    // checked by assertManagedVmHomeKnown before every start)
    if (!volume && vm.metadata?.temporary_home !== true) {
      throw new Error("a RunPod managed VM needs its /home volume");
    }
    const { creds } = await context(vm.region);
    const machine = await requireMachine(vm);
    let homeVolumeId: string | undefined;
    if (volume) {
      const found = await findVolume(volume, creds);
      if (!found) {
        throw new Error(
          `RunPod volume '${volume.provider_disk_id}' is missing`,
        );
      }
      if (found.dataCenter !== vm.region) {
        throw new Error(
          `RunPod volume '${found.name}' is in ${found.dataCenter}, not ${vm.region}`,
        );
      }
      homeVolumeId = found.id;
    }
    const startupScript = managedContainerVmBootstrapScript({
      encodedKeys: managedVmAuthorizedKeysBase64(vm),
      bootstrapRevision: vm.bootstrap_revision,
      homeVolume: homeVolumeId != null,
      hostKey: bootstrap?.hostKey,
    });
    return {
      ...managed,
      metadata: {
        ...(managed.metadata ?? {}),
        startup_script: undefined,
        runpod: runpodPodRequestFor({
          machine,
          homeVolumeId,
          startupScript,
        }),
      },
    };
  },
  // the pod's entrypoint (runtimeFor keeps none of it)
  carriesInstanceHostKey: true,
  runtimeMetadata: () => ({}),
  // (used only by the generic VM bootstrap, which a pod does not run)
  bootstrapSshKeysScript: managedVmSshKeysBootstrapScript,
  bootstrapSshHostIdentityScript: managedVmSshHostIdentityBootstrapScript,
  homeVolumeDevicePath: () => {
    throw new Error(
      "a RunPod /home volume is a network filesystem, not a device",
    );
  },

  resolveSubnetwork: async () => undefined,
  assertNetworkSecurity: async () => {},
  assertInstanceSecurity: async (vm, instance) => {
    const problem = runpodPortsProblem(instance.metadata?.ports);
    if (problem) {
      throw new Error(`RunPod managed VM '${vm.id}' has ${problem}`);
    }
  },
  deleteVm: async (runtime, creds) => {
    await runpodCloud.deleteHost(runtime, creds);
  },
  setPricingModel: async () => {
    throw new Error("RunPod VMs cannot change their pricing model");
  },
  deleteInstanceOnly: async (runtime, creds) => {
    await runpodCloud.stopHost(runtime, creds);
  },
  ensureSshAccess: async (vm, _creds, controller) =>
    await syncManagedVmSshKeys(vm, controller),

  // The address and port come with each pod (they change on every start).
  ensurePublicAddress: async () => {
    throw new Error("RunPod assigns the public address with the pod");
  },
  ensurePublicAddressAttached: async () => {},
  releasePublicAddress: async () => {},

  probeSpot: async () => false,
  instanceReplacementReason: async (vm, instance) =>
    runpodInstanceReplacementReason(
      await findRunpodMachine(vm.machine_type, vm.region).catch(
        () => undefined,
      ),
      instance,
    ),

  // RunPod egress is not metered.
  publicEgressBytes: async () => 0,

  volumes: {
    ensure: async (volume, spec, creds, beforeCreate) => {
      await beforeCreate();
      return runpodVolumeObservation(
        await runpodCloud.createVolume(
          { name: spec.name, size_gb: spec.size_gb, region: volume.region },
          creds,
        ),
      );
    },
    inspect: async (volume, creds) => {
      const found = await findVolume(volume, creds);
      return found
        ? runpodVolumeObservation(found, await podsUsing(found.id, creds))
        : undefined;
    },
    resize: async (volume, spec, creds) => {
      const found = await findVolume(volume, creds);
      if (!found) {
        throw new Error(
          `RunPod volume '${volume.provider_disk_id}' is missing`,
        );
      }
      if (spec.size_gb < Number(found.size)) {
        throw new Error("RunPod network volumes can't be shrunk");
      }
      if (spec.size_gb > Number(found.size)) {
        await runpodCloud.resizeVolume(found.id, spec.size_gb, creds);
      }
    },
    delete: async (volume, creds) => {
      const found = await findVolume(volume, creds);
      if (!found) return;
      const users = await podsUsing(found.id, creds);
      if (users.length) {
        throw new Error(
          `RunPod volume '${found.name}' is still mounted by ${users.join(", ")}`,
        );
      }
      await runpodCloud.deleteVolume(found.id, creds);
    },
    // A stopped RunPod VM has no pod to detach from.
    detachFromStoppedVm: async () => {},
  },

  listStockMachines: async () =>
    (await loadRunpodMachines())?.map((m) => ({
      provider: "runpod" as const,
      region: m.region,
      machine_type: m.name,
      cpu: m.cpu,
      ram_gb: m.ram_gb,
      gpu_type: m.gpu_type,
      gpu_count: m.gpu_count,
      gpu_memory_gb: m.gpu_memory_gb,
      in_stock: m.in_stock,
    })),

  listInventory: listRunpodInventory,
  // Addresses come with pods; volumes are deleted through `volumes`.
  deleteOrphanAddress: async () => {},
  deleteOrphanBootDisk: async () => {},
};
