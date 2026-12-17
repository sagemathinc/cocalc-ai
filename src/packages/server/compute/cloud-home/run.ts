/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Restoring and pushing one cloud /home volume of a managed VM. The VM is
// reached through an injected shell (the worker's SSH to the VM), so these
// steps are tested without a VM. Each operation:
// 1. mints a fresh prefix-scoped credential (logged, never the secret);
// 2. writes it and the volume password to the VM's tmpfs with the checked
//    writer (stdin only);
// 3. runs sb-cloud as the VM user, never with --force;
// 4. records the result in compute_cloud_volumes, whose SQL refuses a push
//    from an instance that didn't complete its own restore, or one not on
//    top of the confirmed HEAD.

import {
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
  type CloudHomeCredentialReason,
  type CloudHomeR2Parent,
  type MintedCloudHomeCredentials,
} from "./credentials";
import {
  classifySbCloudResult,
  finishCkptRestoreCommand,
  HOME_SCRUB_COMMAND,
  parseSbCloudProgress,
  type SbCloudProgress,
  pushConfirmed,
  sbCloudCommand,
  type CloudVolumeRole,
} from "./sb-cloud";
import {
  parseVmSecretsResult,
  removeVmSecretsCommand,
  vmSecretsInput,
  writeVmSecretsCommand,
} from "./vm-secrets";
import {
  cloudVolumePushAllowed,
  ensureCloudVolume,
  getCloudVolumePassword,
  getVmCloudVolume,
  recordCloudVolumeInitialized,
  recordCloudVolumePush,
  recordCloudVolumePushFailure,
  recordCloudVolumeRestore,
  recordCloudVolumeUnchangedPush,
  setCloudVolumeError,
  type CloudVolume,
} from "./volumes";

export interface VmShellResult {
  exit_code: number;
  stdout: string;
  stderr: string;
}

/** Runs a shell command on the VM as its user. */
export interface VmShell {
  run(
    command: string,
    opts?: {
      stdin?: string | Buffer;
      timeoutMs?: number;
      onStderr?: (chunk: string) => void;
    },
  ): Promise<VmShellResult>;
}

async function scrubHome(ctx: CloudHomeContext): Promise<void> {
  const r = await ctx.shell.run(HOME_SCRUB_COMMAND, {
    timeoutMs: SECRETS_TIMEOUT_MS,
  });
  if (r.exit_code !== 0) {
    throw new Error(
      `could not remove SSH host keys from /home: ${r.stderr.trim().slice(-300)}`,
    );
  }
}

export interface CloudHomeContext {
  vm: {
    id: string;
    owner_account_id: string;
    owning_bay_id: string;
    /** this provider instance of the VM, e.g. `<vm id>:g<generation>` */
    instance: string;
  };
  r2: CloudHomeR2Parent;
  bucket: string;
  shell: VmShell;
  /** progress of the running sb-cloud command, parsed (numbers and phase
   * names only): sb-cloud's raw output is never handed out, since it may
   * contain secrets */
  onProgress?: (progress: SbCloudProgress) => void;
}

export type CloudHomeOutcome =
  | {
      ok: true;
      unchanged?: boolean;
      /** a push: how long it took (recorded on the volume) */
      ms?: number;
    }
  | {
      ok: false;
      reason:
        | "not-restored"
        | "read-only"
        | "stale"
        | "head-problem"
        | "head-behind"
        | "credentials-expired"
        | "error";
      message: string;
    };

// A restore of 30 GB takes minutes; a push of a new 8 GB checkpoint ~100 s.
const RESTORE_TIMEOUT_MS = 2 * 60 * 60_000;
const PUSH_TIMEOUT_MS = 60 * 60_000;
const SECRETS_TIMEOUT_MS = 30_000;

// The last credential put on each VM volume, to log its retirement when it
// is replaced or removed (best effort: in-memory, per worker process).
const lastCredential = new Map<
  string,
  Pick<
    MintedCloudHomeCredentials,
    "access_key_id" | "expires_at" | "credential_id"
  >
>();

async function installCredentials(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  reason: CloudHomeCredentialReason,
): Promise<void> {
  const minted = await mintCloudVolumeCredentials({
    r2: ctx.r2,
    bucket: volume.bucket,
    volume_id: volume.id,
    role: volume.role,
    vm_id: ctx.vm.id,
    reason,
  });
  const password = await getCloudVolumePassword(volume);
  const result = await ctx.shell.run(writeVmSecretsCommand(volume.role), {
    stdin: vmSecretsInput({
      account_id: ctx.r2.account_id,
      credentials: minted,
      password,
    }),
    timeoutMs: SECRETS_TIMEOUT_MS,
  });
  const parsed = parseVmSecretsResult(result.stdout);
  if (result.exit_code !== 0 || !parsed.ok) {
    throw new Error(
      `could not put the volume's credentials on the VM: ${parsed.error ?? `exit ${result.exit_code}`}`,
    );
  }
  retirePrevious(ctx, volume, reason);
  lastCredential.set(key(ctx, volume.role), minted);
}

