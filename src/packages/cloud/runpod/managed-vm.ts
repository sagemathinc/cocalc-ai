/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// RunPod as a managed compute VM provider ("Virtual Machines"). A managed VM
// is a Secure Cloud pod: a container on a RunPod machine, with only 22/tcp
// published (RunPod maps it to a random public port) and RunPod's own SSH and
// Jupyter setup off. Its entrypoint is CoCalc's bootstrap script, which ends
// by running sshd. Stopping a VM terminates (deletes) its pod; /home is a
// RunPod network volume in the pod's data center, mounted at /home by RunPod
// itself (William, Dec 14 2026). SSH always goes to the pod's direct
// (public IP and port) endpoint, never RunPod's SSH proxy, which can't
// forward ports.
//
// Live checks (Dec 2026) behind this:
// - a Secure Cloud pod is RUNNING with its direct SSH endpoint within about
//   10 s of the create;
// - a network volume is a FUSE (MooseFS) filesystem: on some hosts root
//   can't chown on it, and file modes are not enforced (everything reads
//   0777/0666); files a user creates are owned by that user;
// - the pod's environment is account-readable metadata, so nothing secret
//   is ever put in env or in the entrypoint (the bootstrap carries only
//   public SSH keys).

import getLogger from "@cocalc/backend/logger";
import type {
  CloudProvider,
  HostRuntime,
  HostSpec,
  RemoteInstance,
} from "../types";
import {
  createNetworkVolume,
  createPod,
  deleteNetworkVolume,
  deletePod,
  getNetworkVolume,
  getPod,
  listNetworkVolumes,
  listPods,
  resizeNetworkVolume,
  type RunpodNetworkVolume,
  type RunpodPod,
} from "./client";

const logger = getLogger("cloud:runpod:managed-vm");

export type RunpodManagedVmCreds = {
  apiKey: string;
};

/** The only port a managed pod publishes. */
export const RUNPOD_MANAGED_VM_PORTS: readonly string[] = ["22/tcp"];
/** Where RunPod mounts the VM's network volume. */
export const RUNPOD_HOME_MOUNT_PATH = "/home";
export const RUNPOD_MANAGED_VM_DELETE_WAIT_MS = 3 * 60 * 1000;
const DELETE_POLL_MS = 3000;

/** What createHost needs beyond the generic spec (set by the server's
 * RunPod adapter from its catalog). */
export interface RunpodPodRequest {
  /** a GPU pod: RunPod GPU type id and count */
  gpu?: { id: string; count: number };
  /** a CPU pod: RunPod CPU flavor id and vCPU count */
  cpu?: { id: string; vcpuCount: number };
  image: string;
  /** container disk in GB (scratch; deleted with the pod) */
  container_disk_gb: number;
  /** RunPod id of the /home network volume */
  home_volume_id?: string;
  /** explicitly no volume: /home is on the container disk and is erased at
   * every stop (a missing home_volume_id alone is an error, so a bug can't
   * silently make a VM lose its files) */
  temporary_home?: true;
  /** the bootstrap script, run as the container's entrypoint */
  startup_script: string;
}

export function runpodPodRequest(spec: HostSpec): RunpodPodRequest {
  const request = spec.metadata?.runpod as RunpodPodRequest | undefined;
  if (!request || (!request.gpu && !request.cpu)) {
    throw new Error("a RunPod managed VM needs a GPU or CPU machine");
  }
  if (!request.image) throw new Error("a RunPod managed VM needs an image");
  if (!request.home_volume_id && request.temporary_home !== true) {
    throw new Error("a RunPod managed VM needs its /home network volume");
  }
  if (request.home_volume_id && request.temporary_home) {
    throw new Error(
      "a RunPod managed VM's /home is either a volume or temporary, not both",
    );
  }
  if (!request.startup_script) {
    throw new Error("a RunPod managed VM needs its bootstrap script");
  }
  return request;
}

/** The pod create request (REST v2 POST /pods). */
export function runpodCreatePodBody(
  spec: HostSpec,
  request: RunpodPodRequest,
): Record<string, unknown> {
  return {
    name: spec.name,
    cloud: "SECURE",
    ...(request.gpu
      ? { gpu: { id: request.gpu.id, count: request.gpu.count } }
      : { cpu: { id: request.cpu!.id, vcpuCount: request.cpu!.vcpuCount } }),
    dataCenterIds: [spec.region],
    image: request.image,
    disk: request.container_disk_gb,
    ports: [...RUNPOD_MANAGED_VM_PORTS],
    // our entrypoint runs sshd with only the managed keys; RunPod's SSH and
    // Jupyter setup would inject keys or a password through env
    startSsh: false,
    startJupyter: false,
    entrypoint: ["bash", "-c", request.startup_script],
    cmd: [],
    ...(request.home_volume_id
      ? {
          mounts: {
            network: [
              {
                volumeId: request.home_volume_id,
                path: RUNPOD_HOME_MOUNT_PATH,
              },
            ],
          },
        }
      : {}),
  };
}

