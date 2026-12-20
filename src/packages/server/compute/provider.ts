/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Generic managed compute VM operations. Everything provider-specific is
// delegated to the adapter from ./providers (see ./providers/types.ts); this
// file must not branch on provider ids.

import {
  recordComputeVolumeCreateAttempt,
  recordComputeVolumeProviderSeen,
} from "./volume-db";
import { ProviderSightingUnrecordedError } from "./retryable-error";
import { keepVolumeSighting } from "./provider-sighting";
import type { ProviderVolumeSeenHook } from "./providers/types";
import type { HostRuntime, HostSpec, RemoteInstance } from "@cocalc/cloud";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ensureComputeVmControllerPublicKey,
  withComputeVmControllerIdentity,
} from "./vm-ssh-identity";
import { getComputeVmConfig, type ComputeVmConfig } from "./config";
import type { ComputeVmRow, ComputeVolumeRow } from "./types";
import { prepareInstanceHostKey } from "./vm-host-key";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  findEffectiveVmCapabilities,
  findManagedComputeProviderCapabilities,
  getManagedComputeProviderCapabilities,
  isComputeVmProviderEnabled,
  isManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  managedComputeVmResourceBelongsToEnvironment,
  computeResourceIsOwned,
  computeDeploymentNamespace,
} from "./resource-names";
import {
  getComputeProviderAdapter,
  listComputeProviderAdapters,
  type OrphanProviderResource,
  type ProviderInventoryAddress,
  type ProviderInventoryDisk,
  type ProviderInventoryInstance,
} from "./providers";

// Provider-specific helpers that callers and tests import from here.
export {
  gcpInstanceIdForEgress,
  getProviderComputeRegions,
  regionalComputeSubnetworks,
  requireProviderComputeSubnetwork,
} from "./providers/gcp";
export {
  getNebiusComputeCapacityAdvice,
  mergeManagedNebiusSpec,
  nebiusInstanceReplacementReason,
  nebiusManagedSshKeySyncArgs,
  nebiusSpotSpecMetadata,
  quoteNebiusComputeSpotPrice,
} from "./providers/nebius";

const execFileAsync = promisify(execFile);

export function isProviderNotFound(err: unknown): boolean {
  return /not found|was not found|code.?5|404/i.test(`${err}`);
}

/** Whether an error from a provider call means the resource is already gone
 * (or stopped, with `also`). Never for a provider whose adapter decides
 * absence itself (authoritativeAbsence): its errors propagate. */
function providerErrorMeansAbsent(
  provider: string,
  err: unknown,
  also?: RegExp,
): boolean {
  if (
    isManagedComputeProviderId(provider) &&
    getManagedComputeProviderCapabilities(provider).authoritativeAbsence
  ) {
    return false;
  }
  return isProviderNotFound(err) || (also?.test(`${err}`) ?? false);
}

export function providerComputeStatusWithPresence(
  status: "starting" | "running" | "stopped" | "error",
  instance: RemoteInstance | undefined,
): "missing" | "starting" | "running" | "stopping" | "stopped" | "error" {
  if (!instance) return "missing";
  const providerState =
    `${instance.metadata?.provider_state ?? instance.status ?? ""}`.toUpperCase();
  if (providerState === "STOPPING" || providerState === "DELETING") {
    return "stopping";
  }
  return status;
}

export function providerComputeSshHost(
  vm: Pick<ComputeVmRow, "public_ip" | "public_hostname">,
): string | undefined {
  return vm.public_ip || vm.public_hostname || undefined;
}

/** The VM's SSH port at its public address: 22 unless the provider mapped
 * it elsewhere (e.g. a RunPod pod's random public port). */
export function providerComputeSshPort(vm: {
  public_ssh_port?: number | null;
}): number {
  const port = Number(vm.public_ssh_port);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 22;
}

/** A VM on a provider whose stop deletes the boot disk starts with its
 * /home volume, or with a temporary /home only if it was created that way:
 * a volume that went missing (detached, deleted) must never turn into a
 * /home that is silently erased at every stop. */
export function assertManagedVmHomeKnown(
  vm: Pick<
    ComputeVmRow,
    "provider" | "home_volume_id" | "metadata" | "operating_system"
  >,
  volume?: Pick<ComputeVolumeRow, "id">,
): void {
  if (vm.operating_system === "windows") return;
  const capabilities = findManagedComputeProviderCapabilities(vm.provider);
  if (!capabilities || capabilities.homeVolume === "optional") return;
  if (vm.home_volume_id && !volume) {
    throw new Error(`this VM's /home volume is missing`);
  }
  if (!vm.home_volume_id && vm.metadata?.temporary_home !== true) {
    throw new Error(
      "this VM has no /home volume and was not created with a temporary /home: attach a /home volume before starting it",
    );
  }
}

/** Whether the VM's SSH host identity is lost at every stop: it lives on
 * /home where a stop deletes the instance and its boot disk (Hyperstack,
 * RunPod, and any cloud /home VM, Nebius included), so a VM there without
 * a persistent /home volume gets a new host key at every start. */
export function managedVmHostIdentityIsEphemeral(
  vm: Pick<ComputeVmRow, "provider" | "home_volume_id"> &
    Partial<Pick<ComputeVmRow, "metadata">>,
): boolean {
  if (vm.home_volume_id) return false;
  const capabilities = findEffectiveVmCapabilities(vm);
  return capabilities != null && !capabilities.stoppedVmKeepsBootDisk;
}

/** The VM's stop must delete the boot disk its provider's stops keep: a
 * cloud /home VM on a provider whose other stopped VMs keep their boot disk
 * (Nebius). Its stop deletes the instance and that disk, and its next start
 * creates a fresh disk. */
export function stopDeletesKeptBootDisk(
  vm: Pick<ComputeVmRow, "provider" | "home_volume_id" | "metadata">,
): boolean {
  return (
    getManagedComputeProviderCapabilities(vm.provider).stoppedVmKeepsBootDisk &&
    !findEffectiveVmCapabilities(vm)?.stoppedVmKeepsBootDisk
  );
}

/** ssh options for a port: none for 22. */
export function sshPortArgs(port: number | undefined | null): string[] {
  const p = Number(port);
  return Number.isInteger(p) && p > 0 && p < 65536 && p !== 22
    ? ["-p", `${p}`]
    : [];
}

