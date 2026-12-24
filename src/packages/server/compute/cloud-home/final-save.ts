/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The last save of a cloud /home before its server is deleted, and what follows if
// it fails (docs/managed-vm-cloud-home.md: "The final save"):
// - while someone pays for the server, it runs on until a save works, or until the
//   owner agrees to lose what isn't saved, knowing when the last good save was;
// - while nobody does, it gets a limited time per VM and day, and then it stops.
// The last good save is kept in every case. Once /home is let go, that is final: the
// server saves no more, so it must not be used again.

import { randomUUID } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { ComputeWorkLeaseLostError } from "../work-lease";
import { recordCloudVolumeEvent, type CloudVolumeAuditEvent } from "./audit";
import {
  countUnpaidTime,
  discardAgreed,
  endUnpaidTime,
  finalSaveStep,
  lastGoodSaveAt,
  unpaidTryTime,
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
  type ReleasedBecause,
} from "./volumes";
import { EARLIER_RUN_EXIT, sbCloudRunsEndedCommand } from "./vm-commands";
import type { VmShellResult } from "./vm-ssh";

const logger = getLogger("server:compute:cloud-home:final-save");

const QUIESCE_TIMEOUT_MS = 60_000;
/** an operator who hasn't acted is told again after this */
const ALERT_AGAIN_MINUTES = 24 * 60;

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
   * out and in any case before the first answer that isn't `keep-running`. In the same
   * step the caller must make sure that a start now waits for the result. */
  stillWanted: () => Promise<boolean>;
}

export type FinalSaveResult =
  /** Delete the server. This is final: from now on it is the answer for this server also
   * if it is to be started again. Only the next one can have /home.
   * - saved: nothing is lost that was there when the user's programs were ended. (What
   *   runs as root or in a container isn't ended, see the docs)
   * - nothing-to-save: this server never had /home, or lost it to a later one
   * - discarded: the owner agreed to lose what changed since the last good save
   * - no-credit: that is lost too, because nobody pays any longer */
  | {
      action: "stop";
      because: ReleasedBecause | "nothing-to-save";
      last_good_save_at: Date | null;
    }
  /** Keep the server, let its user in again, and call this again then, or sooner if
   * a save has worked or the owner has agreed. Without a time: only then. */
  | { action: "keep-running"; try_again_at?: Date }
  /** stillWanted said no, or cancelFinalSave came before the end. Don't delete it. */
  | { action: "cancelled" };

/** One try to save /home from a server that is to be deleted. Only `stop` allows its
 * deletion. It may be called at any time: before the next try is due, it only says
 * when that is. Throws if the VM has no cloud /home, and if it has another server now. */
