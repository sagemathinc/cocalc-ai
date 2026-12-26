/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Restoring a VM's cloud /home on a new server, and saving it from there. The
// rules are in docs/managed-vm-cloud-home.md. What may be restored or saved, and
// what counts as done, is decided in volumes.ts; here are the steps on the VM.
//
// Nothing here repeats a step by itself: each function makes one try and records
// how it ended, and policy.ts says when the next one is. Only one of them may run
// for a VM at a time, which is up to the caller.

import getLogger from "@cocalc/backend/logger";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { ComputeWorkLeaseLostError } from "../work-lease";
import { recordCloudVolumeEventBestEffort } from "./audit";
import {
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
  type CloudHomeCredentialReason,
  type CloudHomeR2Parent,
} from "./credentials";
import { recordServerBuild } from "./build-policy";
import {
  hubHeadRetryMayHelp,
  readCloudVolumeHeadOnHub,
  type HubHeadUnknown,
} from "./hub-head";
import { cloudHomeLimits, maxAddedGbPerDay } from "./limits";
import {
  addedOnDay,
  bytesNeeded,
  nextUtcDay,
  saveWaitsFor,
  type SaveWaitsFor,
} from "./policy";
import {
  beginRestore,
  countNotExchanged,
  endGrant,
  grantRestore,
  holdServer,
  hasAnswered,
  hasHold,
  holdKeptServerAgain,
  isHeld,
  keptSince,
  nextRestoreNumber,
  noAnswerSince,
  openGrant,
  recordKeptServer,
} from "./restore-grant";
import {
  classifySbCloudResult,
  sbCloudBytesAdded,
  CLOUD_HOME_FOLDER,
  confirmSbCloudRestore,
  HOME_SCRUB_COMMAND,
  parseSbCloudProgress,
  type SbCloudOutcome,
  type SbCloudProgress,
} from "./sb-cloud";
import { ensureSbCloudInstalled } from "./sb-cloud-binary";
import {
  EARLIER_RUN_EXIT,
  RUN_TIME_OVER_EXIT,
  sbCloudInitCommand,
  sbCloudPushCommand,
  sbCloudRunCommand,
} from "./vm-commands";
import {
  adoptHomeCommand,
  finishRestoreCommand,
  lookAtMarkCommand,
  needsAPerson,
  parseRestoreAnswer,
  prepareRestoreCommand,
  settleRestoreCommand,
  type RestoreAnswer,
} from "./vm-restore";
import { vmSecretsInput } from "./vm-secrets";
import type { VmShell, VmShellResult } from "./vm-ssh";
import { getCloudVolumePassword, learnCloudVolumeKeyFile } from "./volume-keys";
import {
  confirmCloudVolumeSave,
  countCloudVolumeAttempt,
  countUnconfirmedPush,
  ensureCloudVolume,
  getVmCloudVolume,
  homeBytesOf,
  lookAtCloudVolume,
  otherSaveSince,
  parseCloudHomeInstance,
  recordCloudVolumeEmptied,
  recordCloudVolumeInitialized,
  recordCloudVolumeStart,
  recordCloudVolumeRestoreFailure,
  recordCloudVolumeSaveFailure,
  serverMaySaveCloudVolume,
  startCloudVolumeInit,
  startCloudVolumeSave,
  type CloudVolume,
  type CloudVolumeNotInitialized,
  type RestoreGrant,
  type NotExchanged,
  type RestoreResult,
} from "./volumes";
import { decideCloudVolumeStart } from "./volume-start";

const logger = getLogger("server:compute:cloud-home:run");

const COMMAND_TIMEOUT_MS = 60_000;
const INIT_TIMEOUT_MS = 10 * 60_000;
const RESTORE_TIMEOUT_MS = 2 * 60 * 60_000;
export const SAVE_TIMEOUT_MS = 60 * 60_000;
/** what a credential lives longer than its run */
const CREDENTIAL_SPARE_MS = 5 * 60_000;

/** How long (seconds) a run may take on the VM itself: a little less than the hub
 * waits for it, so that the hub learns how it ended. */
export const runSeconds = (timeoutMs: number) =>
  Math.floor((timeoutMs - Math.min(30_000, timeoutMs / 10)) / 1000);

export const EARLIER_RUN = "an earlier save or restore is still running";
/** a restore looks again after this whether that one has ended */
const EARLIER_RUN_WAIT_MS = 30_000;
/** for a step on the server that takes no longer than its disk needs */
const ANSWER_TIMEOUT_MS = 90_000;
const ANSWER_SECONDS = 60;
/** For so long a server that has /home by our records may say nothing before it is held:
 * the VM isn't ready, so nobody pays for it. */
const NO_ANSWER_MS = 30 * 60_000;
/** One that is being restored has more: an earlier run may still copy all the files. */
const NO_RESTORE_MS = RESTORE_TIMEOUT_MS + 60 * 60_000;