export function specFor(
  vm: ComputeVmRow,
  config: ComputeVmConfig,
  subnetwork: string | undefined,
  pricingModel = vm.effective_pricing_model,
  volume?: ComputeVolumeRow,
  bootstrap?: { hostKey?: string },
): HostSpec {
  const adapter = getComputeProviderAdapter(vm.provider);
  const operatingSystem = vm.operating_system ?? "linux";
  const cpu =
    Number(vm.cpu) ||
    Number(vm.metadata?.machine?.cpu) ||
    adapter.machineCpuCount?.(vm.machine_type);
  const ramGb =
    Number(vm.ram_gb) ||
    Number(vm.metadata?.machine?.ram_gb) ||
    adapter.machineMemoryGiB?.(vm.machine_type);
  if (!cpu || !ramGb) {
    throw new Error(`missing machine dimensions for '${vm.machine_type}'`);
  }
  return {
    name: vm.metadata?.provider_instance_name ?? vm.provider_instance_id,
    region: vm.region,
    zone: vm.zone ?? undefined,
    pricing_model: pricingModel,
    cpu,
    ram_gb: ramGb,
    disk_gb: 0,
    disk_type: "balanced" as const,
    shared_disk_gb: volume?.effective_size_gb,
    shared_disk_type: volume?.disk_type,
    gpu:
      vm.gpu_type && vm.gpu_count > 0
        ? { type: vm.gpu_type, count: vm.gpu_count }
        : undefined,
    tags: adapter.specTags(config),
    metadata: {
      ...vm.provider_spec,
      machine_type: vm.machine_type,
      storage_mode: "boot-only",
      boot_disk_gb: vm.boot_disk_gb,
      boot_disk_name: vm.boot_disk_id,
      boot_disk_provider_id: vm.metadata?.runtime?.diskIds?.boot,
      persistent_boot_disk: true,
      // no disk is recorded, and none may be reused by name: one left
      // over (a failed start, a leak) holds no /home of this VM
      ...(stopDeletesKeptBootDisk(vm) && !vm.metadata?.runtime?.diskIds?.boot
        ? { fresh_boot_disk: true }
        : {}),
      ...adapter.specMetadata(vm, pricingModel),
      ssh_user: vm.ssh_user,
      ssh_public_key: vm.ssh_public_key,
      ssh_public_keys: Array.from(
        new Set([
          ...(vm.metadata?.ssh_public_keys ?? []),
          ...(vm.metadata?.project_ssh_public_keys ?? []),
        ]),
      ),
      block_project_ssh_keys: true,
      disable_service_account: true,
      subnetwork_uri: subnetwork,
      public_ip: vm.public_ip,
      labels: {
        ...(computeDeploymentNamespace()
          ? { "cocalc-bay-deployment": computeDeploymentNamespace()! }
          : {}),
        "managed-by": "cocalc-compute",
        "logical-vm": vm.id.replaceAll("-", "").slice(0, 40),
        owner: vm.owner_account_id.replaceAll("-", "").slice(0, 40),
        environment: config.environment,
        application: "dedicated-vm",
      },
      shared_disk_name: volume?.provider_disk_id,
      shared_disk_id:
        volume?.metadata?.provider?.id ?? volume?.provider_disk_id,
      startup_script:
        operatingSystem === "windows"
          ? undefined
          : managedVmBootstrapScript(vm, volume, bootstrap),
    },
  };
}

async function resolvedSpecFor(
  vm: ComputeVmRow,
  config: ComputeVmConfig,
  subnetwork: string | undefined,
  pricingModel = vm.effective_pricing_model,
  volume?: ComputeVolumeRow,
  bootstrap?: { hostKey?: string },
): Promise<HostSpec> {
  assertManagedVmHomeKnown(vm, volume);
  const managed = specFor(
    vm,
    config,
    subnetwork,
    pricingModel,
    volume,
    bootstrap,
  );
  return await getComputeProviderAdapter(vm.provider).resolveSpec(
    vm,
    managed,
    pricingModel,
    volume,
    bootstrap,
  );
}

/** Shell that mounts the /home volume at device on /home/user: it is
 * formatted only if blkid finds no filesystem (never re-formatted), mounted
 * by filesystem UUID through fstab, and seeded from /etc/skel when new.
 * Needs $user_uid and $user_gid. */
export function managedVmHomeVolumeSetup(volumeDevice: string): string {
  assertManagedVmDevicePath(volumeDevice);
  return `device=${volumeDevice}
for _ in $(seq 1 60); do
  test -b "$device" && break
  sleep 1
done
test -b "$device"
new_filesystem=no
if ! blkid "$device" >/dev/null 2>&1; then
  mkfs.ext4 -F -m 0 "$device"
  new_filesystem=yes
fi
mkdir -p /mnt/cocalc-managed-home
mountpoint -q /mnt/cocalc-managed-home || mount "$device" /mnt/cocalc-managed-home
if test "$new_filesystem" = yes; then
  cp -a /etc/skel/. /mnt/cocalc-managed-home/
  chown -R "$user_uid:$user_gid" /mnt/cocalc-managed-home
fi
umount /mnt/cocalc-managed-home
uuid=$(blkid -s UUID -o value "$device")
sed -i '\\|[[:space:]]/home/user[[:space:]]|d' /etc/fstab
echo "UUID=$uuid /home/user ext4 defaults,nofail 0 2" >> /etc/fstab
mountpoint -q /home/user || mount /home/user
rmdir /home/user/lost+found 2>/dev/null || true

cat >/usr/local/sbin/cocalc-grow-home-filesystem <<'EOF'
#!/bin/bash
set -euo pipefail
device=${volumeDevice}
test -b "$device" || exit 0
mountpoint -q /home/user || exit 0
mounted_device=$(findmnt -n -o SOURCE /home/user)
test "$(readlink -f "$mounted_device")" = "$(readlink -f "$device")" || exit 0
block_bytes=$(blockdev --getsize64 "$device")
block_size=$(dumpe2fs -h "$device" 2>/dev/null | awk -F: '/Block size:/{gsub(/ /, "", $2); print $2}')
block_count=$(dumpe2fs -h "$device" 2>/dev/null | awk -F: '/Block count:/{gsub(/ /, "", $2); print $2}')
test -n "$block_size" -a -n "$block_count" || exit 1
filesystem_bytes=$((block_size * block_count))
if test "$filesystem_bytes" -lt "$block_bytes"; then
  resize2fs "$device"
fi
EOF
chmod 0755 /usr/local/sbin/cocalc-grow-home-filesystem

cat >/etc/systemd/system/cocalc-grow-home-filesystem.service <<'EOF'
[Unit]
Description=Grow the CoCalc managed home filesystem
After=local-fs.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/cocalc-grow-home-filesystem
EOF

cat >/etc/systemd/system/cocalc-grow-home-filesystem.timer <<'EOF'
[Unit]
Description=Detect online growth of the CoCalc managed home disk

[Timer]
OnBootSec=15s
OnUnitActiveSec=30s
AccuracySec=5s
Unit=cocalc-grow-home-filesystem.service

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now cocalc-grow-home-filesystem.timer
systemctl start cocalc-grow-home-filesystem.service
`;
}

// A device path goes into a root shell script: only /dev/disk/by-id paths
// with plain characters are accepted.
const DEVICE_PATH_RE = /^\/dev\/disk\/by-id\/[A-Za-z0-9._:-]+$/;

export function assertManagedVmDevicePath(device: unknown): string {
  if (typeof device !== "string" || !DEVICE_PATH_RE.test(device)) {
    throw new Error(
      `invalid managed VM volume device path ${JSON.stringify(device)}`,
    );
  }
  return device;
}

/** The /home mount as a standalone root script, for providers that attach
 * the volume after the instance runs ("after-create"): the bootstrap could
 * not know the device. The mounted home then gets the authoritative SSH
 * keys (managedVmHomeSshKeysRestore), so the controller and the user can
 * still log in. */
export function managedVmHomeMountScript(device: string): string {
  return `#!/bin/bash
set -euo pipefail
user_uid=$(id -u user)
user_gid=$(id -g user)
if mountpoint -q /home/user; then
  mounted=$(readlink -f "$(findmnt -n -o SOURCE /home/user)")
  test "$mounted" = "$(readlink -f ${device})" && exit 0
  echo "/home/user is already mounted from $mounted" >&2
  exit 1
fi
keys=$(mktemp)
cat /home/user/.ssh/authorized_keys >"$keys" 2>/dev/null || true
${managedVmHomeVolumeSetup(device)}
${managedVmHomeSshKeysRestore()}
rm -f "$keys"
${managedVmHomeSshHostKeysPersist()}
`;
}

/** The server behind an "after-create" /home is new on every start, system
 * disk included, so its SSH host keys would change each time and clients
 * that trusted it once would refuse it. The first start saves its keys on
 * /home (root-only); later starts put them back. Invalid saved keys are
 * skipped, so a damaged copy costs only the identity, never SSH access.
 * The identity belongs to the volume: a /home later attached to another VM
 * brings it along (harmless; the VM's user has root on it anyway). */
