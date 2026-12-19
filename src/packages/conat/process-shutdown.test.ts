/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  __test__,
  installShutdownOwner,
  isShutdownOwnerInstalled,
  registerShutdownStep,
  runShutdownSteps,
  SHUTDOWN_MAX_MS,
  SHUTDOWN_SIGNALS,
} from "./process-shutdown";

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("the process's shutdown owner", () => {
  let ended: string[];
  beforeEach(() => {
    __test__.reset();
    ended = [];
    __test__.setEndProcess((signal) => ended.push(signal));
  });
  afterAll(() => __test__.reset());

  test("installed once: one listener per signal, removed by reset", () => {
    const before = SHUTDOWN_SIGNALS.map((s) => process.listenerCount(s));
    installShutdownOwner();
    installShutdownOwner();
    expect(isShutdownOwnerInstalled()).toBe(true);
    expect(SHUTDOWN_SIGNALS.map((s) => process.listenerCount(s))).toEqual(
      before.map((n) => n + 1),
    );
    __test__.reset();
    expect(SHUTDOWN_SIGNALS.map((s) => process.listenerCount(s))).toEqual(
      before,
    );
  });

  test("phases in order (flush, drain, persist), steps of a phase together; a failing step doesn't stop the others; the process ends once, after all", async () => {
    const log: string[] = [];
    let releaseFlush!: () => void;
    registerShutdownStep({
      name: "persist",
      phase: "persist",
      run: () => {
        log.push("persist");
      },
    });
    registerShutdownStep({
      name: "drain",
      phase: "drain",
      run: async (signal) => {
        log.push(`drain ${signal}`);
      },
    });
    registerShutdownStep({
      name: "flush a",
      phase: "flush",
      run: async () => {
        log.push("flush a start");
        await new Promise<void>((resolve) => (releaseFlush = resolve));
        log.push("flush a end");
      },
    });
    registerShutdownStep({
      name: "flush b",
      phase: "flush",
      run: async () => {
        log.push("flush b");
        throw new Error("boom");
      },
    });
    __test__.onSignal("SIGTERM");
    await tick();
    expect(log).toEqual(["flush a start", "flush b"]);
    expect(ended).toEqual([]);
    // (a second signal: the shutdown goes on, nothing ends twice)
    __test__.onSignal("SIGINT");
    releaseFlush();
    await runShutdownSteps();
    await tick();
    expect(log).toEqual([
      "flush a start",
      "flush b",
      "flush a end",
      "drain SIGTERM",
      "persist",
    ]);
    expect(ended).toEqual(["SIGTERM"]);
  });

  test("a step that never ends can't hold the end past the cap; the persist phase still runs", async () => {
    jest.useFakeTimers();
    try {
      registerShutdownStep({
        name: "hangs",
        phase: "flush",
        run: () => new Promise<void>(() => {}),
      });
      let persisted = false;
      registerShutdownStep({
        name: "persist",
        phase: "persist",
        run: () => {
          persisted = true;
        },
      });
      __test__.onSignal("SIGTERM");
      await jest.advanceTimersByTimeAsync(SHUTDOWN_MAX_MS - 1);
      expect(ended).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await jest.advanceTimersByTimeAsync(0);
      expect(ended).toEqual(["SIGTERM"]);
      // (the persist phase still ran, after the cap)
      expect(persisted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