/** One server of a VM. */
export interface CloudHomeServer {
  /** cloudHomeInstance(vm) */
  instance: string;
  shell: VmShell;
  r2: CloudHomeR2Parent;
  /** numbers and names of phases only, nothing of sb-cloud's text */
  onProgress?: (progress: SbCloudProgress) => void;
  /** Aborted (also for the shell) once a restore isn't wanted any more: that is no
   * failure of it */
  signal?: AbortSignal;
  /** the VM's present SSH keys, for the restored /home */
  sshKeys: () => Promise<string[]>;
  /** others only in tests */
  readHead?: typeof readCloudVolumeHeadOnHub;
  mint?: typeof mintCloudVolumeCredentials;
  install?: typeof ensureSbCloudInstalled;
  limits?: typeof cloudHomeLimits;
  /** where it runs, for the record of how long restores and saves take */
  at?: { provider: string; vm_region: string };
}

const text = (err: unknown) => `${(err as Error)?.message ?? err}`;

function progressListener({ onProgress }: CloudHomeServer) {
  if (!onProgress) return undefined;
  let buffer = "";
  return (chunk: string) => {
    const { latest, rest } = parseSbCloudProgress(buffer + chunk);
    buffer = rest.slice(-64_000);
    if (!latest) return;
    const { phase, files_done, files_total, end, done } = latest;
    const { bytes_done, bytes_total, bytes_per_second } = latest;
    onProgress({
      phase,
      files_done,
      files_total,
      bytes_done,
      bytes_total,
      bytes_per_second,
      end,
      done,
    });
  };
}

async function onVm(
  { shell }: CloudHomeServer,
  command: string,
  what: string,
  most = COMMAND_TIMEOUT_MS,
): Promise<string> {
  const timeoutMs = Math.max(1, Math.min(COMMAND_TIMEOUT_MS, most));
  const r = await shell.run(command, { timeoutMs });
  if (r.exit_code !== 0) {
    throw new Error(`could not ${what}: ${r.stderr.trim().slice(-300)}`);
  }
  return r.stdout;
}

/** One sb-cloud run on the VM, for at most so many seconds. `command` is built last, so
 * that the permit it is built from isn't used up if the credential can't be had. */
async function runSbCloud(
  server: CloudHomeServer,
  volume: CloudVolume,
  command: (seconds: number) => string,
  {
    reason,
    permission,
    timeoutMs,
    ranAs = (result) => result,
  }: {
    reason: CloudHomeCredentialReason;
    permission: "object-read-only" | "object-read-write";
    timeoutMs: number;
    /** sb-cloud's own result, if `command` prints more than that */
    ranAs?: (result: VmShellResult) => VmShellResult | undefined;
  },
): Promise<VmShellResult> {
  const { r2, shell, mint = mintCloudVolumeCredentials } = server;
  const { role } = volume;
  const end = Date.now() + timeoutMs;
  const about = {
    bucket: volume.bucket,
    volume_id: volume.id,
    role,
    vm_id: parseCloudHomeInstance(server.instance).vm_id,
    reason,
  };
  const password = await getCloudVolumePassword(volume);
  const credentials = await mint({
    r2,
    ...about,
    permission,
    ttl_seconds: Math.ceil((timeoutMs + CREDENTIAL_SPARE_MS) / 1000),
  });
  try {
    const { account_id } = r2;
    // (what comes before it is part of its time)
    const left = Math.max(1, end - Date.now());
    const result = await shell.run(command(runSeconds(left)), {
      stdin: vmSecretsInput({ account_id, credentials, password }),
      timeoutMs: left,
      onStderr: progressListener(server),
    });
    const ran = ranAs(result);
    if (ran) await learnCloudVolumeKeyFile(volume, ran);
    checkEnd(result, timeoutMs);
    if (ran) checkEnd(ran, timeoutMs);
    return result;
  } finally {
    await retireCloudVolumeCredentials({
      credentials,
      parent_access_key_id: r2.parent_access_key_id,
      ...about,
    });
  }
}

/** Throws if it was ended before it had a result. */
function checkEnd({ exit_code }: VmShellResult, timeoutMs: number) {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  switch (exit_code) {
    case EARLIER_RUN_EXIT:
      throw new Error(EARLIER_RUN);
    case RUN_TIME_OVER_EXIT:
    case 128: // (the hub's own limit)
      throw new Error(`it took longer than ${minutes} min`);
    case 137: // (SIGKILL)
      throw new Error(
        "it was ended on the server, probably because no memory was left",
      );
  }
}

/** (for `explain`'s "stale", unless it was another save) */
const CHANGED_MEANWHILE = {
  no: "the storage was tidied up while /home was saved. It is saved again soon",
  unknown:
    "the storage changed while /home was saved, and couldn't be looked at. It is tried again",
};

const EMPTY = "/home is empty, and an empty /home isn't saved";

/** What the owner reads. */
function explain(outcome: SbCloudOutcome): string {
  switch (outcome.kind) {
    case "stale":
      return "/home was also saved from somewhere else, and that isn't overwritten";
    case "head-problem":
      return "the last saved version of /home is damaged";
    case "key-problem":
      return "the storage of /home could not be opened";
    case "empty-folder":
      return EMPTY;
    case "folder-gone":
    case "folder-refused":
      if ("reason" in outcome && outcome.reason === "empty") {
        return EMPTY;
      }
      return "/home/user isn't the folder that was restored on this server";
    case "files-skipped":
      return `${outcome.total ?? "some"} files are too large to be saved`;
    case "too-big":
      return "the saved /home doesn't fit on this server's disk";
    case "credentials-expired":
      return "the credential for the storage had expired";
    case "secrets-not-written":
      return `the credentials could not be put on the server: ${outcome.message}`;
    case "bad-arguments":
    case "error":
      return outcome.message;
    default:
      return "the result could not be read";
  }
}