export function managedVmHomeSshHostKeysPersist(): string {
  return `saved=/home/user/.cocalc-managed-vm/ssh-host-keys
live=/var/lib/cocalc-managed-vm/ssh-host-keys
restored=no
if compgen -G "$saved/ssh_host_*_key" >/dev/null; then
  for key in "$saved"/ssh_host_*_key; do
    if ssh-keygen -y -f "$key" >/dev/null 2>&1; then
      install -m 0600 "$key" "$live/$(basename "$key")"
      restored=yes
    fi
  done
fi
if test "$restored" = yes; then
  if /usr/sbin/sshd -t 2>/dev/null; then
    systemctl reload ssh.service 2>/dev/null || systemctl reload sshd.service 2>/dev/null || true
  fi
else
  install -d -m 0700 /home/user/.cocalc-managed-vm "$saved"
  for key in "$live"/ssh_host_*_key; do
    if test -s "$key"; then
      install -m 0600 "$key" "$saved/$(basename "$key")"
    fi
  done
fi`;
}

/** After /home is mounted, its authorized_keys is REPLACED by the
 * authoritative list, never merged: /home survives every stop, so a merge
 * would keep a revoked key forever. The authoritative list is what the
 * managed key sync maintains (cocalc-restore-managed-ssh-keys installs
 * /var/lib/cocalc-managed-vm/authorized_keys), else the root disk's file the
 * bootstrap wrote ($keys, copied before the mount). It includes the
 * worker's own key, so the controller keeps access. Needs $keys, $user_uid
 * and $user_gid. */
export function managedVmHomeSshKeysRestore(): string {
  return `if test -x /usr/local/sbin/cocalc-restore-managed-ssh-keys; then
  /usr/local/sbin/cocalc-restore-managed-ssh-keys
elif test -s "$keys"; then
  install -d -m 0700 -o "$user_uid" -g "$user_gid" /home/user/.ssh
  install -m 0600 -o "$user_uid" -g "$user_gid" "$keys" /home/user/.ssh/authorized_keys
else
  echo "no authoritative SSH keys to install in /home/user" >&2
  exit 1
fi`;
}

/** The VM's authorized SSH keys (the controller's own key, the owner's,
 * and the projects' with access), base64 encoded, one per line. */
export function managedVmAuthorizedKeysBase64(vm: ComputeVmRow): string {
  const keys = Array.from(
    new Set(
      [
        vm.ssh_public_key,
        ...(Array.isArray(vm.metadata?.ssh_public_keys)
          ? vm.metadata.ssh_public_keys
          : []),
        ...(Array.isArray(vm.metadata?.project_ssh_public_keys)
          ? vm.metadata.project_ssh_public_keys
          : []),
      ]
        .map((key) => `${key ?? ""}`.trim())
        .filter(Boolean),
    ),
  ).join("\n");
  return Buffer.from(`${keys}\n`, "utf8").toString("base64");
}

/** A VM whose /home is restored from cloud storage: sshd reads keys ONLY
 * from a root-owned file outside /home, written here from the hub's list
 * at every boot (each start is a new server) and by the worker's key sync,
 * so a restored ~/.ssh/authorized_keys (which could hold a key revoked
 * since) is never consulted. Its host keys already live outside /home. */
export function managedVmCloudHomeSshKeysScript(encodedKeys: string): string {
  if (!/^[A-Za-z0-9+/=]*$/.test(encodedKeys)) {
    throw new Error("the managed SSH key list must be base64");
  }
  return `install -d -m 0755 -o root -g root /etc/ssh/authorized_keys.d
printf '%s' '${encodedKeys}' | base64 -d >/etc/ssh/authorized_keys.d/user.new
install -m 0644 -o root -g root /etc/ssh/authorized_keys.d/user.new /etc/ssh/authorized_keys.d/user
rm -f /etc/ssh/authorized_keys.d/user.new
install -d -m 0755 /etc/ssh/sshd_config.d
printf 'AuthorizedKeysFile /etc/ssh/authorized_keys.d/%%u\\n' >/etc/ssh/sshd_config.d/01-cocalc-authorized-keys.conf
/usr/sbin/sshd -t
systemctl reload ssh.service 2>/dev/null || systemctl reload sshd.service 2>/dev/null || true
`;
}

/** A cloud /home VM's group `user` is gid 1001 wherever it can be, as on
 * the container providers, so a /home saved on another provider keeps its
 * group when restored. The user may already exist with another gid (on
 * Nebius cloud-init creates it before this bootstrap runs): it is changed
 * only while /home is still the fresh disk's (the restore comes later), and
 * only if gid 1001 is free; otherwise the gid stays as it is. Needs to run
 * before $user_gid is read. */
export function managedVmCloudHomeUserGroupScript(): string {
  return `old_gid=$(getent group user | cut -d: -f3)
if test "$old_gid" != 1001 && ! getent group 1001 >/dev/null; then
  groupmod --gid 1001 user
  find /home/user -xdev -gid "$old_gid" -exec chgrp -h 1001 {} +
fi`;
}

/** On a systemd VM, logind's RemoveIPC=yes (the default) deletes the
 * user's files in /dev/shm a few seconds after their last session ends,
 * including sb-cloud's credentials and password (SB_CLOUD_RUN_DIR). The
 * worker writes them in the same shell as every sb-cloud run, so this is a
 * second line: lingering keeps the user from being "logged out" (no IPC
 * cleanup, effective at once), and RemoveIPC=no applies whenever logind
 * restarts. logind itself is not restarted here. Nothing on a VM without
 * logind (container providers). */
export function managedVmCloudHomeKeepIpcScript(): string {
  return `if command -v loginctl >/dev/null 2>&1 && test -d /run/systemd/system; then
  install -d -m 0755 /etc/systemd/logind.conf.d
  printf '[Login]\\nRemoveIPC=no\\n' >/etc/systemd/logind.conf.d/50-cocalc-keep-ipc.conf
  loginctl enable-linger user || echo "bootstrap: could not enable linger for user" >&2
fi`;
}

/** Bootstrap lines that install this instance's hub-generated SSH host key
 * (vm-host-key.ts) as its ed25519 host key, root only (0600) in /etc/ssh,
 * never under /home. The copy kept for the host identity script below is
 * replaced too, and the other key types are removed, so sshd offers only
 * the key the hub pinned. */
export function managedVmInstanceHostKeyScript(privateKey: string): string {
  if (
    !/^-----BEGIN OPENSSH PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END OPENSSH PRIVATE KEY-----\n?$/.test(
      privateKey,
    )
  ) {
    throw new Error("unexpected SSH host private key");
  }
  const encoded = Buffer.from(privateKey, "utf8").toString("base64");
  return `# this instance's SSH host key, generated and pinned by the hub
install -d -m 0755 -o root -g root /etc/ssh
rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub
(umask 077; printf %s '${encoded}' | base64 -d >/etc/ssh/ssh_host_ed25519_key)
chown root:root /etc/ssh/ssh_host_ed25519_key
chmod 0600 /etc/ssh/ssh_host_ed25519_key
ssh-keygen -y -f /etc/ssh/ssh_host_ed25519_key >/etc/ssh/ssh_host_ed25519_key.pub
chmod 0644 /etc/ssh/ssh_host_ed25519_key.pub
if test -d /var/lib/cocalc-managed-vm/ssh-host-keys; then
  rm -f /var/lib/cocalc-managed-vm/ssh-host-keys/ssh_host_*
fi
`;
}

