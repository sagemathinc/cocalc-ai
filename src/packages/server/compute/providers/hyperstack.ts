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
  searchVolumes,
} from "@cocalc/cloud/hyperstack/client";
import {
  adoptableVolume,
  hyperstackManagedEnvironmentName,
  isHyperstackVolumePendingError,
  isHyperstackVolumeObservedError,
} from "@cocalc/cloud/hyperstack/managed-vm";
import {
  ProviderVolumeObservedError,
  RetryableComputeWorkError,
  UNKNOWN_CREATE_OUTCOME_STATE,
} from "../retryable-error";
import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import type { VolumeDetails } from "@cocalc/util/compute/cloud/hyperstack/api-types";
import { getComputeVmConfig } from "../config";
import {
  isUnderHyperstackPrefix,
  requireHyperstackNamespace,
} from "./hyperstack-namespace";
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
  ComputeCapacityError,
  type ManagedComputeProviderAdapter,
  type ProviderInventory,
  type ProviderInventoryRequest,
  type ProviderVolumeSeenHook,
} from "./types";

const ALLOWED_INGRESS = new Set(["tcp:22", "tcp:443"]);

export const HYPERSTACK_AMBIGUOUS_CREATE_SETTLE_MS = 10 * 60_000;
// how soon a volume still settling (creating, reserved) is looked at again
export const HYPERSTACK_VOLUME_PENDING_RETRY_MS = 30_000;

// how long a volume may stay settling before the work fails with the reason:
// creating or adopting it, 1 hour; deleting it, 24 hours
// the provider names a settlement can check: as this site creates them
// (cocalc-vol-...: lowercase letters, digits and hyphens)
const SETTLEMENT_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// a listed name this long or longer that ours begins with counts as ours
const SETTLEMENT_NAME_MIN_PREFIX = 10;

export const HYPERSTACK_VOLUME_PENDING_DEADLINE_MS = 60 * 60_000;
export const HYPERSTACK_VOLUME_DELETE_PENDING_DEADLINE_MS = 24 * 60 * 60_000;

/** A volume still settling is pending, not failed: the work is tried again
 * with backoff (the volume's state and error are left as they are), until
 * the deadline for this operation, then it fails with the reason. */
async function pendingIsRetryable<T>(
  f: () => Promise<T>,
  deadline_ms = HYPERSTACK_VOLUME_PENDING_DEADLINE_MS,
  op: "create" | "delete" = "create",
): Promise<T> {
  try {
    return await f();
  } catch (err) {
    if (isHyperstackVolumePendingError(err)) {
      throw new RetryableComputeWorkError(
        (err as Error).message,
        new Date(Date.now() + HYPERSTACK_VOLUME_PENDING_RETRY_MS),
        null,
        { state: (err as any).state ?? "a pending state", deadline_ms, op },
      );
    }
    // (a volume of its name or id that can't be used: a positive report,
    //  kept on the row by the worker)
    if (isHyperstackVolumeObservedError(err)) {
      const { state, id, name } = err.observed;
      throw new ProviderVolumeObservedError(err.message, {
        state,
        ...(id != null ? { id: `${id}` } : {}),
        ...(name ? { name } : {}),
      });
    }
    throw err;
  }
}

