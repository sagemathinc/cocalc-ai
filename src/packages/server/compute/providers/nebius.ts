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
import { normalizeNebiusInstanceStatus } from "@cocalc/cloud/nebius/provider";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getProviderContext } from "@cocalc/server/cloud/provider-context";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getNebiusRegionKeys } from "@cocalc/server/cloud/nebius-credentials";
import { buildHostSpec } from "@cocalc/server/cloud/host-util";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import { managedVmSshHostIdentityScript } from "../ssh-host-identity";
import { getComputeVmConfig } from "../config";
import type { ComputeVmRow } from "../types";
import {
  detachNebiusComputeVmForIntentionalStop,
  inspectProviderComputeVm,
  pickProviderInstanceIdByName,
  providerComputeSshHost,
  runtimeFor,
} from "../provider";
import type {
  ManagedComputeProviderAdapter,
  ProviderInventory,
  ProviderInventoryRequest,
} from "./types";

const nebiusProvider = new NebiusProvider();
const execFileAsync = promisify(execFile);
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

export function nebiusManagedSshKeySyncArgs(opts: {
  privateKeyPath: string;
  host: string;
  encoded: string;
}): string[] {
  // OpenSSH concatenates every argument after the host into one remote shell
  // command. Keep the script in exactly one argument so substitutions and
  // redirects happen in that shell instead of being split around `bash -lc`.
  const command =
    `tmp=$(mktemp) && printf %s ${opts.encoded} | base64 -d > "$tmp"` +
    ` && sudo install -d -m 0755 /var/lib/cocalc-managed-vm` +
    ` && sudo install -m 0600 "$tmp" /var/lib/cocalc-managed-vm/authorized_keys` +
    ` && install -d -m 0700 ~/.ssh` +
    ` && install -m 0600 "$tmp" ~/.ssh/authorized_keys` +
    ` && rm -f "$tmp"`;
  return [
    "-i",
    opts.privateKeyPath,
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "UserKnownHostsFile=/dev/null",
    // "--" ends the options: the destination can never be read as one.
    "--",
    `user@${opts.host}`,
    command,
  ];
}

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
  // a Spot start under any other cap than the billed one is refused
  runtimeMetadata: (vm) =>
    vm.effective_pricing_model === "spot"
      ? {
          expected_spot_max_price_per_gpu_hour:
            vm.metadata?.billing?.nebius_spot?.max_price_per_gpu_hour,
        }
      : {},
  bootstrapSshKeysScript: (
    encodedKeys,
  ) => `install -d -m 0755 /var/lib/cocalc-managed-vm
printf '%s' '${encodedKeys}' | base64 -d >/var/lib/cocalc-managed-vm/authorized_keys
chmod 0600 /var/lib/cocalc-managed-vm/authorized_keys
cat >/usr/local/sbin/cocalc-restore-managed-ssh-keys <<'EOF'
#!/bin/bash
set -euo pipefail
test -f /var/lib/cocalc-managed-vm/authorized_keys || exit 0
install -d -m 0700 -o user -g user /home/user/.ssh
install -m 0600 -o user -g user /var/lib/cocalc-managed-vm/authorized_keys /home/user/.ssh/authorized_keys
EOF
chmod 0755 /usr/local/sbin/cocalc-restore-managed-ssh-keys
cat >/etc/systemd/system/cocalc-restore-managed-ssh-keys.service <<'EOF'
[Unit]
Description=Restore CoCalc managed SSH keys
After=local-fs.target
Before=ssh.service sshd.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/cocalc-restore-managed-ssh-keys

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable cocalc-restore-managed-ssh-keys.service
/usr/local/sbin/cocalc-restore-managed-ssh-keys
`,
  bootstrapSshHostIdentityScript: () => `${managedVmSshHostIdentityScript()}
/usr/sbin/sshd -t
if systemctl is-active --quiet ssh.service; then
  systemctl reload ssh.service
elif systemctl is-active --quiet sshd.service; then
  systemctl reload sshd.service
fi
`,
  homeVolumeDevicePath: () => "/dev/disk/by-id/virtio-home",

  instanceStatus: ({ status }) => {
    const known = normalizeNebiusInstanceStatus(status);
    // (it also takes what it doesn't know as an error)
    return known === "error" && status !== "ERROR" ? undefined : known;
  },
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
  deleteVm: async (runtime, creds, assertGone) => {
    await nebiusProvider.deleteInstanceOnly(runtime, creds);
    await assertGone();
    // (now only its boot disk is left)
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
  bootDisk: {
    find: async (disk, creds) => await nebiusProvider.findDisks(disk, creds),
    delete: async (id, creds) => await nebiusProvider.deleteDiskById(id, creds),
  },
  scopeAccount: (creds) => creds?.parentId || undefined,
  instanceNamesUniquePer: "account",
  // (strictly: only a typed not-found is "gone"; any other failure throws)
  instanceExists: async (instanceId, scope, creds) =>
    !!(await nebiusProvider.getInstance(
      {
        provider: "nebius",
        instance_id: instanceId,
        ssh_user: "user",
        zone: scope.region,
        metadata: {},
      },
      creds,
      { strict: true },
    )),
  // the region's project (its creds), every page; no project is a failure
  findInstanceIdByName: async (name, _scope, creds, exclude = []) =>
    pickProviderInstanceIdByName(
      (
        await nebiusProvider.listInstances(creds, {
          namePrefix: name,
          strict: true,
        })
      ).filter(({ instance_id }) => !exclude.includes(instance_id)),
      name,
    ),
  ensureSshAccess: async (vm, _creds, controller) => {
    const host = providerComputeSshHost(vm);
    if (!host) throw new Error("managed compute VM has no SSH address");
    const keys = Array.from(
      new Set([
        vm.ssh_public_key,
        ...(vm.metadata?.ssh_public_keys ?? []),
        ...(vm.metadata?.project_ssh_public_keys ?? []),
        controller.publicKey,
      ]),
    )
      .map((key) => `${key ?? ""}`.trim())
      .filter(Boolean)
      .join("\n");
    const encoded = Buffer.from(`${keys}\n`).toString("base64");
    await execFileAsync(
      "ssh",
      nebiusManagedSshKeySyncArgs({
        privateKeyPath: controller.privateKeyPath,
        host,
        encoded,
      }),
      { timeout: 30_000 },
    );
  },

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
    ensure: async (_volume, spec, creds) =>
      await nebiusProvider.ensurePersistentDisk(spec, creds),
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
