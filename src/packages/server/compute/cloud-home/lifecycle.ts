/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Cloud /home in a managed VM's lifecycle (called by the compute worker):
// - start: install sb-cloud (verified by sha256), then restore /home before
//   the VM is marked running; a failed restore fails the start (recorded on
//   the volume, counted, and not retried until the owner starts the VM
//   again), so the VM never runs with an empty /home;
// - stop: a ready server is deleted only after a confirmed final save of
//   its home volume by this instance (or the owner's explicit discard).
//   The user's SSH keys are revoked and their processes stopped first, so
//   nothing writes after the scan. A failed save throws CloudHomeStopError
//   (transient, or needing the owner: stale, repair, unsaved), and the
//   worker keeps the server (see policy.ts for the time budget);
// - after the provider deleted the server: no instance may save until the
//   next one restores.
//
// sb-cloud is a self-contained binary the hub has on disk
// (COCALC_SB_CLOUD_BINARY, or <data>/sb-cloud/sb-cloud), sent to the VM over
// the pinned SSH connection: no download from the VM, no release coupling.
// The hub sends it only if its sha256 is the pinned one (SB_CLOUD_SHA256, or
// the site setting managed_vm_home_sb_cloud_sha256): a binary replaced on
// the hub's disk is never sent to VMs, which hold R2 credentials and volume
// passwords, without an admin's explicit pin.

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { data } from "@cocalc/backend/data";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  MAX_PUSH_SKIP_MS,
  PUSH_INTERVAL_MS,
  SAVE_OVERDUE_MS,
  saveOverdueSql,
  STOP_PUSH_SLOW_RETRY_MS,
  timerPushDecision,
} from "./policy";
import { recordCloudVolumeEvent } from "./audit";
import { getCloudHomeConfig } from "./config";
import { vmHomePlacement } from "./buckets";
import {
  mapCloudRegionToR2Region,
  parseR2Region,
  type R2Region,
} from "@cocalc/util/consts/r2-regions";
import {
  pushCloudVolume,
  removeCloudVolumeSecrets,
  restoreCloudVolume,
  type CloudHomeContext,
  type CloudHomeOutcome,
  type VmShell,
} from "./run";
import {
  CHECKPOINT_BEING_WRITTEN_COMMAND,
  quiesceUserCommand,
  SB_CLOUD_BIN,
  SB_CLOUD_STATE_HOME,
} from "./sb-cloud";
import { readCloudVolumeHeadOnHub } from "./hub-head";
import {
  beginCloudHomeFinalSave,
  blockCloudHomeFinalSave,
  cancelCloudHomeFinalSave,
  cloudHomeSaveRequests,
  cloudVolumeEstimatedBytes,
  cloudVolumePushAllowed,
  finishCloudHomeSaveRequests,
  getVmCloudVolume,
  getVmCloudVolumes,
  recordCloudHomeFinalSaveAttempt,
  recordCloudVolumePushFailure,
  recordCloudVolumePushSkipped,
  recordCloudVolumeRestoreFailure,
  releaseCloudVolumeInstance,
  setCloudVolumeError,
  type CloudHomeStopBlock,
  type CloudVolume,
} from "./volumes";
import { makeVmShell, type VmShellTarget } from "./vm-ssh";
import { ComputeWorkLeaseLostError } from "../work-lease";

const logger = getLogger("server:compute:cloud-home:lifecycle");

export interface CloudHomeVm {
  id: string;
  owner_account_id: string;
  owning_bay_id: string;
  instance_generation: number;
  metadata?: Record<string, any> | null;
  /** the provider region the VM runs in */
  region?: string | null;
  /** when the VM last became ready (with /home restored) */
  ready_at?: Date | null;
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

/** The sha256 of the sb-cloud binary the hub may install on VMs: the
 * static (musl) build of sagebrush-agent main 2a7cff2 (cloud/), built
 * 2026-12-16. The site setting managed_vm_home_sb_cloud_sha256 overrides it
 * (see docs/managed-vm-cloud-home.md, "Installing sb-cloud"). */
export const SB_CLOUD_SHA256 =
  "5112683665b4418ceee3ee0935cb3ef06fadf04d08e94a9f8baa15ecfb0a636c";

const SHA256_RE = /^[0-9a-f]{64}$/;

/** The pinned sha256: the site setting if set, else SB_CLOUD_SHA256. A
 * setting that isn't a sha256 is an error, never ignored. */
export async function expectedSbCloudSha256(): Promise<string> {
  const settings = (await getServerSettings()) as Record<string, unknown>;
  const value = `${settings.managed_vm_home_sb_cloud_sha256 ?? ""}`
    .trim()
    .toLowerCase();
  if (!value) return SB_CLOUD_SHA256;
  if (!SHA256_RE.test(value)) {
    throw new SbCloudBinaryPinError(
      "the site setting managed_vm_home_sb_cloud_sha256 is not a sha256 (64 hex digits); an admin must fix it",
    );
  }
  return value;
}

/** The hub's sb-cloud binary isn't the pinned one: nothing is installed. */
export class SbCloudBinaryPinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SbCloudBinaryPinError";
  }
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

