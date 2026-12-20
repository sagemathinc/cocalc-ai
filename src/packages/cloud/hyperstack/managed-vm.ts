/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack as a managed compute VM provider ("Virtual Machines"). A
// managed VM is a stock Ubuntu (+CUDA) instance with only tcp 22 and 443
// open. Stopping a VM deletes its instance: the boot disk goes with it, and
// /home lives on a network volume that is attached to the next instance
// (design v3; William, Dec 11 2026). So any instance that still exists while
// the VM should be stopped (SHUTOFF, or HIBERNATED from the console) is an
// incomplete stop, which the worker completes by stopping (deleting) it.
//
// A VM is never deleted with a volume attached: every volume is detached,
// and confirmed free, before the instance is deleted, so a /home volume can't
// be lost with its VM. Every wait is bounded; on timeout a call throws and
// the worker retries it.
//
// The API client is configured once per process with the site's Hyperstack
// API key; names come from creds.prefix, never from the client's global
// prefix. Live checks (Dec 12 2026) behind this:
// - an attach returns the volume's /dev/disk/by-id path, and the same path
//   on every later attach (to any VM); the volume API never exposes it;
// - deleting a VM with a volume still attached does NOT delete the volume:
//   it went in-use -> reserved (about 3 minutes) -> available, and its data
//   read back intact on a new VM. Detaching first is still the rule here;
// - a volume is "reserved" for about a minute after a detach;
// - volumes can't be resized (no resize/extend endpoint).

import { generateKeyPairSync } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import { delay } from "awaiting";
import type {
  Image,
  Protocol,
  Region,
  SecurityRule,
  VirtualMachine,
  VolumeDetails,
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
  attachVolume,
  createVolume,
  deleteVirtualMachine,
  deleteVolume,
  detachVolume,
  getImages,
  getKeyPairs,
  getVirtualMachine,
  getVirtualMachines,
  getVolume,
  importKeyPair,
  restoreHibernatedVirtualMachine,
  searchVolumes,
  startVirtualMachine,
} from "./client";
import { setHyperstackConfig } from "./config";
import {
  ensureEnvironmentNamed,
  hyperstackSafeName,
  isAlreadyExists,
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
// A volume is "reserved" for about a minute after a detach or a VM delete.
export const HYPERSTACK_MANAGED_VOLUME_WAIT_MS = 5 * 60 * 1000;
const VOLUME_POLL_MS = 5000;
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
    case "SHUTOFF":
      // A stop deletes the instance; one that still exists is still billed
      // (in full when SHUTOFF, for its disk when HIBERNATED).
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

/** Hyperstack states of an instance that failed for good. */
export const HYPERSTACK_FAILED_STATES: ReadonlySet<string> = new Set([
  "ERROR",
  "FAILED",
]);

/** A start found the instance failed (ERROR): it never becomes ready.
 * Hyperstack gives no reason; on a new instance it is usually no capacity
 * for the flavor on the host it was scheduled to. */
export class HyperstackInstanceFailedError extends Error {
  readonly code = "hyperstack_instance_failed";
  constructor(
    readonly instance_id: number,
    readonly status: string,
  ) {
    super(`Hyperstack VM ${instance_id} is in ${status}`);
    this.name = "HyperstackInstanceFailedError";
  }
}

/** An instance a create must never adopt: it failed, or it is going away. */
export function hyperstackInstanceIsUnusable(status: unknown): boolean {
  const raw = `${status ?? ""}`.toUpperCase();
  return (
    HYPERSTACK_FAILED_STATES.has(raw) || raw === "DELETING" || raw === "DELETED"
  );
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
      instance_name: vm.name,
      environment_name: vm.environment?.name,
      flavor_name: vm.flavor?.name,
      image_name: vm.image?.name,
    },
  };
}

/** Whether a Hyperstack call failed because the resource asked for doesn't
 * exist: only an HTTP 404 for it counts (never a message that happens to say
 * "not found", e.g. from an upstream 503). */
