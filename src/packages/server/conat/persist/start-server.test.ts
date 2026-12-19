import { EventEmitter } from "node:events";

const SIGNALS = ["exit", "SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"] as const;

type Listeners = Record<(typeof SIGNALS)[number], Function[]>;

function listeners(): Listeners {
  return Object.fromEntries(
    SIGNALS.map((signal) => [signal, process.rawListeners(signal)]),
  ) as Listeners;
}

function removeAddedListeners(before: Listeners) {
  for (const signal of SIGNALS) {
    for (const listener of process.rawListeners(signal)) {
      if (!before[signal].includes(listener)) {
        process.removeListener(signal, listener as (...args: any[]) => void);
      }
    }
  }
}

describe("persist child process lifecycle", () => {
  it("does not change process signal handling when merely imported", () => {
    const before = listeners();
    try {
      jest.isolateModules(() => {
        require("./start-server");
      });
      for (const signal of SIGNALS) {
        expect(process.rawListeners(signal)).toEqual(before[signal]);
      }
    } finally {
      removeAddedListeners(before);
    }
  });

  function forkOneChild({ exited = false } = {}) {
    const child = new EventEmitter() as EventEmitter & {
      send: jest.Mock;
      kill: jest.Mock;
      exitCode: number | null;
      signalCode: string | null;
    };
    child.send = jest.fn();
    child.kill = jest.fn();
    child.exitCode = exited ? 0 : null;
    child.signalCode = null;
    const fork = jest.fn(() => child);
    jest.doMock("node:child_process", () => ({ fork }));
    const before = listeners();
    let owner: any;
    jest.isolateModules(() => {
      owner = require("@cocalc/conat/process-shutdown");
      require("./start-server").createForkedPersistServer("persist-1");
    });
    const ended: string[] = [];
    owner.__test__.setTerminate((signal: string) => ended.push(signal));
    return {
      child,
      fork,
      owner,
      ended,
      before,
      /** the signal reaches the owner; resolves once it ended the process */
      signal: async (signal: NodeJS.Signals) => {
        owner.__test__.onSignal(signal);
        await owner.runShutdownSteps(signal);
        await new Promise((resolve) => setImmediate(resolve));
      },
      cleanup: () => {
        owner.__test__.reset();
        removeAddedListeners(before);
        jest.dontMock("node:child_process");
      },
    };
  }

  it("forking a child makes the process's shutdown owner handle the signals (one listener each), and kills the children on exit", () => {
    const { fork, before, cleanup } = forkOneChild();
    try {
      expect(fork).toHaveBeenCalledTimes(1);
      for (const signal of SIGNALS) {
        expect(process.rawListeners(signal)).toHaveLength(
          before[signal].length + 1,
        );
      }
    } finally {
      cleanup();
    }
  });

  it("on SIGTERM: the children are told to stop, and the process ends once, only after they exited", async () => {
    const { child, ended, owner, cleanup } = forkOneChild();
    try {
      owner.__test__.onSignal("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      expect(ended).toEqual([]);
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await owner.runShutdownSteps("SIGTERM");
      await new Promise((resolve) => setImmediate(resolve));
      expect(ended).toEqual(["SIGTERM"]);
      // (a second signal doesn't end it again)
      owner.__test__.onSignal("SIGTERM");
      await new Promise((resolve) => setImmediate(resolve));
      expect(ended).toEqual(["SIGTERM"]);
    } finally {
      cleanup();
    }
  });

  it("the children get SIGTERM whatever the signal (their persist flush handles TERM)", async () => {
    const quit = forkOneChild({ exited: true });
    try {
      await quit.signal("SIGQUIT");
      expect(quit.child.kill).toHaveBeenCalledWith("SIGTERM");
      expect(quit.ended).toEqual(["SIGQUIT"]);
    } finally {
      quit.cleanup();
    }
    const int = forkOneChild({ exited: true });
    try {
      await int.signal("SIGINT");
      expect(int.child.kill).toHaveBeenCalledWith("SIGTERM");
      expect(int.ended).toEqual(["SIGINT"]);
    } finally {
      int.cleanup();
    }
  });

  it("no restart once the shutdown began: a child exiting during it, or a restart already scheduled", async () => {
    jest.useFakeTimers();
    const { child, fork, owner, cleanup } = forkOneChild();
    try {
      // a crash just before the shutdown: a restart is scheduled (2 s)
      child.exitCode = 1;
      child.emit("exit", 1, null);
      owner.__test__.onSignal("SIGTERM");
      await jest.advanceTimersByTimeAsync(3_000);
      expect(fork).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      jest.useRealTimers();
    }
    jest.useFakeTimers();
    const second = forkOneChild();
    try {
      second.owner.__test__.onSignal("SIGTERM");
      await jest.advanceTimersByTimeAsync(0);
      // the child exits during the drain
      second.child.exitCode = 0;
      second.child.emit("exit", 0, null);
      await jest.advanceTimersByTimeAsync(3_000);
      expect(second.fork).toHaveBeenCalledTimes(1);
    } finally {
      second.cleanup();
      jest.useRealTimers();
    }
  });

  it("ends at once when its children have already exited", async () => {
    jest.useFakeTimers();
    const { signal, ended, cleanup } = forkOneChild({ exited: true });
    try {
      const done = signal("SIGTERM");
      await jest.runOnlyPendingTimersAsync();
      await done;
      expect(ended).toEqual(["SIGTERM"]);
      // The grace timer is cleared: it must not keep the process alive.
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      jest.useRealTimers();
    }
  });

  it("ends after the grace period when a child never exits", async () => {
    jest.useFakeTimers();
    const { owner, ended, cleanup } = forkOneChild();
    try {
      owner.__test__.onSignal("SIGTERM");
      await jest.advanceTimersByTimeAsync(9_999);
      expect(ended).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await owner.runShutdownSteps("SIGTERM");
      await jest.advanceTimersByTimeAsync(0);
      expect(ended).toEqual(["SIGTERM"]);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      jest.useRealTimers();
    }
  });
});