/** The hub's sb-cloud binary, only if its sha256 is the pinned one. */
export async function pinnedSbCloudBinary(): Promise<{
  bytes: Buffer;
  sha256: string;
}> {
  const expected = await expectedSbCloudSha256();
  const binary = await sbCloudBinary();
  if (binary.sha256 !== expected) {
    logger.error(
      "cloud /home: the hub's sb-cloud binary is not the pinned one",
      {
        path: sbCloudBinaryPath(),
        sha256: binary.sha256,
        expected,
      },
    );
    throw new SbCloudBinaryPinError(
      `the sb-cloud binary on the hub (${sbCloudBinaryPath()}, sha256 ${binary.sha256.slice(0, 12)}…) is not the pinned one (${expected.slice(0, 12)}…), so it was not installed. An admin must install the pinned binary, or pin this one in the site setting managed_vm_home_sb_cloud_sha256.`,
    );
  }
  return binary;
}

/** Commands (as the VM user, with passwordless sudo) to install sb-cloud
 * from stdin, accepted only if its sha256 matches. */
export function installSbCloudCommands(sha256: string): {
  check: string;
  install: string;
  stateDirs: string;
} {
  if (!SHA256_RE.test(sha256)) throw new Error("invalid sha256");
  return {
    check: `test "$(sha256sum ${SB_CLOUD_BIN} 2>/dev/null | cut -d' ' -f1)" = ${sha256}`,
    install: `sudo -n sh -c 'set -e; t=$(mktemp /usr/local/bin/.sb-cloud.XXXXXX); cat > "$t"; echo "${sha256}  $t" | sha256sum -c --quiet - || { rm -f "$t"; exit 1; }; chmod 0755 "$t"; mv -f "$t" ${SB_CLOUD_BIN}'`,
    stateDirs: `sudo -n install -d -m 0700 -o "$(id -un)" -g "$(id -gn)" ${SB_CLOUD_STATE_HOME} ${SB_CLOUD_STATE_HOME}/home ${SB_CLOUD_STATE_HOME}/ckpt ${SB_CLOUD_STATE_HOME}/base`,
  };
}

/** Install the pinned sb-cloud on the VM (if it isn't there already).
 * Refuses, before touching the VM, when the hub's binary isn't pinned. */
export async function ensureSbCloudInstalled(shell: VmShell): Promise<void> {
  const binary = await pinnedSbCloudBinary();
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

/** The R2 region of a VM's cloud /home: the one chosen at creation
 * (metadata.cloud_home_region), else the one nearest the VM's provider
 * region. Only used to place a new volume; an existing volume's region is the
 * one recorded on its row. */
export function cloudHomeRegion(
  vm: Pick<CloudHomeVm, "metadata" | "region">,
): R2Region {
  return (
    parseR2Region(vm.metadata?.cloud_home_region) ??
    mapCloudRegionToR2Region(vm.region)
  );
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
    // a new volume goes to its region's verified bucket; asked only when the
    // volume doesn't exist yet (an existing one keeps its recorded bucket)
    placement: () =>
      vmHomePlacement(
        { prefix: config.bucketPrefix, accountId: config.r2.account_id },
        cloudHomeRegion(vm),
      ),
    shell,
    // R2's HEAD as the hub reads it: the restore decision, and every save's
    // confirmation (never only the VM's word)
    hubHead: (volume) => readCloudVolumeHeadOnHub(volume, vm.id),
  };
}