export function isHyperstackResourceGone(err: unknown): boolean {
  const status = (err as any)?.status ?? (err as any)?.response?.status;
  return status === 404;
}

type Read<T> = { gone: true } | { gone: false; value: T };

/** One VM by id: gone only on an authoritative 404; a reply that isn't a VM
 * with this id throws. */
async function readVm(id: number): Promise<Read<VirtualMachine>> {
  let vm: any;
  try {
    vm = await getVirtualMachine(id);
  } catch (err) {
    if (isHyperstackResourceGone(err)) return { gone: true };
    throw err;
  }
  if (!vm || typeof vm !== "object" || Number(vm.id) !== id) {
    throw new Error(
      `Hyperstack returned no well-formed VM ${id}; nothing was done`,
    );
  }
  return { gone: false, value: vm };
}

/** One volume by id (GET core/volumes/{id}): gone only on an authoritative
 * 404; a reply that isn't a volume with this id throws. */
async function readVolume(id: number): Promise<Read<VolumeDetails>> {
  let volume: any;
  try {
    volume = await getVolume(id);
  } catch (err) {
    if (isHyperstackResourceGone(err)) return { gone: true };
    throw err;
  }
  if (!volume || typeof volume !== "object" || Number(volume.id) !== id) {
    throw new Error(
      `Hyperstack returned no well-formed volume ${id}; nothing was done`,
    );
  }
  return { gone: false, value: volume };
}

/** What a VM operation expects of the server it acts on: in an
 * environment under this site's prefix, with the name CoCalc recorded. */
type VmOwner = { prefix: string; name: string | undefined };

function underPrefix(environment: unknown, prefix: string): boolean {
  // (delimiter-exact: "cocalc-hs-abcdef-" never matches "cocalc-hs-abcdefg-")
  return `${environment ?? ""}`
    .toLowerCase()
    .startsWith(`${hyperstackSafeName(prefix)}-`);
}

/** Ownership, checked on the FRESH read an operation acts on: the server's
 * environment is under this site's prefix and its name is exactly the one
 * recorded for it (required). Throws, so nothing is done, otherwise. */
function assertOwnedVm(vm: VirtualMachine, id: number, owner: VmOwner): void {
  if (!underPrefix(vm.environment?.name, owner.prefix)) {
    throw new Error(
      `Hyperstack VM ${id} is in environment '${vm.environment?.name ?? ""}', not this site's; nothing was done`,
    );
  }
  if (!owner.name) {
    throw new Error(
      `Hyperstack VM ${id}: CoCalc has no recorded name for it, so it can't be confirmed as this VM; nothing was done`,
    );
  }
  if (`${vm.name ?? ""}` !== owner.name) {
    throw new Error(
      `Hyperstack VM ${id} is named '${vm.name ?? ""}', not '${owner.name}'; nothing was done`,
    );
  }
}

/** A volume, on a fresh read: in an environment under this site's prefix,
 * and (when given) with the expected name and size. */
function assertOwnedVolume(
  volume: VolumeDetails,
  id: number,
  prefix: string,
  expected: { name?: string; size_gb?: number } = {},
): void {
  if (!underPrefix(volume.environment?.name, prefix)) {
    throw new Error(
      `Hyperstack volume ${id} is in environment '${volume.environment?.name ?? ""}', not this site's; nothing was done`,
    );
  }
  if (expected.name != null && volume.name !== expected.name) {
    throw new Error(
      `Hyperstack volume ${id} is named '${volume.name ?? ""}', not '${expected.name}'; nothing was done`,
    );
  }
  if (expected.size_gb != null && Number(volume.size) !== expected.size_gb) {
    throw new Error(
      `Hyperstack volume ${id} is ${volume.size} GB, not ${expected.size_gb} GB; nothing was done`,
    );
  }
}

async function getVmOrUndefined(
  id: number,
): Promise<VirtualMachine | undefined> {
  const read = await readVm(id);
  return read.gone ? undefined : read.value;
}

