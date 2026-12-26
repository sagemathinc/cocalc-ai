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
  FINAL_SAVE_RETRY_MS,
  finalSaveStep,
  giveBackTry,
  lastGoodSaveAt,
  refusedByCleanUp,
  unpaidTryTime,
} from "./policy";
import {
  EARLIER_RUN,
  adoptHome,
  runSeconds,
  saveCloudHome,
  SAVE_TIMEOUT_MS,
  settleRestore,
  type CloudHomeServer,
} from "./run";
import {
  hasHold,
  isHeld,
  isSeenHold,
  NO_HOLD,
  openGrant,
  type SeenHold,
  type WithDecision,
} from "./restore-grant";
import { quiesceUserCommand } from "./sb-cloud";
import {
  getVmCloudVolume,
  NOW,
  parseCloudHomeInstance,
  recordCloudVolumeSaveFailure,
  release,
  releaseCloudVolumeInstance,
  updateCloudVolumeIf,
  type CloudVolume,
  type GivenUpBecause,
  type ReleasedBecause,
} from "./volumes";
import { EARLIER_RUN_EXIT, sbCloudRunsEndedCommand } from "./vm-commands";
import type { VmShellResult } from "./vm-ssh";

const logger = getLogger("server:compute:cloud-home:final-save");

const QUIESCE_TIMEOUT_MS = 60_000;
/** to find out who pays */
const PAYMENT_TIMEOUT_MS = 10_000;
const SETTLE_AGAIN_MS = 60_000;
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
   * - no-credit: that is lost too, because nobody pays any longer
   * - server-lost: so is that, see recordLostServer */
  | {
      action: "stop";
      because: ReleasedBecause | "nothing-to-save";
      last_good_save_at: Date | null;
    }
  /** Keep the server, let its user in again, and call this again then, or sooner if
   * a save has worked or the owner has agreed. Without a time: only then.
   * `undecided`: it has /home, but the hub can't read which save that came from, so no
   * last save can begin. Nothing is given up for that: admins must hear of it */
  | { action: "keep-running"; try_again_at?: Date; undecided?: true }
  /** nobody may touch it before an admin has looked: see restore-grant.ts */
  | { action: "held" }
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
  const undecided = await decideRestore(server);
  if (undecided) return undecided;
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

  const payment = async () => await findPayment(paidTimeLeft);
  /** if the save of this try was refused because the volume had changed: as it was when
   * the try began */
  let tidied: CloudVolume | undefined;
  // (it reads the row also if nothing is counted: a try has changed that)
  const count = async (payment: Payment | undefined, ofThisTry = false) =>
    await update(id, instance, (v) => {
      if (v.stop_id !== stop_id) return {};
      // Nothing is given up because of the hub's own clean-up.
      const byCleanUp = (counted: Partial<CloudVolume> = {}) =>
        ofThisTry && tidied && refusedByCleanUp(v, instance)
          ? giveBackTry({ ...v, ...counted }, tidied)
          : {};
      // (its time is counted once it is known who pays)
      if (!payment) return byCleanUp();
      const { paid, until } = payment;
      const now = Date.now();
      const begins = v.unpaid_instance !== instance || !v.unpaid_counted_at;
      const counted = countUnpaidTime(v, { instance, paid, usd_per_hour, now });
      return {
        ...counted,
        ...(paid
          ? { stop_paid_until: until < Infinity ? new Date(until) : null }
          : // Nothing is given up without a try since nobody pays: what made the
            // earlier ones fail may be long repaired. (One that began while someone
            // paid went on after that as long as such a try does.)
            begins && !ofThisTry
            ? { stop_attempt_at: null }
            : {}),
        ...byCleanUp(counted),
      };
    });
  if (discardAgreed(volume)) {
    await count(await payment());
    return await finish("discarded");
  }
  const step = async (payment: Payment | undefined, ofThisTry = false) => {
    volume = await count(payment, ofThisTry);
    const now = Date.now();
    const unpaid = payment?.paid === false;
    const next = finalSaveStep(volume, { unpaid, usd_per_hour, now });
    if (typeof next === "string" || unpaid) return next;
    // When the paid time ends, that has to be looked at. If nobody knows who pays,
    // that has to be asked again.
    const look = payment?.until ?? now + FINAL_SAVE_RETRY_MS;
    const at = Math.min(next.wait_until?.valueOf() ?? Infinity, look);
    return at < Infinity ? { wait_until: new Date(at) } : next;
  };
  const cancelled = () => volume.stop_id !== stop_id;
  let pays = await payment();
  let next = await step(pays);
  if (cancelled()) return { action: "cancelled" };
  // (another failure can take the place of this one, which isn't repaired by that)
  const operator = volume.save_waits_for === "operator";
  if (next === "try") {
    const { paid, until } = pays ?? { paid: true, until: Infinity };
    const paid_ms = paid ? Math.max(1, until - Date.now()) : 0;
    const { ms, extra } = unpaidTryTime(volume, { usd_per_hour, paid_ms });
    // Everything on the VM ends when the paid time and the unpaid time do.
    const end = until + ms;
    const inTime = async (run: (ms: number) => Promise<boolean>) => {
      const left = Math.min(SAVE_TIMEOUT_MS, end - Date.now());
      return left > 0 && (await run(left));
    };
    const before = volume;
    const save = async (trigger: "timer" | "stop") =>
      await inTime(async (ms) => {
        const outcome = await saveCloudHome(server, trigger, ms);
        if (outcome.kind === "failed" && outcome.changed_meanwhile) {
          tidied = before;
        }
        return outcome.kind === "saved";
      });
    // Its user may be at work on what is wrong. So after a failed try, while the
    // server is paid, a save that throws nobody out has to work first.
    const gently = volume.stop_attempts > 0 && paid;
    volume = await update(id, instance, (v) =>
      v.stop_id === stop_id
        ? {
            stop_attempt_at: NOW,
            stop_attempts: v.stop_attempts + 1,
            ...(extra ? { unpaid_try_day: v.unpaid_day } : {}),
          }
        : {},
    );
    if (cancelled()) return { action: "cancelled" };
    const saveGently = async () => {
      if (!(await save("timer"))) return false;
      // (the rest of this try comes after that save: status.ts)
      await update(id, instance, (v) =>
        v.stop_id === stop_id && v.stop_attempt_at
          ? { stop_attempt_at: NOW }
          : {},
      );
      return true;
    };
    if (
      (!gently || (await saveGently())) &&
      (await inTime((ms) => earlierRunsEnded(server, id, ms)))
    ) {
      if (!(await wanted())) return { action: "cancelled" };
      if (
        (await inTime((ms) => endUserProcesses(server, id, opts, ms))) &&
        (await save("stop"))
      ) {
        // (what of it was after the paid time)
        if (Date.now() > until) await count(await payment(), true);
        return await finish("saved");
      }
    }
    pays = await payment();
    next = await step(pays, true);
    if (cancelled()) return { action: "cancelled" };
  }
  const waits = operator || volume.save_waits_for === "operator";
  if (next === "stop") {
    const result = await finish("no-credit");
    // (another call may have saved everything meanwhile)
    if (waits && result.action === "stop" && result.because === "no-credit") {
      alertAdmins(volume, "stopped");
    }
    return result;
  }
  if (waits) alertAdmins(volume, pays?.paid === false ? "unpaid" : "runs on");
  return {
    action: "keep-running",
    try_again_at: next === "try" ? new Date() : next.wait_until,
  };
}