/** The storage cap per volume (site setting managed_vm_home_max_volume_gb,
 * default 200 GB), in bytes. */
export async function cloudHomeVolumeCapBytes(): Promise<number> {
  const settings = (await getServerSettings()) as Record<string, unknown>;
  const gb = Number(settings.managed_vm_home_max_volume_gb ?? 200);
  return (Number.isFinite(gb) && gb > 0 ? gb : 200) * 1e9;
}

export type ShellTarget = Omit<VmShellTarget, "vm_id" | "generation">;

/** Restoring /home failed: the VM must not become ready, and isn't retried
 * until the owner starts it again. */
export class CloudHomeRestoreError extends Error {
  constructor(
    message: string,
    /** failed restores since the last successful one */
    readonly failures: number,
  ) {
    super(message);
    this.name = "CloudHomeRestoreError";
  }
}

/** Restore /home on a started VM. Throws CloudHomeRestoreError if it can't
 * (the failure is recorded and counted on the home volume): the VM must not
 * become ready with an empty /home. A restore that already failed on this
 * instance is not tried again. */
export async function startCloudHome(
  vm: CloudHomeVm,
  target: ShellTarget,
  shell: VmShell = makeVmShell({
    ...target,
    vm_id: vm.id,
    generation: vm.instance_generation,
  }),
): Promise<void> {
  const instance = cloudHomeInstance(vm);
  const home = await getVmCloudVolume(vm.id, "home");
  // already restored by this instance (markReady runs again on a running
  // VM): never pull again over the user's live /home
  if (home && cloudVolumePushAllowed(home, instance)) return;
  if (home?.restore_failed_instance === instance) {
    throw new CloudHomeRestoreError(
      `Restoring /home failed on this server; start the VM again to retry. ${home.error ?? ""}`.trim(),
      home.restore_failures,
    );
  }
  const started = Date.now();
  let result: CloudHomeOutcome;
  try {
    const ctx = await contextFor(vm, shell);
    await ensureSbCloudInstalled(shell);
    result = await restoreCloudVolume(ctx, "home");
  } catch (err) {
    result = {
      ok: false,
      reason: "error",
      message: `${(err as Error)?.message ?? err}`,
    };
  }
  if (!result.ok) {
    const message = `Restoring /home failed: ${result.message}`;
    const volume = home ?? (await getVmCloudVolume(vm.id, "home"));
    const failures = volume
      ? await recordCloudVolumeRestoreFailure({
          id: volume.id,
          instance,
          error: message,
          repair: result.reason === "head-problem",
        })
      : 0;
    logger.warn("cloud /home restore failed", {
      vm_id: vm.id,
      instance,
      reason: result.reason,
      failures,
    });
    throw new CloudHomeRestoreError(message, failures);
  }
  logger.info("cloud /home restored", {
    vm_id: vm.id,
    instance,
    ms: Date.now() - started,
  });
}

/** Why a final save before stop failed:
 * - transient: retried within the time budget (then the owner is told);
 * - stale: someone else saved the volume (exit 3): needs the owner;
 * - repair: the volume's HEAD needs an operator (exit 5): needs the owner;
 * - unsaved: this ready server's copy can't be saved at all (no record
 *   that it restored the volume, no address): needs the owner. */
export type CloudHomeStopFailureKind =
  | "transient"
  | "stale"
  | "repair"
  | "unsaved";

export class CloudHomeStopError extends Error {
  constructor(
    message: string,
    readonly kind: CloudHomeStopFailureKind,
    /** when this instance's final save was first attempted */
    readonly stopRequestedAt: Date,
    /** already waiting for the owner: nothing was attempted */
    readonly waiting = false,
  ) {
    super(message);
    this.name = "CloudHomeStopError";
  }
}

export type CloudHomeFinalSaveResult =
  /** every volume this instance held was saved */
  | { outcome: "saved"; roles: string[] }
  /** nothing of the user's is on this server */
  | {
      outcome: "nothing";
      reason: "never-ready" | "released" | "no-volume" | "deleted";
    }
  /** the owner chose to discard what wasn't saved */
  | {
      outcome: "discarded";
      by: string | null;
      last_saved_at: Date | null;
    }
  /** the server is gone and its copy wasn't saved */
  | { outcome: "lost"; last_saved_at: Date | null }
  /** the stop no longer holds (e.g. the owner started the VM again):
   * nothing was done */
  | { outcome: "cancelled" };