export function managedVmBootstrapScript(
  vm: ComputeVmRow,
  volume?: ComputeVolumeRow,
  bootstrap?: { hostKey?: string },
) {
  const cloudHome =
    !volume && !vm.home_volume_id && vm.metadata?.cloud_home === true;
  const encodedKeys = managedVmAuthorizedKeysBase64(vm);
  const adapter = getComputeProviderAdapter(vm.provider);
  const sshKeyInstall = adapter.bootstrapSshKeysScript(encodedKeys);
  // "after-create" providers learn the device only when they attach it
  const volumeDevice =
    volume && adapter.capabilities.homeVolumeAttach === "in-spec"
      ? adapter.homeVolumeDevicePath(volume)
      : undefined;
  const preserveSshHostIdentity = adapter.bootstrapSshHostIdentityScript();
  // (before the identity script, which then keeps only this key)
  const instanceHostKey =
    cloudHome && bootstrap?.hostKey
      ? managedVmInstanceHostKeyScript(bootstrap.hostKey)
      : "";
  const volumeSetup =
    volume && adapter.capabilities.homeVolumeAttach === "in-spec"
      ? managedVmHomeVolumeSetup(volumeDevice!)
      : "";
  return `#!/bin/bash
set -euo pipefail
if ! getent group user >/dev/null; then
  # the same gid as the container providers, so a /home restored from cloud
  # storage keeps its group on any provider
  groupadd --gid 1001 user 2>/dev/null || groupadd user
fi
if ! id user >/dev/null 2>&1; then
  useradd --uid 1001 --gid user --create-home --shell /bin/bash user
fi
test "$(id -u user)" = 1001
test "$(id -gn user)" = user
test "$(getent passwd user | cut -d: -f6)" = /home/user
test "$(getent passwd user | cut -d: -f7)" = /bin/bash
${cloudHome ? managedVmCloudHomeUserGroupScript() : ""}
user_uid=$(id -u user)
user_gid=$(id -g user)
usermod -aG sudo user
cat >/etc/sudoers.d/cocalc-user <<'EOF'
user ALL=(ALL) NOPASSWD:ALL
EOF
chmod 0440 /etc/sudoers.d/cocalc-user
if id ubuntu >/dev/null 2>&1; then
  userdel --remove ubuntu
fi
! id ubuntu >/dev/null 2>&1

${volumeSetup}
install -d -m 0700 -o user -g user /home/user/.ssh
${sshKeyInstall}
${instanceHostKey}${preserveSshHostIdentity}
${cloudHome ? managedVmCloudHomeSshKeysScript(encodedKeys) : ""}
${cloudHome ? managedVmCloudHomeKeepIpcScript() : ""}
install -d -m 0755 /var/lib/cocalc-managed-vm /run/cocalc-managed-vm
printf '%s\n' '${vm.bootstrap_revision}' >/var/lib/cocalc-managed-vm/bootstrap-ready
cp /var/lib/cocalc-managed-vm/bootstrap-ready /run/cocalc-managed-vm/bootstrap-ready
`;
}

export function managedWindowsSshKeysScript(
  values: Array<string | null | undefined>,
): string {
  const keys = Array.from(
    new Set(values.map((key) => `${key ?? ""}`.trim()).filter(Boolean)),
  ).join("\n");
  const encodedKeys = Buffer.from(`${keys}\n`, "utf8").toString("base64");
  return `$userHome = "C:\\Users\\user"
$sshDir = Join-Path $userHome ".ssh"
New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
$keys = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${encodedKeys}"))
[IO.File]::WriteAllText((Join-Path $sshDir "authorized_keys"), $keys, [Text.UTF8Encoding]::new($false))
$principal = "$env:COMPUTERNAME\\user"
& icacls.exe $sshDir /inheritance:r /grant:r ($principal + ":(OI)(CI)F") "SYSTEM:(OI)(CI)F" | Out-Null
& icacls.exe (Join-Path $sshDir "authorized_keys") /inheritance:r /grant:r ($principal + ":F") "SYSTEM:F" | Out-Null`;
}

export function managedWindowsVmBootstrapScript(vm: ComputeVmRow): string {
  const sshKeySetup = managedWindowsSshKeysScript([
    vm.ssh_public_key,
    ...(Array.isArray(vm.metadata?.ssh_public_keys)
      ? vm.metadata.ssh_public_keys
      : []),
    ...(Array.isArray(vm.metadata?.project_ssh_public_keys)
      ? vm.metadata.project_ssh_public_keys
      : []),
  ]);
  return `$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
  $googet = "C:\\Program Files\\Google\\Compute Engine\\package_manager\\googet.exe"
  if (Test-Path $googet) {
    & $googet -noconfirm=true install google-compute-engine-ssh
  }
}
if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null
}

$account = Get-LocalUser -Name "user" -ErrorAction SilentlyContinue
if (-not $account) {
  $bootstrapPassword = ConvertTo-SecureString (([guid]::NewGuid().ToString("N")) + "aA1!") -AsPlainText -Force
  $account = New-LocalUser -Name "user" -Password $bootstrapPassword -AccountNeverExpires -PasswordNeverExpires
}
$administrators = Get-LocalGroup -SID "S-1-5-32-544"
$isAdministrator = Get-LocalGroupMember -Group $administrators | Where-Object { $_.SID.Value -eq $account.SID.Value }
if (-not $isAdministrator) {
  Add-LocalGroupMember -Group $administrators -Member $account
}

${sshKeySetup}

$sshdConfig = @'
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthorizedKeysFile .ssh/authorized_keys
AllowUsers user
Subsystem sftp sftp-server.exe
'@
[IO.File]::WriteAllText("C:\\ProgramData\\ssh\\sshd_config", $sshdConfig, [Text.UTF8Encoding]::new($false))
New-Item -Path "HKLM:\\SOFTWARE\\OpenSSH" -Force | Out-Null
New-ItemProperty -Path "HKLM:\\SOFTWARE\\OpenSSH" -Name DefaultShell -Value "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -PropertyType String -Force | Out-Null
Set-Service -Name sshd -StartupType Automatic
Restart-Service sshd
if (-not (Get-NetFirewallRule -Name "CoCalc-Managed-SSH" -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name "CoCalc-Managed-SSH" -DisplayName "CoCalc managed SSH" -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow | Out-Null
}
if (-not (Get-NetFirewallRule -Name "CoCalc-Managed-HTTPS" -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name "CoCalc-Managed-HTTPS" -DisplayName "CoCalc managed HTTPS" -Direction Inbound -Protocol TCP -LocalPort 443 -Action Allow | Out-Null
}

Set-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server" -Name fDenyTSConnections -Value 0
Enable-NetFirewallRule -DisplayGroup "Remote Desktop" -ErrorAction SilentlyContinue
Set-Service -Name TermService -StartupType Automatic
Start-Service -Name TermService -ErrorAction SilentlyContinue

$readyDir = "C:\\ProgramData\\CoCalc"
New-Item -ItemType Directory -Force -Path $readyDir | Out-Null
[IO.File]::WriteAllText((Join-Path $readyDir "bootstrap-ready.txt"), "${vm.bootstrap_revision}", [Text.UTF8Encoding]::new($false))
`;
}

export function providerInstanceIdIsProvisional(
  vm: Pick<ComputeVmRow, "provider" | "provider_instance_id" | "metadata">,
): boolean {
  const providerInstanceName = vm.metadata?.provider_instance_name;
  return (
    getComputeProviderAdapter(vm.provider).capabilities
      .provisionalInstanceIds &&
    typeof providerInstanceName === "string" &&
    providerInstanceName.length > 0 &&
    vm.provider_instance_id === providerInstanceName
  );
}

/** No instance was ever created under the VM's current id: on a provider
 * whose stop deletes the instance and whose instance ids are assigned by
 * the provider (never the name CoCalc gives it), the id is still that name.
 * This is a new VM, or a stopped cloud /home VM that moved to this
 * provider. There is then nothing to inspect, stop or delete by id (a
 * Hyperstack id must be a number); a create adopts an instance it made but
 * did not record, by name. */