const OTHER_SAVE =
  "/home was saved from somewhere else meanwhile. Start the VM again";

/** A start fails after both: a short fault of the server's disk doesn't end one. */
const NOT_EXCHANGED_TIMES = 5;
const NOT_EXCHANGED_MS = 10 * 60_000;
const isOverLimit = ({ times, since }: NotExchanged) =>
  times >= NOT_EXCHANGED_TIMES &&
  Date.now() - Date.parse(since) >= NOT_EXCHANGED_MS;
const NOT_EXCHANGED =
  "the restored files couldn't be put in their place on this VM's server. The saved files are as they were. Start the VM again to get a new server";

const notAsRecorded = (what: string) =>
  `the saved /home isn't as it was recorded (${what}), so support has to look at it. Nothing was deleted`;

type ServerName = Pick<CloudHomeServer, "instance" | "at">;

async function audit(
  { instance, at }: ServerName,
  volume_id: string,
  action:
    | "cloud_home_restored"
    | "cloud_home_restore_failed"
    | "cloud_home_saved"
    | "cloud_home_save_failed"
    | "cloud_home_server_held",
  details: Record<string, string | number | boolean | null> = {},
) {
  const failed = /_(failed|held)$/.test(action);
  await recordCloudVolumeEventBestEffort({
    volume_id,
    action,
    status: failed ? "failure" : "success",
    sampled: details.trigger === "timer",
    details: { instance, ...at, ...details },
  });
  if (failed) logger.warn(action, { volume_id, instance, ...details });
}

// ---- restore

export type RestoreOutcome =
  /** /home is there, and this server may save it: the VM may become ready, if this
   * is still its server when that is written */
  | { kind: "restored" }
  /** Nothing is known to be wrong: ask again, not before `retry_at` */
  | { kind: "not-yet"; retry_at?: Date }
  /** The VM must not become ready. This server isn't tried again. */
  | { kind: "failed"; message: string }
  /** the VM has another server now, or is being deleted, or `signal` was aborted */
  | { kind: "superseded" };

/** Put /home on a new server: the last save, or an empty one if nothing was ever
 * saved. Never over a /home that is in use: a server that has it is left alone. */
export async function restoreCloudHome(
  server: CloudHomeServer,
  placement: () => Promise<{ bucket: string; region: string }>,
): Promise<RestoreOutcome> {
  const { instance } = server;
  const { limits } = server;
  const { id } = await ensureCloudVolume({ instance, placement, limits });
  const { volume, vm } = await lookAtCloudVolume({ id, instance });
  // (first: what is true of an old server is no answer for the VM any more)
  if (!volume || !vm.wanted) return { kind: "superseded" };
  if (isHeld(volume, instance))
    return { kind: "failed", message: HELD_SERVER_MESSAGE };
  if (hasHold(volume, instance)) {
    return await adoptHome(server, volume);
  }
  if (serverMaySaveCloudVolume(volume, instance)) {
    return await confirmHome(server, volume);
  }
  if (volume.restore_failed_instance === instance) {
    return { kind: "failed", message: volume.error ?? "it failed before" };
  }
  try {
    const began = Date.now();
    const copied: Copied = {};
    const outcome = await restore(server, volume, copied);
    if (outcome.kind === "failed" && outcome.message !== HELD_SERVER_MESSAGE) {
      throw new Error(outcome.message);
    }
    if (outcome.kind === "restored") {
      await audit(server, volume.id, "cloud_home_restored", {
        ...copied,
        took_ms: Date.now() - began,
        drive_region: volume.region,
      });
    }
    return outcome;
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    if (server.signal?.aborted) return { kind: "superseded" };
    if ((err as Error)?.message === EARLIER_RUN) {
      // (that of a hub that was restarted since. It ends in its time)
      const since = await noAnswerSince(volume.id, instance);
      if (!since) return { kind: "superseded" };
      if (Date.now() - since.valueOf() < NO_RESTORE_MS) {
        return notYet(EARLIER_RUN_WAIT_MS);
      }
    }
    const message = `Restoring /home failed: ${text(err)}`;
    const failures = await recordCloudVolumeRestoreFailure(
      volume.id,
      instance,
      message,
    );
    if (failures === undefined) return { kind: "superseded" };
    await audit(server, volume.id, "cloud_home_restore_failed", { failures });
    // (as it was stored: without anything secret)
    const { error } = (await getVmCloudVolume(volume.vm_id!)) ?? {};
    return { kind: "failed", message: error ?? "Restoring /home failed" };
  }
}

const notYet = (ms: number): RestoreOutcome => ({
  kind: "not-yet",
  retry_at: new Date(Date.now() + ms),
});