export type FinalSavePlan =
  | { action: "save" }
  | { action: "discard" }
  | { action: "lost" }
  | {
      action: "nothing";
      reason: "never-ready" | "released" | "no-volume" | "deleted";
    }
  | { action: "error"; message: string };

/** What the final save before stop must do (pure). A ready instance's home
 * volume is mandatory: a missing record that it restored /home, or a
 * missing address, is an error (the server is kept), never a silent skip.
 * Only a server that never became ready, whose copy was already saved
 * (released), or whose volume the owner deleted, has nothing to save. */
export function finalSavePlan(opts: {
  home?: Pick<
    CloudVolume,
    | "restored_instance"
    | "last_restored_instance"
    | "released_instance"
    | "stop_instance"
    | "discard_requested_at"
    | "state"
  >;
  instance: string;
  /** this instance became ready (or that can't be ruled out) */
  instanceReady: boolean;
  /** the server is known to be gone (deleted by the provider or by us) */
  serverGone: boolean;
  hasAddress: boolean;
}): FinalSavePlan {
  const { home, instance, instanceReady, serverGone, hasAddress } = opts;
  if (!home) {
    return instanceReady && !serverGone
      ? {
          action: "error",
          message:
            "this VM keeps /home in cloud storage, but its home volume has no record",
        }
      : { action: "nothing", reason: "no-volume" };
  }
  // the owner deleted the volume (crypto-shredded): nothing can be saved
  // into it any more, and nothing is wanted
  if (home.state === "deleting")
    return { action: "nothing", reason: "deleted" };
  const held = home.restored_instance === instance;
  if (
    (held || home.last_restored_instance === instance) &&
    home.stop_instance === instance &&
    home.discard_requested_at
  ) {
    return { action: "discard" };
  }
  if (held) {
    if (!instanceReady) {
      return hasAddress && !serverGone
        ? { action: "save" }
        : { action: "nothing", reason: "never-ready" };
    }
    if (serverGone) return { action: "lost" };
    if (!hasAddress) {
      return {
        action: "error",
        message:
          "the VM's server has no address recorded, so /home can't be saved",
      };
    }
    return { action: "save" };
  }
  if (home.released_instance === instance) {
    return { action: "nothing", reason: "released" };
  }
  if (!instanceReady) return { action: "nothing", reason: "never-ready" };
  if (serverGone) return { action: "lost" };
  return {
    action: "error",
    message:
      home.last_restored_instance === instance
        ? "the hub's record that this server restored /home is missing, so /home can't be saved safely"
        : "this server has no record of restoring /home, so it can't be saved",
  };
}

/** Whether this instance became ready (from its instance row; if the row
 * can't tell, conservatively yes), and whether it is known to be gone (its
 * server deleted at a stop, or ended). */
async function instanceFacts(
  vm: CloudHomeVm,
): Promise<{ ready: boolean; gone: boolean }> {
  const { rows } = await getPool().query(
    `SELECT created_at, ready_at, stopped_at, deleted_at
       FROM compute_vm_instances WHERE vm_id=$1 AND generation=$2`,
    [vm.id, vm.instance_generation],
  );
  const row = rows[0];
  if (!row) return { ready: true, gone: false };
  const ready =
    !!row.ready_at ||
    // the VM row is marked ready before its instance row
    (!!vm.ready_at &&
      !!row.created_at &&
      new Date(vm.ready_at).valueOf() >= new Date(row.created_at).valueOf());
  return { ready, gone: !!row.stopped_at || !!row.deleted_at };
}

function stopFailureKind(
  outcome: Exclude<CloudHomeOutcome, { ok: true }>,
): CloudHomeStopFailureKind {
  switch (outcome.reason) {
    case "stale":
      return "stale";
    case "head-problem":
    case "head-behind":
      return "repair";
    case "not-restored":
      return "unsaved";
    default:
      return "transient";
  }
}

const KIND_ORDER: CloudHomeStopFailureKind[] = [
  "transient",
  "unsaved",
  "repair",
  "stale",
];

const BLOCK_KIND: Record<CloudHomeStopBlock, CloudHomeStopFailureKind> = {
  stale: "stale",
  repair: "repair",
  unsaved: "unsaved",
  budget: "transient",
};