export function providerInstanceNeverCreated(
  vm: Pick<ComputeVmRow, "provider" | "provider_instance_id" | "metadata">,
): boolean {
  const { stopKeepsInstance, provisionalInstanceIds } =
    getComputeProviderAdapter(vm.provider).capabilities;
  const providerInstanceName = vm.metadata?.provider_instance_name;
  return (
    !stopKeepsInstance &&
    !provisionalInstanceIds &&
    typeof providerInstanceName === "string" &&
    providerInstanceName.length > 0 &&
    vm.provider_instance_id === providerInstanceName
  );
}

export function runtimeFor(vm: ComputeVmRow): HostRuntime {
  return {
    provider: vm.provider,
    instance_id: vm.provider_instance_id,
    public_ip: vm.public_ip ?? undefined,
    private_ip: vm.metadata?.runtime?.private_ip,
    internal_hostname: vm.metadata?.runtime?.internal_hostname,
    ssh_user: vm.ssh_user,
    zone: vm.zone ?? vm.region,
    metadata: {
      ...(vm.metadata?.runtime ?? {}),
      boot_disk_name: vm.boot_disk_id,
      persistent_boot_disk: true,
      machine_type: vm.machine_type,
      ssh_public_key: vm.ssh_public_key,
      ssh_public_keys: vm.metadata?.ssh_public_keys,
      replace_managed_ssh_keys: vm.metadata?.replace_managed_ssh_keys,
      ssh_user: vm.ssh_user,
      public_address_id: vm.public_address_id,
      provisional_instance_id: providerInstanceIdIsProvisional(vm),
      ...getComputeProviderAdapter(vm.provider).runtimeMetadata(vm),
    },
  };
}

async function context(
  providerId: ComputeVmRow["provider"] | ComputeVolumeRow["provider"],
  region?: string,
) {
  return await getComputeProviderAdapter(providerId).getContext(region);
}

/** For a Nebius Spot VM that the provider stopped: its cap when the stop was
 * because the price rose above it, else undefined. */
export async function nebiusComputeSpotPriceStopCap(
  vm: ComputeVmRow,
): Promise<string | undefined> {
  const adapter = getComputeProviderAdapter(vm.provider);
  if (!adapter.spotPriceStopCap || vm.effective_pricing_model !== "spot") {
    return undefined;
  }
  return await adapter.spotPriceStopCap(vm);
}

/** nebiusInstanceReplacementReason for an observed instance, reading its
 * Spot policy's cap from Nebius. */
export async function nebiusComputeInstanceReplacementReason(
  vm: ComputeVmRow,
  instance: { metadata?: Record<string, any> } | undefined,
): Promise<string | undefined> {
  const adapter = getComputeProviderAdapter(vm.provider);
  if (!adapter.instanceReplacementReason || !instance) return undefined;
  return await adapter.instanceReplacementReason(vm, instance);
}

export async function getProviderComputePublicEgressBytes(opts: {
  vm: ComputeVmRow;
  start: Date;
  end: Date;
}): Promise<number> {
  return await getComputeProviderAdapter(opts.vm.provider).publicEgressBytes(
    opts,
  );
}

export async function listProviderComputeInventory(opts: {
  vms: ComputeVmRow[];
  volumes: ComputeVolumeRow[];
  onDiskSeen?: import("./providers/types").ProviderInventoryRequest["onDiskSeen"];
}) {
  const instances: ProviderInventoryInstance[] = [];
  const disks: ProviderInventoryDisk[] = [];
  const addresses: ProviderInventoryAddress[] = [];
  const providers = new Set([
    ...opts.vms.map(({ provider }) => provider),
    ...opts.volumes.map(({ provider }) => provider),
  ]);
  const config = await getComputeVmConfig();
  const expectedInstanceNames = new Set(
    opts.vms.map(
      (vm) =>
        `${vm.metadata?.provider_instance_name ?? vm.provider_instance_id}`,
    ),
  );
  const expectedDiskNames = new Set([
    ...opts.vms.map(({ boot_disk_id }) => boot_disk_id),
    ...opts.volumes.map(({ provider_disk_id }) => provider_disk_id),
  ]);
  const expectedAddressIds = new Set(
    opts.vms
      .map(({ public_address_id }) => public_address_id)
      .filter((id): id is string => !!id),
  );
  const includeVmName = (name?: string) =>
    expectedInstanceNames.has(`${name ?? ""}`) ||
    computeResourceIsOwned(name, config.environment);
  const includeDiskName = (name?: string) =>
    expectedDiskNames.has(`${name ?? ""}`) ||
    computeResourceIsOwned(name, config.environment) ||
    computeResourceIsOwned(name, config.environment, "vol");
  const includeAddress = ({ name, id }: { name?: string; id: string }) =>
    computeResourceIsOwned(name, config.environment) ||
    expectedAddressIds.has(id);
  let disks_observed = false;
  let addresses_observed = false;
  for (const adapter of listComputeProviderAdapters()) {
    const observed = await adapter.listInventory({
      vms: opts.vms,
      volumes: opts.volumes,
      providers,
      config,
      includeVmName,
      includeDiskName,
      includeAddress,
      onDiskSeen: opts.onDiskSeen,
    });
    if (!observed) continue;
    instances.push(...observed.instances);
    disks.push(...observed.disks);
    addresses.push(...observed.addresses);
    if (observed.observed) {
      disks_observed = true;
      addresses_observed = true;
    }
  }
  return {
    instances,
    disks,
    addresses,
    disks_observed,
    addresses_observed,
  };
}

async function assertOrphanOwnership(
  resource: OrphanProviderResource,
): Promise<void> {
  const config = await getComputeVmConfig();
  if (!computeResourceIsOwned(resource.resource_name, config.environment)) {
    throw new Error(
      "refusing orphan mutation outside this compute deployment and bay",
    );
  }
}

function orphanRuntime(resource: OrphanProviderResource): HostRuntime {
  return {
    provider: resource.provider,
    instance_id: resource.resource_id,
    ssh_user: "user",
    zone: resource.zone,
    metadata: {
      instance_name: resource.resource_name,
    },
  } as HostRuntime;
}

export async function stopOrphanProviderComputeInstance(
  resource: OrphanProviderResource,
): Promise<void> {
  await assertOrphanOwnership(resource);
  const { creds } = await context(resource.provider, resource.region);
  const provider = getComputeProviderAdapter(resource.provider).cloud;
  try {
    await provider.stopHost(orphanRuntime(resource), creds);
  } catch (err) {
    if (
      !providerErrorMeansAbsent(
        resource.provider,
        err,
        /already.*stopped|terminated/i,
      )
    ) {
      throw err;
    }
  }
}

export async function deleteOrphanProviderComputeInstance(
  resource: OrphanProviderResource,
): Promise<void> {
  await assertOrphanOwnership(resource);
  const { creds } = await context(resource.provider, resource.region);
  const provider = getComputeProviderAdapter(resource.provider).cloud;
  try {
    await provider.deleteHost(orphanRuntime(resource), creds, {
      preserveDataDisk: true,
    });
  } catch (err) {
    if (!providerErrorMeansAbsent(resource.provider, err)) throw err;
  }
}

export async function deleteOrphanProviderComputeAddress(
  resource: OrphanProviderResource,
): Promise<void> {
  await assertOrphanOwnership(resource);
  await getComputeProviderAdapter(resource.provider).deleteOrphanAddress(
    resource,
  );
}

export async function deleteOrphanProviderComputeBootDisk(
  resource: OrphanProviderResource,
): Promise<void> {
  await assertOrphanOwnership(resource);
  const name = `${resource.resource_name ?? ""}`;
  const config = await getComputeVmConfig();
  if (!managedComputeVmResourceBelongsToEnvironment(name, config.environment)) {
    throw new Error("refusing to automatically delete a non-boot VM disk");
  }
  await getComputeProviderAdapter(resource.provider).deleteOrphanBootDisk(
    resource,
    config,
    name,
  );
}