/** One command of vm-restore.ts that is over in seconds. Undefined if nobody knows what
 * it did. */
async function askServer(
  { shell, instance }: CloudHomeServer,
  command: string,
): Promise<RestoreAnswer | undefined> {
  try {
    const result = await shell.run(command, { timeoutMs: ANSWER_TIMEOUT_MS });
    const answer = parseRestoreAnswer(result);
    if (answer && !answer.error) return answer;
    logger.warn("cloud /home: no answer from a server", {
      instance,
      exit_code: result.exit_code,
      error: answer?.error,
    });
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    logger.warn("cloud /home: a server didn't answer", {
      instance,
      err: text(err),
    });
  }
}

/** A server that may have /home gave no usable answer. It is waited for, but not without
 * end: then it is held. */
async function noAnswer(
  server: CloudHomeServer,
  volume: CloudVolume,
): Promise<"wait" | "held" | "superseded"> {
  const { instance } = server;
  const since = await noAnswerSince(volume.id, instance);
  if (!since) return "superseded";
  // (nothing is copied any more on one that an admin keeps)
  const limit =
    openGrant(volume, instance) && !hasHold(volume, instance)
      ? NO_RESTORE_MS
      : NO_ANSWER_MS;
  if (Date.now() - since.valueOf() < limit) return "wait";
  await hold(server, volume, "no-answer");
  return "held";
}

const afterNoAnswer = async (
  server: CloudHomeServer,
  volume: CloudVolume,
): Promise<RestoreOutcome> => {
  switch (await noAnswer(server, volume)) {
    case "wait":
      return notYet(EARLIER_RUN_WAIT_MS);
    case "held":
      return { kind: "failed", message: HELD_SERVER_MESSAGE };
    case "superseded":
      return { kind: "superseded" };
  }
};

/** What the owner reads while nobody may touch the server. */
export const HELD_SERVER_MESSAGE =
  "CoCalc couldn't confirm that the files on this VM's server are as it has recorded them, so nothing on it was changed. CoCalc's admins have been told and will look at it. The server is switched off meanwhile, with its disk as it is, and isn't charged then";

/** Nobody touches the server any more before a person has looked: its files may be the
 * only copy of something. */
async function hold(
  server: ServerName,
  volume: CloudVolume,
  why: string,
): Promise<RestoreOutcome> {
  const { instance } = server;
  if (!(await holdServer(volume.id, instance, why))) {
    return { kind: "superseded" };
  }
  await tellOfHold(server, volume, why);
  return { kind: "failed", message: HELD_SERVER_MESSAGE };
}

/** An admin keeps the files of this server, but it hasn't said within the time for that
 * that it has marked them: it is held again. */
export async function holdAgainIfTooLate(
  server: ServerName,
  volume: CloudVolume,
): Promise<boolean> {
  const { instance } = server;
  const since = keptSince(volume, instance);
  if (!since || Date.now() - since.valueOf() < NO_ANSWER_MS) return false;
  const why = "no-answer";
  if (!(await holdKeptServerAgain(volume.id, instance, since, why))) {
    return false;
  }
  await tellOfHold(server, volume, why);
  return true;
}

async function tellOfHold(
  server: ServerName,
  volume: CloudVolume,
  why: string,
) {
  const { instance } = server;
  // (another subject: the same one is sent only once a day)
  const again = hasHold(volume, instance) ? " again, after 'keep'" : "";
  await audit(server, volume.id, "cloud_home_server_held", { why });
  void adminAlert({
    subject: `A VM's server is held${again}: its /home isn't as recorded (${instance})`,
    body: `What the server ${instance} says about its /home doesn't agree with the row of its volume ${volume.id}: "${why}". Nothing on it was touched, and it isn't deleted, only switched off. Its owner isn't charged for it then. Somebody has to look: see "A held server" in docs/managed-vm-cloud-home.md.`,
    dedupMinutes: 24 * 60,
    dedupBySubject: true,
  });
}

/** This server has /home by the hub's records. It must say the same: if it doesn't, that
 * is never a reason to restore over what is there. */
async function confirmHome(
  server: CloudHomeServer,
  volume: CloudVolume,
): Promise<RestoreOutcome> {
  const { instance } = server;
  const answer = await askServer(
    server,
    lookAtMarkCommand(
      onServerOf(volume, instance, volume.restore_started_snapshot),
      ANSWER_SECONDS,
    ),
  );
  if (answer?.state === "finished") {
    if (volume.no_answer) await hasAnswered(volume.id, instance);
    return { kind: "restored" };
  }
  if (answer?.refused) return await hold(server, volume, answer.refused);
  return await afterNoAnswer(server, volume);
}

/** An admin has looked: /home/user is right as it is. */
export async function adoptHome(
  server: CloudHomeServer,
  volume: CloudVolume,
): Promise<RestoreOutcome> {
  const { instance } = server;
  const answer = await askServer(
    server,
    adoptHomeCommand(
      {
        ...onServerOf(volume, instance, volume.restore_started_snapshot),
        number: volume.restore_number,
      },
      ANSWER_SECONDS,
    ),
  );
  if (answer?.state !== "finished") return await afterNoAnswer(server, volume);
  return (await recordKeptServer(volume.id, instance))
    ? { kind: "restored" }
    : { kind: "superseded" };
}