function key(ctx: CloudHomeContext, role: CloudVolumeRole): string {
  return `${ctx.vm.id}:${role}`;
}

function retirePrevious(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  reason: CloudHomeCredentialReason,
): void {
  const previous = lastCredential.get(key(ctx, volume.role));
  if (!previous) return;
  lastCredential.delete(key(ctx, volume.role));
  retireCloudVolumeCredentials({
    credentials: previous,
    parent_access_key_id: ctx.r2.parent_access_key_id,
    bucket: volume.bucket,
    volume_id: volume.id,
    role: volume.role,
    vm_id: ctx.vm.id,
    reason,
  });
}

function failure(
  reason: Exclude<CloudHomeOutcome, { ok: true }>["reason"],
  message: string,
): CloudHomeOutcome {
  return { ok: false, reason, message };
}

/** Turns sb-cloud's stderr chunks into parsed progress for the caller,
 * keeping only a bounded partial line. */
function progressListener(
  ctx: CloudHomeContext,
): ((chunk: string) => void) | undefined {
  const onProgress = ctx.onProgress;
  if (!onProgress) return undefined;
  let buffer = "";
  return (chunk) => {
    const { latest, rest } = parseSbCloudProgress(buffer + chunk);
    buffer = rest.slice(-64_000);
    if (latest) {
      onProgress({
        phase: latest.phase,
        files_done: latest.files_done,
        files_total: latest.files_total,
        bytes_done: latest.bytes_done,
        bytes_total: latest.bytes_total,
        bytes_per_second: latest.bytes_per_second,
        end: latest.end,
        done: latest.done,
        exit_code: latest.exit_code,
        bytes: latest.bytes,
      });
    }
  };
}

async function sbCloud(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  op: "init" | "pull" | "push",
  timeoutMs: number,
) {
  const result = await ctx.shell.run(
    sbCloudCommand({
      op,
      role: volume.role,
      bucket: volume.bucket,
      name: volume.id,
      vmId: ctx.vm.id,
    }),
    { timeoutMs, onStderr: progressListener(ctx) },
  );
  const { latest } = parseSbCloudProgress(`${result.stderr}\n`);
  return {
    ...classifySbCloudResult(result),
    bytes: latest?.done ? latest.bytes : undefined,
  };
}

/** Restore one volume on this VM instance (creating its repository the
 * first time). Only after this returns ok may the instance push it. */
export async function restoreCloudVolume(
  ctx: CloudHomeContext,
  role: CloudVolumeRole,
): Promise<CloudHomeOutcome> {
  let volume = await ensureCloudVolume({
    vm_id: ctx.vm.id,
    owner_account_id: ctx.vm.owner_account_id,
    owning_bay_id: ctx.vm.owning_bay_id,
    role,
    bucket: ctx.bucket,
  });
  try {
    await installCredentials(ctx, volume, "start");
    if (volume.state === "new") {
      const init = await sbCloud(ctx, volume, "init", PUSH_TIMEOUT_MS);
      if (init.kind !== "ok") {
        return await recordFailure(volume, init);
      }
      await recordCloudVolumeInitialized(volume.id);
      volume = (await getVmCloudVolume(ctx.vm.id, role))!;
    }
    let head: { snapshot: string | null; generation: number | null } = {
      snapshot: null,
      generation: null,
    };
    // Never pushed: nothing to pull. (If a push happened that the hub never
    // recorded, the first push from this empty tree has no base and exits
    // 3 instead of overwriting it.)
    if (volume.head_generation != null) {
      const pull = await sbCloud(ctx, volume, "pull", RESTORE_TIMEOUT_MS);
      if (pull.kind !== "ok") return await recordFailure(volume, pull);
      if (pull.head?.generation == null || !pull.head.snapshot) {
        return await recordFailure(volume, {
          kind: "error",
          message: "sb-cloud pull reported no HEAD",
        });
      }
      head = { snapshot: pull.head.snapshot, generation: pull.head.generation };
      if (role === "ckpt") {
        // the staging directory becomes ~/ckpt only after a complete pull
        const done = await ctx.shell.run(finishCkptRestoreCommand(), {
          timeoutMs: SECRETS_TIMEOUT_MS,
        });
        if (done.exit_code !== 0) {
          return await recordFailure(volume, {
            kind: "error",
            message: `could not move the restored checkpoints into place: ${done.stderr.trim().slice(-500)}`,
          });
        }
      }
    }
    if (role === "home") await scrubHome(ctx);
    const recorded = await recordCloudVolumeRestore({
      id: volume.id,
      instance: ctx.vm.instance,
      head_snapshot: head.snapshot,
      head_generation: head.generation,
    });
    if (recorded === "head-behind") {
      const message = `the saved /home in R2 (generation ${head.generation ?? "none"}) is older than the last confirmed save (generation ${volume.head_generation}); not using it`;
      await setCloudVolumeError(volume.id, message);
      return failure("head-behind", message);
    }
    if (recorded !== "recorded") {
      return failure("error", "the volume is not ready");
    }
    return { ok: true };
  } catch (err) {
    const message = `${(err as Error)?.message ?? err}`;
    await setCloudVolumeError(volume.id, message);
    return failure("error", message);
  }
}

