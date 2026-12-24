/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The last save of a cloud /home before its server is deleted, and what follows if
// it fails (docs/managed-vm-cloud-home.md: "The final save"):
// - while someone pays for the server, it runs on until a save works, or until the
//   owner agrees to lose what isn't saved, knowing when the last good save was;
// - while nobody does, it gets a limited time per VM and day, and then it stops.
// The last good save is kept in every case.

import getLogger from "@cocalc/backend/logger";
import { ComputeWorkLeaseLostError } from "../work-lease";
import { recordCloudVolumeEventBestEffort } from "./audit";
import {
  countUnpaidTime,
  finalSaveStep,
  lastGoodSaveAt,
  unpaidTimeLeft,
} from "./policy";
import {
  EARLIER_RUN,
  runSeconds,
  saveCloudHome,
  SAVE_TIMEOUT_MS,
  type CloudHomeServer,
} from "./run";
import { quiesceUserCommand } from "./sb-cloud";
import {
  getVmCloudVolume,
  NOW,
  parseCloudHomeInstance,
  recordCloudVolumeSaveFailure,
  releaseCloudVolumeInstance,
  updateCloudVolumeIf,
  type CloudVolume,
} from "./volumes";
import { EARLIER_RUN_EXIT, sbCloudRunsEndedCommand } from "./vm-commands";
import type { VmShellResult } from "./vm-ssh";

const logger = getLogger("server:compute:cloud-home:final-save");

const QUIESCE_TIMEOUT_MS = 60_000;

export interface FinalSaveOptions {
  /** the hub's own key, the only one that then still gets into the server */
  controllerPublicKey: string;
  /** what the server costs its payer; 0 if that isn't known */
  usd_per_hour: number;
  /** For how long (ms) from now someone pays for the server: 0 if nobody does,
   * Infinity if nothing limits it. Undefined if that can't be found out now: then the
   * server isn't stopped for it. */
  paidTimeLeft: () => Promise<number | undefined>;
  /** Whether the server is still to be deleted: asked once, before its user is thrown
   * out and in any case before `stop`. In the same step the caller must make sure that a
   * start now waits for the result. */
  stillWanted: () => Promise<boolean>;
}

export type FinalSaveResult =
  /** Delete the server.
   * - saved: nothing is lost
   * - nothing-to-save: this server never had /home, or was done with before
   * - discarded: the owner agreed to lose what changed since the last good save
   * - no-credit: that is lost too, because nobody pays any longer */
  | {
      action: "stop";
      because: "saved" | "nothing-to-save" | "discarded" | "no-credit";
      last_good_save_at: Date | null;
    }
  /** Keep the server, let its user in again, and call this again then. Without a time:
   * once a save has worked or the owner has agreed. */
  | { action: "keep-running"; try_again_at?: Date }
  /** stillWanted said no, or cancelFinalSave came before the end. Don't delete it. */
  | { action: "cancelled" };

/** One try to save /home from a server that is to be deleted. Only `stop` allows its
 * deletion. It may be called at any time: before the next try is due, it only says
 * when that is. */
