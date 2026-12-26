/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Generic managed compute VM operations. Everything provider-specific is
// delegated to the adapter from ./providers (see ./providers/types.ts); this
// file must not branch on provider ids.

import type { HostRuntime, HostSpec, RemoteInstance } from "@cocalc/cloud";
import {
  hasNotFoundCode,
  providerErrorCodes,
  requestIsOver,
} from "@cocalc/cloud/provider-errors";
import getLogger from "@cocalc/backend/logger";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ensureComputeVmControllerPublicKey,
  withComputeVmControllerIdentity,
} from "./vm-ssh-identity";
import { getComputeVmConfig, type ComputeVmConfig } from "./config";
import type { ComputeVmRow, ComputeVolumeRow } from "./types";
import { cloudHomeEnabled } from "./cloud-home/enabled";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  managedComputeVmResourceBelongsToEnvironment,
  computeResourceIsOwned,
  computeDeploymentNamespace,
} from "./resource-names";
import {
  getComputeProviderAdapter,
  listComputeProviderAdapters,
  type ManagedComputeInstanceStatus,
  type ManagedComputeProviderAdapter,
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

const logger = getLogger("server:compute:provider");
const execFileAsync = promisify(execFile);

/** As hasNotFoundCode, or, without any code, by the text, as for a Google operation
 * that failed. That can be about something else than the VM: whether the VM exists
 * is a matter of hasNotFoundCode. */
export function isProviderNotFound(err: unknown): boolean {
  if (providerErrorCodes(err).length) return hasNotFoundCode(err);
  return /not found|NOT_FOUND|\bstatus code 404\b/i.test(`${err}`);
}

/** The instance and its status, both from the same answer of the provider. It is
 * missing only if the provider answers that it doesn't exist. Anything that isn't
 * clear throws, also a state that the adapter doesn't know. */
async function readInstance(
  adapter: ManagedComputeProviderAdapter,
  runtime: HostRuntime,
  creds: any,
): Promise<
  | { status: "missing"; instance: undefined }
  | { status: ManagedComputeInstanceStatus; instance: RemoteInstance }
> {
  let instance: RemoteInstance | undefined;
  try {
    instance = await adapter.cloud.getInstance(runtime, creds, {
      strict: true,
    });
  } catch (err) {
    if (!hasNotFoundCode(err)) throw err;
  }
  if (!instance) return { status: "missing", instance: undefined };
  const status = adapter.instanceStatus(instance);
  if (!status) {
    throw new Error(
      `${adapter.capabilities.label} reports the unknown state '${instance.status ?? ""}' of instance '${instance.instance_id}'`,
    );
  }
  return { status, instance };
}

/** Stop the instance. If that fails, the instance is read once: only one that is
 * missing or has stopped needs no stop, whatever the error says. Returns true then.
 *
 * `beforeDelete`, only if the instance is to be deleted next: returns false for one
 * that the provider itself reports in error, and that it isn't working on. It may
 * never stop, so it can be deleted all the same, but that doesn't mean that it has
 * stopped. */
async function stopInstance(
  adapter: ManagedComputeProviderAdapter,
  runtime: HostRuntime,
  creds: any,
  { beforeDelete }: { beforeDelete?: boolean } = {},
): Promise<boolean> {
  try {
    await adapter.cloud.stopHost(runtime, creds);
    return true;
  } catch (err) {
    const read = await readInstance(adapter, runtime, creds).catch(
      () => undefined,
    );
    if (read?.status === "missing" || read?.status === "stopped") return true;
    if (
      !beforeDelete ||
      read?.status !== "error" ||
      read.instance.metadata?.reconciling
    ) {
      throw err;
    }
    logger.warn(
      "a managed compute instance in error can't be stopped before its deletion: what it hadn't written to its disks is lost",
      { provider: adapter.id, instance_id: runtime.instance_id, err },
    );
    return false;
  }
}

/** After its deletion, whatever that answered, and before anything that relies on it:
 * its disks, its address, the end of its charge. */
async function assertInstanceGone(
  adapter: ManagedComputeProviderAdapter,
  runtime: HostRuntime,
  creds: any,
): Promise<void> {
  const { status } = await readInstance(adapter, runtime, creds);
  if (status !== "missing") {
    throw new Error(
      `instance '${runtime.instance_id}' still exists after its deletion (${status})`,
    );
  }
}

export function providerComputeSshHost(
  vm: Pick<ComputeVmRow, "public_ip" | "public_hostname">,
): string | undefined {
  return vm.public_ip || vm.public_hostname || undefined;
}

export function specFor(
  vm: ComputeVmRow,
  config: ComputeVmConfig,
  subnetwork: string | undefined,
  pricingModel = vm.effective_pricing_model,
  volume?: ComputeVolumeRow,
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
          : managedVmBootstrapScript(vm, volume),
    },
  };
}

