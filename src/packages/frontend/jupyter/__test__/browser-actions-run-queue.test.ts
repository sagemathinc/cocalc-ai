/** @jest-environment jsdom */

import { fromJS, Set as iSet } from "immutable";

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {},
}));

jest.mock("@cocalc/frontend/monitoring/product-activity", () => ({
  recordProductActivity: jest.fn(),
}));

jest.mock("@cocalc/frontend/monitoring/ux-latency-trace", () => ({
  afterNextPaint: (callback: () => void) => callback(),
  UxLatencyTrace: class UxLatencyTrace {
    mark() {}
    record() {}
  },
}));

jest.mock("../widgets/frame/relay", () => ({
  WidgetRelay: class WidgetRelay {},
}));

import { JupyterActions } from "../browser-actions";

describe("JupyterActions run queue cleanup", () => {
  it("finishes an empty cell after it is queued behind another run", async () => {
    const actions: any = new JupyterActions("jupyter-run-queue-test", {
      getStore: jest.fn(() => undefined),
      removeActions: jest.fn(),
    } as any);
    let state = fromJS({
      cells: {
        completed: { id: "completed", cell_type: "code", state: "done" },
        empty: { id: "empty", cell_type: "code", input: "", state: "done" },
      },
    }).set("pendingCells", iSet());
    actions.store = {
      get: (key: string) => state.get(key),
      setState: (patch: object) => {
        state = state.merge(patch);
      },
    };
    actions.runDebug = jest.fn();
    actions.set_local_runtime_cell_state = jest.fn(
      (id: string, patch: object) => {
        state = state.mergeIn(["cells", id], patch);
      },
    );
    actions._state = "ready";
    actions.project_id = "project-1";
    actions.path = "notebook.ipynb";
    actions.isClosed = jest.fn(() => false);
    actions.getProjectRuntimeState = jest.fn(() => "running");
    actions.waitUntilProjectIsRunning = jest.fn(async () => {});
    actions.ensureKernelForRun = jest.fn(async () => "python3");
    actions.clearMoreOutput = jest.fn();
    actions._set = jest.fn();
    actions.syncdb = { save: jest.fn() };

    actions.set_trust_notebook = jest.fn();
    actions.runningNow = true;
    await actions.runCells(["empty"]);
    // Running a cell never marks the notebook trusted.
    expect(actions.set_trust_notebook).not.toHaveBeenCalled();

    expect(state.get("pendingCells").has("empty")).toBe(true);
    expect(state.getIn(["cells", "empty", "state"])).toBe("run");

    actions.runningNow = false;
    const [ids, opts] = actions.runQueue.shift();
    await actions.runCells(ids, opts);

    expect(state.get("pendingCells").has("empty")).toBe(false);
    expect(state.getIn(["cells", "empty", "state"])).toBe("done");
    expect(state.getIn(["cells", "completed", "state"])).toBe("done");
    expect(actions.set_local_runtime_cell_state).toHaveBeenCalledWith(
      "empty",
      expect.objectContaining({ state: "done" }),
    );
    expect(actions.set_local_runtime_cell_state).toHaveBeenCalledTimes(2);

    state = state
      .set("pendingCells", iSet(["empty"]))
      .setIn(["cells", "empty", "state"], "run");
    actions.runQueue.push([["empty"], {}]);
    actions.finishPendingCells(["empty"]);

    expect(state.get("pendingCells").has("empty")).toBe(true);
    expect(state.getIn(["cells", "empty", "state"])).toBe("run");
    expect(actions.set_local_runtime_cell_state).toHaveBeenCalledTimes(2);
  });

  function gateActions() {
    const actions: any = new JupyterActions("jupyter-run-gate-test", {
      getStore: jest.fn(() => undefined),
      removeActions: jest.fn(),
    } as any);
    let state = fromJS({
      cells: {
        a: { id: "a", cell_type: "code", input: "1+1", state: "done", pos: 0 },
      },
    }).set("pendingCells", iSet());
    actions.store = {
      get: (key: string) => state.get(key),
      getIn: (path: string[]) => state.getIn(path),
      setState: (patch: object) => {
        state = state.merge(patch);
      },
    };
    actions.runDebug = jest.fn();
    actions.set_local_runtime_cell_state = jest.fn(
      (id: string, patch: object) => {
        state = state.mergeIn(["cells", id], patch);
      },
    );
    actions._state = "ready";
    actions.project_id = "project-1";
    actions.path = "notebook.ipynb";
    actions.isClosed = jest.fn(() => false);
    actions.getProjectRuntimeState = jest.fn(() => "running");
    actions.waitUntilProjectIsRunning = jest.fn(async () => {});
    actions.ensureKernelForRun = jest.fn(async () => "reflect-vm");
    actions.clearMoreOutput = jest.fn();
    actions._set = jest.fn();
    actions.syncdb = { save: jest.fn() };
    actions.getJupyterClient = jest.fn(async () => null);
    return { actions, state: () => state };
  }

  it("holds a run at the run gate and runs it once the gate opens", async () => {
    const { actions, state } = gateActions();
    let open: (run: boolean) => void = () => {};
    const gate = jest.fn(
      (_kernel: string) => new Promise<boolean>((resolve) => (open = resolve)),
    );
    actions.setRunGate(gate);
    const run = actions.runCells(["a"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(gate).toHaveBeenCalledWith("reflect-vm", expect.any(AbortSignal));
    // waiting: the cell shows as queued and nothing ran yet
    expect(state().get("pendingCells").has("a")).toBe(true);
    expect(actions.getJupyterClient).not.toHaveBeenCalled();
    open(true);
    await run;
    expect(actions.getJupyterClient).toHaveBeenCalled();
  });

  it("drops a run (and the runs queued behind it) when the gate declines", async () => {
    const { actions, state } = gateActions();
    const remove = actions.setRunGate(async () => false);
    actions.runQueue.push([["a"], {}]);
    await actions.runCells(["a"]);
    expect(actions.getJupyterClient).not.toHaveBeenCalled();
    expect(actions.runQueue).toHaveLength(0);
    expect(state().get("pendingCells").has("a")).toBe(false);
    // (control) without the gate the run goes ahead
    remove();
    await actions.runCells(["a"]);
    expect(actions.getJupyterClient).toHaveBeenCalled();
  });

  it("does not run cells when the gate itself fails, and shows why", async () => {
    const { actions, state } = gateActions();
    actions.set_error = jest.fn();
    actions.setRunGate(async () => {
      throw Error("gate failed");
    });
    actions.runQueue.push([["a"], {}]);
    await actions.runCells(["a"]);
    expect(actions.getJupyterClient).not.toHaveBeenCalled();
    expect(actions.runQueue).toHaveLength(0);
    expect(state().get("pendingCells").has("a")).toBe(false);
    expect(actions.set_error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "gate failed" }),
    );
  });

  it("leaves a failed run's error to the gate's owner when it explains it", async () => {
    for (const explained of [true, false]) {
      const { actions } = gateActions();
      actions.markKernelBusyForLocalRun = jest.fn();
      actions.getJupyterClient = jest.fn(async () => ({
        socket: { state: "ready" },
        run: async () => {
          throw Error("Kernel last terminated by signal SIGKILL");
        },
      }));
      actions.set_error = jest.fn();
      const errorExplained = jest.fn(async () => explained);
      actions.setRunGate(async () => true, errorExplained);
      await actions.runCells(["a"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(errorExplained).toHaveBeenCalled();
      expect(actions.set_error).toHaveBeenCalledTimes(explained ? 0 : 1);
    }
  });

  /** a kernel that a signal stops, and whose notebook has cells a, b and c */
  function haltable(actions: any) {
    actions.store.setState({
      cells: fromJS(
        Object.fromEntries(
          ["a", "b", "c"].map((id, pos) => [
            id,
            { id, cell_type: "code", input: id, state: "done", pos },
          ]),
        ),
      ),
    });
    actions.store.get_cell_list = () => ["a", "b", "c"];
    actions.set_runtime_cell_state = actions.set_local_runtime_cell_state;
    actions.get_runtime_setting = jest.fn(() => "off");
    actions.set_error = jest.fn();
  }

  it("keeps the held and queued runs, in order, across a kernel reset", async () => {
    const { actions, state } = gateActions();
    haltable(actions);
    // a run queued while the kernel is being signalled
    actions.sendKernelSignal = jest.fn(async (_signal, clearRunState) => {
      await actions.runCells(["c"]);
      clearRunState();
    });
    const ran: string[] = [];
    actions.markKernelBusyForLocalRun = jest.fn();
    let open: (run: boolean) => void = () => {};
    let signal!: AbortSignal;
    const remove = actions.setRunGate((_kernel, s) => {
      signal = s;
      return new Promise<boolean>((resolve) => (open = resolve));
    });
    actions.getJupyterClient = jest.fn(async () => ({
      socket: { state: "closed" },
      run: async (cells) => {
        ran.push(...cells.map(({ id }) => id));
        throw Error("done with this test run");
      },
    }));
    actions.requireLiveRunCompletionReplay = jest.fn();
    actions.replaySharedLiveRuns = jest.fn(async () => {});
    const held = actions.runCells(["a"]);
    await actions.runCells(["b"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await actions.resetKernelKeepingRuns();
    expect(actions.sendKernelSignal).toHaveBeenCalledWith(
      "SIGKILL",
      expect.any(Function),
    );
    expect(signal.aborted).toBe(false);
    expect(actions.runQueue.map(([ids]) => ids)).toEqual([["b"], ["c"]]);
    expect(state().get("pendingCells").toArray().sort()).toEqual([
      "a",
      "b",
      "c",
    ]);
    remove();
    open(true);
    await held;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toEqual(["a", "b", "c"]); // each once, in order
  });

  it("drops the held run at once when the kernel is halted, and not the runs after it", async () => {
    const { actions, state } = gateActions();
    haltable(actions);
    actions.sendKernelSignal = jest.fn(async (_signal, clearRunState) =>
      clearRunState(),
    );
    let resolves: ((run: boolean) => void)[] = [];
    actions.setRunGate(
      (_kernel, signal) =>
        new Promise<boolean>((resolve) => {
          resolves.push(resolve);
          signal.addEventListener("abort", () => resolve(false));
        }),
    );
    const held = actions.runCells(["a"]);
    await actions.runCells(["b"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await actions.halt();
    await held;
    expect(actions.runQueue).toHaveLength(0);
    expect(state().get("pendingCells").size).toBe(0);
    expect(actions.getJupyterClient).not.toHaveBeenCalled();
    // a new run is held anew, and runs
    const next = actions.runCells(["c"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolves).toHaveLength(2);
    resolves[1](true);
    await next;
    expect(actions.getJupyterClient).toHaveBeenCalledTimes(1);
  });

  it("runs a held cell as it is when the gate opens, and not if it was deleted", async () => {
    for (const deleted of [false, true]) {
      const { actions } = gateActions();
      let open: (run: boolean) => void = () => {};
      actions.setRunGate(
        () => new Promise<boolean>((resolve) => (open = resolve)),
      );
      actions.markKernelBusyForLocalRun = jest.fn();
      const run = jest.fn(async (_cells: any[], _opts: any) => {
        throw Error("done with this test run");
      });
      actions.requireLiveRunCompletionReplay = jest.fn();
      actions.replaySharedLiveRuns = jest.fn(async () => {});
      actions.getJupyterClient = jest.fn(async () => ({
        socket: { state: "closed" },
        run,
      }));
      const held = actions.runCells(["a"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      actions.store.setState({
        cells: fromJS(
          deleted
            ? {}
            : { a: { id: "a", cell_type: "code", input: "2+2", pos: 0 } },
        ),
      });
      open(true);
      await held;
      if (deleted) {
        expect(run).not.toHaveBeenCalled();
      } else {
        expect(run.mock.calls[0][0]).toMatchObject([{ id: "a", input: "2+2" }]);
      }
    }
  });

  it("falls back to another open view's gate when one is removed", async () => {
    const { actions } = gateActions();
    const first = jest.fn(async () => true);
    const second = jest.fn(async () => true);
    actions.setRunGate(first);
    const removeSecond = actions.setRunGate(second);
    await actions.runCells(["a"]);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    removeSecond();
    await actions.runCells(["a"]);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("tells a kernel started since a time from an older or stopped one", () => {
    const { actions } = gateActions();
    const settings: any = { backend_state: "running", last_backend_state: 100 };
    actions.get_runtime_setting = (key: string) => settings[key];
    expect(actions.kernelStartedSince(100)).toBe(true);
    expect(actions.kernelStartedSince(101)).toBe(false);
    settings.backend_state = "closed";
    expect(actions.kernelStartedSince(100)).toBe(false);
    settings.backend_state = "spawning";
    expect(actions.kernelStartedSince(100)).toBe(true);
    settings.last_backend_state = undefined;
    expect(actions.kernelStartedSince(100)).toBe(false);
  });
});