export async function finalSaveCloudHome(
  server: CloudHomeServer,
  opts: FinalSaveOptions,
): Promise<FinalSaveResult> {
  const { instance } = server;
  const { usd_per_hour, paidTimeLeft, stillWanted } = opts;
  let answer: Promise<boolean> | undefined;
  const wanted = async () => await (answer ??= stillWanted());
  let volume = await beginStop(instance);
  if (!volume || volume.restored_instance !== instance) {
    if (!(await wanted())) return { action: "cancelled" };
    return {
      action: "stop",
      because: "nothing-to-save",
      last_good_save_at: volume ? lastGoodSaveAt(volume) : null,
    };
  }
  const { id } = volume;
  const finish = async (because: Finished): Promise<FinalSaveResult> =>
    (await wanted())
      ? await letGo((await latest(instance)) ?? volume!, instance, because)
      : { action: "cancelled" };
  if (volume.discard_agreed_at) return await finish("discarded");

  const step = async (paid: number | undefined, unpaid_ms: number) => {
    // (also if nothing is counted: a try has changed the row)
    volume = await update(id, instance, (v) =>
      paid === undefined
        ? {}
        : countUnpaidTime(v, {
            instance,
            unpaid_ms: paid > 0 ? null : unpaid_ms,
            usd_per_hour,
            now: Date.now(),
          }),
    );
    const unpaid = paid !== undefined && paid <= 0;
    return finalSaveStep(volume, { unpaid, usd_per_hour, now: Date.now() });
  };
  const began = Date.now();
  const paid = await paidTimeLeft();
  let next = await step(paid, 0);
  if (next === "try") {
    // a try ends when the paid time and the unpaid time do
    const end =
      began + (paid ?? Infinity) + unpaidTimeLeft(volume, usd_per_hour);
    const time = () => Math.max(1, Math.min(SAVE_TIMEOUT_MS, end - Date.now()));
    const save = async (trigger: "timer" | "stop") =>
      (await saveCloudHome(server, trigger, time())).kind === "saved";
    // Its user may be at work on what is wrong. So after a failed try, while the
    // server is paid, a save that throws nobody out has to work first.
    const gently = !!volume.stop_attempt_at && paid !== 0;
    volume = await update(id, instance, ({ stop_attempts }) => ({
      stop_attempt_at: NOW,
      stop_attempts: stop_attempts + 1,
    }));
    if (
      (!gently || (await save("timer"))) &&
      (await earlierRunsEnded(server, id, time()))
    ) {
      if (!(await wanted())) return { action: "cancelled" };
      if ((await endUserProcesses(server, id, opts)) && (await save("stop"))) {
        return await finish("saved");
      }
    }
    const paidNow = await paidTimeLeft();
    next = await step(
      paidNow,
      Math.max(0, Date.now() - began - (paid ?? Infinity)),
    );
  }
  if (next === "stop") return await finish("no-credit");
  return {
    action: "keep-running",
    try_again_at: next === "try" ? new Date() : next.wait_until,
  };
}

const latest = async (instance: string) =>
  await getVmCloudVolume(parseCloudHomeInstance(instance).vm_id);

/** The row as it is after this. Not written if the VM has another server now. */
async function update(
  id: string,
  instance: string,
  updates: Parameters<typeof updateCloudVolumeIf>[2],
): Promise<CloudVolume> {
  const { volume } = await updateCloudVolumeIf(
    { id, instance },
    (v, vm) => vm.current && v.restored_instance === instance,
    updates,
  );
  if (!volume) throw new Error("the VM's cloud /home is gone");
  return volume;
}

const NO_STOP = {
  stop_instance: null,
  stop_requested_at: null,
  stop_attempt_at: null,
  stop_attempts: 0,
  discard_agreed_at: null,
  discard_agreed_by: null,
  discard_shown_save_at: null,
  // (what was used stays counted, but the server's further life isn't a stop)
  unpaid_counted_at: null,
};

/** What an earlier stop left, also an agreement, isn't about this server's stop. */
async function beginStop(instance: string): Promise<CloudVolume | undefined> {
  const volume = await latest(instance);
  if (!volume || volume.restored_instance !== instance) return volume;
  if (volume.state === "deleting")
    return { ...volume, restored_instance: null };
  if (volume.stop_instance === instance) return volume;
  return await update(volume.id, instance, () => ({
    ...NO_STOP,
    stop_instance: instance,
    stop_requested_at: NOW,
  }));
}

/** The server isn't to be stopped any more (it was started again). Returns whether a
 * final save was under way: then its user may have been thrown out, and has to be let
 * in again. Without this, an agreement would also hold for the next stop. */
export async function cancelFinalSave(instance: string): Promise<boolean> {
  const volume = await latest(instance);
  if (!volume) return false;
  const { applied } = await updateCloudVolumeIf(
    { id: volume.id, instance },
    (v) => v.stop_instance === instance,
    () => NO_STOP,
  );
  return applied;
}

/** The owner agrees that this server is deleted although its final save fails, and
 * that everything since the last good save is lost. `shown_save_at` is the time of
 * that save as it was shown to the owner (null: that there is none). If it isn't the
 * right one (now), nothing is recorded, and the owner has to be asked again. */
export async function agreeToLoseUnsaved({
  instance,
  account_id,
  shown_save_at,
}: {
  instance: string;
  account_id: string;
  shown_save_at: Date | null;
}): Promise<
  | { kind: "agreed" }
  | { kind: "changed"; last_good_save_at: Date | null }
  /** no final save of this server is under way */
  | { kind: "no-stop" }
