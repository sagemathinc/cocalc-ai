/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The SSH identity the compute worker uses to reach a managed VM. Providers
// whose capabilities say "bay" use the bay's host-owner key. Providers that
// say "per-vm" get a key pair of their own for each VM: its private half is
// stored encrypted with the site master keyring in the owning bay's database
// (never in compute_vms, whose columns the list API returns), is written to
// disk only in a private temporary directory for the duration of one
// operation, and is deleted once the VM's deletion is confirmed.

import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { secrets } from "@cocalc/backend/data";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import {
  decryptSecretStorageValue,
  encryptSecretStorageValue,
} from "@cocalc/database/settings/secret-settings";
import { isEncryptedSecretSettingValue } from "@cocalc/util/secret-settings-crypto";
import { getManagedComputeProviderCapabilities } from "@cocalc/util/compute-vm-providers";
import { getHostOwnerBaySshIdentity } from "@cocalc/server/cloud/ssh-key";
import type { ComputeVmRow } from "./types";

const execFileAsync = promisify(execFile);
const logger = getLogger("server:compute:vm-ssh-identity");

export interface ComputeVmControllerIdentity {
  publicKey: string;
  privateKeyPath: string;
}

type Vm = Pick<ComputeVmRow, "id" | "provider">;

/** Additional authenticated data binding a ciphertext to its VM, so a value
 * copied to another VM's row does not decrypt. Must match the master-key
 * migration scanner in @cocalc/database/settings/master-key-migration. */
export function computeVmSshIdentityAad(vmId: string): string {
  return `compute-vm-ssh-identity:${vmId}`;
}

export function usesPerVmSshIdentity(vm: Pick<Vm, "provider">): boolean {
  return (
    getManagedComputeProviderCapabilities(vm.provider).controllerSshIdentity ===
    "per-vm"
  );
}

/** Private parent of every temporary key directory. */
export function computeVmSshIdentityTempRoot(): string {
  return join(secrets, "compute-vm-ssh");
}

async function tempRoot(): Promise<string> {
  const root = computeVmSshIdentityTempRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  return root;
}

