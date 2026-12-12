/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack as a managed compute VM provider ("Virtual Machines"). A
// managed VM is a stock Ubuntu (+CUDA) instance with only tcp 22 and 443
// open, and a stop hibernates it: HIBERNATED bills only the root disk, while
// SHUTOFF is billed in full and so is reported as an incomplete stop.
//
// create and stop return as soon as Hyperstack accepted the request, and the
// compute worker's observation pass sees the VM reach ACTIVE with an
// address, or HIBERNATED. start waits (bounded) for ACTIVE to attach an
// address, and delete waits (bounded) until the VM is gone.
//
// The API client is configured once per process with the site's Hyperstack
// API key; names come from creds.prefix, never from the client's global
// prefix.

import { generateKeyPairSync } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import { delay } from "awaiting";
import type {
  Image,
  Protocol,
  Region,
  SecurityRule,
  VirtualMachine,
} from "@cocalc/util/compute/cloud/hyperstack/api-types";
import type {
  CloudProvider,
  HostRuntime,
  HostSpec,
  RemoteInstance,
} from "../types";
import {
  attachPublicIP,
  createVirtualMachines,
  deleteVirtualMachine,
  getImages,
  getKeyPairs,
  getVirtualMachine,
  getVirtualMachines,
  hibernateVirtualMachine,
  importKeyPair,
  restoreHibernatedVirtualMachine,
  startVirtualMachine,
} from "./client";
import { setHyperstackConfig } from "./config";
import {
  ensureEnvironmentNamed,
  hyperstackSafeName,
  isAlreadyExists,
  isHyperstackNotFound,
  parseInstanceId,
  selectUbuntuImage,
} from "./shared";

const logger = getLogger("cloud:hyperstack:managed-vm");

export type HyperstackManagedVmCreds = {
  apiKey: string;
  /** Namespace of this deployment's managed VMs, e.g. "cocalc-vm"; names
   * their environment and inert key pair in each region. */
  prefix: string;
  catalog?: { images?: Image[] };
};

/** The only ingress a managed VM has: SSH, and HTTPS for services users run
 * behind the VM's DNS name (as on GCP and Nebius). */
export const HYPERSTACK_MANAGED_VM_INGRESS: readonly SecurityRule[] = [
  { port_range_min: 22, port_range_max: 22, protocol: "tcp" as Protocol },
  { port_range_min: 443, port_range_max: 443, protocol: "tcp" as Protocol },
];

export const HYPERSTACK_MANAGED_VM_DELETE_WAIT_MS = 3 * 60 * 1000;
// Restores took 1.7 minutes in one region and over 20 in another (live,
// Dec 2026); a start that takes longer fails and is retried.
export const HYPERSTACK_MANAGED_VM_START_WAIT_MS = 15 * 60 * 1000;
const START_POLL_MS = 10000;
const DELETE_POLL_MS = 5000;

export function hyperstackManagedEnvironmentName(
  prefix: string,
  region: string,
): string {
  return hyperstackSafeName(prefix, region);
}

function inertKeyPairName(prefix: string, region: string): string {
  return hyperstackSafeName(prefix, "inert", region);
}

/** An OpenSSH ed25519 public key whose private half is never exported:
 * Hyperstack requires a key pair to create a VM, but the VM's real keys come
 * from its startup script. */
export function inertSshPublicKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x;
  if (!x) throw new Error("could not export an ed25519 public key");
  const raw = Buffer.from(x, "base64url");
  const sshString = (value: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(value.length);
    return Buffer.concat([length, value]);
  };
  const blob = Buffer.concat([
    sshString(Buffer.from("ssh-ed25519")),
    sshString(raw),
  ]);
  return `ssh-ed25519 ${blob.toString("base64")} cocalc-inert`;
}

export type HyperstackManagedStatus = {
  status: "starting" | "running" | "stopped" | "error";
  /** in the generic vocabulary the compute worker reads: STOPPING and
   * DELETING mean "stopping" */
  provider_state: string;
  stop_incomplete: boolean;
};

export function hyperstackManagedStatus(
  vm: Pick<VirtualMachine, "status" | "floating_ip">,
): HyperstackManagedStatus {
  const raw = `${vm.status ?? ""}`.toUpperCase();
  const result = (
    status: HyperstackManagedStatus["status"],
    provider_state = raw,
    stop_incomplete = false,
  ) => ({ status, provider_state, stop_incomplete });
  switch (raw) {
    case "ACTIVE":
      return `${vm.floating_ip ?? ""}`.trim()
        ? result("running")
        : result("starting");
    case "HIBERNATED":
      return result("stopped");
    case "SHUTOFF":
      // shut off but not hibernated: still billed in full
      return result("stopped", raw, true);
    case "HIBERNATING":
      return result("stopped", "STOPPING");
    case "DELETING":
      return result("stopped", "DELETING");
    case "ERROR":
      return result("error");
    default:
      // CREATING, BUILD, STARTING, RESTORING, REBOOTING, ...
      return result("starting");
  }
}

