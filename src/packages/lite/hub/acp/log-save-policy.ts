/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// When to save a running turn's activity log.
//
// The log is one value, so each save writes all of it. At a fixed interval the
// bytes written grow with the square of the turn's length, and once a save
// takes as long as the interval, the next one starts right away. So the wait
// after a save grows with the size of the log and with how long the save took.
//
// Normally nothing depends on these saves alone: every event is also queued in
// the worker's local database until the turn's final save (unless that write
// fails, or the project's queue is emptied because the project stopped), and
// clients follow a running turn through its live stream. That stream keeps
// only the newest events, though, so once much is unsaved the wait is only as
// long as the last save took, at most maxIntervalMs. While saves take about
// equally long, one turn then spends at most about half its time saving,
// unless saves take longer than maxIntervalMs or events are only in memory.
// Turns do not know of each other: nothing here limits the whole host.

export interface LogSaveLimits {
  // The usual shortest wait between two saves, counted from the end of the
  // first, and always the shortest one after a failed save.
  minIntervalMs: number;
  // The longest wait, however large the log is.
  maxIntervalMs: number;
  // Average bytes per second that saving one log may write.
  bytesPerSecond: number;
  // Save at most 1/slowSaveFactor of the time.
  slowSaveFactor: number;
  // Save once this much is unsaved. Must be below the live stream's limits.
  maxUnsavedBytes: number;
  maxUnsavedMessages: number;
}

export interface LogSaveState {
  now: number;
  // End of the last save attempt; undefined before the first.
  lastSaveEndedAt?: number;
  lastSaveDurationMs: number;
  lastSaveFailed: boolean;
  // Size of all events received so far. Text that streams in small pieces is
  // joined in the saved log, so a save can write less than this.
  logBytes: number;
  unsavedBytes: number;
  unsavedEvents: number;
  // Live stream messages since the last save; one can hold several events.
  unsavedMessages: number;
  // Some unsaved events are not in the local database, so that until the next
  // save this process has the only copy.
  unsavedOnlyInMemory: boolean;
}

export function logSaveIntervalMs(
  { lastSaveDurationMs, logBytes }: LogSaveState,
  limits: LogSaveLimits,
): number {
  return Math.max(
    limits.minIntervalMs,
    Math.min(
      limits.maxIntervalMs,
      Math.max(
        (1000 * logBytes) / limits.bytesPerSecond,
        lastSaveDurationMs * limits.slowSaveFactor,
      ),
    ),
  );
}

// Milliseconds until the next save is due, 0 if it is due now, undefined if
// everything is saved.
export function logSaveDelayMs(
  state: LogSaveState,
  limits: LogSaveLimits,
): number | undefined {
  if (state.unsavedEvents <= 0) return undefined;
  if (state.lastSaveEndedAt == null) return 0;
  const large =
    state.unsavedBytes >= limits.maxUnsavedBytes ||
    state.unsavedMessages >= limits.maxUnsavedMessages;
  let wait = logSaveIntervalMs(state, limits);
  if (large) {
    // A failed save can take minutes too, with its retries.
    const least = state.lastSaveFailed ? limits.minIntervalMs : 0;
    wait = Math.min(wait, Math.max(least, state.lastSaveDurationMs));
  }
  if (state.unsavedOnlyInMemory) wait = Math.min(wait, limits.minIntervalMs);
  return Math.max(0, state.lastSaveEndedAt + wait - state.now);
}

// Bytes, not characters: that is what the live stream's limit counts, and
// they differ up to threefold for, e.g., Chinese or Japanese text.
export function jsonBytes(payload: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(payload) ?? "");
  } catch {
    return 0;
  }
}