/** The final save before the server is deleted. Resolves only when nothing
 * the user may have changed on this server is left unsaved (or the owner
 * chose to discard it, or the server is known gone); otherwise throws
 * CloudHomeStopError and the caller must keep the server. */
export async function saveCloudHomeBeforeStop(
  vm: CloudHomeVm,
  target: ShellTarget | undefined,
  opts: {
    /** the hub's controller key: the only one left on the VM for the save */
    controllerPublicKey?: string;
    /** the provider confirmed the server is gone */
    serverGone?: boolean;
    /** called once a save is really attempted, right before the user is
     * quiesced: the caller re-checks the stop's intent and records the
     * stopping transition atomically, under the lock a start takes. False:
     * a start (or another change) came first, and nothing is done to the
     * server ("cancelled"). After it returns true, a start no longer
     * cancels this stop (it becomes a restart after it). */
    onSaving?: () => Promise<boolean | void>;
    /** whether the stop still holds (re-checked under the lock a start
     * takes) right before anything is done to the server: quiescing its
     * user, saving, or deleting it unsaved */
    stillWanted?: () => Promise<boolean>;
    shell?: VmShell;
  } = {},
): Promise<CloudHomeFinalSaveResult> {
  const instance = cloudHomeInstance(vm);
  const home = await beginCloudHomeFinalSave(vm.id, instance);
  const stopRequestedAt = home?.stop_requested_at ?? new Date();
  const facts = await instanceFacts(vm);
  const plan = finalSavePlan({
    home,
    instance,
    instanceReady: facts.ready,
    serverGone: !!opts.serverGone || facts.gone,
    hasAddress: !!target?.host,
  });
  if (
    plan.action !== "error" &&
    opts.stillWanted &&
    !(await opts.stillWanted())
  ) {
    return { outcome: "cancelled" };
  }
  switch (plan.action) {
    case "nothing":
      await releaseCloudVolumeInstance(vm.id, instance);
      return { outcome: "nothing", reason: plan.reason };
    case "discard":
      await releaseCloudVolumeInstance(vm.id, instance);
      await setCloudVolumeError(
        home!.id,
        `Changes to /home since ${home!.last_push_at?.toISOString() ?? "the last save"} were discarded at the owner's request when the VM stopped`,
      );
      logger.warn(
        "cloud /home: unsaved changes discarded at stop by the owner",
        {
          vm_id: vm.id,
          instance,
          by: home!.discard_requested_by,
        },
      );
      return {
        outcome: "discarded",
        by: home!.discard_requested_by,
        last_saved_at: home!.last_push_at,
      };
    case "lost":
      await releaseCloudVolumeInstance(vm.id, instance);
      if (home) {
        await setCloudVolumeError(
          home.id,
          `The VM's server was gone before /home could be saved: changes since ${home.last_push_at?.toISOString() ?? "the last save"} are lost`,
        );
      }
      logger.warn("cloud /home: server gone before its final save", {
        vm_id: vm.id,
        instance,
      });
      return { outcome: "lost", last_saved_at: home?.last_push_at ?? null };
    case "error":
      throw new CloudHomeStopError(
        `Couldn't save /home before stopping, so the VM was not stopped: ${plan.message}`,
        "unsaved",
        stopRequestedAt,
      );
  }
  // a save: unless the owner was already asked to decide
  const blocked = home?.stop_blocked;
  if (
    blocked &&
    (blocked !== "budget" ||
      (home.stop_attempt_at &&
        Date.now() - home.stop_attempt_at.valueOf() < STOP_PUSH_SLOW_RETRY_MS))
  ) {
    throw new CloudHomeStopError(
      home.error ?? "saving /home before stopping waits for the owner",
      BLOCK_KIND[blocked],
      stopRequestedAt,
      true,
    );
  }
  const shell =
    opts.shell ??
    makeVmShell({
      ...target!,
      vm_id: vm.id,
      generation: vm.instance_generation,
    });
  const failures: string[] = [];
  let kind: CloudHomeStopFailureKind | undefined;
  const fail = (k: CloudHomeStopFailureKind, message: string) => {
    failures.push(message);
    if (!kind || KIND_ORDER.indexOf(k) > KIND_ORDER.indexOf(kind)) kind = k;
  };
  const saved: string[] = [];
  let volumes: CloudVolume[] = [];
  let ctx: CloudHomeContext | undefined;
  // the owner's "Save /home now" requests made before it: covered by it
  const requests = await cloudHomeSaveRequests(vm.id);
  try {
    await recordCloudHomeFinalSaveAttempt(vm.id, instance);
    ctx = await contextFor(vm, shell);
    // the handoff: from here on the stop goes through (checked and
    // recorded atomically, after every preparation above)
    if ((await opts.onSaving?.()) === false) return { outcome: "cancelled" };
    // nothing of the user's may write after the scan
    if (opts.controllerPublicKey) {
      const quiesced = await shell.run(
        quiesceUserCommand(opts.controllerPublicKey),
        { timeoutMs: 60_000 },
      );
      if (quiesced.exit_code !== 0) {
        throw new Error(
          `could not stop the user's processes before saving: ${quiesced.stderr.trim().slice(-300)}`,
        );
      }
    }
    volumes = await getVmCloudVolumes(vm.id);
    for (const volume of volumes) {
      // Only home is saved before a stop. A VM's start restores only home
      // (startCloudHome), so no other role is ever pushable from a VM, and
      // the stop's outcome, including an owner block and its repair tag
      // (worker.ts cloudHomeStopNotDone), is home's alone: another role
      // can't block the stop, or hold home for a repair of its own.
      if (volume.role !== "home") {
        if (cloudVolumePushAllowed(volume, instance)) {
          logger.warn("cloud /home: a non-home volume is not saved at stop", {
            vm_id: vm.id,
            role: volume.role,
          });
        }
        continue;
      }
      // (home is mandatory: the plan checked this instance holds it)
      if (!cloudVolumePushAllowed(volume, instance)) {
        if (volume.role === "home") {
          fail("unsaved", "home: this server no longer holds the volume");
        }
        continue;
      }
      const result = await pushCloudVolume(ctx, volume.role, "stop");
      if (!result.ok) {
        fail(stopFailureKind(result), `${volume.role}: ${result.message}`);
        continue;
      }
      saved.push(volume.role);
      logger.info("cloud /home saved before stop", {
        vm_id: vm.id,
        role: volume.role,
        unchanged: !!result.unchanged,
        ms: result.ms,
      });
    }
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    fail("transient", `${(err as Error)?.message ?? err}`);
  }
  if (!saved.includes("home") && !failures.length) {
    fail("unsaved", "home: no confirmed save");
  }
  if (kind) {
    throw new CloudHomeStopError(
      `Couldn't save /home before stopping, so the VM was not stopped (stopping would lose changes since the last save). ${failures.join("; ")}`,
      kind,
      stopRequestedAt,
    );
  }
  // every copy is saved: this instance may not push any more
  await releaseCloudVolumeInstance(vm.id, instance);
  await finishCloudHomeSaveRequests(vm.id, requests.seq, true);
  for (const volume of volumes) {
    try {
      await removeCloudVolumeSecrets(ctx!, volume);
    } catch (err) {
      // the server is about to be deleted with its tmpfs anyway
      logger.warn("could not remove cloud /home secrets before stop", {
        vm_id: vm.id,
        role: volume.role,
        err: `${err}`,
      });
    }
  }
  return { outcome: "saved", roles: saved };
}

