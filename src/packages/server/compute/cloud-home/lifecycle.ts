/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Cloud /home in a managed VM's lifecycle (called by the compute worker):
// - start: install sb-cloud (verified by sha256), then restore /home before
//   the VM is marked running; a failed restore fails the start, so the VM
//   never runs with an empty /home;
// - stop: save every volume this instance restored, then remove the
//   secrets; if a save fails, the stop fails and the server is NOT deleted
//   (the user's changes since the last save would be lost);
// - after the provider stopped the server: no instance may save until the
//   next one restores.
//
// sb-cloud is a self-contained binary the hub has on disk
// (COCALC_SB_CLOUD_BINARY, or <data>/sb-cloud/sb-cloud), sent to the VM over
// the pinned SSH connection: no download from the VM, no release coupling.

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { data } from "@cocalc/backend/data";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { PUSH_INTERVAL_MS } from "./policy";
import { getCloudHomeConfig } from "./config";
import {
  pushCloudVolume,
  removeCloudVolumeSecrets,
  restoreCloudVolume,
  type CloudHomeContext,
  type VmShell,
} from "./run";
import { SB_CLOUD_BIN, SB_CLOUD_STATE_HOME } from "./sb-cloud";
import {
  clearCloudVolumeInstances,
  cloudVolumePushAllowed,
  getVmCloudVolume,
  getVmCloudVolumes,
} from "./volumes";
import { makeVmShell, type VmShellTarget } from "./vm-ssh";

const logger = getLogger("server:compute:cloud-home:lifecycle");

export interface CloudHomeVm {
  id: string;
  owner_account_id: string;
  owning_bay_id: string;
  instance_generation: number;
  metadata?: Record<string, any> | null;
}

/** A VM whose /home lives in R2 (no provider volume). */
export function cloudHomeEnabled(vm: Pick<CloudHomeVm, "metadata">): boolean {
  return vm.metadata?.cloud_home === true;
}

export function cloudHomeInstance(
  vm: Pick<CloudHomeVm, "id" | "instance_generation">,
): string {
  return `${vm.id}:g${vm.instance_generation}`;
}

export function sbCloudBinaryPath(): string {
  return (
    `${process.env.COCALC_SB_CLOUD_BINARY ?? ""}`.trim() ||
    join(data, "sb-cloud", "sb-cloud")
  );
}

// keyed by path, size and mtime: a binary replaced on disk is picked up
// without restarting the hub
let binaryCache: { key: string; bytes: Buffer; sha256: string } | undefined;