function useApiKey(creds: HyperstackManagedVmCreds) {
  if (!creds?.apiKey) throw new Error("Hyperstack API key is not configured");
  setHyperstackConfig({ apiKey: creds.apiKey });
}

function baseFlavor(flavor?: string): string | undefined {
  return flavor?.replace(/-spot$/, "") || undefined;
}

export function hyperstackManagedRemoteInstance(
  vm: VirtualMachine,
): RemoteInstance {
  const observed = hyperstackManagedStatus(vm);
  const flavor = vm.flavor?.name;
  return {
    instance_id: String(vm.id),
    name: vm.name,
    status: vm.status,
    zone: vm.environment?.name,
    public_ip: `${vm.floating_ip ?? ""}`.trim() || undefined,
    private_ip: `${vm.fixed_ip ?? ""}`.trim() || undefined,
    metadata: {
      provider_state: observed.provider_state,
      hyperstack_status: vm.status,
      pricing_model: flavor?.endsWith("-spot") ? "spot" : "on_demand",
      machine_type: baseFlavor(flavor),
      environment_name: vm.environment?.name,
      security_rules: (vm.security_rules ?? []).map((rule) => ({
        direction: rule.direction,
        protocol: rule.protocol,
        ethertype: rule.ethertype,
        port_range_min: rule.port_range_min,
        port_range_max: rule.port_range_max,
        remote_ip_prefix: rule.remote_ip_prefix,
      })),
      ...(observed.stop_incomplete ? { provider_stop_incomplete: true } : {}),
    },
  };
}

function runtimeFor(vm: VirtualMachine, region: string): HostRuntime {
  return {
    provider: "hyperstack",
    instance_id: String(vm.id),
    public_ip: `${vm.floating_ip ?? ""}`.trim() || undefined,
    ssh_user: "ubuntu",
    zone: region,
    metadata: {
      environment_name: vm.environment?.name,
      flavor_name: vm.flavor?.name,
      image_name: vm.image?.name,
    },
  };
}

async function getVmOrUndefined(
  id: number,
): Promise<VirtualMachine | undefined> {
  try {
    return (await getVirtualMachine(id)) ?? undefined;
  } catch (err) {
    if (isHyperstackNotFound(err)) return undefined;
    throw err;
  }
}

async function ensureInertKeyPair(
  creds: HyperstackManagedVmCreds,
  region: string,
  environment_name: string,
): Promise<string> {
  const name = inertKeyPairName(creds.prefix, region);
  if ((await getKeyPairs(false)).some((key) => key.name === name)) return name;
  try {
    await importKeyPair({
      name,
      environment_name,
      public_key: inertSshPublicKey(),
    });
  } catch (err) {
    if (!isAlreadyExists(err)) throw err;
  }
  return name;
}

async function waitForActive(id: number): Promise<VirtualMachine | undefined> {
  const deadline = Date.now() + HYPERSTACK_MANAGED_VM_START_WAIT_MS;
  for (;;) {
    const vm = await getVmOrUndefined(id);
    if (!vm) throw new Error(`Hyperstack VM ${id} is missing`);
    const status = `${vm.status ?? ""}`.toUpperCase();
    if (status === "ACTIVE") return vm;
    if (status === "ERROR") throw new Error(`Hyperstack VM ${id} is in ERROR`);
    if (Date.now() >= deadline) return undefined;
    await delay(START_POLL_MS);
  }
}