const onServerOf = (
  { id, role, bucket, key_file }: CloudVolume,
  instance: string,
  snapshot: string | null,
) => ({ volume: { id, role, bucket, keyFile: key_file }, instance, snapshot });

/** How the last step of an earlier try ended, once nothing can change that any more:
 * - recorded: this server has /home, and the volume's row says so now
 * - not-restored: it hasn't, and there is nothing on it to save
 * - held
 * - unknown: not to be found out now */
export type SettledRestore =
  | { kind: "none" | "recorded" | "held" | "unknown" }
  | {
      kind: "not-restored";
      /** for a start: it isn't the first time */
      again?: NotExchanged;
    }
  | {
      kind: "not-recorded";
      because: Exclude<RestoreResult, { kind: "recorded" }>;
    };

export async function settleRestore(
  server: CloudHomeServer,
  volume: CloudVolume,
  opts: { stopping?: boolean } = {},
): Promise<SettledRestore> {
  const { instance } = server;
  const { id } = volume;
  const grant = openGrant(volume, instance);
  if (!grant) return { kind: "none" };
  const number = await nextRestoreNumber(id, grant);
  // (another worker has found it out)
  if (number === undefined) return { kind: "unknown" };
  const answer = await askServer(
    server,
    settleRestoreCommand(
      { ...onServerOf(volume, instance, grant.snapshot), number },
      ANSWER_SECONDS,
    ),
  );
  switch (answer?.state) {
    case "finished":
      await hasAnswered(id, instance);
      return await recordStart(server, volume, grant, opts);
    case "not-exchanged":
      await hasAnswered(id, instance);
      if (opts.stopping) {
        await endGrant(id, grant);
        return { kind: "not-restored" };
      }
      return {
        kind: "not-restored",
        again: await countNotExchanged(id, grant),
      };
  }
  if (answer?.refused && needsAPerson(answer.refused)) {
    await hold(server, volume, answer.refused);
    return { kind: "held" };
  }
  const held = (await noAnswer(server, volume)) === "held";
  return { kind: held ? "held" : "unknown" };
}

async function recordStart(
  { readHead = readCloudVolumeHeadOnHub }: CloudHomeServer,
  { id }: CloudVolume,
  grant: RestoreGrant,
  opts: { stopping?: boolean } = {},
): Promise<SettledRestore> {
  const because = await recordCloudVolumeStart(id, grant, readHead, opts);
  if (because.kind === "recorded") return because;
  // Unknown: asked again later. Superseded: a stop goes on from here. Anything else won't
  // change, and the VM never became ready with this server.
  if (because.kind === "not-recorded" && because.reason !== "superseded") {
    await endGrant(id, grant);
  }
  return { kind: "not-recorded", because };
}

const inTurn = (command: () => string) => (seconds: number) =>
  sbCloudRunCommand("home", command(), seconds);

/** What the long half did, if this try had to do it. */
interface Copied {
  copy_ms?: number;
  files_bytes?: number | null;
}