async function getVolumeOrUndefined(
  id: number,
): Promise<VolumeDetails | undefined> {
  const read = await readVolume(id);
  return read.gone ? undefined : read.value;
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

async function waitForActive(
  id: number,
  owner: VmOwner,
): Promise<VirtualMachine | undefined> {
  const deadline = Date.now() + HYPERSTACK_MANAGED_VM_START_WAIT_MS;
  for (;;) {
    const vm = await getVmOrUndefined(id);
    if (!vm) throw new Error(`Hyperstack VM ${id} is missing`);
    assertOwnedVm(vm, id, owner);
    const status = `${vm.status ?? ""}`.toUpperCase();
    if (status === "ACTIVE") return vm;
    if (HYPERSTACK_FAILED_STATES.has(status)) {
      throw new HyperstackInstanceFailedError(id, status);
    }
    if (Date.now() >= deadline) return undefined;
    await delay(START_POLL_MS);
  }
}

/** The volumes with exactly this name, from every page of the list. */
async function findVolumesByName(
  name: string,
  // (each exact match told as its page arrives, before later pages)
  onMatch?: (volume: VolumeDetails) => Promise<void>,
): Promise<VolumeDetails[]> {
  return (
    await searchVolumes(
      name,
      onMatch &&
        (async (page) => {
          for (const v of page) if (v?.name === name) await onMatch(v);
        }),
    )
  ).filter((v) => v.name === name);
}

function isFree(volume: VolumeDetails | undefined): boolean {
  return `${volume?.status ?? ""}`.toLowerCase() === "available";
}

async function waitForVolume(
  id: number,
  done: (volume: VolumeDetails) => boolean,
  what: string,
  /** run on EVERY read (e.g. the volume's identity): throws to stop */
  check?: (volume: VolumeDetails) => void,
): Promise<VolumeDetails> {
  const deadline = Date.now() + HYPERSTACK_MANAGED_VOLUME_WAIT_MS;
  for (;;) {
    const read = await readVolume(id);
    if (read.gone) throw new Error(`Hyperstack volume ${id} is gone`);
    const volume = read.value;
    check?.(volume);
    if (done(volume)) return volume;
    if (Date.now() >= deadline) {
      throw new Error(
        `Hyperstack volume ${id} is not ${what} (status ${volume.status})`,
      );
    }
    await delay(VOLUME_POLL_MS);
  }
}

/** The volume ids a VM reports: `active` (any attachment not reported
 * DETACHED) and `all` (DETACHED ones too, which are still checked by id). An
 * attachment whose volume id is missing or not a positive integer can't be
 * checked: that throws, so nothing is deleted. */
export function reportedVolumeIds(vm: VirtualMachine): {
  active: number[];
  all: number[];
} {
  const active: number[] = [];
  const all: number[] = [];
  for (const a of (vm.volume_attachments ?? []) as any[]) {
    const id = Number(a?.volume?.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error(
        `Hyperstack VM ${vm.id} reports an attachment without a usable volume id; nothing was deleted`,
      );
    }
    all.push(id);
    if (`${a?.status ?? ""}`.toUpperCase() !== "DETACHED") active.push(id);
  }
  return { active, all };
}

/** Whether a volume, read by id, is positively free of this VM: listed
 * "available", and not reporting an attachment to it that isn't DETACHED. */
function confirmedFreeOf(
  volume: VolumeDetails | undefined,
  instanceId?: number,
): boolean {
  if (!volume || !isFree(volume)) return false;
  return !(volume.attachments ?? []).some(
    (a) =>
      (instanceId == null || Number(a?.instance_id) === instanceId) &&
      `${a?.status ?? ""}`.toUpperCase() !== "DETACHED",
  );
}

/** Detach a VM's volumes (all it reports; with `only`, just those) and
 * confirm, on fresh positive evidence only, that they are free. Every volume
 * the VM has reported (from `first`, its first observation, on), DETACHED or
 * not, stays checked. In each round, after any detach call, each is read by
 * id and must be "available" with no attachment to the VM, and THEN a fresh
 * read of the VM must report its attachment list explicitly (a missing field
 * is unknown) with none of them active; with no `only`, none at all. A volume
 * that reads as gone, a malformed attachment or reply, or the two reads
 * disagreeing is not confirmation: retried until
 * HYPERSTACK_MANAGED_VOLUME_WAIT_MS, then this throws and nothing is deleted.
 * A volume newly attached while this runs refuses at once. "gone": the VM
 * itself read as gone (an authoritative 404), so there is nothing to delete. */
async function detachAndConfirm(
  instanceId: number,
  opts: { only?: number[]; first?: VirtualMachine; owner: VmOwner },
): Promise<"confirmed" | "gone"> {
  const { only } = opts;
  const deadline = Date.now() + HYPERSTACK_MANAGED_VOLUME_WAIT_MS;
  const detachRequested = new Set<number>();
  const inScope = (id: number) => !only || only.includes(id);
  const seen = new Set<number>(only ?? []);
  let firstActive = new Set<number>();
  if (opts.first) {
    assertOwnedVm(opts.first, instanceId, opts.owner);
    if (!Array.isArray(opts.first.volume_attachments)) {
      // (unknown at first: nothing can be compared against it)
      firstActive = new Set();
    } else {
      const { active, all } = reportedVolumeIds(opts.first);
      for (const id of all.filter(inScope)) seen.add(id);
      firstActive = new Set(active.filter(inScope));
    }
  }
  let why = "not yet checked";
  for (let round = 0; ; round += 1) {
    // (volumes first, then the VM: the VM's report is the later evidence)
    const volumes = new Map<number, VolumeDetails | undefined>();
    for (const id of seen) {
      const read = await readVolume(id);
      if (!read.gone) assertOwnedVolume(read.value, id, opts.owner.prefix);
      volumes.set(id, read.gone ? undefined : read.value);
    }
    const vmRead = await readVm(instanceId);
    if (vmRead.gone) return "gone";
    const vm = vmRead.value;
    assertOwnedVm(vm, instanceId, opts.owner);
    if (!Array.isArray(vm.volume_attachments)) {
      why = "the VM doesn't report its attachments";
    } else {
      const reported = reportedVolumeIds(vm);
      const active = reported.active.filter(inScope);
      const newlyActive = active.filter(
        (id) => !seen.has(id) && !firstActive.has(id),
      );
      if ((opts.first || round > 0) && newlyActive.length) {
        throw new Error(
          `Hyperstack VM ${instanceId}: volume(s) ${newlyActive.join(", ")} were attached while it was being stopped; nothing was deleted`,
        );
      }
      for (const id of reported.all.filter(inScope)) seen.add(id);
      const pending = [...seen].filter(
        (id) =>
          active.includes(id) ||
          !volumes.has(id) ||
          !confirmedFreeOf(volumes.get(id), instanceId),
      );
      if (pending.length === 0 && (only || reported.active.length === 0))
        return "confirmed";
      why = pending.length
        ? `volume(s) ${pending
            .map(
              (id) =>
                `${id} (${volumes.has(id) ? (volumes.get(id)?.status ?? "gone") : "unread"})`,
            )
            .join(", ")} not confirmed detached`
        : "the VM still reports attachments";
      for (const id of active) {
        if (detachRequested.has(id)) continue;
        detachRequested.add(id);
        try {
          await detachVolume({
            virtual_machine_id: instanceId,
            volume_ids: [id],
          });
        } catch (err) {
          if (!isHyperstackResourceGone(err)) throw err;
        }
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Hyperstack VM ${instanceId}: ${why}; its volumes could not be confirmed detached; nothing was deleted`,
      );
    }
    await delay(VOLUME_POLL_MS);
  }
}

/** A volume this create may adopt (a retried create of the same volume):
 * one with this exact name, in this deployment's environment for the region,
 * of the requested size. A volume with the name but anywhere else, or of
 * another size, is never adopted (it may be another deployment's): that
 * throws. Undefined: there is none, create it. */
export async function adoptableVolume(
  opts: { name: string; size_gb: number },
  environment_name: string,
  /** a volume of this name in another environment: "refuse" (before a
   * create: never make a second of the name), or "ignore" (a lookup of this
   * site's volume: another site's is not it, and never blocks it) */
  elsewhere: "refuse" | "ignore" = "refuse",
  /** told of the first positive sighting (a volume of the name listed),
   * before any further request that could fail */
  onSeen?: (seen: {
    state: string;
    id?: number;
    name?: string;
  }) => Promise<void>,
): Promise<VolumeDetails | undefined> {
  const counts = (v: VolumeDetails) =>
    elsewhere === "refuse" ||
    `${v.environment?.name ?? ""}`.toLowerCase() ===
      environment_name.toLowerCase();
  // (each sighting told as its page arrives: a later page that fails can't
  //  lose it)
  const named = (
    await findVolumesByName(
      opts.name,
      onSeen &&
        (async (v) => {
          if (!counts(v)) return;
          await onSeen({
            state: `${v.status ?? "listed"}`,
            id: v.id,
            name: opts.name,
          });
        }),
    )
  ).filter(counts);
  if (named.length === 0) return undefined;
  const ours = named.filter(
    (v) =>
      `${v.environment?.name ?? ""}`.toLowerCase() ===
        environment_name.toLowerCase() && Number(v.size) === opts.size_gb,
  );
  if (ours.length !== 1 || named.length !== 1) {
    throw new HyperstackVolumeObservedError(
      `a Hyperstack volume named '${opts.name}' already exists ${
        ours.length === 0
          ? "outside this deployment's environment or at another size"
          : "more than once"
      }; it was not adopted, and no volume was created`,
      {
        state:
          ours.length === 0
            ? "elsewhere or another size"
            : "more than one of the name",
        id: named[0]?.id,
        name: opts.name,
      },
    );
  }
  // (read fresh by id, identity checked again: a volume this create made is
  //  attached to nothing)
  const read = await readVolume(ours[0].id);
  const fresh =
    !read.gone &&
    read.value.name === opts.name &&
    `${read.value.environment?.name ?? ""}`.toLowerCase() ===
      environment_name.toLowerCase() &&
    Number(read.value.size) === opts.size_gb
      ? read.value
      : undefined;
  if (!fresh) {
    throw new HyperstackVolumeObservedError(
      `a Hyperstack volume named '${opts.name}' already exists but couldn't be read again as this one; it was not adopted, and no volume was created`,
      { state: "not readable again", id: ours[0].id, name: opts.name },
    );
  }
  // (adopted only on POSITIVE evidence that it is free: "available", with no
  //  attachment that isn't DETACHED; one still settling is retried later;
  //  any other state refuses)
  if (confirmedFreeOf(fresh)) return fresh;
  const status = `${fresh.status ?? ""}`.toLowerCase();
  if (ADOPTION_PENDING_STATES.has(status)) {
    throw new HyperstackVolumePendingError(
      `a Hyperstack volume named '${opts.name}' is still ${status}; it is adopted once available (retried), and no volume was created`,
      status,
    );
  }
  throw new HyperstackVolumeObservedError(
    `a Hyperstack volume named '${opts.name}' already exists in state '${fresh.status ?? "(none)"}', not free; it was not adopted, and no volume was created`,
    { state: `${fresh.status ?? "(none)"}`, id: fresh.id, name: opts.name },
  );
}

/** A volume of this name (or recorded id) found at Hyperstack that can't be
 * used (not free, a duplicate, the wrong size, unreadable): a positive
 * report the caller keeps, not a retryable state. */
export class HyperstackVolumeObservedError extends Error {
  readonly code = "hyperstack_volume_observed";
  constructor(
    message: string,
    readonly observed: { state: string; id?: number; name?: string },
  ) {
    super(message);
    this.name = "HyperstackVolumeObservedError";
  }
}

export function isHyperstackVolumeObservedError(
  err: unknown,
): err is HyperstackVolumeObservedError {
  return (err as any)?.code === "hyperstack_volume_observed";
}

/** A volume still settling (creating, reserved): not a failure; the work is
 * tried again. */
export class HyperstackVolumePendingError extends Error {
  readonly code = "hyperstack_volume_pending";
  constructor(
    message: string,
    /** the volume's state, e.g. "creating" */
    readonly state?: string,
  ) {
    super(message);
    this.name = "HyperstackVolumePendingError";
  }
}

export function isHyperstackVolumePendingError(err: unknown): boolean {
  return (err as any)?.code === "hyperstack_volume_pending";
}

// (states a volume passes through on its own to "available": just created,
//  or reserved for a while after a detach)
const ADOPTION_PENDING_STATES = new Set(["creating", "reserved"]);

/** The name CoCalc recorded for the instance (the VM row's, or an orphan's
 * as listed), passed in the runtime's metadata. */
function recordedInstanceName(runtime: HostRuntime): string | undefined {
  const name = runtime.metadata?.instance_name;
  return typeof name === "string" && name ? name : undefined;
}

/** Delete an instance, never with a volume attached, and only one of this
 * site's: its environment is under `prefix` and its name is exactly the one
 * CoCalc recorded for it (`name`, from the VM's row, never recomputed, so a
 * deployment setting that changes how new names are made doesn't strand an
 * existing VM). Gone (an authoritative 404) is done; a delete is made only
 * after detachAndConfirm confirmed every volume free. */
async function removeInstance(
  id: number,
  name: string | undefined,
  creds: Pick<HyperstackManagedVmCreds, "prefix">,
): Promise<void> {
  const owner = { prefix: creds.prefix, name };
  const first = await readVm(id);
  if (first.gone) return;
  const vm = first.value;
  assertOwnedVm(vm, id, owner);
  if (`${vm.status ?? ""}`.toUpperCase() !== "DELETING") {
    // throws, leaving the instance, unless every volume is confirmed detached
    // (ownership checked again on each of its fresh reads)
    if ((await detachAndConfirm(id, { first: vm, owner })) === "gone") return;
    try {
      await deleteVirtualMachine(id);
    } catch (err) {
      if (isHyperstackResourceGone(err)) return;
      throw err;
    }
  }
  const deadline = Date.now() + HYPERSTACK_MANAGED_VM_DELETE_WAIT_MS;
  while (Date.now() < deadline) {
    if ((await readVm(id)).gone) return;
    await delay(DELETE_POLL_MS);
  }
  // the work is retried; a later pass sees the VM gone
  throw new Error(`Hyperstack VM ${id} is still being deleted`);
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
    // Idempotent by name: a retried create adopts the VM it already made,
    // unless that VM failed (ERROR) or is being deleted: it can never become
    // ready, so adopting it would fail every retry (seen live, Dec 2026). It
    // is deleted (waited for, bounded; a timeout throws and the worker
    // retries) and a fresh one created.
    const existing = (await getVirtualMachines()).find(
      (vm) =>
        vm.name === spec.name &&
        `${vm.environment?.name ?? ""}`.toLowerCase() === environment_name,
    );
    if (existing && hyperstackInstanceIsUnusable(existing.status)) {
      logger.warn("createHost: deleting a failed VM instead of adopting it", {
        name: spec.name,
        id: existing.id,
        status: existing.status,
      });
      await removeInstance(existing.id, spec.name, creds);
    } else if (existing) {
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
            flavor_name,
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
    const owner = { prefix: creds.prefix, name: recordedInstanceName(runtime) };
    const vm = await getVmOrUndefined(id);
    if (!vm) throw new Error(`Hyperstack VM ${id} is missing`);
    assertOwnedVm(vm, id, owner);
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
    // (each read checked: the address is attached only to this site's VM)
    const active = await waitForActive(id, owner);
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

  /** Stop = delete the instance, after detaching its volumes. */
  async stopHost(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<void> {
    useApiKey(creds);
    await removeInstance(
      parseInstanceId(runtime.instance_id),
      recordedInstanceName(runtime),
      creds,
    );
  }

  async deleteHost(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<void> {
    useApiKey(creds);
    await removeInstance(
      parseInstanceId(runtime.instance_id),
      recordedInstanceName(runtime),
      creds,
    );
  }

  /** A volume in this deployment's environment for the region. */
  async createVolume(
    opts: { name: string; size_gb: number; region: string },
    creds: HyperstackManagedVmCreds,
    hooks: {
      /** awaited immediately before the create request itself, after this
       * method's own lookup (an existing volume is adopted, or a pending one
       * throws) and the environment's setup: never when nothing is sent.
       * Required: no create is sent without its attempt being recorded. */
      beforeCreate: () => Promise<void>;
      /** told of a volume of the name found by this method's own lookup,
       * before any further request */
      onSeen?: (seen: {
        state: string;
        id?: number;
        name?: string;
      }) => Promise<void>;
    },
  ): Promise<VolumeDetails> {
    useApiKey(creds);
    const environment_name = hyperstackManagedEnvironmentName(
      creds.prefix,
      opts.region,
    );
    const existing = await adoptableVolume(
      opts,
      environment_name,
      "refuse",
      hooks.onSeen,
    );
    if (existing) return existing;
    await ensureEnvironmentNamed(environment_name, opts.region);
    await hooks.beforeCreate();
    try {
      return await createVolume({
        name: opts.name,
        size: opts.size_gb,
        environment_name,
      });
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      const created = await adoptableVolume(
        opts,
        environment_name,
        "refuse",
        hooks.onSeen,
      );
      if (!created) throw err;
      return created;
    }
  }

  async getVolume(
    volumeId: number,
    creds: HyperstackManagedVmCreds,
  ): Promise<VolumeDetails | undefined> {
    useApiKey(creds);
    return await getVolumeOrUndefined(volumeId);
  }

  /** Attach a volume; returns the /dev/disk/by-id path Hyperstack reports,
   * the only place that path is exposed (it stays the same for later
   * attaches of the volume). */
  async attachVolume(
    opts: {
      instance_id: string;
      /** the server's recorded name */
      instance_name: string | undefined;
      volume_id: number;
      /** the volume's recorded name */
      volume_name: string;
    },
    creds: HyperstackManagedVmCreds,
  ): Promise<{ device?: string }> {
    useApiKey(creds);
    const instanceId = parseInstanceId(opts.instance_id);
    const vm = await getVmOrUndefined(instanceId);
    if (!vm) throw new Error(`Hyperstack VM ${instanceId} is missing`);
    assertOwnedVm(vm, instanceId, {
      prefix: creds.prefix,
      name: opts.instance_name,
    });
    const owner = { prefix: creds.prefix, name: opts.instance_name };
    // (the volume's identity, checked on every read it is waited through)
    const ownVolume = (v: VolumeDetails) =>
      assertOwnedVolume(v, opts.volume_id, creds.prefix, {
        name: opts.volume_name,
      });
    const volumeRead = await readVolume(opts.volume_id);
    if (volumeRead.gone) {
      throw new Error(`Hyperstack volume ${opts.volume_id} is missing`);
    }
    ownVolume(volumeRead.value);
    const attached = vm.volume_attachments?.find(
      (a: any) => Number(a?.volume?.id) === opts.volume_id,
    ) as any;
    if (attached?.device) return { device: attached.device };
    await waitForVolume(
      opts.volume_id,
      (v) => isFree(v),
      "free to attach",
      ownVolume,
    );
    // (the VM read again right before the attach: still this site's VM)
    const current = await getVmOrUndefined(instanceId);
    if (!current) throw new Error(`Hyperstack VM ${instanceId} is missing`);
    assertOwnedVm(current, instanceId, owner);
    const result: any[] = await attachVolume({
      virtual_machine_id: instanceId,
      volume_ids: [opts.volume_id],
    });
    await waitForVolume(
      opts.volume_id,
      (v) => v?.status === "in-use",
      "attached",
      ownVolume,
    );
    const device = result?.find(
      (a) => Number(a?.volume_id) === opts.volume_id,
    )?.device;
    return {
      device: typeof device === "string" && device ? device : undefined,
    };
  }

  async detachVolume(
    opts: {
      instance_id: string;
      /** the server's recorded name */
      instance_name: string | undefined;
      volume_id: number;
    },
    creds: HyperstackManagedVmCreds,
  ): Promise<void> {
    useApiKey(creds);
    await detachAndConfirm(parseInstanceId(opts.instance_id), {
      only: [opts.volume_id],
      owner: { prefix: creds.prefix, name: opts.instance_name },
    });
  }

  /** Delete a volume: only once it is positively free (read by id:
   * "available", no attachment that isn't DETACHED; "reserved" is waited
   * out, at most HYPERSTACK_MANAGED_VOLUME_WAIT_MS), and done only when a read
   * by id says it is gone (an authoritative 404). */
  async deleteVolume(
    volumeId: number,
    creds: HyperstackManagedVmCreds,
    /** what the volume must still be, on every fresh read (its recorded
     * name; its size, when known) */
    expected: { name: string; size_gb?: number },
  ): Promise<void> {
    useApiKey(creds);
    const first = await readVolume(volumeId);
    if (first.gone) return;
    assertOwnedVolume(first.value, volumeId, creds.prefix, expected);
    if (first.value.status === "in-use") {
      throw new Error(`Hyperstack volume ${volumeId} is still attached`);
    }
    const deadline = Date.now() + HYPERSTACK_MANAGED_VOLUME_WAIT_MS;
    for (;;) {
      const read = await readVolume(volumeId);
      if (read.gone) return;
      assertOwnedVolume(read.value, volumeId, creds.prefix, expected);
      if (confirmedFreeOf(read.value)) break;
      if (Date.now() >= deadline) {
        throw new Error(
          `Hyperstack volume ${volumeId} is not free to delete (status ${read.value.status})`,
        );
      }
      await delay(VOLUME_POLL_MS);
    }
    try {
      await deleteVolume(volumeId);
    } catch (err) {
      if (!isHyperstackResourceGone(err)) throw err;
    }
    for (;;) {
      if ((await readVolume(volumeId)).gone) return;
      if (Date.now() >= deadline + HYPERSTACK_MANAGED_VOLUME_WAIT_MS) {
        throw new Error(
          `Hyperstack volume ${volumeId} is not confirmed deleted; it is not taken as deleted`,
        );
      }
      await delay(VOLUME_POLL_MS);
    }
  }

  async resizeDisk(): Promise<void> {
    throw new Error("Hyperstack managed VM disks cannot be resized");
  }

  async getStatus(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<"starting" | "running" | "stopped" | "error"> {
    useApiKey(creds);
    const id = parseInstanceId(runtime.instance_id);
    const vm = await getVmOrUndefined(id);
    if (!vm) return "stopped";
    // (a server under this id that isn't this site's VM is never reported
    //  as the VM, nor taken as its absence: that throws)
    assertOwnedVm(vm, id, {
      prefix: creds.prefix,
      name: recordedInstanceName(runtime),
    });
    return hyperstackManagedStatus(vm).status;
  }

  async getInstance(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<RemoteInstance | undefined> {
    useApiKey(creds);
    const id = parseInstanceId(runtime.instance_id);
    const vm = await getVmOrUndefined(id);
    if (!vm) return undefined;
    assertOwnedVm(vm, id, {
      prefix: creds.prefix,
      name: recordedInstanceName(runtime),
    });
    return hyperstackManagedRemoteInstance(vm);
  }

  async listInstances(
    creds: HyperstackManagedVmCreds,
    opts?: { namePrefix?: string },
  ): Promise<RemoteInstance[]> {
    useApiKey(creds);
    // (only this site's environments: never another site's server, even one
    //  with the same name)
    return (await getVirtualMachines())
      .filter((vm) => underPrefix(vm.environment?.name, creds.prefix))
      .filter((vm) =>
        opts?.namePrefix ? vm.name?.startsWith(opts.namePrefix) : true,
      )
      .map(hyperstackManagedRemoteInstance);
  }
}