export async function ensureProviderComputePublicAddress(
  vm: ComputeVmRow,
): Promise<{ id: string; ip: string }> {
  await assertProviderSwitchedOn(vm.provider);
  return await getComputeProviderAdapter(vm.provider).ensurePublicAddress(vm);
}

export async function ensureProviderComputePublicAddressAttached(
  vm: ComputeVmRow,
): Promise<void> {
  await getComputeProviderAdapter(vm.provider).ensurePublicAddressAttached(vm);
}

export async function releaseProviderComputePublicAddress(
  vm: ComputeVmRow,
): Promise<void> {
  await getComputeProviderAdapter(vm.provider).releasePublicAddress(vm);
}

/** Thrown before any provider call that would create, start, reprice,
 * replace, resize or set the machine type of a provider's resource while
 * that provider's switch is off. Stops, deletes and cleanup are never gated:
 * they only reduce what runs and is billed. */
export class ProviderTurnedOffError extends Error {
  constructor(readonly provider: string) {
    super(
      `${
        isManagedComputeProviderId(provider)
          ? getManagedComputeProviderCapabilities(provider).label
          : provider
      } is turned off on this site, so nothing was created on it.`,
    );
    this.name = "ProviderTurnedOffError";
  }
}

export function isProviderTurnedOffError(
  err: unknown,
): err is ProviderTurnedOffError {
  return err instanceof ProviderTurnedOffError;
}

/** The backstop under every gated provider mutation (see
 * ProviderTurnedOffError). */
export async function assertProviderSwitchedOn(provider: string) {
  if (!isManagedComputeProviderId(provider)) return;
  if (!isComputeVmProviderEnabled(provider, await getServerSettings())) {
    throw new ProviderTurnedOffError(provider);
  }
}

export async function createProviderComputeVm(
  vm: ComputeVmRow,
  volume?: ComputeVolumeRow,
) {
  await assertProviderSwitchedOn(vm.provider);
  const { config, creds } = await context(vm.provider, vm.region);
  const adapter = getComputeProviderAdapter(vm.provider);
  const controllerPublicKey = await ensureComputeVmControllerPublicKey(vm);
  const providerVm: ComputeVmRow = {
    ...vm,
    metadata: {
      ...vm.metadata,
      ssh_public_keys: Array.from(
        new Set([...(vm.metadata?.ssh_public_keys ?? []), controllerPublicKey]),
      ),
    },
  };
  const subnetwork = await adapter.resolveSubnetwork(vm);
  await adapter.assertNetworkSecurity(config);
  // pinned before the server exists, so the first connection is strict
  const hostKey = await prepareInstanceHostKey(vm, volume);
  return await adapter.cloud.createHost(
    await resolvedSpecFor(providerVm, config, subnetwork, undefined, volume, {
      hostKey,
    }),
    creds,
  );
}

export async function startProviderComputeVm(vm: ComputeVmRow) {
  await assertProviderSwitchedOn(vm.provider);
  const { creds } = await context(vm.provider, vm.region);
  await getComputeProviderAdapter(vm.provider).cloud.startHost(
    runtimeFor(vm),
    creds,
  );
}

export async function setProviderComputeMachineType(vm: ComputeVmRow) {
  await assertProviderSwitchedOn(vm.provider);
  const adapter = getComputeProviderAdapter(vm.provider);
  if (
    adapter.capabilities.machineTypeChange !== "in-place" ||
    !adapter.setMachineType
  )
    return;
  const { creds } = await context(vm.provider, vm.region);
  await adapter.setMachineType(runtimeFor(vm), vm.machine_type, creds);
}

export async function ensureProviderComputeSshAccess(vm: ComputeVmRow) {
  const { creds } = await context(vm.provider, vm.region);
  const adapter = getComputeProviderAdapter(vm.provider);
  if (
    (vm.operating_system ?? "linux") === "windows" &&
    !adapter.capabilities.windowsSupported
  ) {
    throw new Error("managed Windows compute currently requires GCP");
  }
  await withComputeVmControllerIdentity(vm, (controller) =>
    adapter.ensureSshAccess(vm, creds, controller),
  );
}

export async function runProviderComputeWindowsPowerShell(
  vm: ComputeVmRow,
  script: string,
  identity?: { privateKeyPath: string },
): Promise<void> {
  const host = providerComputeSshHost(vm);
  if (!host) throw new Error("managed compute VM has no SSH address");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const run = async (selectedIdentity: { privateKeyPath: string }) => {
    await execFileAsync(
      "ssh",
      windowsPowerShellSshArgs({
        privateKeyPath: selectedIdentity.privateKeyPath,
        destination: `${vm.ssh_user || "user"}@${host}`,
        encoded,
      }),
      { timeout: 60_000, maxBuffer: 1024 * 1024 },
    );
  };
  if (identity) await run(identity);
  else await withComputeVmControllerIdentity(vm, run);
}

export function windowsPowerShellSshArgs(opts: {
  privateKeyPath: string;
  destination: string;
  encoded: string;
}): string[] {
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
    "-o",
    "ConnectTimeout=10",
    // "--" ends the options: the destination can never be read as one.
    "--",
    opts.destination,
    "powershell.exe",
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    opts.encoded,
  ];
}

export async function prepareProviderComputeWindowsRdp(
  vm: ComputeVmRow,
  password: string,
): Promise<void> {
  if ((vm.operating_system ?? "linux") !== "windows") {
    throw new Error("RDP preparation requires a Windows VM");
  }
  if (vm.state !== "ready") {
    throw new Error(`compute VM '${vm.name}' is not ready`);
  }
  const passwordBase64 = Buffer.from(password, "utf8").toString("base64");
  const script = `$ErrorActionPreference = "Stop"
$passwordText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${passwordBase64}"))
$securePassword = ConvertTo-SecureString $passwordText -AsPlainText -Force
Set-LocalUser -Name "user" -Password $securePassword -PasswordNeverExpires $true
Set-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server" -Name fDenyTSConnections -Value 0
Set-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp" -Name UserAuthentication -Value 1
Enable-NetFirewallRule -DisplayGroup "Remote Desktop"
Write-Output "rdp-ready"`;
  await runProviderComputeWindowsPowerShell(vm, script);
}

export async function stopProviderComputeVm(vm: ComputeVmRow) {
  if (providerInstanceNeverCreated(vm)) return;
  const { creds } = await context(vm.provider, vm.region);
  try {
    await getComputeProviderAdapter(vm.provider).cloud.stopHost(
      runtimeFor(vm),
      creds,
    );
  } catch (err) {
    if (
      !providerErrorMeansAbsent(
        vm.provider,
        err,
        /already.*stopped|terminated|not.*running/i,
      )
    ) {
      throw err;
    }
  }
}

// Statuses of an instance that is gone for good, as provider lists show it.
const GONE_INSTANCE_STATUS = /^(TERMINATED|DELETED)$/i;

/** The VM's servers still at its provider: by its recorded id, and by its
 * instance name where the provider lists instances, so a server whose id
 * was never recorded (a create that failed after making it) is found too.
 * For a provider whose stops delete the server, any of these after a stop
 * is a server left behind (still billed). */