async function restore(
  server: CloudHomeServer,
  volume: CloudVolume,
  copied: Copied,
): Promise<RestoreOutcome> {
  const { instance, readHead = readCloudVolumeHeadOnHub } = server;
  const { id } = volume;
  const failed = (message: string) => ({ kind: "failed", message }) as const;
  /** what to do about any answer but the one that was needed */
  const otherwise = async (
    answer:
      | HubHeadUnknown
      | CloudVolumeNotInitialized
      | { kind: "init" }
      | Extract<RestoreResult, { kind: "not-recorded" }>,
  ): Promise<RestoreOutcome> => {
    switch (answer.kind) {
      case "superseded":
        return answer;
      case "problem":
        return failed(notAsRecorded(answer.problem));
      case "not-recorded":
        switch (answer.reason) {
          case "superseded":
            return { kind: "superseded" };
          case "head-mismatch":
            return failed(OTHER_SAVE);
        }
        return failed(notAsRecorded(answer.reason));
      case "init":
      case "decide-again":
        return { kind: "not-yet" };
    }
    const { reason, paused_until } = answer;
    if (reason !== "paused") {
      const attempts = await countCloudVolumeAttempt(id, instance);
      if (attempts === undefined) return { kind: "superseded" };
      if (!hubHeadRetryMayHelp(reason, attempts)) {
        return failed(`the last save could not be looked up (${reason})`);
      }
    }
    return { kind: "not-yet", retry_at: paused_until };
  };
  const settled = async (
    end: SettledRestore,
  ): Promise<RestoreOutcome | undefined> => {
    switch (end.kind) {
      case "recorded":
        return { kind: "restored" };
      case "held":
        return failed(HELD_SERVER_MESSAGE);
      case "not-recorded":
        return await otherwise(end.because);
      case "unknown":
        return notYet(EARLIER_RUN_WAIT_MS);
    }
  };
  const earlier = await settleRestore(server, volume);
  const before = await settled(earlier);
  if (before) return before;
  const again = "again" in earlier ? earlier.again : undefined;
  if (again && isOverLimit(again)) {
    void adminAlert({
      subject: `A VM's restored /home can't be put in its place (${instance})`,
      body: `The files of volume ${id} are on the server ${instance}, but the last step of the restore, which puts them in the place of /home/user, hasn't worked ${again.times} times since ${again.since}. The start has failed, and the server is to be deleted. The saved files are as they were. The hub's log has what the server answered.`,
      dedupMinutes: 24 * 60,
      dedupBySubject: true,
    });
    return failed(NOT_EXCHANGED);
  }

  const { install = ensureSbCloudInstalled } = server;
  await recordServerBuild(id, instance, await install(server.shell));

  let head: { generation: number; snapshot: string } | undefined;
  if (volume.state === "new") {
    const start = await startCloudVolumeInit(id, instance, readHead);
    if (start.kind !== "permitted") return await otherwise(start);
    const created = classifySbCloudResult(
      await runSbCloud(
        server,
        volume,
        inTurn(() => sbCloudInitCommand(start.init)),
        {
          reason: "start",
          permission: "object-read-write",
          timeoutMs: INIT_TIMEOUT_MS,
        },
      ),
    );
    if (created.kind !== "ok") return failed(explain(created));
    const recorded = await recordCloudVolumeInitialized(start.init, readHead);
    if (recorded.kind !== "recorded") return await otherwise(recorded);
  } else {
    const start = decideCloudVolumeStart(volume, await readHead(volume));
    if (start.kind === "restore") head = start.head;
    else if (start.kind !== "empty") return await otherwise(start);
  }

  const room = await roomForHome(server);
  const snapshot = head?.snapshot ?? null;
  const grant = await beginRestore(id, instance, snapshot, room);
  switch (grant) {
    case "superseded":
      return { kind: "superseded" };
    case "open":
      return { kind: "not-yet" };
    case "other-version":
      return failed(OTHER_SAVE);
  }
  const began = Date.now();
  const wrong = await prepare(server, volume, grant, head);
  if (head) {
    copied.copy_ms = Date.now() - began;
    copied.files_bytes = homeBytesOf(volume, head);
  }
  if (wrong === HELD_SERVER_MESSAGE) return failed(HELD_SERVER_MESSAGE);
  if (wrong) return failed(wrong);
  await hasAnswered(id, instance);

  if (!(await grantRestore(id, grant))) return { kind: "superseded" };
  const answer = await askServer(
    server,
    finishRestoreCommand(
      { ...onServerOf(volume, instance, snapshot), number: grant.number },
      ANSWER_SECONDS,
    ),
  );
  if (answer?.refused && needsAPerson(answer.refused)) {
    return await hold(server, volume, answer.refused);
  }
  // (what happened there is found out before anything else is done)
  if (answer?.state !== "finished") {
    return notYet(again ? EARLIER_RUN_WAIT_MS : 5_000);
  }
  return (await settled(await recordStart(server, volume, grant)))!;
}

/** The long half: all of the save in a folder of its own. Returns why not. */
async function prepare(
  server: CloudHomeServer,
  volume: CloudVolume,
  { instance, snapshot, number }: RestoreGrant,
  head: { generation: number; snapshot: string } | undefined,
): Promise<string | undefined> {
  const home_bytes = head ? homeBytesOf(volume, head) : null;
  const needed = home_bytes === null ? null : bytesNeeded(home_bytes);
  const keys = await server.sshKeys();
  const command = (seconds: number) =>
    prepareRestoreCommand(
      { ...onServerOf(volume, instance, snapshot), number },
      { keys, needed, seconds },
    );
  const pullOf = (result: VmShellResult): VmShellResult | undefined => {
    const pull = parseRestoreAnswer(result)?.pull;
    return pull && { ...result, ...pull };
  };
  let result: VmShellResult;
  if (head) {
    result = await runSbCloud(server, volume, command, {
      reason: "start",
      permission: "object-read-only",
      timeoutMs: RESTORE_TIMEOUT_MS,
      ranAs: pullOf,
    });
  } else {
    const timeoutMs = INIT_TIMEOUT_MS;
    result = await server.shell.run(command(runSeconds(timeoutMs)), {
      timeoutMs,
    });
    checkEnd(result, timeoutMs);
  }
  const answer = parseRestoreAnswer(result);
  if (!answer) {
    return `the server gave no result: ${result.stderr.trim().slice(-300)}`;
  }
  const { refused, error } = answer;
  if (error) return error;
  switch (refused) {
    case undefined:
      break;
    case "newer":
      // (another worker is at it)
      throw new Error(EARLIER_RUN);
    case "no-room": {
      const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
      return `the saved files have ${gb(home_bytes!)} and need a disk with room for ${gb(needed!)}, but this server's has ${gb(answer.room ?? 0)}. Nothing was restored. Start the VM with a larger disk`;
    }
    case "not-plain":
      return "/home/user on this server isn't a plain folder";
    default:
      if (!needsAPerson(refused)) return refused;
      await hold(server, volume, refused);
      return HELD_SERVER_MESSAGE;
  }
  if (answer.programs) {
    logger.info("cloud /home: programs ran before /home was there", {
      instance,
      programs: answer.programs,
    });
  }
  const pull = pullOf(result);
  if (!pull || !head) {
    // (nothing to restore, or an earlier try had it all)
    return answer.state === "ready" ? undefined : "nothing was restored";
  }
  const pulled = confirmSbCloudRestore(pull, head);
  switch (pulled.kind) {
    case "failed":
      return explain(pulled.outcome);
    case "other-version":
      return "another version than the last save was restored";
    case "stale-files":
      return "some files were restored from an older save";
  }
  if (answer.state !== "ready") return "the restored files aren't complete";
}

