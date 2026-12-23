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
// Nothing depends on these saves alone: every event is also queued in the
// worker's local database until the turn's final save, and clients follow a
// running turn through its live stream. That stream keeps only the newest
// events, though, so a save is also due before unsaved events can leave it.

export interface LogSaveLimits {
  // The shortest wait between two saves, counted from the end of the first.
  minIntervalMs: number;
  // The longest wait, however large the log is.
  maxIntervalMs: number;
  // Average bytes per second that saving one log may write.
  bytesPerSecond: number;
  // Save at most 1/slowSaveFactor of the time.
  slowSaveFactor: number;
  // Save once this much is unsaved. Must be below the live stream's limits.
  maxUnsavedBytes: number;
  maxUnsavedEvents: number;
}

export interface LogSaveState {
  now: number;
  // End of the last save attempt; undefined before the first.
  lastSaveEndedAt?: number;
  lastSaveDurationMs: number;
  // Size of all events received so far. Text that streams in small pieces is
  // joined in the saved log, so a save can write less than this.
  logBytes: number;
  unsavedBytes: number;
  unsavedEvents: number;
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

export function isLogSaveDue(
  state: LogSaveState,
  limits: LogSaveLimits,
): boolean {
  if (state.unsavedEvents <= 0) return false;
  if (state.lastSaveEndedAt == null) return true;
  const waited = state.now - state.lastSaveEndedAt;
  if (waited < limits.minIntervalMs) return false;
  return (
    state.unsavedBytes >= limits.maxUnsavedBytes ||
    state.unsavedEvents >= limits.maxUnsavedEvents ||
    waited >= logSaveIntervalMs(state, limits)
  );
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
