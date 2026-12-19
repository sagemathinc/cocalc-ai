/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  __test__,
  DEFAULT_SHUTDOWN_MAX_MS,
  getShutdownMaxMs,
  installShutdownOwner,
  isShutdownOwnerInstalled,
  isShuttingDown,
  raiseShutdownMaxMs,
  registerShutdownStep,
  registerShutdownSync,
  runShutdownSteps,
  SHUTDOWN_SIGNALS,
} from "./process-shutdown";

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("the process's shutdown owner", () => {
  let ended: string[];
  const env = process.env.COCALC_SHUTDOWN_MAX_MS;
  beforeEach(() => {
    __test__.reset();
    delete process.env.COCALC_SHUTDOWN_MAX_MS;
    ended = [];
    __test__.setTerminate((signal) => ended.push(signal));
  });
  afterAll(() => {
    __test__.reset();
    if (env == null) delete process.env.COCALC_SHUTDOWN_MAX_MS;
    else process.env.COCALC_SHUTDOWN_MAX_MS = env;
  });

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

  test("the cap: 12 s by default, raised by a module, or set for the process", () => {
    expect(getShutdownMaxMs()).toBe(DEFAULT_SHUTDOWN_MAX_MS);
    expect(DEFAULT_SHUTDOWN_MAX_MS).toBe(12_000);
    raiseShutdownMaxMs(40_000);
    raiseShutdownMaxMs(5_000);
    expect(getShutdownMaxMs()).toBe(40_000);
    process.env.COCALC_SHUTDOWN_MAX_MS = "7000";
    expect(getShutdownMaxMs()).toBe(7_000);
  });

  test("persist at once, flush and drain together, persist again, final, the synchronous hooks (also one registered late), then the end, once", async () => {
    const log: string[] = [];
    let releaseFlush!: () => void;
    let releaseDrain!: () => void;
    registerShutdownStep({
      name: "persist",
      phase: "persist",
      run: () => {
        log.push("persist");
      },
    });
    registerShutdownStep({
      name: "final",
      phase: "final",
      run: () => {
        log.push("final");
      },
    });
    registerShutdownStep({
      name: "drain",
      phase: "drain",
      run: async (signal) => {
        log.push(`drain ${signal}`);
        await new Promise<void>((resolve) => (releaseDrain = resolve));
        log.push("drain end");
      },
    });
    registerShutdownStep({
      name: "flush",
      phase: "flush",
      run: async () => {
        log.push("flush");
        await new Promise<void>((resolve) => (releaseFlush = resolve));
        log.push("flush end");
      },
    });
    registerShutdownStep({
      name: "fails",
      phase: "flush",
      run: async () => {
        throw new Error("boom");
      },
    });
    registerShutdownSync("early", (why) => log.push(`sync early ${why}`));
    expect(isShuttingDown()).toBe(false);
    __test__.onSignal("SIGTERM");
    expect(isShuttingDown()).toBe(true);
    await tick();
    // (persist first; flush and drain started together)
    expect(log).toEqual(["persist", "flush", "drain SIGTERM"]);
    // a hook registered once the shutdown began still runs
    registerShutdownSync("late", (why) => log.push(`sync late ${why}`));
    releaseDrain();
    await tick();
    expect(ended).toEqual([]);
    releaseFlush();
    await runShutdownSteps();
    await tick();
    expect(log).toEqual([
      "persist",
      "flush",
      "drain SIGTERM",
      "drain end",
      "flush end",
      "persist",
      "final",
      "sync early shutdown",
      "sync late shutdown",
    ]);
    expect(ended).toEqual(["SIGTERM"]);
  });

  test("a second signal: persist and the synchronous hooks at once, then the end (once)", async () => {
    // (a short cap: the first run's timer ends soon after the test)
    process.env.COCALC_SHUTDOWN_MAX_MS = "50";
    const log: string[] = [];
    registerShutdownStep({
      name: "persist",
      phase: "persist",
      run: () => {
        log.push("persist");
      },
    });
    registerShutdownStep({
      name: "hangs",
      phase: "flush",
      run: () => new Promise<void>(() => {}),
    });
    registerShutdownSync("hook", (why) => log.push(`sync ${why}`));
    __test__.onSignal("SIGTERM");
    await tick();
    __test__.onSignal("SIGINT");
    expect(log).toEqual(["persist", "persist", "sync second signal"]);
    expect(ended).toEqual(["SIGINT"]);
    __test__.onSignal("SIGTERM");
    expect(ended).toEqual(["SIGINT"]);
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  test("a step that never ends can't hold the end past the cap; persist, final and the hooks still run", async () => {
    jest.useFakeTimers();
    try {
      process.env.COCALC_SHUTDOWN_MAX_MS = "3000";
      const log: string[] = [];
      registerShutdownStep({
        name: "hangs",
        phase: "drain",
        run: () => new Promise<void>(() => {}),
      });
      registerShutdownStep({
        name: "persist",
        phase: "persist",
        run: () => {
          log.push("persist");
        },
      });
      registerShutdownStep({
        name: "final",
        phase: "final",
        run: () => {
          log.push("final");
        },
      });
      registerShutdownSync("hook", (why) => log.push(`sync ${why}`));
      __test__.onSignal("SIGTERM");
      await jest.advanceTimersByTimeAsync(2_999);
      expect(ended).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await jest.advanceTimersByTimeAsync(0);
      expect(ended).toEqual(["SIGTERM"]);
      expect(log).toEqual(["persist", "persist", "final", "sync shutdown"]);
    } finally {
      jest.useRealTimers();
    }
  });
});
