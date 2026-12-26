/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// When a VM's cloud /home is saved, and what follows when a save fails. Nothing here
// reads or writes anything. The rules are explained in
// docs/managed-vm-cloud-home.md ("Restoring and saving").

import {
  RETRY_MAX_ATTEMPTS,
  sbCloudRetryMayHelp,
  type SbCloudOutcome,
} from "./sb-cloud";
import type { CloudVolume } from "./volumes";

const MINUTE = 60_000;

export const SAVE_INTERVAL_MS = 15 * MINUTE;
/** After a save that failed, and after RETRY_MAX_ATTEMPTS of them in a row. */
export const SAVE_RETRY_MS = 5 * MINUTE;
export const SAVE_SLOW_RETRY_MS = 60 * MINUTE;
/** No save for this long is told, whatever the reason, and a stop that takes as long:
 * longer than the usual wait and
 * the longest run together. */
export const SAVE_OVERDUE_MS = 120 * MINUTE;
/** The save before a stop holds up the stop: tried again sooner. */
export const FINAL_SAVE_RETRY_MS = 2 * MINUTE;

/** Server time that a VM may use for its final save while nobody pays for it, on one
 * UTC day. Whichever comes first. */
export const UNPAID_MAX_MS = 60 * MINUTE;
export const UNPAID_MAX_USD = 5;
/** The first try of a stop, and the first one since nobody pays, gets this (or what
 * UNPAID_MAX_USD pays for, if that is less) also if an earlier stop has used up the time
 * of the day: nothing is given up without a real try. That is once a day too: else each
 * small credit that is added and used up would bring one more. */
export const FIRST_TRY_MS = 10 * MINUTE;

/** Who has to do something before a save is worth another try:
 * - owner: something about /home itself. The owner's request tries again at once, and
 *   the timer once an hour: it may be repaired by now, and nobody has to say so;
 * - operator: something about the volume or the tool. Nothing tries again. */
export type SaveWaitsFor = "owner" | "operator";

/** Null: it may work the next time. */
export function saveWaitsFor(outcome: SbCloudOutcome): SaveWaitsFor | null {
  if (sbCloudRetryMayHelp(outcome, 0)) return null;
  switch (outcome.kind) {
    case "files-skipped":
    case "empty-folder":
    case "folder-gone":
    case "folder-refused":
      return "owner";
    default:
      return "operator";
  }
}

type SaveState = Pick<
  CloudVolume,
  | "attempts"
  | "save_failing_since"
  | "save_waits_for"
  | "last_push_at"
  | "last_restore_at"
  | "last_push_error_at"
  | "push_started_at"
  | "save_requested_at"
  | "save_waits_until"
>;

const after = (time: Date | null, ms: number) =>
  new Date((time?.valueOf() ?? 0) + ms);

const latest = (...times: (Date | null)[]): Date | null =>
  times.reduce((a, b) => (!a || (b && b > a) ? b : a), null);

/** The owner asked for a save, and none has been tried since. Each try clears the request
 * that it covers (volumes.ts), so one that comes during a try stays, however that ends. */
export const saveRequested = (v: Pick<SaveState, "save_requested_at">) =>
  v.save_requested_at !== null;

/** When a running VM's /home is saved next. Undefined: not until someone acts.
 * If `saveRequested`, it is saved with the trigger "owner".
 * Not whether a save still runs: during a long one this time is already past. The
 * caller must see to it that there is only one. */
export function nextSaveAt(v: SaveState): Date | undefined {
  if (v.save_waits_for === "operator") return undefined;
  if (saveRequested(v)) return v.save_requested_at!;
  if (!v.save_failing_since) {
    // (push_started_at: also after a push that the hub couldn't confirm, or whose
    // end it never learned)
    return after(
      latest(v.last_push_at, v.last_restore_at, v.push_started_at),
      SAVE_INTERVAL_MS,
    );
  }
  const again = after(
    latest(v.last_push_error_at, v.push_started_at, v.last_restore_at),
    !v.save_waits_for && v.attempts < RETRY_MAX_ATTEMPTS
      ? SAVE_RETRY_MS
      : SAVE_SLOW_RETRY_MS,
  );
  return latest(again, v.save_waits_until)!;
}

type Added = Pick<CloudVolume, "added_day" | "added_day_bytes">;

/** What saves have added to the drive on the UTC day of `now`. (Not
 * pushed_bytes_since_measured: each measurement sets that back.) */
export const addedOnDay = (v: Added, now: number): number =>
  v.added_day === utcDay(now) ? v.added_day_bytes : 0;

export const countAdded = (v: Added, bytes: number, now: number): Added => ({
  added_day: utcDay(now),
  added_day_bytes: addedOnDay(v, now) + bytes,
});

