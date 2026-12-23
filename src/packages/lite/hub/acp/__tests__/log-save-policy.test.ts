/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  isLogSaveDue,
  jsonBytes,
  logSaveIntervalMs,
  type LogSaveLimits,
  type LogSaveState,
} from "../log-save-policy";

const MB = 1024 * 1024;
const LIVE_STREAM_BYTES = 8 * MB;
const LIVE_STREAM_EVENTS = 5_000;
const LIMITS: LogSaveLimits = {
  minIntervalMs: 30_000,
  maxIntervalMs: 10 * 60_000,
  bytesPerSecond: 32 * 1024,
  slowSaveFactor: 20,
  maxUnsavedBytes: LIVE_STREAM_BYTES / 2,
  maxUnsavedEvents: LIVE_STREAM_EVENTS / 2,
};
// The previous rule: every 30 s, counted from the start of a save.
const EVERY_30S: LogSaveLimits = {
  ...LIMITS,
  bytesPerSecond: Number.POSITIVE_INFINITY,
  slowSaveFactor: 0,
};

const state = (x: Partial<LogSaveState> = {}): LogSaveState => ({
  now: 1_000_000,
  lastSaveEndedAt: 1_000_000 - 31_000,
  lastSaveDurationMs: 0,
  logBytes: 1000,
  unsavedBytes: 100,
  unsavedEvents: 1,
  ...x,
});

// Runs a turn on a simulated clock; saves take saveMs.
function simulate({
  limits,
  events,
  eventBytes,
  eventEveryMs,
  saveMs = 0,
}: {
  limits: LogSaveLimits;
  events: number;
  eventBytes: number;
  eventEveryMs: number;
  saveMs?: number;
}) {
  let written = 0;
  let saves = 0;
  let maxUnsavedBytes = 0;
  let maxUnsavedEvents = 0;
  let savedEvents = 0;
  let lastSaveEndedAt: number | undefined;
  for (let n = 1; n <= events; n++) {
    const now = n * eventEveryMs;
    if (lastSaveEndedAt == null || now >= lastSaveEndedAt) {
      const due = isLogSaveDue(
        {
          now,
          lastSaveEndedAt,
          lastSaveDurationMs: saves > 0 ? saveMs : 0,
          logBytes: n * eventBytes,
          unsavedBytes: (n - savedEvents) * eventBytes,
          unsavedEvents: n - savedEvents,
        },
        limits,
      );
      if (due) {
        written += n * eventBytes;
        saves += 1;
        savedEvents = n;
        lastSaveEndedAt = now + saveMs;
      }
    }
    maxUnsavedEvents = Math.max(maxUnsavedEvents, n - savedEvents);
    maxUnsavedBytes = Math.max(maxUnsavedBytes, (n - savedEvents) * eventBytes);
  }
  written += events * eventBytes; // the final save
  return { written, saves, maxUnsavedBytes, maxUnsavedEvents };
}

describe("when to save a running turn's activity log", () => {
  it("saves the first events at once and small logs every 30 s", () => {
    expect(isLogSaveDue(state({ lastSaveEndedAt: undefined }), LIMITS)).toBe(
      true,
    );
    expect(isLogSaveDue(state(), LIMITS)).toBe(true);
    expect(
      isLogSaveDue(state({ lastSaveEndedAt: 1_000_000 - 29_000 }), LIMITS),
    ).toBe(false);
  });

  it("does not save when nothing is unsaved", () => {
    expect(
      isLogSaveDue(state({ unsavedEvents: 0, unsavedBytes: 0 }), LIMITS),
    ).toBe(false);
  });

  it("waits longer for a larger log and a slower save, up to a limit", () => {
    const wait = (x: Partial<LogSaveState>) =>
      logSaveIntervalMs(state(x), LIMITS);
    expect(wait({ logBytes: MB / 4 })).toBe(30_000);
    expect(wait({ logBytes: 4 * MB })).toBe(128_000);
    expect(wait({ lastSaveDurationMs: 5_000 })).toBe(100_000);
    expect(wait({ logBytes: 500 * MB })).toBe(600_000);
    expect(wait({ lastSaveDurationMs: 120_000 })).toBe(600_000);
  });

  it("saves earlier when unsaved events could leave the live stream", () => {
    const large = { logBytes: 100 * MB, lastSaveDurationMs: 60_000 };
    expect(isLogSaveDue(state(large), LIMITS)).toBe(false);
    expect(
      isLogSaveDue(state({ ...large, unsavedBytes: 4 * MB }), LIMITS),
    ).toBe(true);
    expect(
      isLogSaveDue(state({ ...large, unsavedEvents: 2_500 }), LIMITS),
    ).toBe(true);
  });

  it("counts bytes, not characters", () => {
    expect(jsonBytes("abc")).toBe(5);
    expect(jsonBytes("漢字")).toBe(8);
    expect(jsonBytes(undefined)).toBe(0);
    const cyclic: any = {};
    cyclic.self = cyclic;
    expect(jsonBytes(cyclic)).toBe(0);
  });

  // Work per event, not wall-clock time: 10,000 events of 4 KB in 3.5 h.
  it("writes at least 10 times less for a 10,000-event turn", () => {
    const turn = { events: 10_000, eventBytes: 4_000, eventEveryMs: 1_260 };
    const before = simulate({ ...turn, limits: EVERY_30S });
    const after = simulate({ ...turn, limits: LIMITS });
    expect(before.written).toBeGreaterThan(8_000 * MB * 0.9);
    expect(after.written * 10).toBeLessThan(before.written);
    expect(after.maxUnsavedBytes).toBeLessThan(LIVE_STREAM_BYTES);
    expect(after.maxUnsavedEvents).toBeLessThan(LIVE_STREAM_EVENTS);
  });

  it("does not save back to back when each save takes 30 s", () => {
    const turn = {
      events: 10_000,
      eventBytes: 4_000,
      eventEveryMs: 1_260,
      saveMs: 30_000,
    };
    const { saves } = simulate({ ...turn, limits: LIMITS });
    // 3.5 h at one 30 s save per 10.5 min is about 20.
    expect(saves).toBeLessThan(25);
  });
});