/** What /home takes on the disk. (Files that go away meanwhile don't matter.) */
// (no pipe: it would hide that du could not count everything)
// (-x: what is mounted inside /home isn't saved either)
const HOME_SIZE_COMMAND = `du -s -x -B1 ${CLOUD_HOME_FOLDER}`;

/** What the files just saved need on a disk, as this one has them. It isn't measured
 * again if that very save is known. Null if it can't be: no reason for a save to fail. */
async function sizeOfHome(
  server: CloudHomeServer,
  volume: CloudVolume,
  head: { generation?: number; snapshot?: string } | undefined,
  timeLeft: number,
): Promise<number | null> {
  const { generation, snapshot } = head ?? {};
  if (generation !== undefined && snapshot !== undefined) {
    const known = homeBytesOf(volume, { generation, snapshot });
    if (known !== null) return known;
  }
  return await measureHome(server, volume, timeLeft);
}

async function measureHome(
  server: CloudHomeServer,
  volume: CloudVolume,
  timeLeft: number,
): Promise<number | null> {
  if (timeLeft <= 0) return null;
  try {
    const out = await onVm(
      server,
      HOME_SIZE_COMMAND,
      "measure /home",
      timeLeft,
    );
    // (0: not even the folder itself was counted, so it says nothing)
    return Number(/^(\d+)\s/.exec(out)?.[1]) || null;
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    logger.warn("cloud /home: its size could not be measured", {
      volume_id: volume.id,
      err: text(err),
    });
    return null;
  }
}

/** Why /home is too large to be saved while the VM runs, if it is. If the limit or the
 * size isn't known, it is saved: that matters more. */
async function overLimit(
  server: CloudHomeServer,
  volume: CloudVolume,
  timeLeft: number,
): Promise<string | undefined> {
  let max_bytes: number;
  try {
    ({ max_bytes } = await (server.limits ?? cloudHomeLimits)(
      volume.owner_account_id,
    ));
  } catch (err) {
    logger.warn("cloud /home: its limit could not be looked up", {
      volume_id: volume.id,
      err: text(err),
    });
    return;
  }
  const bytes = await measureHome(server, volume, timeLeft);
  if (bytes === null || bytes <= max_bytes) return;
  // (rounded up: never the limit itself)
  return `it has ${Math.ceil(bytes / 1e9)} GB, and the membership of the VM's owner allows ${max_bytes / 1e9} GB. It is still saved when the VM is stopped`;
}

/** The room for /home on this server's disk, before anything is restored. If the size
 * of the save isn't known, sb-cloud's own check remains: it changes nothing either, but
 * asks for no room to spare. */
async function roomForHome(server: CloudHomeServer): Promise<number | null> {
  // (what is in the folder counts too: an earlier try may have restored it. What du
  // can't count is only less room than there is)
  const out = await onVm(
    server,
    `df -B1 --output=avail ${CLOUD_HOME_FOLDER} | tail -n 1 && { ${HOME_SIZE_COMMAND} || true; }`,
    "look at the free space on the disk",
  );
  const numbers = /^\s*(\d+)\s+(\d+)\s/.exec(out);
  const room = numbers ? Number(numbers[1]) + Number(numbers[2]) : NaN;
  return Number.isSafeInteger(room) ? room : null;
}

// ---- save

export type SaveOutcome =
  | { kind: "saved" }
  /** The push worked, but the hub couldn't check it. Not a save, not a failure. The
   * next save, at the usual time, confirms this one too. */
  | { kind: "unconfirmed" }
  /** `changed_meanwhile`: it was refused because the volume had changed, though nobody else
   * is known to have saved */
  | { kind: "failed"; message: string; changed_meanwhile?: true }
  /** an operator has to act first (save_waits_for): nothing was tried, which a final save
   * always is. Or a timed save can't begin now, and stays due (never one of a stop). It doesn't mean that there
   * is nothing to save */
  | { kind: "waiting" }
  /** this server has nothing to save there, or no longer */
  | { kind: "not-this-server" };

/** One save of /home from the server that restored it. `trigger`: the timer, the
 * owner's request, or the final save before the server is deleted.
 * All that runs on the VM ends within `timeoutMs`. Only the hub's own look at R2 can
 * come after that: up to 8 minutes, if it has to wait for its turn (hub-run.ts). */