// Each directory is named for the process that created it, so a sweep never
// removes a directory another live process (e.g. a second hub on this
// machine) is using. This assumes every process using one secrets directory
// shares a PID namespace: hubs in separate containers sharing it would see
// each other's live pids as dead.
async function makeTempDir(): Promise<string> {
  return await mkdtemp(join(await tempRoot(), `${process.pid}-`));
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/** Remove temporary key directories left by processes that have exited
 * (e.g. killed during an operation). Run when the worker starts. */
export async function sweepComputeVmSshIdentityTempDirs(): Promise<number> {
  const root = computeVmSshIdentityTempRoot();
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (err: any) {
    if (err?.code === "ENOENT") return 0;
    throw err;
  }
  let removed = 0;
  for (const entry of entries) {
    const pid = Number(entry.split("-")[0]);
    if (Number.isInteger(pid) && pid > 0 && processIsAlive(pid)) continue;
    await rm(join(root, entry), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

async function generateKeypair(
  vmId: string,
): Promise<{ private_key: string; public_key: string }> {
  return await generateEd25519KeypairOnHub(
    `cocalc-compute-vm:${vmId.slice(0, 8)}`,
  );
}

/** A new ed25519 key pair (OpenSSH format). ssh-keygen writes the pair to
 * disk; it does so only inside a private temporary directory under the 0700
 * root, removed at once. */
export async function generateEd25519KeypairOnHub(
  comment: string,
): Promise<{ private_key: string; public_key: string }> {
  const dir = await makeTempDir();
  const privateKeyPath = join(dir, "id_ed25519");
  try {
    await execFileAsync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      comment,
      "-f",
      privateKeyPath,
    ]);
    const private_key = await readFile(privateKeyPath, "utf8");
    const public_key = (await readFile(`${privateKeyPath}.pub`, "utf8")).trim();
    if (!private_key.endsWith("\n") || !public_key.startsWith("ssh-ed25519 ")) {
      throw new Error("ssh-keygen generated an unexpected key pair");
    }
    return { private_key, public_key };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readIdentityRow(
  vmId: string,
): Promise<{ public_key: string; private_key_encrypted: string } | undefined> {
  const { rows } = await getPool().query(
    `SELECT public_key, private_key_encrypted
       FROM compute_vm_ssh_identities WHERE vm_id=$1`,
    [vmId],
  );
  return rows[0];
}

/** The public key the worker's identity for this VM uses; for a per-VM
 * identity, the key pair is created and stored on first use. */
export async function ensureComputeVmControllerPublicKey(
  vm: Vm,
): Promise<string> {
  if (!usesPerVmSshIdentity(vm)) {
    return (await getHostOwnerBaySshIdentity()).publicKey;
  }
  const existing = await readIdentityRow(vm.id);
  if (existing) return existing.public_key;
  const { private_key, public_key } = await generateKeypair(vm.id);
  const encrypted = await encryptSecretStorageValue(
    computeVmSshIdentityAad(vm.id),
    private_key,
  );
  // A concurrent first use keeps whichever pair was stored first.
  await getPool().query(
    `INSERT INTO compute_vm_ssh_identities
       (vm_id, public_key, private_key_encrypted, created_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (vm_id) DO NOTHING`,
    [vm.id, public_key, encrypted],
  );
  const stored = await readIdentityRow(vm.id);
  if (!stored) throw new Error("managed VM SSH identity was not stored");
  return stored.public_key;
}

/** Run fn with the worker's SSH identity for this VM. A per-VM private key
 * exists on disk only for the duration of fn (which may be minutes, e.g.
 * the readiness wait), in a private directory removed afterwards. */
export async function withComputeVmControllerIdentity<T>(
  vm: Vm,
  fn: (identity: ComputeVmControllerIdentity) => Promise<T>,
): Promise<T> {
  if (!usesPerVmSshIdentity(vm)) {
    return await fn(await getHostOwnerBaySshIdentity());
  }
  const row = await readIdentityRow(vm.id);
  if (!row) {
    throw new Error(
      `managed VM ${vm.id.slice(0, 8)} has no stored SSH identity`,
    );
  }
  if (!isEncryptedSecretSettingValue(row.private_key_encrypted)) {
    throw new Error(
      `managed VM ${vm.id.slice(0, 8)} SSH identity is not encrypted`,
    );
  }
  const { value: privateKey } = await decryptSecretStorageValue(
    computeVmSshIdentityAad(vm.id),
    row.private_key_encrypted,
  );
  const dir = await makeTempDir();
  try {
    const privateKeyPath = join(dir, "id_ed25519");
    await writeFile(privateKeyPath, privateKey, { mode: 0o600 });
    return await fn({ publicKey: row.public_key, privateKeyPath });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Forget a VM's SSH identity; call only once the provider confirmed the
 * VM's deletion, since the key is the only way in. */
export async function deleteComputeVmSshIdentity(vmId: string): Promise<void> {
  const { rowCount } = await getPool().query(
    "DELETE FROM compute_vm_ssh_identities WHERE vm_id=$1",
    [vmId],
  );
  if (rowCount) {
    logger.debug("deleted managed VM SSH identity", { vm: vmId.slice(0, 8) });
  }
}

/** Forget the identities of VMs whose deletion was already confirmed (a
 * failed delete in the worker's remove step). */
export async function deleteSshIdentitiesOfDeletedComputeVms(): Promise<number> {
  const { rowCount } = await getPool().query(
    `DELETE FROM compute_vm_ssh_identities i
      USING compute_vms v
      WHERE v.id = i.vm_id AND v.state = 'deleted' AND v.deleted_at IS NOT NULL`,
  );
  return rowCount ?? 0;
}