async function context(_region?: string) {
  const config = await getComputeVmConfig();
  const { apiKey } = await getHyperstackComputeSettings();
  // Not gated on compute_vm_hyperstack_enabled: an admin who turns Hyperstack
  // off must still be able to stop and delete existing VMs. New VMs are
  // gated by the catalog, which is empty while it is off.
  if (!apiKey) {
    throw new Error("the Hyperstack API key is not configured");
  }
  // (this site's own namespace on the shared account, claimed and checked:
  //  see hyperstack-namespace.ts; nothing is done on Hyperstack without it)
  setHyperstackConfig({ apiKey });
  const { prefix } = await requireHyperstackNamespace();
  const creds: HyperstackManagedVmCreds = { apiKey, prefix };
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

/** A start found the (new) instance in ERROR. Hyperstack says nothing more;
 * a server that never ran failing like this is in practice no capacity on
 * the host it was placed on (seen live: NORWAY-1 n3-RTX-A4000x1, "1 in
 * stock", Dec 2026). */
export function isHyperstackInstanceFailedError(err: unknown): boolean {
  return (err as any)?.code === "hyperstack_instance_failed";
}

/** The managed VM cloud, plus a live stock check before create and
 * capacity classification at create and start, so the worker leaves the VM
 * stopped with a clear reason instead of retrying. */
export class HyperstackComputeCloud extends HyperstackManagedVmCloud {
  async createHost(
    spec: HostSpec,
    creds: HyperstackManagedVmCreds,
  ): Promise<HostRuntime> {
    const flavor = `${spec.metadata?.machine_type ?? ""}`;
    // stock read now, not from the catalog cache the user chose from
    const machines = await loadHyperstackMachines({ fresh: true }).catch(
      () => undefined,
    );
    const machine = machines?.find(
      (m) => m.name === flavor && m.region === spec.region,
    );
    if (machine && !machine.in_stock) {
      throw new ComputeCapacityError(
        flavor,
        spec.region,
        undefined,
        "hyperstack",
        "Hyperstack reports none in stock",
      );
    }
    try {
      return await super.createHost(spec, creds);
    } catch (err) {
      if (isHyperstackNoCapacityError(err)) {
        throw new ComputeCapacityError(
          flavor,
          spec.region,
          undefined,
          "hyperstack",
          `${(err as any)?.message ?? err}`.slice(0, 200),
        );
      }
      throw err;
    }
  }

  async startHost(
    runtime: HostRuntime,
    creds: HyperstackManagedVmCreds,
  ): Promise<void> {
    try {
      await super.startHost(runtime, creds);
    } catch (err) {
      if (isHyperstackInstanceFailedError(err)) {
        // the worker deletes the failed server as part of stopping the VM
        throw new ComputeCapacityError(
          `${runtime.metadata?.machine_type ?? ""}`,
          `${runtime.zone ?? ""}`,
          undefined,
          "hyperstack",
          "the new server went into ERROR",
        );
      }
      throw err;
    }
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

/** The Hyperstack id recorded for this row when its volume was created or
 * adopted (metadata.provider.id), if any. */
function recordedVolumeId(
  volume: Pick<ComputeVolumeRow, "metadata">,
): number | undefined {
  const id = Number((volume.metadata as any)?.provider?.id);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

function isThisRowsVolume(
  found: VolumeDetails,
  volume: Pick<ComputeVolumeRow, "provider_disk_id" | "region">,
  environment: string,
): boolean {
  return (
    found.name === volume.provider_disk_id &&
    `${found.environment?.name ?? ""}`.toLowerCase() === environment
  );
}

/** This row's volume: by its recorded Hyperstack id when there is one (read
 * by id; undefined only when Hyperstack says it is gone; one that is now some
 * other volume refuses). Else (a create whose id was never recorded, e.g. the
 * hub stopped right after it) only through the same checks a retried create
 * adopts with (adoptableVolume): from the complete list, exactly one volume
 * of this name, in this site's environment for the row's region, of the
 * row's size; then read fresh by id, identity and size checked again, and
 * attached to nothing. Anything else refuses. Undefined from that search
 * means "not found", never "deleted". */
async function findVolume(
  volume: Pick<
    ComputeVolumeRow,
    "provider_disk_id" | "region" | "metadata" | "desired_size_gb"
  >,
  creds: HyperstackManagedVmCreds,
  // (told of the first positive sighting, before any further request)
  onSeen?: ProviderVolumeSeenHook,
): Promise<VolumeDetails | undefined> {
  useApiKey(creds);
  const name = volume.provider_disk_id;
  const environment = hyperstackManagedEnvironmentName(
    creds.prefix,
    volume.region,
  ).toLowerCase();
  const id = recordedVolumeId(volume);
  if (id != null) {
    const found = await hyperstackCloud.getVolume(id, creds);
    if (found) {
      await onSeen?.({
        state: `${found.status ?? "found"}`,
        id: `${id}`,
        name: `${found.name ?? ""}`,
      });
    }
    if (found && !isThisRowsVolume(found, volume, environment)) {
      throw new ProviderVolumeObservedError(
        `Hyperstack volume ${id} is no longer '${name}' in ${environment}; nothing was done`,
        {
          state: "recorded id holds another volume",
          id: `${id}`,
          name: `${found.name ?? ""}`,
        },
      );
    }
    return found;
  }
  return await adoptableVolume(
    { name, size_gb: volume.desired_size_gb },
    environment,
    "ignore",
    onSeen &&
      (async (seen) =>
        await onSeen({
          ...seen,
          id: seen.id == null ? undefined : `${seen.id}`,
        })),
  );
}

/** A Hyperstack volume in the shape the generic volume code records. */
export function hyperstackVolumeObservation(volume: VolumeDetails) {
  return {
    id: String(volume.id),
    name: volume.name,
    size_gb: Number(volume.size),
    status: volume.status,
    // (tolerant of a malformed reply: no list of attachments, none known)
    users: (Array.isArray((volume as any).attachments)
      ? (volume as any).attachments
      : []
    )
      .map((a: any) => `${a?.instance_id ?? ""}`)
      .filter(Boolean),
  };
}

async function requireVolume(
  volume: Pick<
    ComputeVolumeRow,
    "provider_disk_id" | "region" | "metadata" | "desired_size_gb"
  >,
  creds: HyperstackManagedVmCreds,
) {
  const found = await findVolume(volume, creds);
  if (!found) {
    throw new Error(
      `Hyperstack volume '${volume.provider_disk_id}' is missing`,
    );
  }
  return found;
}

async function listHyperstackInventory(
  request: ProviderInventoryRequest,
): Promise<ProviderInventory | undefined> {
  const { apiKey } = await getHyperstackComputeSettings();
  if (!apiKey) return undefined;
  setHyperstackConfig({ apiKey });
  // (only this site's namespace is inventoried: another site's resources on
  //  the shared account are never seen, so never swept)
  const { prefix } = await requireHyperstackNamespace();
  const ours = (environment: string | undefined) =>
    isUnderHyperstackPrefix(environment, prefix);
  const [vms, volumes] = await Promise.all([
    getVirtualMachines(),
    searchVolumes(
      undefined,
      request.onDiskSeen &&
        (async (page) => {
          for (const v of page) {
            if (
              !ours(v?.environment?.name) ||
              !request.includeDiskName(v?.name)
            )
              continue;
            await request.onDiskSeen!({
              provider: "hyperstack",
              name: `${v.name}`,
              id: String(v.id),
              status: v.status,
            });
          }
        }),
    ),
  ]);
  return {
    instances: vms
      .filter(
        (vm) =>
          ours((vm as any).environment?.name) && request.includeVmName(vm.name),
      )
      .map((vm) => ({
        provider: "hyperstack" as const,
        instance_id: String(vm.id),
        name: vm.name,
        status: vm.status,
        region: (vm as any).environment?.region,
      })),
    disks: volumes
      .filter(
        (v) => ours(v.environment?.name) && request.includeDiskName(v.name),
      )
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

export const hyperstackComputeProviderAdapter: ManagedComputeProviderAdapter = {
  id: "hyperstack",
  capabilities: MANAGED_COMPUTE_PROVIDER_CAPABILITIES.hyperstack,
  cloud: hyperstackCloud,

  getContext: async (region) => await context(region),

  specTags: () => undefined,
  specMetadata: () => ({}),
  // The generic spec already carries the flavor (machine_type), region, GPU
  // and the bootstrap script; Hyperstack picks the stock Ubuntu image.
  resolveSpec: async (_vm, managed) => managed,
  // cloud-init user_data, which Hyperstack does not return
  carriesInstanceHostKey: true,
  // (the name CoCalc recorded at create: a stop or delete by id goes ahead
  //  only on a server with exactly this name; see removeInstance)
  runtimeMetadata: (vm) => ({
    instance_name: vm.metadata?.provider_instance_name,
  }),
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
    // A create whose outcome was never recorded (its call failed without a
    // clear answer, or the hub stopped) is resolved before any new create:
    // the volume it made is adopted through the adoption checks; while none
    // is found and the earlier attempt is recent, nothing is created again
    // (it may not be listed yet). The attempt (provider_create_attempt) is
    // recorded only immediately before a create is sent, so a deferral never
    // moves its own window; the ready write drops it.
    ensure: async (volume, spec, creds, beforeCreate, onSeen) =>
      await pendingIsRetryable(async () => {
        const existing = await findVolume(volume, creds, onSeen);
        if (existing) return hyperstackVolumeObservation(existing);
        // (the last create sent, as recorded immediately before it)
        const attempted = Date.parse(
          `${(volume.metadata as any)?.provider_create_attempt?.at ?? ""}`,
        );
        if (
          Number.isFinite(attempted) &&
          Date.now() - attempted < HYPERSTACK_AMBIGUOUS_CREATE_SETTLE_MS
        ) {
          // (pending, not failed: looked at again once the window ends, and
          //  bounded like any pending create)
          const retryAt = new Date(
            attempted + HYPERSTACK_AMBIGUOUS_CREATE_SETTLE_MS,
          );
          throw new RetryableComputeWorkError(
            `an earlier create of Hyperstack volume '${volume.provider_disk_id}' has no known outcome yet; it isn't created again before ${retryAt.toISOString()}`,
            retryAt,
            null,
            {
              state: UNKNOWN_CREATE_OUTCOME_STATE,
              deadline_ms: HYPERSTACK_VOLUME_PENDING_DEADLINE_MS,
              op: "create",
            },
          );
        }
        // (the attempt is recorded inside, immediately before the create
        //  request: after the cloud layer's own lookup, which can still adopt
        //  or find it pending, and the environment's setup)
        const created = await hyperstackCloud.createVolume(
          { name: spec.name, size_gb: spec.size_gb, region: volume.region },
          creds,
          {
            beforeCreate,
            onSeen:
              onSeen &&
              (async (seen) =>
                await onSeen({
                  ...seen,
                  id: seen.id == null ? undefined : `${seen.id}`,
                })),
          },
        );
        // (the create's response, recorded as it is before anything reads
        //  it further)
        await onSeen?.({
          state: `${(created as any)?.status ?? "created"}`,
          ...((created as any)?.id != null
            ? { id: `${(created as any).id}` }
            : {}),
          name: `${(created as any)?.name ?? spec.name}`,
        });
        return hyperstackVolumeObservation(created);
      }),
    inspect: async (volume, creds, onSeen) =>
      await pendingIsRetryable(async () => {
        const found = await findVolume(volume, creds, onSeen);
        return found ? hyperstackVolumeObservation(found) : undefined;
      }),
    // (a settlement's strict read: the complete list, every page, or it
    //  throws; any volume of the name, in any environment, means present.
    //  No provider or namespace writes: its own context, which needs this
    //  hub's existing namespace binding and claim, and never makes them.
    //  Reading the site settings can, as on every path, migrate a legacy
    //  plaintext secret setting; that is the settings layer's own write.)
    settlementAbsent: async (volume) => {
      const name = volume.provider_disk_id;
      // (only a name in the form this site creates: anything else can't be
      //  matched reliably, so it isn't proved absent)
      if (typeof name !== "string" || !SETTLEMENT_NAME_RE.test(name)) {
        throw new Error(
          "the volume's provider name isn't one this site creates, so it can't be proved absent",
        );
      }
      const { apiKey } = await getHyperstackComputeSettings();
      if (!apiKey) throw new Error("the Hyperstack API key is not configured");
      // (the process-wide client key: the same site key the normal path,
      //  context(), sets; no other key is ever set here)
      setHyperstackConfig({ apiKey });
      await requireHyperstackNamespace({ existingOnly: true });
      // (every volume, unfiltered: the provider's own search isn't relied on
      //  to match names, e.g. by case)
      const all = await searchVolumes();
      const want = name.toLowerCase();
      return !all.some((v) => {
        // (a reply row without a usable name proves nothing: refused)
        if (typeof v?.name !== "string" || !v.name.trim()) {
          throw new Error(
            "Hyperstack's volume list has an entry without a name; nothing is taken from it",
          );
        }
        const listed = v.name.trim().toLowerCase();
        // (the same name, ours with something appended (e.g. "-clone"), or
        //  one ours begins with, should the provider ever have shortened it)
        return (
          listed === want ||
          listed.startsWith(want) ||
          (listed.length >= SETTLEMENT_NAME_MIN_PREFIX &&
            want.startsWith(listed))
        );
      });
    },
    resize: async () => {
      throw new Error("Hyperstack volumes can't be enlarged");
    },
    // Deleted only by id, and done only when Hyperstack says by id that it is
    // gone (deleteVolume confirms it). A row with no recorded id whose name
    // isn't found refuses: name absence never counts as deleted, so the
    // worker never marks it deleted on a no-op.
    // Both: identity (name, this site's environment) checked again on every
    // fresh read the delete makes; a volume adopted without a recorded id
    // also keeps its size.
    delete: async (volume, creds, onSeen) =>
      await pendingIsRetryable(
        async () => {
          const id = recordedVolumeId(volume);
          if (id != null) {
            const found = await findVolume(volume, creds, onSeen); // (identity check)
            if (found)
              await hyperstackCloud.deleteVolume(id, creds, {
                name: volume.provider_disk_id,
              });
            return;
          }
          const found = await findVolume(volume, creds, onSeen);
          if (!found) {
            throw new Error(
              `Hyperstack volume '${volume.provider_disk_id}' has no recorded id and isn't found by name; it is not taken as deleted`,
            );
          }
          await hyperstackCloud.deleteVolume(found.id, creds, {
            name: volume.provider_disk_id,
            size_gb: volume.desired_size_gb,
          });
        },
        HYPERSTACK_VOLUME_DELETE_PENDING_DEADLINE_MS,
        "delete",
      ),
    // A stopped Hyperstack VM has no instance to detach from.
    detachFromStoppedVm: async () => {},
    attachToRunningVm: async (vm, volume, creds) => {
      const found = await requireVolume(volume, creds);
      return await hyperstackCloud.attachVolume(
        {
          instance_id: `${vm.provider_instance_id}`,
          instance_name: vm.metadata?.provider_instance_name,
          volume_id: found.id,
          volume_name: volume.provider_disk_id,
        },
        creds,
      );
    },
  },

  listStockMachines: async () =>
    (await loadHyperstackMachines())?.map((m) => ({
      provider: "hyperstack" as const,
      region: m.region,
      machine_type: m.name,
      cpu: m.cpu,
      ram_gb: m.ram_gb,
      gpu_type: m.gpu_type,
      gpu_count: m.gpu_count,
      in_stock: m.in_stock,
    })),

  listInventory: listHyperstackInventory,
  // Addresses come with instances; volumes are deleted through `volumes`.
  deleteOrphanAddress: async () => {},
  deleteOrphanBootDisk: async () => {},
};