export async function saveCloudHome(
  server: CloudHomeServer,
  trigger: "timer" | "owner" | "stop",
  timeoutMs = SAVE_TIMEOUT_MS,
): Promise<SaveOutcome> {
  const { instance, readHead } = server;
  const volume = await getVmCloudVolume(parseCloudHomeInstance(instance).vm_id);
  if (!volume || !serverMaySaveCloudVolume(volume, instance)) {
    return { kind: "not-this-server" };
  }
  const { id, save_waits_for, save_requested_at } = volume;
  if (save_waits_for === "operator" && trigger !== "stop") {
    return { kind: "waiting" };
  }
  const fail = async (
    why: string,
    waits_for: SaveWaitsFor | null,
    counted = false,
    waits_until: Date | null = null,
  ): Promise<SaveOutcome> => {
    const message = `Saving /home failed: ${why}`;
    const recorded = await recordCloudVolumeSaveFailure(
      id,
      instance,
      message,
      waits_for,
      counted,
      save_requested_at,
      waits_until,
    );
    if (!recorded) return { kind: "not-this-server" };
    await audit(server, id, "cloud_home_save_failed", { trigger, waits_for });
    const { error } = (await getVmCloudVolume(volume.vm_id!)) ?? {};
    return { kind: "failed", message: error ?? "Saving /home failed" };
  };
  try {
    const began = Date.now();
    const timeLeft = () => began + timeoutMs - Date.now();
    await onVm(
      server,
      HOME_SCRUB_COMMAND,
      "remove SSH host keys from /home",
      timeLeft(),
    );
    // (a stop loses nothing because of the limit, also if another save has to work first)
    if (trigger !== "stop" && volume.stop_instance !== instance) {
      const why = await overLimit(server, volume, timeLeft());
      if (why) return await fail(why, "owner");
      const max_gb = await maxAddedGbPerDay();
      const now = Date.now();
      if (max_gb && addedOnDay(volume, now) >= max_gb * 1e9) {
        return await fail(
          `more than ${max_gb} GB were added to the cloud drive today, and saves go on after midnight (UTC). It is still saved when the VM is stopped`,
          null,
          false,
          nextUtcDay(now),
        );
      }
    }
    // (not one that a stop makes before it throws anybody out)
    const timed = trigger === "timer" && volume.stop_instance !== instance;
    const start = await startCloudVolumeSave(id, instance, timed);
    if (!start) return { kind: timed ? "waiting" : "not-this-server" };
    const result = await runSbCloud(
      server,
      volume,
      inTurn(() => sbCloudPushCommand(start)),
      {
        reason: trigger === "stop" ? "stop" : "refresh",
        permission: "object-read-write",
        timeoutMs: Math.max(1, timeLeft()),
      },
    );
    const outcome = classifySbCloudResult(result);
    const bytes_added = sbCloudBytesAdded(result);
    const duration_ms = Date.now() - began;
    if (outcome.kind === "emptied") {
      if (!(await recordCloudVolumeEmptied(id, instance, bytes_added))) {
        return { kind: "not-this-server" };
      }
      await audit(server, id, "cloud_home_save_failed", {
        trigger,
        waits_for: "operator",
      });
      return { kind: "failed", message: "/home was empty when it was saved" };
    }
    if (outcome.kind !== "ok") {
      await countUnconfirmedPush(id, instance, bytes_added);
      if (outcome.kind === "stale") {
        const other = await otherSaveSince(start, volume, readHead);
        if (other !== "yes") {
          // (tried again like any failure that may pass: nothing was saved over)
          const failed = await fail(CHANGED_MEANWHILE[other], null);
          return failed.kind === "failed"
            ? { ...failed, changed_meanwhile: true }
            : failed;
        }
      }
      return await fail(explain(outcome), saveWaitsFor(outcome));
    }
    const files_bytes = await sizeOfHome(
      server,
      volume,
      outcome.head,
      timeLeft(),
    );
    const saved = await confirmCloudVolumeSave(
      start,
      {
        reported: outcome.head,
        unchanged: outcome.unchanged,
        bytes_added,
        home_bytes: files_bytes,
        duration_ms,
        by_owner: trigger === "owner",
      },
      readHead,
    );
    if (saved.kind === "saved") {
      await audit(server, id, "cloud_home_saved", {
        trigger,
        took_ms: duration_ms,
        added_bytes: outcome.unchanged ? 0 : bytes_added,
        files_bytes,
        drive_region: volume.region,
      });
      return saved;
    }
    await countUnconfirmedPush(id, instance, bytes_added);
    if (saved.kind === "not-saved") {
      if (saved.reason === "not-restored") return { kind: "not-this-server" };
      return await fail(
        `the save could not be verified (${saved.reason})`,
        saved.reason === "not-started" ? null : "operator",
      );
    }
    const { reason } = saved;
    if (reason !== "paused") {
      const attempts = await countCloudVolumeAttempt(id, instance);
      if (attempts === undefined) return { kind: "not-this-server" };
      if (!hubHeadRetryMayHelp(reason, attempts)) {
        const passes = hubHeadRetryMayHelp(reason, 0);
        return await fail(
          `the save could not be verified (${reason})`,
          passes ? null : "operator",
          true,
        );
      }
    }
    return { kind: "unconfirmed" };
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    return await fail(text(err), null);
  }
}