export function runpodDirectSsh(
  pod: Pick<RunpodPod, "ssh">,
): { host: string; port: number } | undefined {
  const direct = pod.ssh?.direct;
  const host = `${direct?.host ?? ""}`.trim();
  const port = Number(direct?.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  return { host, port };
}

export type RunpodManagedStatus = {
  status: "starting" | "running" | "stopped" | "error";
  provider_state: string;
  stop_incomplete: boolean;
};

export function runpodManagedStatus(
  pod: Pick<RunpodPod, "status" | "ssh">,
): RunpodManagedStatus {
  const raw = `${pod.status ?? ""}`.toUpperCase();
  const result = (
    status: RunpodManagedStatus["status"],
    provider_state = raw,
    stop_incomplete = false,
  ) => ({ status, provider_state, stop_incomplete });
  switch (raw) {
    case "RUNNING":
      return runpodDirectSsh(pod) ? result("running") : result("starting");
    case "EXITED":
      // A stop deletes the pod: one that exists but exited (its entrypoint
      // ended, or stopped from the console) is an incomplete stop.
      return result("stopped", raw, true);
    case "TERMINATED":
      return result("stopped", "DELETING");
    case "ERROR":
      return result("error");
    default:
      // PROVISIONING, STARTING
      return result("starting");
  }
}

/** The machine a pod runs, in the adapter's machine-type naming. */
export function runpodPodMachine(pod: RunpodPod): Record<string, unknown> {
  return pod.gpu
    ? { gpu_id: pod.gpu.id, gpu_count: pod.gpu.count }
    : pod.cpu
      ? { cpu_id: pod.cpu.id, vcpu_count: pod.cpu.vcpuCount }
      : {};
}

export function runpodManagedRemoteInstance(pod: RunpodPod): RemoteInstance {
  const observed = runpodManagedStatus(pod);
  const ssh = runpodDirectSsh(pod);
  return {
    instance_id: pod.id,
    name: pod.name,
    status: pod.status,
    zone: pod.dataCenterId ?? undefined,
    public_ip: ssh?.host,
    public_ssh_port: ssh?.port,
    metadata: {
      provider_state: observed.provider_state,
      runpod_status: pod.status,
      pricing_model: "on_demand",
      runpod_machine: runpodPodMachine(pod),
      data_center: pod.dataCenterId ?? undefined,
      ports: Array.isArray(pod.ports) ? [...pod.ports] : [],
      network_volume_ids: (pod.mounts?.network ?? []).map((m) => m.volumeId),
      cost_per_hour: pod.cost,
      ...(observed.stop_incomplete ? { provider_stop_incomplete: true } : {}),
    },
  };
}

function runtimeFor(pod: RunpodPod, region: string): HostRuntime {
  const ssh = runpodDirectSsh(pod);
  return {
    provider: "runpod",
    instance_id: pod.id,
    public_ip: ssh?.host,
    public_ssh_port: ssh?.port,
    ssh_user: "user",
    zone: pod.dataCenterId ?? region,
    metadata: {
      runpod_machine: runpodPodMachine(pod),
      data_center: pod.dataCenterId ?? region,
      image_name: pod.image,
    },
  };
}

function useKey(creds: RunpodManagedVmCreds): string {
  if (!creds?.apiKey) throw new Error("the RunPod API key is not configured");
  return creds.apiKey;
}

/** Terminate a pod and wait (bounded) until RunPod no longer reports it. */
async function removePod(apiKey: string, id: string): Promise<void> {
  await deletePod(apiKey, id);
  const deadline = Date.now() + RUNPOD_MANAGED_VM_DELETE_WAIT_MS;
  while (Date.now() < deadline) {
    const pod = await getPod(apiKey, id);
    if (!pod || `${pod.status}`.toUpperCase() === "TERMINATED") return;
    await new Promise((resolve) => setTimeout(resolve, DELETE_POLL_MS));
  }
  // the work is retried; a later pass sees the pod gone
  throw new Error(`RunPod pod ${id} is still being deleted`);
}

export class RunpodManagedVmCloud implements CloudProvider {
  async createHost(
    spec: HostSpec,
    creds: RunpodManagedVmCreds,
  ): Promise<HostRuntime> {
    const apiKey = useKey(creds);
    const request = runpodPodRequest(spec);
    // Idempotent by name: a retried create adopts the pod it already made.
    const existing = (await listPods(apiKey)).find(
      (pod) =>
        pod.name === spec.name &&
        `${pod.status}`.toUpperCase() !== "TERMINATED",
    );
    if (existing) {
      logger.info("createHost: adopting existing pod", {
        name: spec.name,
        id: existing.id,
      });
      return runtimeFor(existing, spec.region);
    }
    const pod = await createPod(apiKey, runpodCreatePodBody(spec, request));
    logger.info("createHost", {
      region: spec.region,
      gpu: request.gpu,
      cpu: request.cpu,
      id: pod.id,
    });
    return runtimeFor(pod, spec.region);
  }

  /** A pod runs from its create; a stopped VM has no pod (the next start
   * creates one), and an exited one is replaced, not restarted. */
  async startHost(
    runtime: HostRuntime,
    creds: RunpodManagedVmCreds,
  ): Promise<void> {
    const pod = await getPod(useKey(creds), runtime.instance_id);
    if (!pod) throw new Error(`RunPod pod ${runtime.instance_id} is missing`);
  }

  /** Stop = terminate the pod (its network volume stays). */
  async stopHost(
    runtime: HostRuntime,
    creds: RunpodManagedVmCreds,
  ): Promise<void> {
    await removePod(useKey(creds), runtime.instance_id);
  }

  async deleteHost(
    runtime: HostRuntime,
    creds: RunpodManagedVmCreds,
  ): Promise<void> {
    await removePod(useKey(creds), runtime.instance_id);
  }

  async createVolume(
    opts: { name: string; size_gb: number; region: string },
    creds: RunpodManagedVmCreds,
  ): Promise<RunpodNetworkVolume> {
    const apiKey = useKey(creds);
    const existing = (await listNetworkVolumes(apiKey)).find(
      (v) => v.name === opts.name,
    );
    if (existing) {
      if (existing.dataCenter !== opts.region) {
        throw new Error(
          `RunPod volume '${opts.name}' exists in ${existing.dataCenter}, not ${opts.region}`,
        );
      }
      return existing;
    }
    return await createNetworkVolume(apiKey, {
      name: opts.name,
      size: opts.size_gb,
      dataCenter: opts.region,
    });
  }

  async getVolume(
    volumeId: string,
    creds: RunpodManagedVmCreds,
  ): Promise<RunpodNetworkVolume | undefined> {
    return await getNetworkVolume(useKey(creds), volumeId);
  }

  async findVolumeByName(
    name: string,
    creds: RunpodManagedVmCreds,
  ): Promise<RunpodNetworkVolume | undefined> {
    return (await listNetworkVolumes(useKey(creds))).find(
      (v) => v.name === name,
    );
  }

  async resizeVolume(
    volumeId: string,
    size_gb: number,
    creds: RunpodManagedVmCreds,
  ): Promise<void> {
    await resizeNetworkVolume(useKey(creds), volumeId, size_gb);
  }

  /** Delete a network volume; RunPod refuses while a pod uses it. */
  async deleteVolume(
    volumeId: string,
    creds: RunpodManagedVmCreds,
  ): Promise<void> {
    await deleteNetworkVolume(useKey(creds), volumeId);
  }

  async resizeDisk(): Promise<void> {
    throw new Error("a RunPod pod's container disk can't be resized");
  }

  async getStatus(
    runtime: HostRuntime,
    creds: RunpodManagedVmCreds,
  ): Promise<"starting" | "running" | "stopped" | "error"> {
    const pod = await getPod(useKey(creds), runtime.instance_id);
    return pod ? runpodManagedStatus(pod).status : "stopped";
  }

  async getInstance(
    runtime: HostRuntime,
    creds: RunpodManagedVmCreds,
  ): Promise<RemoteInstance | undefined> {
    const pod = await getPod(useKey(creds), runtime.instance_id);
    if (!pod || `${pod.status}`.toUpperCase() === "TERMINATED") {
      return undefined;
    }
    return runpodManagedRemoteInstance(pod);
  }

  async listInstances(
    creds: RunpodManagedVmCreds,
    opts?: { namePrefix?: string },
  ): Promise<RemoteInstance[]> {
    return (await listPods(useKey(creds)))
      .filter((pod) =>
        opts?.namePrefix ? pod.name?.startsWith(opts.namePrefix) : true,
      )
      .map(runpodManagedRemoteInstance);
  }
}