export async function finalSaveCloudHome(
  server: CloudHomeServer,
  opts: FinalSaveOptions,
): Promise<FinalSaveResult> {
  const { instance } = server;
  const { usd_per_hour, paidTimeLeft, stillWanted } = opts;
  let answer: Promise<boolean> | undefined;
  const wanted = async () => await (answer ??= stillWanted());
  let volume = await beginStop(instance);
  // (stillWanted isn't asked: a server that was let go can't be used again)
  if (letGoBefore(volume, instance)) return stopNow(volume);
  if (volume.restored_instance !== instance) {
    return (await wanted())
      ? { ...stopNow(volume), because: "nothing-to-save" }
      : { action: "cancelled" };
  }
  const { id } = volume;
  const stop_id = volume.stop_id!;
  const finish = async (because: ReleasedBecause): Promise<FinalSaveResult> =>
    (await wanted())
      ? await letGo(instance, stop_id, because)
      : { action: "cancelled" };
  if (discardAgreed(volume)) return await finish("discarded");

  // (it reads the row also if nothing is counted: a try has changed that)
  const count = async (
    paid: number | undefined,
    unpaid_ms: number,
    ofThisTry = false,
  ) =>
    await update(id, instance, (v) => {
      if (paid === undefined || v.stop_id !== stop_id) return {};
      const now = Date.now();
      if (paid > 0) {
        return {
          ...countUnpaidTime(v, {
            instance,
            unpaid_ms: null,
            usd_per_hour,
            now,
          }),
          stop_paid_until: Number.isFinite(paid) ? new Date(now + paid) : null,
        };
      }
      const begins = v.unpaid_instance !== instance || !v.unpaid_counted_at;
      // (this look can come long after the last one, as after a hub was down)
      const since = v.stop_paid_until
        ? Math.max(0, now - v.stop_paid_until.valueOf())
        : 0;
      return {
        ...countUnpaidTime(v, {
          instance,
          unpaid_ms: Math.max(unpaid_ms, since),
          usd_per_hour,
          now,
        }),
        // Nothing is given up without a try since nobody pays: what made the
        // earlier ones fail may be long repaired.
        ...(begins && !ofThisTry ? { stop_attempt_at: null } : {}),
      };
    });
  const step = async (
    paid: number | undefined,
    unpaid_ms: number,
    ofThisTry = false,
  ) => {
    volume = await count(paid, unpaid_ms, ofThisTry);
    const now = Date.now();
    const unpaid = paid !== undefined && paid <= 0;
    const next = finalSaveStep(volume, { unpaid, usd_per_hour, now });
    if (typeof next === "string" || unpaid || paid === undefined) return next;
    if (paid === Infinity) return next;
    // (when the paid time ends, that has to be looked at)
    const wait = next.wait_until?.valueOf() ?? Infinity;
    return { wait_until: new Date(Math.min(wait, now + paid)) };
  };
  const cancelled = () => volume.stop_id !== stop_id;
  const began = Date.now();
  const paid = await paidTimeLeft();
  let paidNow = paid;
  let next = await step(paid, 0);
  if (cancelled()) return { action: "cancelled" };
  if (next === "try") {
    // Everything on the VM ends when the paid time and the unpaid time do.
    const end =
      began + (paid ?? Infinity) + unpaidTryTime(volume, usd_per_hour);
    const inTime = async (run: (ms: number) => Promise<boolean>) => {
      const left = Math.min(SAVE_TIMEOUT_MS, end - Date.now());
      return left > 0 && (await run(left));
    };
    const save = async (trigger: "timer" | "stop") =>
      await inTime(
        async (ms) =>
          (await saveCloudHome(server, trigger, ms)).kind === "saved",
      );
    /** how long nobody has paid, if someone did at first */
    const unpaidSince = () =>
      Math.max(0, Date.now() - began - (paid ?? Infinity));
    // Its user may be at work on what is wrong. So after a failed try, while the
    // server is paid, a save that throws nobody out has to work first.
    const gently = volume.stop_attempts > 0 && paid !== 0;
    volume = await update(id, instance, (v) =>
      v.stop_id === stop_id
        ? { stop_attempt_at: NOW, stop_attempts: v.stop_attempts + 1 }
        : {},
    );
    if (cancelled()) return { action: "cancelled" };
    if (
      (!gently || (await save("timer"))) &&
      (await inTime((ms) => earlierRunsEnded(server, id, ms)))
    ) {
      const stop = await wanted();
      const saved =
        stop &&
        (await inTime((ms) => endUserProcesses(server, id, opts, ms))) &&
        (await save("stop"));
      if (saved || !stop) {
        // (what began before is counted when the server or the stop is given up)
        if (unpaidSince()) await count(0, unpaidSince(), true);
        return saved ? await finish("saved") : { action: "cancelled" };
      }
    }
    paidNow = await paidTimeLeft();
    next = await step(paidNow, unpaidSince(), true);
    if (cancelled()) return { action: "cancelled" };
  }
  if (volume.save_waits_for === "operator") {
    alertAdmins(volume, paidNow !== undefined && paidNow <= 0);
  }
  if (next === "stop") return await finish("no-credit");
  return {
    action: "keep-running",
    try_again_at: next === "try" ? new Date() : next.wait_until,
  };
}

function alertAdmins(v: CloudVolume, unpaid: boolean) {
  void adminAlert({
    // (another one than while it was paid: that may have been sent today)
    subject: `The cloud /home of a VM can't be saved${unpaid ? ", and it stops within an hour" : ""}: volume ${v.id}`,
    body: `The VM ${v.vm_id} is to be stopped, and the final save of its cloud /home fails for a reason that only an operator can remove. ${
      unpaid
        ? "Nobody pays for it, so in an hour at most it stops, and what changed since the last good save is lost, unless that is repaired before"
        : "It runs on until somebody acts"
    }. See "The final save" in docs/managed-vm-cloud-home.md.`,
    dedupMinutes: ALERT_AGAIN_MINUTES,
    dedupBySubject: true,
  });
}

/** This server's /home is given up: there is no way back to it. */
const letGoBefore = (v: CloudVolume, instance: string) =>
  v.released_instance === instance && v.restored_instance !== instance;

/** The answer once a server was let go, also by another call. */
const stopNow = (v: CloudVolume) => ({
  action: "stop" as const,
  because: v.released_because ?? ("nothing-to-save" as const),
  last_good_save_at: lastGoodSaveAt(v),
});

const latest = async (instance: string) =>
  await getVmCloudVolume(parseCloudHomeInstance(instance).vm_id);

/** The row as it is after this. Throws if the VM has another server now, or this one
 * was let go meanwhile. */
async function update(
  id: string,
  instance: string,
  updates: Parameters<typeof updateCloudVolumeIf>[2],
): Promise<CloudVolume> {
  const { volume, applied } = await updateCloudVolumeIf(
    { id, instance },
    (v, vm) => vm.current && v.restored_instance === instance,
    updates,
  );
  if (!volume) throw new Error("the VM's cloud /home is gone");
  if (!applied) throw new Error("this server doesn't have /home any more");
  return volume;
}

/** (for whatever ends a stop, or comes before one) */
const noStop = (v: CloudVolume, instance: string) => ({
  stop_instance: null,
  stop_id: null,
  stop_requested_at: null,
  stop_attempt_at: null,
  stop_attempts: 0,
  stop_paid_until: null,
  discard_agreed_at: null,
  discard_agreed_by: null,
  discard_shown_save_at: null,
  // (what was used stays counted, but the server's further life isn't a stop)
  ...endUnpaidTime(v, instance, Date.now()),
});