export async function providerComputeInstancesLeft(
  vm: ComputeVmRow,
): Promise<RemoteInstance[]> {
  const adapter = getComputeProviderAdapter(vm.provider);
  const { creds } = await context(vm.provider, vm.region);
  const found = new Map<string, RemoteInstance>();
  if (
    !providerInstanceIdIsProvisional(vm) &&
    !providerInstanceNeverCreated(vm)
  ) {
    try {
      const instance = await adapter.cloud.getInstance(runtimeFor(vm), creds);
      if (instance?.instance_id) found.set(instance.instance_id, instance);
    } catch (err) {
      if (!providerErrorMeansAbsent(vm.provider, err, /not found/i)) throw err;
    }
  }
  const name = `${vm.metadata?.provider_instance_name ?? vm.provider_instance_id ?? ""}`;
  if (name && adapter.cloud.listInstances) {
    for (const instance of await adapter.cloud.listInstances(creds, {
      namePrefix: name,
    })) {
      if (instance.name === name && instance.instance_id) {
        found.set(instance.instance_id, instance);
      }
    }
  }
  return [...found.values()].filter(
    (instance) => !GONE_INSTANCE_STATUS.test(`${instance.status ?? ""}`),
  );
}

/** Delete one server of the VM by its id (one providerComputeInstancesLeft
 * found), keeping its disks and address, the way the provider's stops
 * delete it. */
export async function deleteProviderComputeInstanceLeft(
  vm: ComputeVmRow,
  instance: Pick<RemoteInstance, "instance_id">,
): Promise<void> {
  const adapter = getComputeProviderAdapter(vm.provider);
  if (!adapter.deleteInstanceOnly) {
    throw new Error(
      `${adapter.capabilities.label} can't delete a server it left behind`,
    );
  }
  const { creds } = await context(vm.provider, vm.region);
  const runtime = runtimeFor(vm);
  await adapter.deleteInstanceOnly(
    {
      ...runtime,
      instance_id: instance.instance_id,
      metadata: { ...(runtime.metadata ?? {}), provisional_instance_id: false },
    },
    creds,
  );
}

/** Delete the boot disk of a VM whose stop must not keep it
 * (stopDeletesKeptBootDisk), after its instance is deleted: by its recorded
 * id and by its name. Throws unless the disk is gone. */
export async function deleteProviderComputeBootDisk(vm: ComputeVmRow) {
  const adapter = getComputeProviderAdapter(vm.provider);
  if (!adapter.deleteBootDisk) {
    throw new Error(
      `${adapter.capabilities.label} can't delete a stopped VM's boot disk`,
    );
  }
  const { creds } = await context(vm.provider, vm.region);
  await adapter.deleteBootDisk(vm, creds);
}

/** Providers whose intentional stop does not keep the instance delete it
 * here, keeping its disks and address. */
export async function detachNebiusComputeVmForIntentionalStop(
  vm: ComputeVmRow,
) {
  const adapter = getComputeProviderAdapter(vm.provider);
  if (adapter.capabilities.stopKeepsInstance || !adapter.deleteInstanceOnly)
    return;
  // (an id that is still the instance's name, e.g. after a create that
  //  failed, names no server to delete by id: the stop's confirmation finds
  //  any server of that name and deletes it by its real id)
  if (providerInstanceIdIsProvisional(vm) || providerInstanceNeverCreated(vm))
    return;
  const { creds } = await context(vm.provider, vm.region);
  await adapter.deleteInstanceOnly(runtimeFor(vm), creds);
}

/** Attach the home volume to the VM's running instance ("after-create"
 * providers); returns the device path the provider reported, validated. A
 * missing path is an error, never guessed: the work is retried. */
export async function attachProviderComputeHomeVolume(
  vm: ComputeVmRow,
  volume: ComputeVolumeRow,
): Promise<string> {
  const adapter = getComputeProviderAdapter(vm.provider);
  if (!adapter.volumes?.attachToRunningVm) {
    throw new Error(
      `${adapter.capabilities.label} cannot attach a volume to a running VM`,
    );
  }
  const { creds } = await context(vm.provider, vm.region);
  const { device } = await adapter.volumes.attachToRunningVm(vm, volume, creds);
  if (!device) {
    throw new Error(
      `${adapter.capabilities.label} attached volume '${volume.name}' without reporting its device path`,
    );
  }
  return assertManagedVmDevicePath(device);
}

const HOME_MOUNT_SSH_WAIT_MS = 5 * 60_000;

/** Mount the attached /home volume over SSH, with the worker's identity for
 * the VM. Waits (bounded) for SSH; idempotent. */