/** When this instance's final save was first attempted (its time budget
 * counts from then): recorded now if it wasn't yet, e.g. when what failed
 * came before the save itself (the controller identity). */
export async function cloudHomeFinalSaveStartedAt(
  vm: CloudHomeVm,
): Promise<Date> {
  const home = await beginCloudHomeFinalSave(vm.id, cloudHomeInstance(vm));
  return home?.stop_requested_at ?? new Date();
}

/** The final save waits for the owner: recorded on the home volume (shown,
 * with the reason). Returns true when newly waiting for this reason (the
 * caller notifies the owner once). */
export async function cloudHomeStopWaitsForOwner(
  vm: CloudHomeVm,
  block: CloudHomeStopBlock,
  message: string,
): Promise<boolean> {
  return await blockCloudHomeFinalSave(
    vm.id,
    cloudHomeInstance(vm),
    block,
    message,
  );
}

/** A VM whose stop was pending (its final save failing) runs again at the
 * owner's request: drop the final save's state. Returns true if there was
 * one: the user's SSH keys (revoked for the save) must be restored. */
export async function cloudHomeStopCancelled(
  vm: CloudHomeVm,
): Promise<boolean> {
  return await cancelCloudHomeFinalSave(vm.id, cloudHomeInstance(vm));
}