export const nextUtcDay = (now: number) =>
  new Date(Date.parse(utcDay(now)) + 24 * 60 * MINUTE);

/** Room that must be left on the disk after a restore. */
export function spareBytes(home_bytes: number): number {
  return Math.max(2e9, Math.ceil(home_bytes / 10));
}

/** The room that a server's disk must have for a restore. */
export const bytesNeeded = (home_bytes: number) =>
  home_bytes + spareBytes(home_bytes);

/** What the owner is told about the saves of a running VM. */
export interface CloudHomeSaveHealth {
  /** null: nothing was ever saved */
  last_good_save_at: Date | null;
  /** from the first failed save on; null: the last one worked */
  failing_since: Date | null;
  why: string | null;
  /** Nothing has been saved for SAVE_OVERDUE_MS, also if no save has failed: the hub
   * couldn't check any, or made none */
  overdue: boolean;
  /** the stop that is under way, for agreeToLoseUnsaved (final-save.ts) */
  stop_id: string | null;
  /** The VM is to be stopped, and its final save doesn't get done, also if other saves
   * work meanwhile: it runs on, and its owner pays */
  stop_fails: boolean;
  /** It doesn't pass by itself, or hasn't, or one of the two above: tell the owner and the
   * admins, not only whoever looks at the VM */
  lasting: boolean;
  waits_for: SaveWaitsFor | null;
  /** The last good save has no room any more on a disk like the one that this server
   * started with: the VM's next start would be refused. Tell the owner while it still
   * runs, also if all saves work. */
  needs_larger_disk: {
    home_bytes: number;
    needed_bytes: number;
    room_bytes: number;
  } | null;
}

function needsLargerDisk(
  v: CloudVolume,
): CloudHomeSaveHealth["needs_larger_disk"] {
  const { home_bytes, disk_room_bytes: room_bytes } = v;
  // (measured on an earlier server, or not at all)
  if (v.restore_started_instance !== v.restored_instance) return null;
  if (home_bytes === null || room_bytes === null) return null;
  const needed_bytes = bytesNeeded(home_bytes);
  return needed_bytes > room_bytes
    ? { home_bytes, needed_bytes, room_bytes }
    : null;
}

export function lastGoodSaveAt(
  v: Pick<CloudVolume, "last_push_at" | "head_generation" | "last_restore_at">,
): Date | null {
  // (a save that the hub learned of only when it was restored has no time of its own)
  return (
    v.last_push_at ?? (v.head_generation === null ? null : v.last_restore_at)
  );
}

export function cloudHomeSaveHealth(
  v: CloudVolume,
  now = Date.now(),
): CloudHomeSaveHealth {
  const failing = v.save_failing_since !== null;
  // (a new server has just got what was saved, or an empty folder)
  const since = latest(v.last_push_at, v.last_restore_at);
  const overdue = !!since && now - since.valueOf() >= SAVE_OVERDUE_MS;
  const stopping =
    v.stop_instance !== null && v.stop_instance === v.restored_instance;
  const stop_fails =
    stopping &&
    (v.stop_attempts >= RETRY_MAX_ATTEMPTS ||
      // (whatever holds it up, also if nothing is tried)
      now - (v.stop_requested_at?.valueOf() ?? now) >= SAVE_OVERDUE_MS);
  return {
    last_good_save_at: lastGoodSaveAt(v),
    failing_since: v.save_failing_since,
    // (stored without anything secret, see errorText in volumes.ts)
    why: failing ? v.error : null,
    overdue,
    stop_id: stopping ? v.stop_id : null,
    stop_fails,
    lasting:
      overdue ||
      stop_fails ||
      (failing &&
        (!!v.save_waits_for ||
          v.attempts >= RETRY_MAX_ATTEMPTS ||
          (v.save_waits_until?.valueOf() ?? 0) > now)),
    waits_for: v.save_waits_for,
    needs_larger_disk: needsLargerDisk(v),
  };
}

// ---- the final save

type UnpaidTime = Pick<
  CloudVolume,
  | "unpaid_day"
  | "unpaid_ms"
  | "unpaid_usd"
  | "unpaid_usd_per_hour"
  | "unpaid_instance"
  | "unpaid_counted_at"
  | "stop_paid_until"
>;

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What the VM has used unpaid, up to now, on the day when that time began. Between two
 * calls all time counts, whatever the hub did meanwhile: the server ran. If nobody pays
 * and nothing was counted yet, it began when the paid time ended (`stop_paid_until`),
 * however late this call is. Time that goes on over midnight stays with the day it
 * began, so midnight gives a stop no more time. */
