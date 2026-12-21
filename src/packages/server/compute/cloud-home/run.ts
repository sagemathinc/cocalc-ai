/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Restoring and pushing one cloud /home volume of a managed VM. The VM is
// reached through an injected shell (the worker's SSH to the VM), so these
// steps are tested without a VM. Each operation:
// 1. mints a fresh prefix-scoped credential (logged, never the secret);
// 2. writes it and the volume password to the VM's tmpfs with the checked
//    writer (stdin only), in the same shell as every sb-cloud run (see
//    withVmSecretsCommand: logind may delete them between sessions);
// 3. runs sb-cloud as the VM user, never with --force;
// 4. records the result in compute_cloud_volumes, whose SQL refuses a push
//    from an instance that didn't complete its own restore, or one not on
//    top of the confirmed HEAD.

import { recordCloudVolumeEventBestEffort } from "./audit";
import {
  CLOUD_HOME_REFRESH_CREDENTIAL_TTL_SECONDS,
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
  parseSbCloudHead,
  parseSbCloudProgress,
  type SbCloudProgress,
  pushConfirmed,
  sbCloudCommand,
  type CloudVolumeRole,
} from "./sb-cloud";
import type { HubHead } from "./hub-head";
import {
  parseVmSecretsResult,
  removeVmSecretsCommand,
  VM_SECRETS_FAILED_EXIT,
  vmSecretsInput,
  withVmSecretsCommand,
} from "./vm-secrets";
import { endMeterWriter, readMeterGeneration, startMeterWriter } from "./meter";
import {
  cloudVolumePushAllowed,
  cloudVolumeRetentionRunning,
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
  type CloudVolumePlacement,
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
  /** where this VM's volumes go when they are first created (its cloud
   * /home region's verified bucket); existing volumes keep their recorded
   * bucket */
  placement: () => Promise<CloudVolumePlacement>;
  shell: VmShell;
  /** progress of the running sb-cloud command, parsed (numbers and phase
   * names only): sb-cloud's raw output is never handed out, since it may
   * contain secrets */
  onProgress?: (progress: SbCloudProgress) => void;
  /** the volume's HEAD in R2 as the hub itself reads it (hub-head.ts):
   * decides whether a restore pulls, and confirms every pull and push (a
   * VM's report is accepted only if R2 says the same). Without it, the
   * VM's report is used (tests). */
  hubHead?: (volume: CloudVolume) => Promise<HubHead>;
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

// The last credential minted for each VM volume, to log its retirement
// when it is replaced or removed, and to reuse it for periodic saves (best
// effort: in-memory, per worker process). The secret parts are kept too:
// they are written to the VM again before every sb-cloud run, since the
// VM's copy may be gone (see withVmSecretsCommand).
const lastCredential = new Map<
  string,
  Pick<
    MintedCloudHomeCredentials,
    | "access_key_id"
    | "secret_access_key"
    | "session_token"
    | "expires_at"
    | "credential_id"
  > & { instance: string }
>();

/** A periodic save reuses the last credential minted for the VM while it
 * has at least this long left (minted with a 3 h TTL): a burst of saves
 * doesn't mint a credential each with the site's R2 admin token. A start
 * and the final save before stop always mint a fresh one. */
export const CREDENTIAL_REUSE_MIN_REMAINING_MS = 30 * 60_000;

function reusableCredential(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  reason: CloudHomeCredentialReason,
): boolean {
  if (reason !== "refresh") return false;
  const last = lastCredential.get(key(ctx, volume.role));
  return (
    !!last &&
    last.instance === ctx.vm.instance &&
    new Date(last.expires_at).valueOf() - Date.now() >=
      CREDENTIAL_REUSE_MIN_REMAINING_MS
  );
}

/** Forget a credential that may not work any more (the next save mints). */
function forgetCredential(ctx: CloudHomeContext, role: CloudVolumeRole) {
  lastCredential.delete(key(ctx, role));
}

/** A failure that may be the credential's (expired, refused, or gone from
 * the VM's tmpfs): only then is a reused one replaced. Any other failure
 * (network, the VM, sb-cloud) keeps it, so a VM whose saves keep failing
 * doesn't get a new credential minted for each. */
export function credentialMayHaveFailed(outcome: {
  kind: string;
  message?: string;
}): boolean {
  if (outcome.kind === "credentials-expired") return true;
  return /AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId|ExpiredToken|InvalidToken|\b40[13]\b|credential|SBCLOUD_CREDS|session.token/i.test(
    `${outcome.message ?? ""}`,
  );
}

/** The hub's own reading of R2's HEAD, compared with what the VM reported
 * (only when the hub can read it: ctx.hubHead). Returns an error message
 * if they differ, or if the hub couldn't tell. */
async function hubHeadMismatch(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  reported: { generation: number | null; snapshot: string | null },
): Promise<string | undefined> {
  if (!ctx.hubHead) return undefined;
  const r2 = await ctx.hubHead(volume);
  if (r2.kind === "unknown") {
    return "the hub could not read the volume's HEAD in R2 to confirm the save";
  }
  const generation = r2.kind === "head" ? r2.generation : null;
  const snapshot = r2.kind === "head" ? r2.snapshot : null;
  if (generation !== reported.generation || snapshot !== reported.snapshot) {
    return `the volume's HEAD in R2 (generation ${generation ?? "none"}) is not what the VM reported (generation ${reported.generation ?? "none"})`;
  }
  return undefined;
}

/** The secrets for the volume's next sb-cloud runs on the VM (the stdin of
 * withVmSecretsCommand): a credential minted now, or the last one reused
 * (a periodic save only). Nothing is written to the VM here: every sb-cloud
 * run writes them first, in its own shell. */
async function prepareCredentials(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  reason: CloudHomeCredentialReason,
): Promise<{ reused: boolean; secrets: VolumeSecrets }> {
  const reused = reusableCredential(ctx, volume, reason);
  if (!reused) {
    const minted = await mintCloudVolumeCredentials({
      r2: ctx.r2,
      bucket: volume.bucket,
      volume_id: volume.id,
      role: volume.role,
      vm_id: ctx.vm.id,
      reason,
      ...(reason === "refresh"
        ? { ttl_seconds: CLOUD_HOME_REFRESH_CREDENTIAL_TTL_SECONDS }
        : {}),
    });
    await retirePrevious(ctx, volume, reason);
    lastCredential.set(key(ctx, volume.role), {
      access_key_id: minted.access_key_id,
      secret_access_key: minted.secret_access_key,
      session_token: minted.session_token,
      expires_at: minted.expires_at,
      credential_id: minted.credential_id,
      instance: ctx.vm.instance,
    });
  }
  const credential = lastCredential.get(key(ctx, volume.role))!;
  const password = await getCloudVolumePassword(volume);
  return {
    reused,
    secrets: {
      stdin: vmSecretsInput({
        account_id: ctx.r2.account_id,
        credentials: credential,
        password,
      }),
    },
  };
}

/** The stdin that (re)writes a volume's secrets on the VM. Never logged. */
interface VolumeSecrets {
  stdin: string;
}

function key(ctx: CloudHomeContext, role: CloudVolumeRole): string {
  return `${ctx.vm.id}:${role}`;
}

async function retirePrevious(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  reason: CloudHomeCredentialReason,
): Promise<void> {
  const previous = lastCredential.get(key(ctx, volume.role));
  if (!previous) return;
  lastCredential.delete(key(ctx, volume.role));
  await retireCloudVolumeCredentials({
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

/** One sb-cloud run on the VM, its secrets written (and verified) first
 * in the same shell. Throws if they couldn't be written. */
async function runSbCloud(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  secrets: VolumeSecrets,
  op: "init" | "pull" | "push" | "head",
  timeoutMs: number,
): Promise<VmShellResult> {
  const result = await ctx.shell.run(
    withVmSecretsCommand(
      volume.role,
      sbCloudCommand({
        op,
        role: volume.role,
        bucket: volume.bucket,
        name: volume.id,
        vmId: ctx.vm.id,
      }),
    ),
    { stdin: secrets.stdin, timeoutMs, onStderr: progressListener(ctx) },
  );
  if (result.exit_code === VM_SECRETS_FAILED_EXIT) {
    const parsed = parseVmSecretsResult(result.stdout);
    throw new Error(
      `could not put the volume's credentials on the VM: ${parsed.error ?? `exit ${result.exit_code}`}`,
    );
  }
  return result;
}

async function sbCloud(
  ctx: CloudHomeContext,
  volume: CloudVolume,
  secrets: VolumeSecrets,
  op: "init" | "pull" | "push",
  timeoutMs: number,
) {
  const result = await runSbCloud(ctx, volume, secrets, op, timeoutMs);
  const { latest } = parseSbCloudProgress(`${result.stderr}\n`);
  return {
    ...classifySbCloudResult(result),
    bytes: latest?.done ? latest.bytes : undefined,
  };
}

/** The durable audit of a restore or save outcome (ids, counts and the
 * outcome class only; never sb-cloud's text). A periodic save's events are
 * sampled (at most one per volume and action per 15 minutes); restores and
 * final saves always count. Never throws. */
async function auditOutcome(
  ctx: CloudHomeContext,
  role: CloudVolumeRole,
  op: "restore" | "refresh" | "stop",
  outcome: CloudHomeOutcome,
): Promise<void> {
  let volume: CloudVolume | undefined;
  try {
    volume = await getVmCloudVolume(ctx.vm.id, role);
  } catch {
    volume = undefined;
  }
  if (!volume) return;
  const action =
    op === "restore"
      ? outcome.ok
        ? "cloud_home_restored"
        : "cloud_home_restore_failed"
      : outcome.ok
        ? "cloud_home_saved"
        : "cloud_home_save_failed";
  await recordCloudVolumeEventBestEffort({
    volume_id: volume.id,
    action,
    status: outcome.ok ? "success" : "failure",
    actor_kind: "worker",
    sampled: op === "refresh",
    details: {
      vm_id: ctx.vm.id,
      instance: ctx.vm.instance,
      role,
      trigger: op,
      head_generation: volume.head_generation,
      ...(outcome.ok
        ? {
            unchanged: !!outcome.unchanged,
            ms: outcome.ms,
            bytes_added:
              op !== "restore" && !outcome.unchanged
                ? volume.last_push_bytes
                : undefined,
          }
        : { reason: outcome.reason }),
    },
  });
}

/** Restore one volume on this VM instance (creating its repository the
 * first time). Only after this returns ok may the instance push it. */
export async function restoreCloudVolume(
  ctx: CloudHomeContext,
  role: CloudVolumeRole,
): Promise<CloudHomeOutcome> {
  const outcome = await restoreCloudVolumeOnce(ctx, role);
  await auditOutcome(ctx, role, "restore", outcome);
  return outcome;
}

async function restoreCloudVolumeOnce(
  ctx: CloudHomeContext,
  role: CloudVolumeRole,
): Promise<CloudHomeOutcome> {
  let volume = await ensureCloudVolume({
    vm_id: ctx.vm.id,
    owner_account_id: ctx.vm.owner_account_id,
    owning_bay_id: ctx.vm.owning_bay_id,
    role,
    placement: ctx.placement,
    instance: ctx.vm.instance,
  });
  let initializedNow = false;
  try {
    const { secrets } = await prepareCredentials(ctx, volume, "start");
    if (volume.state === "new") {
      initializedNow = true;
      const init = await sbCloud(ctx, volume, secrets, "init", PUSH_TIMEOUT_MS);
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
    // Pull whenever there may be a save: the hub confirmed one, or R2 has a
    // HEAD the hub never recorded (a push committed in R2 whose record was
    // lost, e.g. to a preemption right after it). Only a volume initialized
    // just now, or one whose R2 HEAD is explicitly absent, starts empty; an
    // answer that is neither is a failed restore, never an empty /home.
    let pull = volume.head_generation != null;
    // the hub's own reading of R2's HEAD (if it can), for the decision and
    // to confirm the pull
    const r2Head =
      ctx.hubHead && !initializedNow ? await ctx.hubHead(volume) : undefined;
    if (r2Head?.kind === "unknown") {
      return await recordFailure(volume, {
        kind: "error",
        message:
          "the hub could not read this volume's HEAD in R2; not restoring /home",
      });
    }
    if (r2Head) {
      pull = r2Head.kind === "head";
      if (!pull && volume.head_generation != null) {
        return await recordFailure(volume, {
          kind: "error",
          message:
            "the volume's HEAD is missing in R2, though the hub recorded a save; not starting with an empty /home",
        });
      }
    } else if (!pull && !initializedNow) {
      const status = await runSbCloud(
        ctx,
        volume,
        secrets,
        "head",
        SECRETS_TIMEOUT_MS * 4,
      );
      const remote = parseSbCloudHead(status);
      if (remote.kind === "unknown" && status.exit_code !== 0) {
        // (exit 5: a HEAD problem, like a pull's)
        return await recordFailure(volume, classifySbCloudResult(status));
      }
      if (remote.kind === "unknown") {
        return await recordFailure(volume, {
          kind: "error",
          message:
            "could not tell whether this volume has a save in R2 (sb-cloud status failed); not starting with an empty /home",
        });
      }
      pull = remote.kind === "head";
    }
    if (pull) {
      // (a retry on the same disk after an interrupted pull pulls again:
      // the instance may push only after a pull exited 0)
      const pulled = await sbCloud(
        ctx,
        volume,
        secrets,
        "pull",
        RESTORE_TIMEOUT_MS,
      );
      if (pulled.kind !== "ok") return await recordFailure(volume, pulled);
      if (pulled.head?.generation == null || !pulled.head.snapshot) {
        return await recordFailure(volume, {
          kind: "error",
          message: "sb-cloud pull reported no HEAD",
        });
      }
      head = {
        snapshot: pulled.head.snapshot,
        generation: pulled.head.generation,
      };
      if (
        r2Head?.kind === "head" &&
        (r2Head.generation !== head.generation ||
          r2Head.snapshot !== head.snapshot)
      ) {
        return await recordFailure(volume, {
          kind: "error",
          message: `the restored HEAD (generation ${head.generation}) is not the one the hub read in R2 (generation ${r2Head.generation})`,
        });
      }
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
    if (recorded === "superseded") {
      return failure(
        "error",
        "this VM instance was replaced during the restore; not using it",
      );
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
  const outcome = await pushCloudVolumeOnce(ctx, role, reason);
  await auditOutcome(ctx, role, reason, outcome);
  return outcome;
}

async function pushCloudVolumeOnce(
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
  // A hub retention run holds the volume (the VM started while it ran):
  // the push would lose its HEAD CAS to the prune (sagebrush-agent #1183),
  // so the save waits for the run and is retried (not recorded as a failure).
  if (await cloudVolumeRetentionRunning(volume.id)) {
    return failure(
      "error",
      "the hub's cleanup of old saves is running on this volume; the save is retried after it",
    );
  }
  // the whole save as the user waits for it: credentials, scrub and push
  const started = Date.now();
  let reused = false;
  // the storage meter doesn't measure the volume while it is being saved
  const writer = await startMeterWriter(
    volume.id,
    "push",
    PUSH_TIMEOUT_MS + 10 * 60_000,
  );
  // (before the upload: the record compares it, so a measurement meanwhile
  //  is never counted twice, however long the record waits)
  const meterGeneration =
    writer?.generation ?? (await readMeterGeneration(volume.id));
  try {
    const prepared = await prepareCredentials(ctx, volume, reason);
    reused = prepared.reused;
    if (role === "home") await scrubHome(ctx);
    const push = await sbCloud(
      ctx,
      volume,
      prepared.secrets,
      "push",
      PUSH_TIMEOUT_MS,
    );
    if (push.kind !== "ok") {
      // a reused credential that may be what failed (e.g. it expired or was
      // refused): the next save mints a new one
      if (reused && credentialMayHaveFailed(push)) forgetCredential(ctx, role);
      return await recordFailure(volume, push, recordCloudVolumePushFailure);
    }
    const base = volume.head_generation;
    const ms = Date.now() - started;
    if (!pushConfirmed(push, base ?? undefined)) {
      // Nothing new: a save only if sb-cloud kept exactly the HEAD the hub
      // confirmed (generation AND snapshot), and the guarded record of it
      // applied (the instance still holds the volume, HEAD unchanged).
      if (
        push.head?.generation != null &&
        push.head.generation === base &&
        push.head.snapshot === volume.head_snapshot
      ) {
        const mismatch = await hubHeadMismatch(ctx, volume, {
          generation: base,
          snapshot: volume.head_snapshot,
        });
        if (mismatch) {
          return await recordFailure(
            volume,
            { kind: "error", message: mismatch },
            recordCloudVolumePushFailure,
          );
        }
        const recorded = await recordCloudVolumeUnchangedPush({
          id: volume.id,
          instance: ctx.vm.instance,
          base_generation: base,
          head_snapshot: push.head.snapshot ?? null,
          duration_ms: ms,
        });
        if (recorded === "recorded") return { ok: true, unchanged: true, ms };
        return await pushNotRecordedFailure(volume, recorded);
      }
      return await recordFailure(
        volume,
        {
          kind: "error",
          message:
            push.head?.generation === base
              ? "sb-cloud push kept a HEAD other than the one last saved"
              : "sb-cloud push exited 0 without a newer HEAD",
        },
        recordCloudVolumePushFailure,
      );
    }
    // accepted only if R2 has the HEAD the VM reported
    const mismatch = await hubHeadMismatch(ctx, volume, {
      generation: push.head!.generation!,
      snapshot: push.head!.snapshot!,
    });
    if (mismatch) {
      return await recordFailure(
        volume,
        { kind: "error", message: mismatch },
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
      // (whether a measurement may already have counted this save's bytes)
      meter_fence: { writer, generation: meterGeneration },
    });
    if (recorded === "recorded") return { ok: true, ms };
    return await pushNotRecordedFailure(volume, recorded);
  } catch (err) {
    const message = `${(err as Error)?.message ?? err}`;
    if (reused && credentialMayHaveFailed({ kind: "error", message }))
      forgetCredential(ctx, role);
    await recordCloudVolumePushFailure(volume.id, message);
    return failure("error", message);
  } finally {
    await endMeterWriter(volume.id, writer);
  }
}

async function pushNotRecordedFailure(
  volume: CloudVolume,
  recorded: "read-only" | "not-restored" | "head-moved",
): Promise<CloudHomeOutcome> {
  switch (recorded) {
    case "read-only":
      return failure("read-only", "base volumes are read-only");
    case "not-restored":
      return failure(
        "not-restored",
        "the VM instance no longer holds the volume (it changed during the save)",
      );
    case "head-moved": {
      const message =
        "the hub recorded a different save meanwhile; check the volume before saving again";
      await recordCloudVolumePushFailure(volume.id, message);
      return failure("stale", message);
    }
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
  await retirePrevious(ctx, volume, "stop");
  return result.exit_code === 0 && parseVmSecretsResult(result.stdout).ok;
}