/** What an earlier stop left, also an agreement, isn't about this server's stop. */
async function beginStop(instance: string): Promise<CloudVolume> {
  const volume = await latest(instance);
  if (!volume) throw new Error("this VM has no cloud /home");
  if (volume.restored_instance !== instance) return volume;
  if (volume.state === "deleting")
    return { ...volume, restored_instance: null };
  if (volume.stop_instance === instance) return volume;
  return await update(volume.id, instance, (v) =>
    v.stop_instance === instance
      ? {}
      : {
          ...noStop(v, instance),
          stop_instance: instance,
          stop_id: randomUUID(),
          stop_requested_at: NOW,
        },
  );
}

/** The server isn't to be stopped any more (it was started again).
 * - cancelled: a final save was under way. Its user may have been thrown out, and has to
 *   be let in again
 * - no-stop: none was, so there is nothing to do
 * - too-late: this server was let go, and saves no more. It has to be deleted, and the
 *   start gets a new one.
 * Without this, an agreement would also hold for the next stop. */
export async function cancelFinalSave(
  instance: string,
): Promise<"cancelled" | "no-stop" | "too-late"> {
  const found = await latest(instance);
  if (!found) return "no-stop";
  const { volume, applied } = await updateCloudVolumeIf(
    { id: found.id, instance },
    (v) =>
      v.restored_instance === instance &&
      v.stop_instance === instance &&
      // (not another stop that began since)
      v.stop_id === found.stop_id,
    (v) => noStop(v, instance),
  );
  if (applied) return "cancelled";
  return volume && letGoBefore(volume, instance) ? "too-late" : "no-stop";
}

/** The owner agrees that this server is deleted although its final save fails, and
 * that everything since the last good save is lost. `shown_save_at` is the time of
 * that save as it was shown to the owner (null: that there is none), and `stop_id` the
 * stop for which it was shown (cloudHomeSaveHealth has both). If one of them isn't the
 * right one (now), nothing is recorded, and the owner has to be asked again. The
 * agreement ends with the stop, and with the next good save. */
export async function agreeToLoseUnsaved({
  instance,
  stop_id,
  account_id,
  shown_save_at,
}: {
  instance: string;
  stop_id: string;
  account_id: string;
  shown_save_at: Date | null;
}): Promise<
  | { kind: "agreed" }
  | { kind: "changed"; stop_id: string | null; last_good_save_at: Date | null }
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
        v.stop_id === stop_id &&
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
    ? {
        kind: "changed",
        stop_id: volume.stop_id,
        last_good_save_at: lastGoodSaveAt(volume),
      }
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
  most: number,
) =>
  await onServer(
    server,
    id,
    quiesceUserCommand(controllerPublicKey),
    Math.min(QUIESCE_TIMEOUT_MS, most),
    ({ stderr }) =>
      `the programs that run on the server could not be ended: ${endOf(stderr)}`,
  );

/** This server saves no more, if this stop is still under way, and its reason still
 * holds. Else nothing is written, and the server must not be deleted. */
async function letGo(
  instance: string,
  stop_id: string,
  because: ReleasedBecause,
): Promise<FinalSaveResult> {
  const thisStop = (v: CloudVolume) =>
    v.restored_instance === instance &&
    v.stop_instance === instance &&
    v.stop_id === stop_id;
  const holds = (v: CloudVolume) => because !== "discarded" || discardAgreed(v);
  const released = await releaseCloudVolumeInstance(
    instance,
    because,
    (v) => thisStop(v) && holds(v),
    // (nothing is given up without a record of it)
    because === "saved"
      ? undefined
      : (v, db) => recordCloudVolumeEvent(givenUp(v, instance, because), db),
  );
  const volume = await latest(instance);
  if (!volume) throw new Error("the VM's cloud /home is gone");
  if (!released && !letGoBefore(volume, instance)) {
    return thisStop(volume)
      ? // (like a newer save that ended the agreement: the stop goes on without it)
        { action: "keep-running", try_again_at: new Date() }
      : { action: "cancelled" };
  }
  if (released && because !== "saved") {
    logger.warn(
      "cloud /home: stopping a server with unsaved changes",
      givenUp(volume, instance, because),
    );
  }
  return stopNow(volume);
}

function givenUp(
  v: CloudVolume,
  instance: string,
  because: "discarded" | "no-credit",
): CloudVolumeAuditEvent {
  const discarded = because === "discarded";
  return {
    volume_id: v.id,
    action: discarded
      ? "cloud_home_unsaved_discarded"
      : "cloud_home_unsaved_lost",
    status: discarded ? "success" : "failure",
    actor_kind: discarded ? "account" : "worker",
    actor_account_id: v.discard_agreed_by,
    details: {
      instance,
      last_good_save_at: lastGoodSaveAt(v)?.toISOString() ?? null,
      shown_save_at: v.discard_shown_save_at?.toISOString() ?? null,
      unpaid_ms: v.unpaid_ms,
    },
  };
}