> {
  const found = await latest(instance);
  if (!found) return { kind: "no-stop" };
  const underWay = (v: CloudVolume) =>
    v.stop_instance === instance && v.restored_instance === instance;
  const { volume, applied } = await updateCloudVolumeIf(
    { id: found.id, instance },
    (v, vm) => {
      if (v.owner_account_id !== account_id) {
        throw new Error("only the VM's owner can give up unsaved changes");
      }
      return (
        vm.current &&
        underWay(v) &&
        lastGoodSaveAt(v)?.valueOf() === shown_save_at?.valueOf()
      );
    },
    () => ({
      discard_agreed_at: NOW,
      discard_agreed_by: account_id,
      discard_shown_save_at: shown_save_at,
    }),
  );
  if (applied) return { kind: "agreed" };
  return volume && underWay(volume)
    ? { kind: "changed", last_good_save_at: lastGoodSaveAt(volume) }
    : { kind: "no-stop" };
}

const endOf = (stderr: string) => stderr.trim().slice(-300);

/** One step on the server before the final save. If it doesn't work, that is a failed
 * save. */
async function onServer(
  { shell, instance }: CloudHomeServer,
  id: string,
  command: string,
  timeoutMs: number,
  why: (result: VmShellResult) => string,
): Promise<boolean> {
  let error: string;
  try {
    const r = await shell.run(command, { timeoutMs });
    if (r.exit_code === 0) return true;
    error = why(r);
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    error = `${(err as Error)?.message ?? err}`;
  }
  await recordCloudVolumeSaveFailure(
    id,
    instance,
    `Saving /home failed: ${error}`,
  );
  return false;
}

/** The hub can have lost the connection to an earlier save that goes on. It runs as the
 * VM's user, so the next step would end it wherever it is. */
const earlierRunsEnded = async (
  server: CloudHomeServer,
  id: string,
  timeoutMs: number,
) =>
  await onServer(
    server,
    id,
    sbCloudRunsEndedCommand("home", runSeconds(timeoutMs)),
    timeoutMs,
    ({ exit_code, stderr }) =>
      exit_code === EARLIER_RUN_EXIT
        ? EARLIER_RUN
        : `it could not be found out whether an earlier save still runs: ${endOf(stderr)}`,
  );

/** Nothing of the user's may write to /home while it is saved for the last time. */
const endUserProcesses = async (
  server: CloudHomeServer,
  id: string,
  { controllerPublicKey }: FinalSaveOptions,
) =>
  await onServer(
    server,
    id,
    quiesceUserCommand(controllerPublicKey),
    QUIESCE_TIMEOUT_MS,
    ({ stderr }) =>
      `the programs that run on the server could not be ended: ${endOf(stderr)}`,
  );

type Finished = "saved" | "discarded" | "no-credit";

/** This server saves no more, unless the stop was cancelled after all: then nothing is
 * written, and the server must not be deleted. */
async function letGo(
  volume: CloudVolume,
  instance: string,
  because: Finished,
): Promise<FinalSaveResult> {
  const discarded = because === "discarded";
  const released = await releaseCloudVolumeInstance(
    instance,
    (v) =>
      v.stop_instance === instance && (!discarded || !!v.discard_agreed_at),
  );
  if (!released) return { action: "cancelled" };
  const last_good_save_at = lastGoodSaveAt(volume);
  if (because !== "saved") {
    const details = {
      instance,
      last_good_save_at: last_good_save_at?.toISOString() ?? null,
      shown_save_at: volume.discard_shown_save_at?.toISOString() ?? null,
      unpaid_ms: volume.unpaid_ms,
    };
    logger.warn("cloud /home: stopping a server with unsaved changes", {
      volume_id: volume.id,
      because,
      ...details,
    });
    await recordCloudVolumeEventBestEffort({
      volume_id: volume.id,
      action: discarded
        ? "cloud_home_unsaved_discarded"
        : "cloud_home_unsaved_lost",
      status: discarded ? "success" : "failure",
      actor_kind: discarded ? "account" : "worker",
      actor_account_id: volume.discard_agreed_by,
      details,
    });
  }
  return { action: "stop", because, last_good_save_at };
}