async function sbCloudBinary() {
  const path = sbCloudBinaryPath();
  let info: { size: number; mtimeMs: number };
  try {
    info = await stat(path);
  } catch {
    throw new Error(`the sb-cloud binary is missing on the hub (${path})`);
  }
  const key = `${path}:${info.size}:${info.mtimeMs}`;
  if (binaryCache?.key === key) return binaryCache;
  const bytes = await readFile(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  binaryCache = { key, bytes, sha256 };
  return binaryCache;
}

/** Commands (as the VM user, with passwordless sudo) to install sb-cloud
 * from stdin, accepted only if its sha256 matches. */
export function installSbCloudCommands(sha256: string): {
  check: string;
  install: string;
  stateDirs: string;
} {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("invalid sha256");
  return {
    check: `test "$(sha256sum ${SB_CLOUD_BIN} 2>/dev/null | cut -d' ' -f1)" = ${sha256}`,
    install: `sudo -n sh -c 'set -e; t=$(mktemp /usr/local/bin/.sb-cloud.XXXXXX); cat > "$t"; echo "${sha256}  $t" | sha256sum -c --quiet - || { rm -f "$t"; exit 1; }; chmod 0755 "$t"; mv -f "$t" ${SB_CLOUD_BIN}'`,
    stateDirs: `sudo -n install -d -m 0700 -o "$(id -un)" -g "$(id -gn)" ${SB_CLOUD_STATE_HOME} ${SB_CLOUD_STATE_HOME}/home ${SB_CLOUD_STATE_HOME}/ckpt ${SB_CLOUD_STATE_HOME}/base`,
  };
}

export async function ensureSbCloudInstalled(shell: VmShell): Promise<void> {
  const binary = await sbCloudBinary();
  const cmds = installSbCloudCommands(binary.sha256);
  if ((await shell.run(cmds.check, { timeoutMs: 30_000 })).exit_code !== 0) {
    const r = await shell.run(cmds.install, {
      stdin: binary.bytes,
      timeoutMs: 5 * 60_000,
    });
    if (r.exit_code !== 0) {
      throw new Error(
        `could not install sb-cloud on the VM: ${r.stderr.trim().slice(-300)}`,
      );
    }
  }
  const dirs = await shell.run(cmds.stateDirs, { timeoutMs: 30_000 });
  if (dirs.exit_code !== 0) {
    throw new Error(
      `could not prepare sb-cloud's state on the VM: ${dirs.stderr.trim().slice(-300)}`,
    );
  }
}

async function contextFor(
  vm: CloudHomeVm,
  shell: VmShell,
): Promise<CloudHomeContext> {
  const config = await getCloudHomeConfig();
  if (!config) {
    throw new Error(
      "cloud /home isn't configured on this site (R2 settings for managed VM /home)",
    );
  }
  return {
    vm: {
      id: vm.id,
      owner_account_id: vm.owner_account_id,
      owning_bay_id: vm.owning_bay_id,
      instance: cloudHomeInstance(vm),
    },
    r2: config.r2,
    bucket: config.bucket,
    shell,
  };
}

export type ShellTarget = Omit<VmShellTarget, "vm_id" | "generation">;

/** Restore /home on a started VM. Throws if it can't: the VM must not
 * become ready with an empty /home. */
export async function startCloudHome(
  vm: CloudHomeVm,
  target: ShellTarget,
  shell: VmShell = makeVmShell({
    ...target,
    vm_id: vm.id,
    generation: vm.instance_generation,
  }),
): Promise<void> {
  const ctx = await contextFor(vm, shell);
  // already restored by this instance (markReady runs again on a running
  // VM): never pull again over the user's live /home
  const home = await getVmCloudVolume(vm.id, "home");
  if (home && cloudVolumePushAllowed(home, ctx.vm.instance)) return;
  await ensureSbCloudInstalled(shell);
  const started = Date.now();
  const result = await restoreCloudVolume(ctx, "home");
  if (!result.ok) {
    throw new Error(`Restoring /home failed: ${result.message}`);
  }
  logger.info("cloud /home restored", {
    vm_id: vm.id,
    instance: ctx.vm.instance,
    ms: Date.now() - started,
  });
}

/** Save every volume this instance restored, then remove its secrets.
 * Throws if any save fails: the caller must not delete the server. */
export async function saveCloudHomeBeforeStop(
  vm: CloudHomeVm,
  target: ShellTarget,
  shell: VmShell = makeVmShell({
    ...target,
    vm_id: vm.id,
    generation: vm.instance_generation,
  }),
): Promise<void> {
  const ctx = await contextFor(vm, shell);
  const volumes = await getVmCloudVolumes(vm.id);
  const failures: string[] = [];
  for (const volume of volumes) {
    // a volume this instance never restored has nothing of the user's here
    if (!cloudVolumePushAllowed(volume, ctx.vm.instance)) continue;
    const result = await pushCloudVolume(ctx, volume.role, "stop");
    if (!result.ok) {
      failures.push(`${volume.role}: ${result.message}`);
      continue;
    }
    logger.info("cloud /home saved before stop", {
      vm_id: vm.id,
      role: volume.role,
      unchanged: !!result.unchanged,
      ms: result.ms,
    });
  }
  if (failures.length) {
    throw new Error(
      `Couldn't save /home before stopping, so the VM was not stopped (stopping would lose changes since the last save). ${failures.join("; ")}`,
    );
  }
  for (const volume of volumes) {
    try {
      await removeCloudVolumeSecrets(ctx, volume);
    } catch (err) {
      // the server is about to be deleted with its tmpfs anyway
      logger.warn("could not remove cloud /home secrets before stop", {
        vm_id: vm.id,
        role: volume.role,
        err: `${err}`,
      });
    }
  }
}

/** The provider stopped (deleted) the server: no instance may save until
 * the next one restores. */
export async function cloudHomeInstanceGone(vm_id: string): Promise<void> {
  await clearCloudVolumeInstances(vm_id);
}

/** The periodic save (every PUSH_INTERVAL_MS) of every volume this running
 * instance restored. A failed save is recorded on the volume (and shown);
 * it never stops or fails the VM. Returns per-role outcomes. */
export async function saveCloudHomeNow(
  vm: CloudHomeVm,
  target: ShellTarget,
  shell: VmShell = makeVmShell({
    ...target,
    vm_id: vm.id,
    generation: vm.instance_generation,
  }),
): Promise<Record<string, string>> {
  const ctx = await contextFor(vm, shell);
  const outcomes: Record<string, string> = {};
  for (const volume of await getVmCloudVolumes(vm.id)) {
    if (!cloudVolumePushAllowed(volume, ctx.vm.instance)) continue;
    const result = await pushCloudVolume(ctx, volume.role, "refresh");
    outcomes[volume.role] = result.ok
      ? result.unchanged
        ? "unchanged"
        : "saved"
      : result.reason;
  }
  logger.info("cloud /home periodic save", { vm_id: vm.id, outcomes });
  return outcomes;
}

/** Running cloud /home VMs whose home volume was last saved (or restored)
 * at least PUSH_INTERVAL_MS ago (after a failed save, retried at most
 * every 5 minutes). */
export async function cloudHomeVmsDueForSave(limit = 50): Promise<string[]> {
  const { rows } = await getPool().query(
    `SELECT vm.id
       FROM compute_vms vm
       JOIN compute_cloud_volumes v ON v.vm_id = vm.id AND v.role = 'home'
      WHERE vm.state = 'ready' AND vm.desired_state = 'running'
        AND vm.metadata->>'cloud_home' = 'true'
        AND v.state = 'ready' AND v.restored_instance IS NOT NULL
        -- after a failed save, retry at most every 5 minutes
        AND (v.error IS NULL OR v.updated_at < NOW() - interval '5 minutes')
        AND COALESCE(v.last_push_at, v.last_restore_at, 'epoch')
            < NOW() - ($1::int * interval '1 millisecond')
      ORDER BY COALESCE(v.last_push_at, v.last_restore_at, 'epoch')
      LIMIT $2`,
    [PUSH_INTERVAL_MS, limit],
  );
  return rows.map((row) => row.id);
}