async function resolvedSpecFor(
  vm: ComputeVmRow,
  config: ComputeVmConfig,
  subnetwork: string | undefined,
  pricingModel = vm.effective_pricing_model,
  volume?: ComputeVolumeRow,
): Promise<HostSpec> {
  const managed = specFor(vm, config, subnetwork, pricingModel, volume);
  return await getComputeProviderAdapter(vm.provider).resolveSpec(
    vm,
    managed,
    pricingModel,
    volume,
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
`;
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

export function managedVmBootstrapScript(
  vm: ComputeVmRow,
  volume?: ComputeVolumeRow,
) {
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
  const encodedKeys = Buffer.from(`${keys}\n`, "utf8").toString("base64");
  const adapter = getComputeProviderAdapter(vm.provider);
  const sshKeyInstall = adapter.bootstrapSshKeysScript(encodedKeys);
  const volumeDevice = volume
    ? adapter.homeVolumeDevicePath(volume)
    : undefined;
  const preserveSshHostIdentity = adapter.bootstrapSshHostIdentityScript();
  const volumeSetup =
    volume && adapter.capabilities.homeVolumeAttach === "in-spec"
      ? managedVmHomeVolumeSetup(volumeDevice!)
      : "";
  return `#!/bin/bash
set -euo pipefail
if ! getent group user >/dev/null; then
  groupadd user
fi
if ! id user >/dev/null 2>&1; then
  useradd --uid 1001 --gid user --create-home --shell /bin/bash user
fi
test "$(id -u user)" = 1001
test "$(id -gn user)" = user
test "$(getent passwd user | cut -d: -f6)" = /home/user
test "$(getent passwd user | cut -d: -f7)" = /bin/bash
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
${preserveSshHostIdentity}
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

export function runtimeFor(vm: ComputeVmRow): HostRuntime {
  const adapter = getComputeProviderAdapter(vm.provider);
  return {
    provider: vm.provider,
    instance_id: vm.provider_instance_id,
    public_ip: vm.public_ip ?? undefined,
    private_ip: vm.metadata?.runtime?.private_ip,
    internal_hostname: vm.metadata?.runtime?.internal_hostname,
    ssh_user: vm.ssh_user,
    // (a region instead of a zone that is needed would find no instance)
    zone:
      vm.zone ?? (adapter.capabilities.supportsZones ? undefined : vm.region),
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
      ...adapter.runtimeMetadata(vm),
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

/** For the option and the result see stopInstance. */
export async function stopOrphanProviderComputeInstance(
  resource: OrphanProviderResource,
  opts?: { beforeDelete?: boolean },
): Promise<boolean> {
  await assertOrphanOwnership(resource);
  const { creds } = await context(resource.provider, resource.region);
  const adapter = getComputeProviderAdapter(resource.provider);
  return await stopInstance(adapter, orphanRuntime(resource), creds, opts);
}

export async function deleteOrphanProviderComputeInstance(
  resource: OrphanProviderResource,
): Promise<void> {
  await assertOrphanOwnership(resource);
  const { creds } = await context(resource.provider, resource.region);
  const adapter = getComputeProviderAdapter(resource.provider);
  const runtime = orphanRuntime(resource);
  try {
    await adapter.cloud.deleteHost(runtime, creds, { preserveDataDisk: true });
  } catch (err) {
    if (!isProviderNotFound(err)) throw err;
  }
  await assertInstanceGone(adapter, runtime, creds);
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

/** `beforeSend` runs right before the provider's create request is sent
 * (inside the provider's create, after its own checks, disks and listing;
 * not when it adopts an existing instance): from then on the provider may
 * make an instance even if the call fails. */
export async function createProviderComputeVm(
  vm: ComputeVmRow,
  volume?: ComputeVolumeRow,
  opts?: {
    /** `account`: the provider account of the very credentials this create
     * is sent with (a settings change meanwhile does not change it) */
    beforeSend?: (sent: { account: string | undefined }) => Promise<void>;
    /** the same before anything is made, also the boot disk */
    beforeAll?: (sent: { account: string | undefined }) => Promise<void>;
  },
): Promise<HostRuntime & { scope_account?: string }> {
  const { config, creds } = await context(vm.provider, vm.region);
  const adapter = getComputeProviderAdapter(vm.provider);
  const account = adapter.scopeAccount(creds);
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
  const spec = await resolvedSpecFor(
    providerVm,
    config,
    subnetwork,
    undefined,
    volume,
  );
  await opts?.beforeAll?.({ account });
  const runtime = await adapter.cloud.createHost(spec, creds, {
    beforeSend: opts?.beforeSend
      ? async () => await opts.beforeSend!({ account })
      : undefined,
  });
  return { ...runtime, scope_account: account };
}

export async function startProviderComputeVm(vm: ComputeVmRow) {
  const { creds } = await context(vm.provider, vm.region);
  await getComputeProviderAdapter(vm.provider).cloud.startHost(
    runtimeFor(vm),
    creds,
  );
}

export async function setProviderComputeMachineType(vm: ComputeVmRow) {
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

/** For the option and the result see stopInstance. */
export async function stopProviderComputeVm(
  vm: ComputeVmRow,
  opts?: { beforeDelete?: boolean },
): Promise<boolean> {
  const { creds } = await context(vm.provider, vm.region);
  const adapter = getComputeProviderAdapter(vm.provider);
  return await stopInstance(adapter, runtimeFor(vm), creds, opts);
}

/** Providers whose intentional stop does not keep the instance delete it
 * here, keeping its disks and address. */
export async function detachNebiusComputeVmForIntentionalStop(
  vm: ComputeVmRow,
) {
  const adapter = getComputeProviderAdapter(vm.provider);
  if (adapter.capabilities.stopKeepsInstance || !adapter.deleteInstanceOnly)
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

/** `instanceGone` runs as soon as the instance is seen to be gone, before its boot
 * disk is deleted, which can take long, or fail. */
export async function deleteProviderComputeVm(
  vm: ComputeVmRow,
  instanceGone?: () => Promise<void>,
) {
  const { creds } = await context(vm.provider, vm.region);
  const runtime = runtimeFor(vm);
  const adapter = getComputeProviderAdapter(vm.provider);
  await adapter.deleteVm(runtime, creds, async () => {
    await assertInstanceGone(adapter, runtime, creds);
    await instanceGone?.();
  });
}

/** Whether this error of deleteProviderComputeVm means that its delete is over, and the
 * provider still has the instance, which isn't on its way to be deleted. False if that
 * isn't certain. It says nothing about an earlier delete. */
export async function providerRefusedDelete(
  vm: ComputeVmRow,
  err: unknown,
): Promise<boolean> {
  if (!requestIsOver(err)) return false;
  const { creds } = await context(vm.provider, vm.region);
  const { status } = await readInstance(
    getComputeProviderAdapter(vm.provider),
    runtimeFor(vm),
    creds,
  );
  return ["running", "stopped", "error"].includes(status);
}

export async function inspectProviderComputeVm(vm: ComputeVmRow) {
  if (providerInstanceIdIsProvisional(vm)) {
    return { status: "missing" as const, instance: undefined };
  }
  const { config, creds } = await context(vm.provider, vm.region);
  const adapter = getComputeProviderAdapter(vm.provider);
  // Only this makes the VM missing, not something else that doesn't exist, like its
  // subnetwork. The worker must recreate an instance that was intentionally deleted
  // for an immutable pricing-model change, not start its stale provider ID.
  const observed = await readInstance(adapter, runtimeFor(vm), creds);
  if (!observed.instance) return observed;
  const subnetwork = await adapter.resolveSubnetwork(vm);
  await adapter.assertInstanceSecurity(
    vm,
    observed.instance,
    config,
    subnetwork,
  );
  return observed;
}

/** The VM's instance name at the provider (fixed when the VM is created, and
 * the same for every generation). */
export function providerComputeInstanceName(
  vm: Pick<ComputeVmRow, "provider_instance_id" | "metadata">,
): string {
  return `${vm.metadata?.provider_instance_name ?? vm.provider_instance_id}`;
}

/** The id of the one listed instance with exactly this name, or undefined
 * when none has it. More than one is an error, never a guess. */
export function pickProviderInstanceIdByName(
  instances: { instance_id?: string; name?: string }[],
  name: string,
): string | undefined {
  const matches = instances.filter((instance) => instance.name === name);
  if (matches.length > 1) {
    throw new Error(
      `${matches.length} provider instances are named '${name}'; expected at most one`,
    );
  }
  if (matches[0] && !matches[0].instance_id) {
    throw new Error(`provider instance '${name}' is listed without an id`);
  }
  return matches[0]?.instance_id;
}

/** Where a create was sent: the instance is looked up there, even if the
 * VM's placement changed since (a GCP instance name is unique per zone). */
export interface ProviderCreateScope {
  region: string;
  zone?: string | null;
  /** the provider account the create was sent in (GCP project, Nebius
   * parent project) */
  account?: string | null;
}

/** Whether the instance with this id still exists where it was made. Throws
 * when the provider cannot be asked, cannot see that scope, or is in another
 * account than the one recorded: then nothing is known. */
export async function providerComputeInstanceExists(
  vm: ComputeVmRow,
  instance: ProviderCreateScope & { instance_id: string },
): Promise<boolean> {
  const { creds } = await context(vm.provider, instance.region);
  const adapter = getComputeProviderAdapter(vm.provider);
  const account = adapter.scopeAccount(creds);
  // (an unknown or other account: nothing is known, never "gone")
  if (!instance.account || account !== instance.account) {
    throw new Error(
      `instance '${instance.instance_id}' is in provider account '${instance.account ?? "unknown"}', and the configured one is '${account ?? "none"}'`,
    );
  }
  return await adapter.instanceExists(instance.instance_id, instance, creds);
}

/** The id the provider assigned the instance named as this VM's in `scope`,
 * or undefined when the provider has no instance of that name there. Throws
 * when the provider cannot be asked, when the lookup cannot see that scope
 * (e.g. no project configured), or when more than one instance has the
 * name. */
export async function findProviderComputeInstanceIdByName(
  vm: ComputeVmRow,
  scope: ProviderCreateScope = { region: vm.region, zone: vm.zone },
  exclude: string[] = [],
): Promise<string | undefined> {
  const { creds } = await context(vm.provider, scope.region);
  const adapter = getComputeProviderAdapter(vm.provider);
  // A "not found" in another account than the create's (the configured
  // project changed since) says nothing about the instance: a failure.
  const account = adapter.scopeAccount(creds);
  // (an unknown recorded account: nothing can be looked up, as for a check)
  if (!scope.account || account !== scope.account) {
    throw new Error(
      `the create was sent in provider account '${scope.account ?? "unknown"}', and the lookup would be in '${account ?? "none"}'`,
    );
  }
  return await adapter.findInstanceIdByName(
    providerComputeInstanceName(vm),
    scope,
    creds,
    exclude,
  );
}

/** Whether deleteProviderComputeServerForGood works there. */
export function canDeleteProviderComputeServerForGood(
  provider: ComputeVmRow["provider"],
): boolean {
  const { bootDisk, deleteInstanceOnly } = getComputeProviderAdapter(provider);
  return !!bootDisk && !!deleteInstanceOnly;
}

/** Delete the VM's server and its boot disk, also a disk that a start left behind
 * before its id was recorded. Everything on them is lost: only a stop of a VM that
 * keeps nothing on its server may call this (cloud-home/delete-server.ts).
 *
 * Returns only once the provider itself says that the server is gone. Whether the disk
 * is gone too is in the answer: if not, it still costs money, and this has to be called
 * again. It may be called any number of times.
 *
 * `scope` is where the server was created: in another account "not found" means
 * nothing. Another server or disk than the VM's own is never deleted: a person must
 * look. */
export async function deleteProviderComputeServerForGood(
  vm: ComputeVmRow,
  scope: ProviderCreateScope,
): Promise<{ boot_disk: "gone" } | { boot_disk: "left"; error: string }> {
  const adapter = getComputeProviderAdapter(vm.provider);
  const { bootDisk } = adapter;
  if (!bootDisk || !adapter.deleteInstanceOnly) {
    throw new Error(
      `${adapter.capabilities.label} can't delete a server together with the boot disk that a stop keeps`,
    );
  }
  const name = vm.boot_disk_id;
  if (!name) throw new Error("the VM's boot disk has no name");
  const recorded = vm.metadata?.runtime?.diskIds?.boot || undefined;
  // Everything below uses these credentials, and no others: the configured account can
  // change at any moment, so only what was checked here is known to be the right one.
  const { creds } = await context(vm.provider, scope.region);
  const account = adapter.scopeAccount(creds);
  if (!scope.account || account !== scope.account) {
    throw new Error(
      `the server was created in provider account '${scope.account ?? "unknown"}', and the configured one is '${account ?? "none"}': nothing is deleted`,
    );
  }
  const id = vm.provider_instance_id;
  if (!providerInstanceIdIsProvisional(vm)) {
    const exists = async () => await adapter.instanceExists(id, scope, creds);
    if (await exists()) {
      await adapter.deleteInstanceOnly(runtimeFor(vm), creds);
      if (await exists()) {
        throw new Error(`server '${id}' still exists after its deletion`);
      }
    }
  }
  const server = providerComputeInstanceName(vm);
  const other = await adapter.findInstanceIdByName(server, scope, creds, []);
  if (other) {
    throw new Error(
      `another server, '${other}', has the name '${server}': nothing more is deleted`,
    );
  }

  const find = async () => {
    const disks = await bootDisk.find({ id: recorded, name }, creds);
    const wrong = disks.find(
      (disk) => disk.name.toLowerCase() !== name.toLowerCase(),
    );
    if (wrong) {
      throw new Error(
        `the VM's recorded boot disk '${wrong.id}' has the name '${wrong.name}' and not '${name}': it isn't deleted`,
      );
    }
    return disks;
  };
  try {
    for (const disk of await find()) await bootDisk.delete(disk.id, creds);
    const left = await find();
    if (!left.length) return { boot_disk: "gone" };
    return {
      boot_disk: "left",
      error: `boot disk '${left[0].id}' still exists after its deletion`,
    };
  } catch (err) {
    return { boot_disk: "left", error: `${(err as Error)?.message ?? err}` };
  }
}

/** What replaces a VM's server, or may have it replaced, knows nothing of the last save
 * that a cloud /home needs before. */
function refuseWithCloudHome(vm: ComputeVmRow) {
  if (cloudHomeEnabled(vm)) {
    throw new Error("a server with a cloud /home is never replaced in place");
  }
}

export async function setProviderComputePricing(
  vm: ComputeVmRow,
  pricingModel: "spot" | "on_demand",
) {
  refuseWithCloudHome(vm);
  if (providerInstanceIdIsProvisional(vm)) return;
  const { creds } = await context(vm.provider, vm.region);
  await getComputeProviderAdapter(vm.provider).setPricingModel(
    runtimeFor(vm),
    pricingModel,
    creds,
  );
}

export async function replaceProviderComputeInstance(vm: ComputeVmRow) {
  refuseWithCloudHome(vm);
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
  return await requireVolumeOps(volume.provider).ensure(volume, spec, creds);
}

export async function inspectProviderComputeVolume(volume: ComputeVolumeRow) {
  const { creds } = await context(volume.provider, volume.region);
  return await requireVolumeOps(volume.provider).inspect(volume, creds);
}

export async function resizeProviderComputeVolume(volume: ComputeVolumeRow) {
  const { creds } = await context(volume.provider, volume.region);
  const spec = {
    name: volume.provider_disk_id,
    size_gb: volume.desired_size_gb,
  };
  await requireVolumeOps(volume.provider).resize(volume, spec, creds);
}

export async function deleteProviderComputeVolume(volume: ComputeVolumeRow) {
  const { creds } = await context(volume.provider, volume.region);
  await requireVolumeOps(volume.provider).delete(volume, creds);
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