export function countUnpaidTime(
  v: UnpaidTime,
  {
    instance,
    paid,
    usd_per_hour,
    now,
  }: { instance: string; paid: boolean; usd_per_hour: number; now: number },
) {
  const counted = v.unpaid_instance === instance ? v.unpaid_counted_at : null;
  // (someone pays again: then for the time since the paid one ended too)
  const since = counted ?? (paid ? null : v.stop_paid_until);
  const from = Math.min(now, since?.valueOf() ?? now);
  const day = counted ? v.unpaid_day : utcDay(from);
  const more = now - from;
  const usd = usd_per_hour > 0 ? (more / (60 * MINUTE)) * usd_per_hour : 0;
  const sameDay = v.unpaid_day === day;
  return {
    unpaid_day: day,
    unpaid_ms: (sameDay ? v.unpaid_ms : 0) + Math.round(more),
    unpaid_usd: (sameDay ? v.unpaid_usd : 0) + usd,
    unpaid_usd_per_hour: usd_per_hour > 0 ? usd_per_hour : 0,
    unpaid_instance: instance,
    unpaid_counted_at: paid ? null : new Date(now),
  };
}

/** The unpaid time of this server ends now, with the stop or without: whatever ended it,
 * what was used since it was counted last counts too. Nothing if no such time was known to
 * be under way: that the paid time was to end by now doesn't say so, credit may have been
 * added (so who ends a stop asks first). If it was that of an earlier server, which went
 * without an end, nobody knows for how long it ran, so nothing more counts. */
export function endUnpaidTime(
  v: UnpaidTime,
  instance: string,
  now: number,
): Partial<UnpaidTime> {
  if (!v.unpaid_counted_at) return {};
  if (v.unpaid_instance !== instance) return { unpaid_counted_at: null };
  const { unpaid_usd_per_hour: usd_per_hour } = v;
  return {
    ...countUnpaidTime(v, { instance, paid: false, usd_per_hour, now }),
    unpaid_counted_at: null,
  };
}

/** Whether the owner has agreed to lose what isn't saved: only if the save that was
 * shown is still the last good one. */
export const discardAgreed = (
  v: Pick<CloudVolume, "discard_agreed_at" | "discard_shown_save_at"> &
    Parameters<typeof lastGoodSaveAt>[0],
): boolean =>
  !!v.discard_agreed_at &&
  v.discard_shown_save_at?.valueOf() === lastGoodSaveAt(v)?.valueOf();

/** How much longer (ms) the VM may run unpaid. If its price isn't known, only the
 * time counts. */
export function unpaidTimeLeft(v: UnpaidTime, usd_per_hour: number): number {
  const time = UNPAID_MAX_MS - v.unpaid_ms;
  const money = UNPAID_MAX_USD - v.unpaid_usd;
  return Math.max(
    0,
    usd_per_hour > 0
      ? Math.min(time, (money / usd_per_hour) * 60 * MINUTE)
      : time,
  );
}

/** Whether the VM can still have a try beyond the time of this day. */
const extraTryLeft = (v: Pick<CloudVolume, "unpaid_day" | "unpaid_try_day">) =>
  v.unpaid_try_day !== v.unpaid_day;

/** Whether an unpaid stop that begins now ends without a real try, or without any: the
 * owner has to know that in advance. */
export const extraTryUsed = (
  v: Pick<CloudVolume, "unpaid_try_day">,
  now: number,
) => v.unpaid_try_day === utcDay(now);

/** How long (ms) a try that begins now goes on once nobody pays, which is in `paid_ms`.
 * The first one of a stop, and one that begins while someone pays, is a real one in any
 * case: it gets FIRST_TRY_MS in all. If the day's time isn't enough for that, this is the
 * day's extra try, and the caller has to note it (`unpaid_try_day`). */
export function unpaidTryTime(
  v: UnpaidTime & Pick<CloudVolume, "stop_attempt_at" | "unpaid_try_day">,
  { usd_per_hour, paid_ms }: { usd_per_hour: number; paid_ms: number },
): { ms: number; extra: boolean } {
  const left = unpaidTimeLeft(v, usd_per_hour);
  if ((!v.stop_attempt_at || paid_ms > 0) && extraTryLeft(v)) {
    const ms = Math.min(
      FIRST_TRY_MS - paid_ms,
      unpaidTimeLeft({ ...v, unpaid_ms: 0, unpaid_usd: 0 }, usd_per_hour),
    );
    if (ms > left) return { ms, extra: true };
  }
  return { ms: left, extra: false };
}

/** The longest that a removal can go on, if nobody recorded its end: its hub died. */
export const REMOVAL_MAX_MS = 2 * 60 * MINUTE;