export async function mountProviderComputeHomeVolume(
  vm: ComputeVmRow,
  host: string,
  device: string,
): Promise<void> {
  const script = managedVmHomeMountScript(assertManagedVmDevicePath(device));
  const encoded = Buffer.from(script, "utf8").toString("base64");
  await withComputeVmControllerIdentity(vm, async ({ privateKeyPath }) => {
    const deadline = Date.now() + HOME_MOUNT_SSH_WAIT_MS;
    let lastError = "";
    while (Date.now() < deadline) {
      try {
        await execFileAsync(
          "ssh",
          managedVmHomeMountSshArgs({
            privateKeyPath,
            destination: `${vm.ssh_user || "user"}@${host}`,
            encoded,
          }),
          { timeout: 120_000, maxBuffer: 1024 * 1024 },
        );
        return;
      } catch (err) {
        lastError = `${(err as any)?.stderr || err}`.slice(0, 300);
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
    throw new Error(`could not mount /home over SSH: ${lastError}`);
  });
}

export function managedVmHomeMountSshArgs(opts: {
  privateKeyPath: string;
  destination: string;
  encoded: string;
}): string[] {
  if (!/^[A-Za-z0-9+/=]+$/.test(opts.encoded)) {
    throw new Error("the home mount script must be base64");
  }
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
    "-o",
    "ConnectTimeout=10",
    "--",
    opts.destination,
    `echo ${opts.encoded} | base64 -d | sudo bash`,
  ];
}

export async function deleteProviderComputeVm(vm: ComputeVmRow) {
  if (providerInstanceNeverCreated(vm)) return;
  const { creds } = await context(vm.provider, vm.region);
  const runtime = runtimeFor(vm);
  await getComputeProviderAdapter(vm.provider).deleteVm(runtime, creds);
}

export async function inspectProviderComputeVm(vm: ComputeVmRow) {
  if (providerInstanceIdIsProvisional(vm) || providerInstanceNeverCreated(vm)) {
    return { status: "missing" as const, instance: undefined };
  }
  const { config, creds } = await context(vm.provider, vm.region);
  const adapter = getComputeProviderAdapter(vm.provider);
  const selectedProvider = adapter.cloud;
  try {
    const subnetwork = await adapter.resolveSubnetwork(vm);
    const runtime = runtimeFor(vm);
    const [status, instance] = await Promise.all([
      selectedProvider.getStatus(runtime, creds),
      selectedProvider.getInstance(runtime, creds),
    ]);
    // Some provider adapters historically map an absent instance to stopped.
    // The worker must recreate an instance that was intentionally deleted for
    // an immutable pricing-model change, not start its stale provider ID.
    const observedStatus = providerComputeStatusWithPresence(status, instance);
    if (!instance) {
      return { status: "missing" as const, instance: undefined };
    }
    await adapter.assertInstanceSecurity(vm, instance, config, subnetwork);
    return { status: observedStatus, instance };
  } catch (err) {
    // (never for a provider that decides absence itself: "missing" makes
    //  the worker create a new instance, so an upstream error saying "not
    //  found" must not read as it)
    if (
      !getManagedComputeProviderCapabilities(vm.provider)
        .authoritativeAbsence &&
      /not found|was not found|code.?5/i.test(`${err}`)
    ) {
      return { status: "missing" as const, instance: undefined };
    }
    throw err;
  }
}

export async function setProviderComputePricing(
  vm: ComputeVmRow,
  pricingModel: "spot" | "on_demand",
) {
  await assertProviderSwitchedOn(vm.provider);
  if (providerInstanceIdIsProvisional(vm)) return;
  const { creds } = await context(vm.provider, vm.region);
  await getComputeProviderAdapter(vm.provider).setPricingModel(
    runtimeFor(vm),
    pricingModel,
    creds,
  );
}

export async function replaceProviderComputeInstance(vm: ComputeVmRow) {
  await assertProviderSwitchedOn(vm.provider);
  const adapter = getComputeProviderAdapter(vm.provider);
  if (!adapter.deleteInstanceOnly) {
    throw new Error(
      "provider instance replacement is only supported on Nebius",
    );
  }
  if (providerInstanceIdIsProvisional(vm)) return;
  const { creds } = await context(vm.provider, vm.region);
  await adapter.deleteInstanceOnly(runtimeFor(vm), creds);
}

export async function probeProviderComputeSpot(vm: ComputeVmRow) {
  await assertProviderSwitchedOn(vm.provider);
  return await getComputeProviderAdapter(vm.provider).probeSpot(vm);
}

function requireVolumeOps(provider: ComputeVolumeRow["provider"]) {
  const volumes = getComputeProviderAdapter(provider).volumes;
  if (!volumes) {
    throw new Error(
      `managed compute provider '${provider}' does not support volumes`,
    );
  }
  return volumes;
}

export async function ensureProviderComputeVolume(volume: ComputeVolumeRow) {
  await assertProviderSwitchedOn(volume.provider);
  const { creds } = await context(volume.provider, volume.region);
  const spec = {
    name: volume.provider_disk_id,
    size_gb: volume.desired_size_gb,
    disk_type: volume.disk_type,
    labels: {
      ...(computeDeploymentNamespace()
        ? { "cocalc-bay-deployment": computeDeploymentNamespace()! }
        : {}),
      "managed-by": "cocalc-compute",
      "logical-volume": volume.id.replaceAll("-", "").slice(0, 40),
      owner: volume.owner_account_id.replaceAll("-", "").slice(0, 40),
    },
  };
  // (recorded by every provider's ensure immediately before its create call,
  //  never on a lookup, adoption or deferral: a create whose result is lost
  //  leaves this, so its outcome isn't taken as known, and an ensure that
  //  creates nothing leaves the earlier attempt's time as it was)
  const beforeCreate = async () => {
    if (!(await recordComputeVolumeCreateAttempt(volume.id))) {
      // (stopped before the provider is asked: nothing is created)
      throw new Error(
        `volume ${volume.id} wasn't recorded as being created (its work no longer holds it, or it is deleted or being deleted): nothing was created`,
      );
    }
  };
  const onSeen = providerVolumeSeenRecorder(volume);
  const disk = await requireVolumeOps(volume.provider).ensure(
    volume,
    spec,
    creds,
    beforeCreate,
    onSeen,
  );
  // (the provider's answer, e.g. a create's response, is a sighting too:
  //  kept before the caller does anything else with it)
  if (disk) await onSeen(sightingOf(disk));
  return disk;
}

/** Keeps every positive sighting of the volume on its row (provider_seen)
 * as soon as it happens, before any further request that could fail; a
 * settlement never settles a volume with one. When it can't be kept, the
 * work is retried rather than failed, so a failure is never final on an
 * unrecorded sighting. (Never a ready or deleted row: see
 * recordComputeVolumeProviderSeen.) */
function providerVolumeSeenRecorder(
  volume: ComputeVolumeRow,
): ProviderVolumeSeenHook {
  return async (seen) => {
    // (a ready volume is resolved: a sighting adds nothing)
    if (volume.ready_at) return;
    const sighting = {
      state: `${seen.state}`,
      ...(seen.id != null ? { id: `${seen.id}` } : {}),
      ...(seen.name ? { name: `${seen.name}` } : {}),
      at: new Date().toISOString(),
    };
    let recorded: boolean;
    try {
      recorded = await recordComputeVolumeProviderSeen(volume.id, sighting);
    } catch (err) {
      // (carried by the retry until it is recorded)
      throw new ProviderSightingUnrecordedError(
        `the provider reported volume ${volume.id}, but that couldn't be recorded yet (retried): ${err}`,
        sighting,
        volume.id,
      );
    }
    // (not written although the volume is unresolved, e.g. this work's lease
    //  was lost: handed to the volume's own carrier)
    if (!recorded)
      await keepVolumeSighting(volume.id, sighting, { recordFirst: false });
  };
}

function sightingOf(disk: any): {
  state: string;
  id?: string;
  name?: string;
} {
  return {
    state: `${disk?.status ?? "reported"}`,
    ...(disk?.id != null ? { id: `${disk.id}` } : {}),
    ...(disk?.name ? { name: `${disk.name}` } : {}),
  };
}

/** The strict provider read a settlement needs (see settlementAbsent):
 * true only when the provider authoritatively has no volume of the name.
 * Throws for a provider without such a read. */
export async function providerComputeVolumeSettlementAbsent(
  volume: ComputeVolumeRow,
): Promise<boolean> {
  const ops = requireVolumeOps(volume.provider);
  if (!ops.settlementAbsent) {
    throw new Error(
      `${getComputeProviderAdapter(volume.provider).capabilities.label} has no strict read that can prove a volume absent, so its volumes aren't settled this way; resolve it at the provider`,
    );
  }
  // (no shared context: that can do a provider's first-use setup; the strict
  //  read makes its own, read-only)
  return await ops.settlementAbsent(volume);
}

export async function inspectProviderComputeVolume(volume: ComputeVolumeRow) {
  const { creds } = await context(volume.provider, volume.region);
  const onSeen = providerVolumeSeenRecorder(volume);
  const disk = await requireVolumeOps(volume.provider).inspect(
    volume,
    creds,
    onSeen,
  );
  if (disk) await onSeen(sightingOf(disk));
  return disk;
}

export async function resizeProviderComputeVolume(volume: ComputeVolumeRow) {
  await assertProviderSwitchedOn(volume.provider);
  const { creds } = await context(volume.provider, volume.region);
  const spec = {
    name: volume.provider_disk_id,
    size_gb: volume.desired_size_gb,
  };
  await requireVolumeOps(volume.provider).resize(volume, spec, creds);
}

export async function deleteProviderComputeVolume(volume: ComputeVolumeRow) {
  const { creds } = await context(volume.provider, volume.region);
  await requireVolumeOps(volume.provider).delete(
    volume,
    creds,
    providerVolumeSeenRecorder(volume),
  );
}

/** Funded volume cleanup must preserve the VM boot disk and prove detachment
 * before deleting storage. Uncertain attachments are retained for reconciliation.
 */
export async function detachProviderComputeHomeVolume(
  vm: ComputeVmRow,
  volume: ComputeVolumeRow,
): Promise<void> {
  if (
    vm.owning_bay_id !== getConfiguredBayId() ||
    volume.owning_bay_id !== vm.owning_bay_id ||
    volume.owner_account_id !== vm.owner_account_id ||
    volume.attached_vm_id !== vm.id ||
    vm.home_volume_id !== volume.id ||
    vm.provider !== volume.provider ||
    vm.region !== volume.region ||
    vm.zone !== volume.zone ||
    vm.desired_state === "running"
  )
    throw new Error("Volume detach requires an owned stopped attachment");
  const config = await getComputeVmConfig();
  if (
    !computeResourceIsOwned(
      volume.provider_disk_id,
      config.environment,
      "vol",
    ) ||
    !computeResourceIsOwned(
      vm.metadata?.provider_instance_name ?? vm.provider_instance_id,
      config.environment,
    )
  )
    throw new Error(
      "Volume detach requires this deployment's provider namespace",
    );
  await requireVolumeOps(vm.provider).detachFromStoppedVm(vm, volume, config);
}