/** Whether the server has /home at all, if a restore was about to end when the stop came.
 * Undefined once that is known, and the stop can go on. */
async function decideRestore(
  server: CloudHomeServer,
): Promise<FinalSaveResult | undefined> {
  const { instance } = server;
  const volume = await latest(instance);
  if (!volume) return;
  if (isHeld(volume, instance)) return { action: "held" };
  const wait: FinalSaveResult = {
    action: "keep-running",
    try_again_at: new Date(Date.now() + SETTLE_AGAIN_MS),
  };
  if (hasHold(volume, instance)) {
    // (an admin says that its /home is right: then it is saved like any other)
    const { kind } = await adoptHome(server, volume);
    if (kind === "failed") return { action: "held" };
    return kind === "restored" ? undefined : wait;
  }
  const grant = openGrant(volume, instance);
  // (its files are deleted with the VM)
  if (!grant || volume.state === "deleting") return;
  const end = await settleRestore(server, volume, { stopping: true });
  switch (end.kind) {
    case "held":
      return { action: "held" };
    case "not-recorded":
      return end.because.kind === "unknown"
        ? { ...wait, undecided: true }
        : undefined;
    case "unknown":
      return wait;
  }
}

interface Payment {
  paid: boolean;
  until: number;
}

/** Who pays, and until when (ms), at the moment when that was found out. Undefined if it
 * can't be, also if that fails or takes too long: a stop, and its end, don't wait for it. */