/** The provider deleted the server: no instance may save until the next
 * one restores (normally released already by the final save). */
export async function cloudHomeInstanceGone(vm: CloudHomeVm): Promise<void> {
  await releaseCloudVolumeInstance(vm.id, cloudHomeInstance(vm));
}

/** A periodic save failed before any volume's own push recorded it (e.g.
 * the site config, the SSH identity or the VM's shell): recorded on the
 * home volume, never on the VM. */
export async function recordCloudHomeSaveError(
  vm_id: string,
  message: string,
): Promise<void> {
  const home = await getVmCloudVolume(vm_id, "home");
  if (home) await recordCloudVolumePushFailure(home.id, message);
  // the owner's requests waiting for this save: it failed
  const requests = await cloudHomeSaveRequests(vm_id);
  if (requests.pending) {
    await finishCloudHomeSaveRequests(vm_id, requests.seq, false);
  }
}

async function checkpointBeingWritten(shell: VmShell): Promise<boolean> {
  try {
    const r = await shell.run(CHECKPOINT_BEING_WRITTEN_COMMAND, {
      timeoutMs: 30_000,
    });
    return r.exit_code === 0;
  } catch {
    return false;
  }
}

/** A save of every volume this running instance restored: periodic
 * ("timer", every PUSH_INTERVAL_MS; deferred while a checkpoint is being
 * written, for at most an hour) or asked for by the owner ("user", never
 * deferred). A failed save is recorded on the volume (and shown); it never
 * stops or fails the VM. Returns per-role outcomes. */
export async function saveCloudHomeNow(
  vm: CloudHomeVm,
  target: ShellTarget,
  shell: VmShell = makeVmShell({
    ...target,
    vm_id: vm.id,
    generation: vm.instance_generation,
  }),
  opts: { trigger?: "timer" | "user" } = {},
): Promise<Record<string, string>> {
  // the owner's requests made so far are covered by this save (it reads
  // /home after this); one still waiting makes it the owner's save, even
  // if it was queued as a periodic one: never deferred for a checkpoint
  const requests = await cloudHomeSaveRequests(vm.id);
  const trigger =
    opts.trigger === "user" || requests.pending ? "user" : "timer";
  let homeOk = false;
  try {
    const outcomes = await saveVolumesNow(vm, shell, trigger);
    homeOk = outcomes.home === "saved" || outcomes.home === "unchanged";
    return outcomes;
  } finally {
    if (requests.pending) {
      await finishCloudHomeSaveRequests(vm.id, requests.seq, homeOk);
    }
  }
}