export class HyperstackManagedVmCloud implements CloudProvider {
  async createHost(
    spec: HostSpec,
    creds: HyperstackManagedVmCreds,
  ): Promise<HostRuntime> {
    useApiKey(creds);
    const region = spec.region;
    const flavor_name = spec.metadata?.machine_type;
    if (typeof flavor_name !== "string" || !flavor_name) {
      throw new Error("a Hyperstack managed VM needs a flavor (machine_type)");
    }
    const environment_name = hyperstackManagedEnvironmentName(
      creds.prefix,
      region,
    );
    // Idempotent by name: a retried create adopts the VM it already made.
    const existing = (await getVirtualMachines()).find(
      (vm) =>
        vm.name === spec.name &&
        `${vm.environment?.name ?? ""}`.toLowerCase() === environment_name,
    );
    if (existing) {
      logger.info("createHost: adopting existing VM", {
        name: spec.name,
        id: existing.id,
      });
      return runtimeFor(existing, region);
    }
    await ensureEnvironmentNamed(environment_name, region);
    const key_name = await ensureInertKeyPair(creds, region, environment_name);
    const image_name =
      typeof spec.metadata?.source_image === "string" &&
      spec.metadata.source_image
        ? spec.metadata.source_image
        : selectUbuntuImage(
            creds.catalog?.images ??
              (await getImages(true, { region: region as Region })),
            region,
            !!spec.gpu,
          );
    const user_data =
      typeof spec.metadata?.startup_script === "string"
        ? spec.metadata.startup_script
        : undefined;
    const instances = await createVirtualMachines({
      name: spec.name,
      environment_name,
      flavor_name,
      key_name,
      image_name,
      assign_floating_ip: true,
      security_rules: HYPERSTACK_MANAGED_VM_INGRESS.map((rule) => ({
        ...rule,
      })),
      user_data,
    });
    const instance = instances?.[0];
    if (!instance) throw new Error("Hyperstack did not return a VM instance");
    logger.info("createHost", {
      region,
      flavor_name,
      image_name,
      id: instance.id,
    });
    return runtimeFor(instance, region);
  }

  async startHost(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<void> {
    useApiKey(creds);
    const id = parseInstanceId(runtime.instance_id);
    const vm = await getVmOrUndefined(id);
    if (!vm) throw new Error(`Hyperstack VM ${id} is missing`);
    const status = `${vm.status ?? ""}`.toUpperCase();
    if (status === "HIBERNATED") {
      await restoreHibernatedVirtualMachine(id);
    } else if (status === "SHUTOFF") {
      await startVirtualMachine(id);
    }
    // A hibernate releases the public address and a restore does not bring
    // it back, and the worker waits for a VM without one as "starting"
    // without calling startHost again: wait (bounded; the worker keeps its
    // lease alive) for the VM to be active, then attach an address.
    const active = await waitForActive(id);
    if (!active) {
      // retried by the worker; a later call finds it active
      throw new Error(`Hyperstack VM ${id} is not active yet`);
    }
    if (!`${active.floating_ip ?? ""}`.trim()) {
      try {
        await attachPublicIP(id);
      } catch (err) {
        const message = String((err as Error)?.message ?? err).toLowerCase();
        if (!(message.includes("already") && message.includes("assigned"))) {
          throw err;
        }
      }
    }
  }

  async stopHost(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<void> {
    useApiKey(creds);
    const id = parseInstanceId(runtime.instance_id);
    const vm = await getVmOrUndefined(id);
    if (!vm) return;
    const status = `${vm.status ?? ""}`.toUpperCase();
    if (["HIBERNATED", "HIBERNATING", "DELETING"].includes(status)) return;
    await hibernateVirtualMachine(id);
  }

  async deleteHost(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<void> {
    useApiKey(creds);
    const id = parseInstanceId(runtime.instance_id);
    const vm = await getVmOrUndefined(id);
    if (!vm) return;
    if (`${vm.status ?? ""}`.toUpperCase() !== "DELETING") {
      try {
        await deleteVirtualMachine(id);
      } catch (err) {
        if (isHyperstackNotFound(err)) return;
        throw err;
      }
    }
    const deadline = Date.now() + HYPERSTACK_MANAGED_VM_DELETE_WAIT_MS;
    while (Date.now() < deadline) {
      if (!(await getVmOrUndefined(id))) return;
      await delay(DELETE_POLL_MS);
    }
    // the work is retried; a later pass sees the VM gone
    throw new Error(`Hyperstack VM ${id} is still being deleted`);
  }

  async resizeDisk(): Promise<void> {
    throw new Error("Hyperstack managed VM disks cannot be resized");
  }

  async getStatus(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<"starting" | "running" | "stopped" | "error"> {
    useApiKey(creds);
    const vm = await getVmOrUndefined(parseInstanceId(runtime.instance_id));
    return vm ? hyperstackManagedStatus(vm).status : "stopped";
  }

  async getInstance(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<RemoteInstance | undefined> {
    useApiKey(creds);
    const vm = await getVmOrUndefined(parseInstanceId(runtime.instance_id));
    return vm ? hyperstackManagedRemoteInstance(vm) : undefined;
  }

  async listInstances(
    creds: HyperstackManagedVmCreds,
    opts?: { namePrefix?: string },
  ): Promise<RemoteInstance[]> {
    useApiKey(creds);
    return (await getVirtualMachines())
      .filter((vm) =>
        opts?.namePrefix ? vm.name?.startsWith(opts.namePrefix) : true,
      )
      .map(hyperstackManagedRemoteInstance);
  }
}