async function findPayment(
  paidTimeLeft: FinalSaveOptions["paidTimeLeft"],
): Promise<Payment | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const ms = await Promise.race([
      paidTimeLeft(),
      new Promise<undefined>((done) => {
        timer = setTimeout(done, PAYMENT_TIMEOUT_MS, undefined);
      }),
    ]);
    return ms === undefined
      ? undefined
      : { paid: ms > 0, until: Date.now() + Math.max(0, ms) };
  } catch (err) {
    if (err instanceof ComputeWorkLeaseLostError) throw err;
    logger.warn("cloud /home: can't find out who pays for a server", {
      err: `${err}`,
    });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const OPERATOR_ALERTS = {
  "runs on": ["", "It runs on until somebody acts"],
  unpaid: [
    ", and it stops within an hour",
    "Nobody pays for it, so in an hour at most it stops, and what changed since the last good save is lost, unless that is repaired before",
  ],
  stopped: [
    ", and it has stopped",
    "Nobody paid for it any longer, so it has stopped, and what changed since the last good save is lost",
  ],
} as const;

function alertAdmins(v: CloudVolume, now: keyof typeof OPERATOR_ALERTS) {
  const [what, follows] = OPERATOR_ALERTS[now];
  void adminAlert({
    // (each has its own subject: an earlier one may have been sent today)
    subject: `The cloud /home of a VM can't be saved${what}: volume ${v.id}`,
    body: `The VM ${v.vm_id} is to be stopped, and the final save of its cloud /home failed for a reason that only an operator can remove. ${follows}. See "The final save" in docs/managed-vm-cloud-home.md.`,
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
 * Without this, an agreement would also hold for the next stop. `paidTimeLeft` is that of
 * FinalSaveOptions: if the credit was used up while the stop waited, and nobody has added
 * any, that time counts as unpaid. If that isn't known, it doesn't. */
export async function cancelFinalSave(
  instance: string,
  paidTimeLeft: FinalSaveOptions["paidTimeLeft"],
): Promise<"cancelled" | "no-stop" | "too-late"> {
  const found = await latest(instance);
  if (!found) return "no-stop";
  const payment = await findPayment(paidTimeLeft);
  const { volume, applied } = await updateCloudVolumeIf(
    { id: found.id, instance },
    (v) =>
      v.restored_instance === instance &&
      v.stop_instance === instance &&
      // (not another stop that began since)
      v.stop_id === found.stop_id,
    (v) => {
      const { unpaid_usd_per_hour: usd_per_hour } = v;
      const now = Date.now();
      const counted =
        payment?.paid === false
          ? countUnpaidTime(v, { instance, paid: false, usd_per_hour, now })
          : {};
      return noStop({ ...v, ...counted }, instance);
    },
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

/** The provider doesn't have this server any more, and CoCalc didn't delete it. What it
 * hadn't saved is lost, and its owner is told. It must be certain that it is gone: from
 * now on another server can get /home. */
export async function recordLostServer(instance: string): Promise<void> {
  await releaseCloudVolumeInstance(
    instance,
    "server-lost",
    () => true,
    (v, db) => recordCloudVolumeEvent(givenUp(v, instance, "server-lost"), db),
  );
}

/** An admin has looked at a held server, and nothing on it is needed. If it had /home, what
 * it hadn't saved is lost, and its owner is told. All of it in one step, and only while the
 * hold is the one that the admin saw. */
export async function giveUpHeldServer(
  id: string,
  seen: SeenHold,
  also: WithDecision,
): ReturnType<typeof updateCloudVolumeIf> {
  const { instance } = seen;
  let lost = false;
  return await updateCloudVolumeIf(
    { id, instance, writes_vm: true },
    (v) => isSeenHold(v, seen),
    (v) => {
      lost = v.restored_instance === instance;
      return {
        ...NO_HOLD,
        ...(lost ? release(v, instance, "server-lost") : {}),
      };
    },
    async (v, db) => {
      if (lost) {
        await recordCloudVolumeEvent(givenUp(v, instance, "server-lost"), db);
      }
      await also(v, db);
    },
  );
}

function givenUp(
  v: CloudVolume,
  instance: string,
  because: GivenUpBecause,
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
      ...(because === "server-lost" ? { because } : {}),
    },
  };
}