async function saveVolumesNow(
  vm: CloudHomeVm,
  shell: VmShell,
  trigger: "timer" | "user",
): Promise<Record<string, string>> {
  const ctx = await contextFor(vm, shell);
  const instance = ctx.vm.instance;
  const volumes = (await getVmCloudVolumes(vm.id)).filter((v) =>
    cloudVolumePushAllowed(v, instance),
  );
  const capBytes = volumes.length ? await cloudHomeVolumeCapBytes() : 0;
  const checkpoint =
    trigger === "timer" && volumes.length > 0
      ? await checkpointBeingWritten(shell)
      : false;
  const outcomes: Record<string, string> = {};
  const now = Date.now();
  for (const volume of volumes) {
    // HEAD needs the hub's repair: no save (periodic or the owner's) until
    // its confirmed repair clears it; the final save at stop is separate
    if (trigger === "user" && volume.repair_required_at != null) {
      outcomes[volume.role] = "skipped: repair";
      continue;
    }
    if (trigger === "timer") {
      const decision = timerPushDecision(
        {
          role: volume.role,
          restored: true,
          repairRequired: volume.repair_required_at != null,
          lastPushAt: (
            volume.last_push_at ?? volume.last_restore_at
          )?.valueOf(),
          skippingSince: volume.push_skipped_since?.valueOf(),
        },
        { now, checkpointBeingWritten: checkpoint },
      );
      if (!decision.push) {
        if (decision.reason === "checkpoint") {
          await recordCloudVolumePushSkipped(volume.id);
        }
        outcomes[volume.role] = `skipped: ${decision.reason}`;
        continue;
      }
      if (decision.forced) {
        logger.warn(
          "cloud /home: saving while a checkpoint is being written (skipped for an hour)",
          { vm_id: vm.id, role: volume.role },
        );
      }
    }
    // the storage cap: no more periodic or owner-requested saves once the
    // volume is estimated above it (the final save at stop still runs)
    if (cloudVolumeEstimatedBytes(volume) > capBytes) {
      const gb = Math.round(capBytes / 1e9);
      await recordCloudVolumePushFailure(
        volume.id,
        `/home in cloud storage is over this site's ${gb} GB cap per volume (saved history included), so it isn't saved while the VM runs; stopping the VM still saves it. Ask support to raise the cap.`,
      );
      outcomes[volume.role] = "over-cap";
      continue;
    }
    const result = await pushCloudVolume(ctx, volume.role, "refresh");
    outcomes[volume.role] = result.ok
      ? result.unchanged
        ? "unchanged"
        : "saved"
      : result.reason;
  }
  logger.info("cloud /home save", { vm_id: vm.id, trigger, outcomes });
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
        -- HEAD needs the hub's repair: no periodic save until it's done
        AND v.repair_required_at IS NULL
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

/** The message put on a home volume whose saves are overdue (when it has
 * no error of its own already). */
export const SAVE_OVERDUE_MESSAGE = `/home has not been saved successfully for over ${Math.round(SAVE_OVERDUE_MS / 60_000)} minutes; changes since the last save would be lost if this server failed`;

/** Running VMs whose /home hasn't been saved successfully for more than two
 * periodic intervals (policy.ts, saveOverdueSql): loudly, since work is at
 * risk: logged at error level, a durable audit event (at most one per
 * volume every 15 minutes), and the volume's error (shown to the owner)
 * unless a failed save already put its own there. The owner's status also
 * says save_overdue (status.ts). Returns the VM ids flagged. */
let lastOverdueCheck = 0;
export async function flagOverdueCloudHomeSaves({
  limit = 100,
  minIntervalMs = 60_000,
}: { limit?: number; minIntervalMs?: number } = {}): Promise<string[]> {
  // (called from the worker's 2 s sweep)
  if (Date.now() - lastOverdueCheck < minIntervalMs) return [];
  lastOverdueCheck = Date.now();
  const { rows } = await getPool().query(
    `SELECT vm.id AS vm_id, v.id AS volume_id, v.error IS NULL AS no_error,
            vm.id || ':g' || vm.instance_generation AS instance,
            EXTRACT(EPOCH FROM NOW() - COALESCE(GREATEST(v.last_push_at, v.last_restore_at), NOW()))::int AS since_s
       FROM compute_vms vm
       JOIN compute_cloud_volumes v ON v.vm_id = vm.id AND v.role = 'home'
      WHERE vm.metadata->>'cloud_home' = 'true'
        AND ${saveOverdueSql("$1", "$2")}
      LIMIT $3`,
    [SAVE_OVERDUE_MS, MAX_PUSH_SKIP_MS, limit],
  );
  for (const row of rows) {
    if (row.no_error) {
      await getPool().query(
        `UPDATE compute_cloud_volumes SET error=$2
          WHERE id=$1 AND error IS NULL`,
        [row.volume_id, SAVE_OVERDUE_MESSAGE],
      );
    }
    let recorded = true;
    try {
      recorded = await recordCloudVolumeEvent({
        volume_id: row.volume_id,
        action: "cloud_home_save_overdue",
        status: "failure",
        actor_kind: "worker",
        sampled: true,
        details: {
          vm_id: row.vm_id,
          instance: row.instance,
          seconds_since_last_save: row.since_s,
        },
      });
    } catch {
      // logged below instead
    }
    // as often as the audit event (every 15 minutes while it lasts)
    if (recorded) {
      logger.error("cloud /home: no successful save for too long", {
        vm_id: row.vm_id,
        volume_id: row.volume_id,
        seconds_since_last_save: row.since_s,
      });
    }
  }
  return rows.map((row) => `${row.vm_id}`);
}
