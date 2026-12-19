/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Shared by the hub, the CLI and the frontend: the outcome of one
// "Save /home now" request, and the owner's text while saving is held for
// a repair of the saved copy.

/** A finished save and the owner requests it covered (from..to). */
export interface CloudHomeSaveOutcomeRange {
  from: number;
  to: number;
  ok: boolean;
}

/** Saving /home is held because its saved copy needs a repair.
 * - "running": /home is restored on this VM (its changes are not saved);
 * - "start": this VM's start failed because of this hold (no /home);
 * - "neutral": neither is known (e.g. the VM is stopped). */
export interface CloudHomeRepairHold {
  case: "running" | "start" | "neutral";
  /** the last confirmed save (null: none yet) */
  last_save_at: string | Date | null;
  /** CoCalc's operators were alerted (the alert is recorded as delivered) */
  alerted: boolean;
  /** the reference for support: the volume's id */
  volume_id: string;
}

interface SaveStatus {
  save_done_seq?: number;
  save_done_ok?: boolean | null;
  save_outcomes?: CloudHomeSaveOutcomeRange[] | null;
}

/** The outcome of the save request `seq`: undefined while no finished save
 * covers it; else ok true/false as the save that FIRST covered it went (a
 * later save doesn't change it), or null when that is no longer recorded. */
export function cloudHomeSaveRequestOutcome(
  status: SaveStatus | null | undefined,
  seq: number,
): { ok: boolean | null } | undefined {
  if (!status || !(seq > 0)) return;
  const done = status.save_done_seq ?? 0;
  if (done < seq) return;
  for (const range of status.save_outcomes ?? []) {
    if (range && range.from <= seq && seq <= range.to) {
      return { ok: range.ok === true };
    }
  }
  // (not in the recorded outcomes, e.g. from a hub that didn't record
  //  them: only the request the latest save ended on has a known outcome;
  //  an older one may have been covered by an earlier save that went
  //  differently)
  if (seq === done) return { ok: status.save_done_ok ?? null };
  return { ok: null };
}

/** The owner's text for a repair hold; `formatTime` renders the last
 * confirmed save. */
export function cloudHomeRepairHoldText(
  hold: CloudHomeRepairHold,
  formatTime: (time: string | Date) => string,
): string {
  const lastSave = `Last confirmed save: ${
    hold.last_save_at != null
      ? formatTime(hold.last_save_at)
      : "no confirmed save yet"
  }.`;
  const alerted = hold.alerted
    ? "CoCalc has been alerted."
    : "Please contact support and mention the reference below.";
  const reference = `Reference: volume ${hold.volume_id}.`;
  switch (hold.case) {
    case "running":
      return [
        "Saving is paused because the saved copy of /home needs a repair.",
        lastSave,
        "Changes made since then are on this VM and are not saved yet.",
        "After the repair, request a new save and wait for it to succeed before deleting this VM or discarding unsaved changes.",
        alerted,
        reference,
      ].join(" ");
    case "start":
      return [
        "This VM's /home can't be loaded because its saved copy needs a repair.",
        lastSave,
        alerted,
        reference,
      ].join(" ");
    default:
      return [
        "The saved copy of /home needs a repair.",
        lastSave,
        "Changes since then may be lost if you delete this VM or discard unsaved changes.",
        alerted,
        reference,
      ].join(" ");
  }
}
