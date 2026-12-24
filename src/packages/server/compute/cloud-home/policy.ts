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

/** Who has to do something before a save is worth another try:
 * - owner: something about /home itself. Only the owner's own request tries again;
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
>;

const after = (time: Date | null, ms: number) =>
  new Date((time?.valueOf() ?? 0) + ms);

const latest = (...times: (Date | null)[]): Date | null =>
  times.reduce((a, b) => (!a || (b && b > a) ? b : a), null);

/** When a running VM's /home is saved next. Undefined: not until someone acts. */
export function nextSaveAt(v: SaveState): Date | undefined {
  if (v.save_waits_for) return undefined;
  if (!v.save_failing_since) {
    // (push_started_at: also after a push that the hub couldn't confirm, or whose
    // end it never learned)
    return after(
      latest(v.last_push_at, v.last_restore_at, v.push_started_at),
      SAVE_INTERVAL_MS,
    );
  }
  return after(
    latest(v.last_push_error_at, v.push_started_at, v.last_restore_at),
    v.attempts < RETRY_MAX_ATTEMPTS ? SAVE_RETRY_MS : SAVE_SLOW_RETRY_MS,
  );
}

/** Room that must be left on the disk after a restore. */
export function spareBytes(home_bytes: number): number {
  return Math.max(2e9, Math.ceil(home_bytes / 10));
}

/** What the owner is told about the saves of a running VM. */
export interface CloudHomeSaveHealth {
  /** null: nothing was ever saved */
  last_good_save_at: Date | null;
  /** from the first failed save on; null: the last one worked */
  failing_since: Date | null;
  why: string | null;
  /** It doesn't pass by itself, or hasn't: tell the owner and the admins, not only
   * whoever looks at the VM */
  lasting: boolean;
  waits_for: SaveWaitsFor | null;
}

export function lastGoodSaveAt(
  v: Pick<CloudVolume, "last_push_at" | "head_generation" | "last_restore_at">,
): Date | null {
  // (a save that the hub learned of only when it was restored has no time of its own)
  return (
    v.last_push_at ?? (v.head_generation === null ? null : v.last_restore_at)
  );
}

export function cloudHomeSaveHealth(v: CloudVolume): CloudHomeSaveHealth {
  const failing = v.save_failing_since !== null;
  return {
    last_good_save_at: lastGoodSaveAt(v),
    failing_since: v.save_failing_since,
    // (stored without anything secret, see errorText in volumes.ts)
    why: failing ? v.error : null,
    lasting:
      failing && (!!v.save_waits_for || v.attempts >= RETRY_MAX_ATTEMPTS),
    waits_for: v.save_waits_for,
  };
}