async function recordFailure(
  volume: CloudVolume,
  outcome: ReturnType<typeof classifySbCloudResult>,
  record: (id: string, message: string) => Promise<void> = setCloudVolumeError,
): Promise<CloudHomeOutcome> {
  let result: CloudHomeOutcome;
  switch (outcome.kind) {
    case "stale":
      result = failure(
        "stale",
        "someone else saved this volume since; not overwriting it",
      );
      break;
    case "head-problem":
      result = failure(
        "head-problem",
        "the volume's HEAD needs repair (sb-cloud repair-head)",
      );
      break;
    case "credentials-expired":
      result = failure("credentials-expired", "R2 credentials expired");
      break;
    case "error":
      result = failure("error", outcome.message);
      break;
    default:
      result = failure("error", "unexpected sb-cloud result");
  }
  if (!result.ok) await record(volume.id, result.message);
  return result;
}

/** Push one volume from this VM instance, if it may: only after its own
 * restore completed, never for base. */
export async function pushCloudVolume(
  ctx: CloudHomeContext,
  role: CloudVolumeRole,
  reason: "refresh" | "stop",
): Promise<CloudHomeOutcome> {
  const volume = await getVmCloudVolume(ctx.vm.id, role);
  if (!volume) return failure("error", `no ${role} volume`);
  if (role === "base")
    return failure("read-only", "base volumes are read-only");
  if (!cloudVolumePushAllowed(volume, ctx.vm.instance)) {
    return failure(
      "not-restored",
      "this VM instance hasn't restored the volume, so it must not save it",
    );
  }
  // the whole save as the user waits for it: credentials, scrub and push
  const started = Date.now();
  try {
    await installCredentials(ctx, volume, reason);
    if (role === "home") await scrubHome(ctx);
    const push = await sbCloud(ctx, volume, "push", PUSH_TIMEOUT_MS);
    if (push.kind !== "ok") {
      return await recordFailure(volume, push, recordCloudVolumePushFailure);
    }
    const base = volume.head_generation;
    const ms = Date.now() - started;
    if (!pushConfirmed(push, base ?? undefined)) {
      if (push.head?.generation != null && push.head.generation === base) {
        await recordCloudVolumeUnchangedPush({
          id: volume.id,
          instance: ctx.vm.instance,
          base_generation: base,
          duration_ms: ms,
        });
        return { ok: true, unchanged: true, ms };
      }
      return await recordFailure(
        volume,
        {
          kind: "error",
          message: "sb-cloud push exited 0 without a newer HEAD",
        },
        recordCloudVolumePushFailure,
      );
    }
    const recorded = await recordCloudVolumePush({
      id: volume.id,
      instance: ctx.vm.instance,
      base_generation: base,
      head_snapshot: push.head!.snapshot!,
      head_generation: push.head!.generation!,
      // the new data the save added (not the bytes it read or sent)
      bytes_added: push.added ?? 0,
      duration_ms: ms,
    });
    switch (recorded) {
      case "recorded":
        return { ok: true, ms };
      case "read-only":
        return failure("read-only", "base volumes are read-only");
      case "not-restored":
        return failure(
          "not-restored",
          "the VM instance changed during the push",
        );
      case "head-moved": {
        const message =
          "the hub recorded a different save meanwhile; check the volume before saving again";
        await recordCloudVolumePushFailure(volume.id, message);
        return failure("stale", message);
      }
    }
  } catch (err) {
    const message = `${(err as Error)?.message ?? err}`;
    await recordCloudVolumePushFailure(volume.id, message);
    return failure("error", message);
  }
}

/** Remove a volume's credentials and password from the VM (at stop, before
 * the server is deleted) and log the credential's retirement. */
export async function removeCloudVolumeSecrets(
  ctx: CloudHomeContext,
  volume: CloudVolume,
): Promise<boolean> {
  const result = await ctx.shell.run(removeVmSecretsCommand(volume.role), {
    timeoutMs: SECRETS_TIMEOUT_MS,
  });
  retirePrevious(ctx, volume, "stop");
  return result.exit_code === 0 && parseVmSecretsResult(result.stdout).ok;
}