/** A timed save waits while a removal goes on, as it would be refused. But not longer than
 * this from when that began, whatever became of it: a crash loses what isn't saved. */
const REMOVAL_HOLDS_TIMER_MS = 30 * MINUTE;

/** SQL, for a volume's row: whether its timed saves wait now. (Never by retention_run_id:
 * that stands while the hub only looks, and for hours after a hub died.) */
export const REMOVAL_HOLDS_TIMER = `COALESCE(retention_removal_ended IS NULL
  AND retention_removal_began > NOW() - interval '${REMOVAL_HOLDS_TIMER_MS} milliseconds', FALSE)`;

/** Whether the last push, which was refused, overlapped with a removal by the hub's own
 * clean-up. That the volume had changed is what the server says, and its owner is root
 * there: so what the hub has recorded decides, all of it by the database's clock. */
export function refusedByCleanUp(
  v: Pick<
    CloudVolume,
    | "push_instance"
    | "push_started_at"
    | "last_push_error_at"
    | "retention_removal_began"
    | "retention_removal_ended"
  >,
  instance: string,
): boolean {
  const began = v.retention_removal_began?.valueOf();
  const from = v.push_started_at?.valueOf();
  const to = v.last_push_error_at?.valueOf();
  if (began == null || from == null || to == null) return false;
  const ended = v.retention_removal_ended?.valueOf() ?? began + REMOVAL_MAX_MS;
  return v.push_instance === instance && began <= to && ended >= from;
}

type UsedByTries = Pick<
  CloudVolume,
  "unpaid_day" | "unpaid_ms" | "unpaid_usd" | "unpaid_try_day"
>;

/** A try of a stop whose save was refusedByCleanUp: `v` with its time counted, `before` as
 * it was when the try began.
 * - It is none of those after which the stop is tried less often. (It stays one at least,
 *   so the next one throws nobody out before a save has worked.)
 * - What it used of the time that nobody pays for is given back, once for each removal: the
 *   next one is due at once and is like that one, also if it was the day's extra try. No
 *   more is given back than one stop may use. */
export function giveBackTry(
  v: UsedByTries & Pick<CloudVolume, "retention_removal_excused">,
  before: UsedByTries & Pick<CloudVolume, "stop_attempts">,
) {
  const stop_attempts = Math.max(1, before.stop_attempts);
  const sameDay = v.unpaid_day === before.unpaid_day;
  const used_ms = v.unpaid_ms - (sameDay ? before.unpaid_ms : 0);
  const used_usd = v.unpaid_usd - (sameDay ? before.unpaid_usd : 0);
  const wasExtra = v.unpaid_try_day !== before.unpaid_try_day;
  if (
    v.retention_removal_excused ||
    !(used_ms > 0 || used_usd > 0 || wasExtra)
  ) {
    return { stop_attempts };
  }
  return {
    stop_attempts,
    unpaid_ms: v.unpaid_ms - Math.min(used_ms, UNPAID_MAX_MS),
    unpaid_usd: v.unpaid_usd - Math.min(used_usd, UNPAID_MAX_USD),
    unpaid_try_day: before.unpaid_try_day,
    stop_attempt_at: null,
    retention_removal_excused: true as const,
  };
}

/** What to do about a server that is to be deleted and whose /home isn't saved yet:
 * try to save it, stop, or wait (without a time: until an operator has repaired it, or the
 * owner has agreed). It stops only if nobody pays for it, and then what isn't saved is given up. */
export function finalSaveStep(
  v: SaveState &
    UnpaidTime &
    Pick<CloudVolume, "stop_attempt_at" | "stop_attempts" | "unpaid_try_day">,
  {
    unpaid,
    usd_per_hour,
    now,
  }: { unpaid: boolean; usd_per_hour: number; now: number },
): "try" | "stop" | { wait_until?: Date } {
  const tried = v.stop_attempt_at;
  const end = now + unpaidTimeLeft(v, usd_per_hour);
  if (unpaid && end <= now && (tried || !extraTryLeft(v))) return "stop";
  // (whatever the timer's saves wait for: it may be repaired by now)
  if (!tried) return "try";
  // (unpaid it is tried again all the same: somebody may repair it in that time)
  if (v.save_waits_for === "operator" && !unpaid) return {};
  // (not v.attempts: a save that worked in between resets that)
  const soon =
    unpaid || (!v.save_waits_for && v.stop_attempts < RETRY_MAX_ATTEMPTS);
  const at = after(tried, soon ? FINAL_SAVE_RETRY_MS : SAVE_SLOW_RETRY_MS);
  if (at.valueOf() <= now) return "try";
  return { wait_until: unpaid && at.valueOf() > end ? new Date(end) : at };
}
