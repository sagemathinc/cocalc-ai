/** @jest-environment jsdom */

import { fromJS, Set as iSet } from "immutable";

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: { project_client: {} },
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

jest.mock("@cocalc/frontend/i18n/get-intl", () => ({
  getIntl: async () => ({ formatMessage: ({ id }) => id }),
}));
// (what it does is tested in remote-kernel-check.test.ts)
jest.mock("../remote-kernel-check", () => ({
  whyNotRunOnKernel: jest.fn(async () => undefined),
}));

import { webapp_client } from "@cocalc/frontend/webapp-client";
import { JupyterActions } from "../browser-actions";
import { NBGraderActions } from "../nbgrader/actions";
import { ProjectNotRunningError } from "../project-start";
import { whyNotRunOnKernel } from "../remote-kernel-check";

const VM = "reflect-vm"; // the kernel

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
    let kernel: string | undefined = VM;
    let state = fromJS({
      cells: {
        a: { id: "a", cell_type: "code", input: "1+1", state: "done", pos: 0 },
      },
    }).set("pendingCells", iSet());
    actions.store = {
      get: (key: string) => (key === "kernel" ? kernel : state.get(key)),
      getIn: (path: string[]) => state.getIn(path),
      setState: (patch: object) => {
        state = state.merge(patch);
      },
    };
    actions.runDebug = jest.fn();
    actions.set_kernel_error = jest.fn((kernel_error: string) => {
      state = state.merge({ kernel_error });
    });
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
    actions.realEnsureKernelForRun = actions.ensureKernelForRun;
    actions.ensureKernelForRun = jest.fn(async () => kernel);
    actions.clearMoreOutput = jest.fn();
    actions._set = jest.fn();
    actions.syncdb = { save: jest.fn() };
    actions.getJupyterClient = jest.fn(async () => null);
    return {
      actions,
      state: () => state,
      chooseKernel: (name: string | undefined) => (kernel = name),
    };
  }

  it("holds a run at the run gate and runs it once the gate opens", async () => {
    const { actions, state } = gateActions();
    let open: (run: boolean) => void = () => {};
    const gate = jest.fn(
      (_run: object) => new Promise<boolean>((resolve) => (open = resolve)),
    );
    actions.setRunGate({ kernel: VM, gate });
    const run = actions.runCells(["a"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(gate).toHaveBeenCalledWith({
      kernel: VM,
      vmId: undefined,
      signal: expect.any(AbortSignal),
    });
    // waiting: the cell shows as queued and nothing ran yet
    expect(state().get("pendingCells").has("a")).toBe(true);
    expect(actions.getJupyterClient).not.toHaveBeenCalled();
    open(true);
    await run;
    expect(actions.getJupyterClient).toHaveBeenCalled();
  });

  it("drops a run, and says why, if the project isn't running and wasn't started", async () => {
    const { actions, state } = gateActions();
    actions.waitUntilProjectIsRunning = jest.fn(async () => {
      throw new ProjectNotRunningError();
    });
    actions.runQueue.push([["a"], {}]);
    await actions.runCells(["a"]);
    expect(actions.getJupyterClient).not.toHaveBeenCalled();
    expect(actions.runQueue).toHaveLength(0);
    expect(state().get("pendingCells").has("a")).toBe(false);
    expect(state().get("kernel_error")).toBe(
      "The code did not run. The project isn't running and could not be started. Start the project, then try again.",
    );
  });

  it("what nobody asked for ends quietly then, but not for another error", async () => {
    const { actions } = gateActions();
    let error: Error = new ProjectNotRunningError();
    actions.waitUntilProjectIsRunning = jest.fn(async () => {
      throw error;
    });
    for (const work of ["refreshKernelStatus", "fetch_jupyter_kernels"]) {
      error = new ProjectNotRunningError();
      await actions[work]();
      await expect(actions[work]({ autostart: true })).rejects.toBe(error);
      error = new Error("another one");
      await expect(actions[work]()).rejects.toBe(error);
    }
    expect(actions.getJupyterClient).not.toHaveBeenCalled();
    expect(actions.set_kernel_error).not.toHaveBeenCalled();
  });

  it("drops a run (and the runs queued behind it) when the gate declines", async () => {
    const { actions, state } = gateActions();
    const remove = actions.setRunGate({ kernel: VM, gate: async () => false });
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
    actions.setRunGate({
      kernel: VM,
      gate: async () => {
        throw Error("gate failed");
      },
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
      actions.setRunGate({
        kernel: VM,
        gate: async () => true,
        errorExplained,
      });
      await actions.runCells(["a"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(errorExplained).toHaveBeenCalled();
      expect(actions.set_error).toHaveBeenCalledTimes(explained ? 0 : 1);
    }
  });

  it("asks for the explanation of the kernel that the run was on, not of one chosen since", async () => {
    const { actions, chooseKernel } = gateActions();
    actions.markKernelBusyForLocalRun = jest.fn();
    actions.getJupyterClient = jest.fn(async () => ({
      socket: { state: "ready" },
      run: async () => {
        chooseKernel("reflect-other");
        throw Error("Kernel last terminated by signal SIGKILL");
      },
    }));
    actions.set_error = jest.fn();
    const errorExplained = jest.fn(async () => true);
    actions.setRunGate({ kernel: VM, gate: async () => true, errorExplained });
    const ofOther = jest.fn(async () => true);
    actions.setRunGate({
      kernel: "reflect-other",
      gate: async () => true,
      errorExplained: ofOther,
    });
    await actions.runCells(["a"]);
    expect(errorExplained).toHaveBeenCalledTimes(1);
    expect(ofOther).not.toHaveBeenCalled();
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

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** a kernel that notes what runs, and gates that are opened by hand */
  function runnable({ actions }: { actions: any }) {
    const ran: any[] = [];
    actions.markKernelBusyForLocalRun = jest.fn();
    actions.requireLiveRunCompletionReplay = jest.fn();
    actions.replaySharedLiveRuns = jest.fn(async () => {});
    const client = {
      socket: { state: "ready" },
      close: () => {},
      run: async (cells) => {
        client.socket.state = "closed";
        ran.push(...cells.map(({ id, input }) => [id, input]));
        throw Error("done with this test run");
      },
    };
    actions.getJupyterClient = jest.fn(async () => {
      client.socket.state = "ready";
      return client;
    });
    actions.jupyterClient = client; // (connected before)
    const gates: { open: (run: boolean) => void; signal: AbortSignal }[] = [];
    const gate = jest.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<boolean>((resolve) => {
          gates.push({ open: resolve, signal });
          signal.addEventListener("abort", () => resolve(false));
        }),
    );
    return { ran, client, gate, gates };
  }
  const project = webapp_client.project_client as any;

  it("ends only the kernel that is meant, keeping the held and queued runs, in order", async () => {
    const all = gateActions();
    const { actions, state } = all;
    haltable(actions);
    const { ran, gate, gates } = runnable(all);
    const remove = actions.setRunGate({ kernel: VM, gate });
    const held = actions.runCells(["a"]);
    await actions.runCells(["b"]);
    await tick();
    // a run queued while the project is asked
    const haltKernelIf = jest.fn(async () => {
      await actions.runCells(["c"]);
      return { halted: true };
    });
    project.conatApi = () => ({ jupyter: { haltKernelIf } });
    const meant = { identity: "kernel-1", kernel: VM };
    await expect(actions.endKernelIf(meant)).resolves.toBe(true);
    expect(haltKernelIf).toHaveBeenCalledWith({
      path: "notebook.ipynb",
      ...meant,
    });
    expect(gates[0].signal.aborted).toBe(false);
    expect(actions.runQueue.map(([ids]) => ids)).toEqual([["b"], ["c"]]);
    expect(state().get("pendingCells").toArray().sort()).toEqual([
      "a",
      "b",
      "c",
    ]);
    remove();
    gates[0].open(true);
    await held;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran.map(([id]) => id)).toEqual(["a", "b", "c"]); // each once
  });

  it("changes nothing if that kernel is gone, and halts nothing in a project that can't tell", async () => {
    const { actions } = gateActions();
    haltable(actions);
    actions.clear_all_cell_run_state = jest.fn();
    const signal = jest.fn();
    const meant = { identity: "kernel-1", kernel: VM };
    project.conatApi = () => ({
      jupyter: { signal, haltKernelIf: async () => ({ halted: false }) },
    });
    await expect(actions.endKernelIf(meant)).resolves.toBe(false);
    project.conatApi = () => ({
      jupyter: {
        signal,
        haltKernelIf: async () => {
          throw Error("unknown function 'jupyter.haltKernelIf'");
        },
      },
    });
    await expect(actions.endKernelIf(meant)).resolves.toBeUndefined();
    expect(signal).not.toHaveBeenCalled();
    expect(actions.clear_all_cell_run_state).not.toHaveBeenCalled();
  });

  it("tells no kernel apart from a project that doesn't say", async () => {
    const { actions } = gateActions();
    const identity = "kernel-1";
    let getKernelStatus = async (): Promise<any> => ({
      backend_state: "running",
      identity,
    });
    project.conatApi = () => ({
      jupyter: { getKernelStatus: () => getKernelStatus() },
    });
    await expect(actions.getLiveKernelIdentity()).resolves.toBe(identity);
    getKernelStatus = async () => ({ backend_state: "off" });
    await expect(actions.getLiveKernelIdentity()).resolves.toBeNull();
    getKernelStatus = async () => {
      throw Error("timeout");
    };
    await expect(actions.getLiveKernelIdentity()).resolves.toBeUndefined();
  });

  for (const method of ["halt", "signal"] as const) {
    it(`drops the held run before the project answers the ${method}, but not a run made after it`, async () => {
      const all = gateActions();
      const { actions, state } = all;
      haltable(actions);
      const { ran, gate, gates } = runnable(all);
      let answer!: (result: object) => void;
      project.conatApi = () => ({
        jupyter: {
          signal: () => new Promise((resolve) => (answer = resolve)),
        },
      });
      actions.setRunGate({ kernel: VM, gate });
      const held = actions.runCells(["a"]);
      await actions.runCells(["b"]);
      await tick();
      const signalled = actions[method]();
      expect(gates[0].signal.aborted).toBe(true); // at once
      await held;
      expect(actions.runQueue).toHaveLength(0);
      expect(state().get("pendingCells").size).toBe(0);
      // a new run is held anew, across the answer
      const next = actions.runCells(["c"]);
      await tick();
      answer({});
      await signalled;
      expect(gates[1].signal.aborted).toBe(false);
      expect(state().get("pendingCells").has("c")).toBe(true);
      gates[1].open(true);
      await next;
      expect(ran.map(([id]) => id)).toEqual(["c"]);
    });
  }

  // (also on a kernel that isn't remote: then there is no gate)
  for (const gated of [true, false]) {
    it(`drops what was queued before an interrupt, however late the project answers, but not what is run after it${gated ? " (with a gate)" : ""}`, async () => {
      const all = gateActions();
      const { actions, state } = all;
      haltable(actions);
      const { client } = runnable(all);
      if (gated) actions.setRunGate({ kernel: VM, gate: async () => true });
      const ran: string[] = [];
      const finish: (() => void)[] = [];
      client.run = async (cells: any) => {
        ran.push(...cells.map(({ id }) => id));
        return (async function* () {
          await new Promise<void>((resolve) => finish.push(resolve));
        })();
      };
      let answer!: (result: object) => void;
      project.conatApi = () => ({
        jupyter: {
          signal: () => new Promise((resolve) => (answer = resolve)),
          getKernelStatus: async () => ({ backend_state: "off" }),
        },
      });
      const streaming = actions.runCells(["a"]);
      await actions.runCells(["b"]);
      await tick();
      expect(ran).toEqual(["a"]);
      const signalled = actions.signal();
      await actions.runCells(["c"]);
      finish[0](); // before the project answers
      await streaming;
      await tick();
      expect(ran).toEqual(["a", "c"]);
      expect(state().getIn(["cells", "b", "state"])).toBe("done");
      answer({});
      await signalled;
      await tick();
      finish[1]();
      await tick();
      expect(ran).toEqual(["a", "c"]);
    });
  }

  // the way that the last run ends, if not quietly
  const badEnds: [
    string,
    (a: { actions: any; fail: any; error: any }) => void,
  ][] = [
    ["reports the error to its cell", ({ error }) => error()],
    ["throws", ({ fail }) => fail(Error("KeyboardInterrupt"))],
    [
      "is lost with the project's runtime",
      ({ actions, fail }) => {
        const client = actions.jupyterClient;
        client.close = () => {
          client.socket.state = "closed";
          fail(Error("closed"));
        };
        actions.handleProjectRuntimeChange({
          id: "r",
          reason: "project_runtime_changed",
        });
      },
    ],
  ];
  for (const [how, end] of badEnds) {
    it(`an interrupted run that ${how} takes only what was queued before the interrupt with it`, async () => {
      for (const interrupted of [true, false]) {
        const all = gateActions();
        const { actions, state } = all;
        haltable(actions);
        const { client } = runnable(all);
        actions.getOutputHandler = () => ({ process() {}, done() {} });
        project.conatApi = () => ({ jupyter: { signal: async () => ({}) } });
        const ran: string[] = [];
        let fail!: (err: Error) => void;
        let send!: (mesgs: object[]) => void;
        client.run = async (cells: any, { run_id }: any = {}) => {
          ran.push(...cells.map(({ id }) => id));
          if (ran.length > 1) return (async function* () {})();
          const message = new Promise<object[]>((resolve, reject) => {
            fail = reject;
            send = (mesgs) =>
              resolve(mesgs.map((mesg) => ({ ...mesg, run_id })));
          });
          return (async function* () {
            yield await message;
          })();
        };
        const streaming = actions.runCells(["a"]);
        await tick();
        await actions.runCells(["b"]);
        if (interrupted) {
          const signalled = actions.signal();
          await actions.runCells(["c"]);
          await signalled;
          expect(state().get("pendingCells").toArray()).toEqual(["c"]);
        }
        const error = () =>
          send([{ id: "a", msg_type: "error", content: { evalue: "" } }]);
        end({ actions, fail, error });
        await streaming;
        await tick();
        await tick();
        expect(ran).toEqual(interrupted ? ["a", "c"] : ["a"]);
        expect(actions.runQueue).toHaveLength(0);
        expect(actions.runningNow).toBe(false);
        expect(state().get("pendingCells").size).toBe(0);
      }
    });
  }

  it("runs code of a notebook that had no kernel on the one that it gets", async () => {
    const all = gateActions();
    const { actions, chooseKernel } = all;
    haltable(actions);
    const { ran } = runnable(all);
    chooseKernel(undefined);
    actions.ensureKernelForRun = actions.realEnsureKernelForRun;
    actions.set_jupyter_kernels = async () => {};
    actions.inferKernelNameForRun = () => "python3";
    actions._set = ({ type, kernel }) => {
      if (type === "settings") chooseKernel(kernel);
    };
    actions.syncdb.get_state = () => "ready";
    project.conatApi = () => ({ jupyter: { signal: async () => ({}) } });
    const run = actions.runCells(["a"]);
    await actions.runCells(["b"]);
    await run;
    await tick();
    await tick();
    expect(ran.map(([id]) => id)).toEqual(["a", "b"]);
    // (control) chosen by the user
    actions.waitUntilProjectIsRunning = async () => {
      actions.waitUntilProjectIsRunning = async () => {};
      await actions.set_kernel("python3");
    };
    await actions.runCells(["c"]);
    expect(ran.map(([id]) => id)).toEqual(["a", "b"]);
  });

  for (const [name, during] of [
    ["is interrupted", ({ actions }) => void actions.signal()],
    ["gets another kernel", ({ chooseKernel }) => chooseKernel("python3")],
  ] as const) {
    it(`does not run a held cell if the notebook ${name} while it connects`, async () => {
      const all = gateActions();
      const { actions } = all;
      haltable(actions);
      const { ran, client, gate, gates } = runnable(all);
      project.conatApi = () => ({ jupyter: { signal: async () => ({}) } });
      actions.jupyterClient = undefined;
      let connect!: (client: any) => void;
      actions.getJupyterClient = jest.fn(
        () => new Promise((resolve) => (connect = resolve)),
      );
      actions.setRunGate({ kernel: VM, gate });
      const held = actions.runCells(["a"]);
      await actions.runCells(["b"]);
      await tick();
      gates[0].open(true);
      await tick();
      expect(actions.getJupyterClient).toHaveBeenCalled();
      during(all);
      connect(client);
      await held;
      await tick();
      expect(ran).toEqual([]);
      expect(gates).toHaveLength(1); // the run queued behind it is dropped too
    });
  }

  it("asks a view that was opened while it connected", async () => {
    const all = gateActions();
    const { actions } = all;
    haltable(actions);
    const { ran, client, gate, gates } = runnable(all);
    actions.jupyterClient = undefined;
    let connect!: (client: any) => void;
    actions.getJupyterClient = jest.fn(
      () => new Promise((resolve) => (connect = resolve)),
    );
    const run = actions.runCells(["a"]);
    await tick();
    actions.setRunGate({ kernel: VM, gate });
    connect(client);
    await tick();
    expect(ran).toEqual([]);
    gates[0].open(false);
    await run;
    expect(ran).toEqual([]);
  });

  // Whatever the gates say: they all let every run pass here.
  describe("a run made for a VM, with gates that decline nothing", () => {
    const shows =
      (id: string, ready = true) =>
      () => ({ id, ready });

    function setup() {
      const all = gateActions();
      const { actions } = all;
      haltable(actions);
      const { ran, client } = runnable(all);
      project.conatApi = () => ({ jupyter: { signal: async () => ({}) } });
      const gate = jest.fn(async (_run: object) => true);
      const open = (vm: () => any, kernel = VM) =>
        actions.setRunGate({ kernel, gate, vm });
      // the project starts, or the connection to it is made, when told to
      const slow = (what: "waitUntilProjectIsRunning" | "getJupyterClient") => {
        let done!: () => void;
        const wait = new Promise<void>((resolve) => (done = resolve));
        if (what === "getJupyterClient") actions.jupyterClient = undefined;
        actions[what] = jest.fn(async () => {
          await wait;
          client.socket.state = "ready";
          return client;
        });
        return done;
      };
      const said = () => actions.set_kernel_error.mock.lastCall?.[0];
      return { ...all, ran, client, gate, open, slow, said };
    }
    type Setup = ReturnType<typeof setup>;

    const changes: [
      string,
      (all: Setup, close: () => void) => unknown,
      string | undefined,
    ][] = [
      [
        "the kernel becomes a local one",
        ({ chooseKernel }) => chooseKernel("python3"),
        "kernel was changed",
      ],
      [
        "the kernel becomes that of another VM",
        ({ chooseKernel, open }) => {
          open(shows("vm-2"), "reflect-2");
          chooseKernel("reflect-2");
        },
        "kernel was changed",
      ],
      [
        "the kernel becomes another one on the same VM",
        ({ chooseKernel, open }) => {
          open(shows("vm-1"), "reflect-2");
          chooseKernel("reflect-2");
        },
        "kernel was changed",
      ],
      ["all views are closed", (_, close) => close(), "No open view"],
      [
        "only a view of another kernel is left",
        ({ open }, close) => {
          close();
          open(shows("vm-1"), "reflect-2");
        },
        "No open view",
      ],
      [
        "the view shows another VM, that is ready",
        ({ open }, close) => {
          close();
          open(shows("vm-2"));
        },
        "show different VMs",
      ],
      [
        "a second view shows another VM",
        ({ open }) => open(shows("vm-2")),
        "show different VMs",
      ],
      [
        "the view no longer knows it to be ready",
        ({ open }, close) => {
          close();
          open(shows("vm-1", false));
        },
        "could not be confirmed",
      ],
      ["it is interrupted", ({ actions }) => actions.signal(), undefined],
      ["the kernel is halted", ({ actions }) => actions.halt(), undefined],
      [
        "the kernel is restarted",
        ({ actions }) => actions.restart(),
        undefined,
      ],
    ];
    /** a collaborator's change of the kernel, as it comes from the synced file */
    function syncs({ actions, chooseKernel }: Setup, kernel: string) {
      Object.assign(actions.store, {
        get_kernel_info: () => undefined,
        emit: () => {},
      });
      actions.syncdb.get_one = () => fromJS({ type: "settings", kernel });
      actions.setState = (patch: any) => {
        if ("kernel" in patch) chooseKernel(patch.kernel);
      };
      actions.set_cm_options = actions.check_select_kernel = () => {};
      actions.get_runtime_setting = () => undefined;
      actions.__syncdb_change(fromJS([{ type: "settings" }]));
    }

    it("is dropped if a collaborator changes the kernel, also if it is changed back at once", async () => {
      for (const kernel of [VM, "python3"]) {
        for (const back of [true, false]) {
          for (const during of [
            "waitUntilProjectIsRunning",
            "getJupyterClient",
            "another run",
          ] as const) {
            const all = setup();
            const { actions, ran, open, slow, said, client } = all;
            all.chooseKernel(kernel);
            if (kernel === VM) open(shows("vm-1"));
            let done!: () => void;
            if (during === "another run") {
              const running = new Promise<void>((resolve) => (done = resolve));
              client.run = async (cells: any) => {
                ran.push(...cells.map(({ id }) => [id]));
                return (async function* () {
                  await running;
                })();
              };
            } else done = slow(during);
            const run = actions.runCells(["a"]);
            await tick();
            await actions.runCells(["b"]);
            syncs(all, "ir");
            if (back) syncs(all, kernel);
            done();
            await run;
            await tick();
            expect(ran.map(([id]) => id)).toEqual(
              during === "another run" ? ["a"] : [],
            );
            expect(said()).toContain("kernel was changed");
            if (!back) continue;
            // (control) what is run after that, and other changes of the settings
            actions.runCells(["c"]);
            syncs(all, kernel);
            await tick();
            await tick();
            expect(ran.at(-1)[0]).toBe("c");
          }
        }
      }
    });

    describe("that wasn't known yet when the user ran the code", () => {
      const all = (actions: any) => actions.restartThenRunAll(true);
      const some = (actions: any) => actions.runCells(["a"]);
      for (const [what, start] of [
        ["a run", some],
        ["restart and run all", all],
      ] as const) {
        const begin = () => {
          const all = setup();
          const { actions } = all;
          actions.store.get_cell_list = () => fromJS(["a", "b", "c"]);
          let id: string | undefined;
          let ready = false;
          const older = jest.fn(async () => (ready = true));
          actions.setRunGate({
            kernel: VM,
            gate: older,
            vm: () => (id ? { id, ready } : undefined),
          });
          const learn = () => (id = "vm-1");
          return { ...all, older, learn };
        };

        it(`goes to the gate of the view that knows it by then: ${what}`, async () => {
          const { actions, ran, gate, open, slow, older, learn } = begin();
          open(() => undefined);
          open(shows("vm-2"), "reflect-2");
          const done = slow("waitUntilProjectIsRunning");
          const run = start(actions);
          await tick();
          learn();
          done();
          await run;
          expect(older).toHaveBeenCalledTimes(1);
          expect(older).toHaveBeenCalledWith(
            expect.objectContaining({ vmId: "vm-1" }),
          );
          expect(gate).not.toHaveBeenCalled();
          expect(ran.length).toBeGreaterThan(0);
        });

        it(`is not sent if a view knows it only after another one let it pass: ${what}`, async () => {
          const { actions, ran, said, older, learn } = begin();
          const newest = jest.fn(async () => {
            learn();
            return true;
          });
          for (const vm of [() => undefined, () => null]) {
            actions.setRunGate({ kernel: VM, gate: newest, vm });
          }
          await start(actions);
          expect(newest).toHaveBeenCalledTimes(1);
          expect(older).not.toHaveBeenCalled();
          expect(ran).toEqual([]);
          expect(said()).toContain("could not be confirmed");
          expect(actions.runQueue).toHaveLength(0);
        });
      }
    });

    for (const during of [
      "waitUntilProjectIsRunning",
      "getJupyterClient",
    ] as const) {
      for (const [name, change, message] of changes) {
        it(`is not sent if ${name} during ${during}`, async () => {
          const all = setup();
          const { actions, ran, open, slow, said } = all;
          const close = open(shows("vm-1"));
          const done = slow(during);
          const run = actions.runCells(["a"]);
          await actions.runCells(["b"]); // queued: dropped as well
          await tick();
          await change(all, close);
          await tick();
          done();
          await run;
          await tick();
          expect(ran).toEqual([]);
          expect(actions.runQueue).toHaveLength(0);
          if (message) expect(said()).toContain(message);
          else expect(said()).toBeUndefined();
        });
      }

      it(`(control) is sent once if nothing changes during ${during}, also if the project's runtime does`, async () => {
        for (const runtime of [false, true]) {
          const { actions, ran, open, slow, said } = setup();
          open(shows("vm-1"));
          open(shows("vm-1", false)); // (one view's word is enough)
          const done = slow(during);
          const run = actions.runCells(["a"]);
          await actions.runCells(["b"]);
          await tick();
          if (runtime) {
            actions.handleProjectRuntimeChange({
              id: "r",
              reason: "project_runtime_changed",
            });
          }
          done();
          await run;
          await tick();
          expect(ran.map(([id]) => id)).toEqual(["a", "b"]);
          expect(said()).toBeUndefined();
        }
      });
    }

    for (const during of [
      "waitUntilProjectIsRunning",
      "getJupyterClient",
    ] as const) {
      it(`takes nothing with it that was queued after it was interrupted during ${during}`, async () => {
        const { actions, ran, open, slow, said } = setup();
        open(shows("vm-1"));
        const done = slow(during);
        const run = actions.runCells(["a"]);
        await actions.runCells(["b"]);
        await tick();
        void actions.signal();
        await actions.runCells(["c"]);
        done();
        await run;
        await tick();
        expect(ran.map(([id]) => id)).toEqual(["c"]);
        expect(said()).toBeUndefined();
      });

      it(`is dropped as well if it isn't known yet to be for a VM: ${during}`, async () => {
        for (const [change, message] of [
          [({ actions }: Setup) => actions.signal(), undefined],
          [({ actions }: Setup) => actions.halt(), undefined],
          [
            ({ chooseKernel }: Setup) => chooseKernel("reflect-2"),
            "kernel was changed",
          ],
          // (control)
          [() => {}, "it runs"],
        ] as const) {
          const all = setup();
          const { actions, ran, open, slow, said } = all;
          open(() => undefined);
          const done = slow(during);
          const run = actions.runCells(["a"]);
          await tick();
          await change(all);
          done();
          await run;
          if (message === "it runs") {
            expect(ran).toHaveLength(1);
            continue;
          }
          expect(ran).toEqual([]);
          if (message) expect(said()).toContain(message);
          else expect(said()).toBeUndefined();
        }
      });

      it(`says so if there is an error in ${during}`, async () => {
        for (const vm of [shows("vm-1"), () => undefined, null]) {
          for (const [change, message] of [
            [() => {}, "did not run"],
            [({ actions }: Setup) => void actions.signal(), undefined],
            [
              ({ actions }: Setup) => (actions.isClosed = () => true),
              undefined,
            ],
          ] as const) {
            const all = setup();
            const { actions, ran, open, said } = all;
            const close = vm && open(vm);
            let fail!: (err: Error) => void;
            const failing = new Promise<void>((_, reject) => (fail = reject));
            const before = actions[during];
            actions.jupyterClient = undefined;
            actions[during] = () => failing;
            const run = actions.runCells(["a"]);
            await actions.runCells(["b"]); // it follows a: not run without it
            await tick();
            change(all);
            fail(Error("offline"));
            await run;
            expect(ran).toEqual([]);
            if (!message) {
              expect(said()).toBeUndefined();
              continue;
            }
            expect(said()).toContain(message);
            expect(actions.runQueue).toHaveLength(0);
            // over once code runs again, unless it says something else by then
            const other = "the kernel ran out of memory";
            if (vm == null) actions.set_kernel_error(other);
            actions[during] = before;
            await actions.runCells(["a"]);
            expect(ran).toHaveLength(1);
            expect(said()).toBe(vm == null ? other : "");
            actions.set_kernel_error(other);
            await actions.runCells(["a"]);
            expect(said()).toBe(other);
            close?.();
          }
        }
      });
    }

    it("says what the error is if it isn't one of the connection", async () => {
      const { actions, ran, said } = setup();
      actions.ensureKernelForRun = async () => {
        throw Error("no such kernel");
      };
      actions.waitUntilProjectIsRunning = async () => {
        actions.jupyterClient = undefined;
      };
      const kernel = actions.store.get;
      actions.store.get = (key: string) =>
        key === "kernel" ? undefined : kernel(key);
      await actions.runCells(["a"]);
      expect(ran).toEqual([]);
      expect(said()).toContain("did not run");
      expect(said()).toContain("no such kernel");
      expect(said()).not.toContain("connection");
    });

    describe("when the kernel is restarted first, to run all cells", () => {
      const ways: [string, (actions: any) => Promise<void>][] = [
        [
          "restart and run all, stopping on errors",
          (actions) => {
            actions.confirm_dialog = async ({ choices }) => choices[1].title;
            return actions.restart_and_run_all();
          },
        ],
        [
          "restart and run all, not stopping",
          (actions) => {
            actions.confirm_dialog = async ({ choices }) => choices[2].title;
            return actions.restart_and_run_all();
          },
        ],
        [
          "restart and run all without halting",
          (actions) => {
            actions.confirm_dialog = async ({ choices }) => choices[1].title;
            return actions.restart_and_run_all_no_halt();
          },
        ],
        [
          "nbgrader's validate",
          (actions) =>
            new NBGraderActions(actions, {} as any).validate(undefined),
        ],
      ];
      for (const [way, start] of ways) {
        it(`runs them only on the kernel and VM that were there: ${way}`, async () => {
          const changes: [(all: Setup) => unknown, string | undefined][] = [
            [() => {}, "it runs"],
            [
              ({ chooseKernel }) => chooseKernel("python3"),
              "kernel was changed",
            ],
            [
              ({ open, close }: any) => {
                close();
                open(shows("vm-2"));
              },
              "different VMs",
            ],
            [({ actions }) => void actions.signal(), undefined],
            [({ actions }) => void actions.halt(), undefined],
          ];
          for (const [change, message] of changes) {
            const all = setup();
            const { actions, ran, open, said } = all;
            actions.store.get_cell_list = () => fromJS(["a", "b", "c"]);
            const close = open(shows("vm-1"));
            let halted!: () => void;
            const halting = new Promise<void>((resolve) => (halted = resolve));
            const signal = jest.fn(async () => {
              await halting;
              return {};
            });
            project.conatApi = () => ({ jupyter: { signal } });
            const done = start(actions);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(signal).toHaveBeenCalledTimes(1);
            change({ ...all, close } as any);
            halted();
            await done;
            await tick();
            expect(ran.map(([id]) => id)).toEqual(
              message === "it runs" ? ["a", "b", "c"] : [],
            );
            if (!message || message === "it runs") {
              expect(said()).toBeUndefined();
            } else expect(said()).toContain(message);
          }
        });
      }
    });

    describe("what else starts the kernel", () => {
      const requests: [string, (actions: any) => Promise<any>, any][] = [
        ["complete", (actions) => actions.complete("x", 1, "a"), false],
        ["introspect", (actions) => actions.introspect("x", 0), undefined],
        ["getConnectionFile", (actions) => actions.getConnectionFile(), Error],
      ];
      for (const [name, ask, refused] of requests) {
        const asks = (kernel = VM) => {
          const all = setup();
          const { actions, chooseKernel } = all;
          chooseKernel(kernel);
          const api = {
            [name]: jest.fn(async () => ({ status: "error", error: "x" })),
          };
          actions.jupyterApi = async () => api;
          actions.getFrameActions = () => undefined;
          const setState = jest.fn();
          actions.setState = setState;
          const result = async () => await ask(actions).catch(() => Error);
          return { ...all, sent: api[name], result, setState };
        };

        it(`${name} is sent only if the VM is ready, and silently not otherwise`, async () => {
          jest.mocked(whyNotRunOnKernel).mockClear();
          for (const vm of [
            shows("vm-1", false),
            // the views disagree
            shows("vm-2"),
          ]) {
            const { sent, result, open, said, setState } = asks();
            open(shows("vm-1", false));
            open(vm);
            expect(await result()).toBe(refused);
            expect(sent).not.toHaveBeenCalled();
            expect(said()).toBeUndefined();
            for (const [state] of setState.mock.calls) {
              expect(state).toEqual({ complete: undefined });
            }
          }
          const { sent, result, open } = asks();
          open(shows("vm-1"));
          await result();
          expect(sent).toHaveBeenCalledTimes(1);
          expect(whyNotRunOnKernel).not.toHaveBeenCalled();
        });

        it(`${name} has the view look again if that was some time ago`, async () => {
          for (const nowReady of [true, false]) {
            const { actions, sent, result } = asks();
            let ready = false;
            const look = jest.fn(async () => (ready = nowReady));
            actions.setRunGate({
              kernel: VM,
              gate: async () => true,
              vm: () => ({ id: "vm-1", ready }),
              look,
            });
            await result();
            expect(look).toHaveBeenCalledTimes(1);
            expect(sent).toHaveBeenCalledTimes(nowReady ? 1 : 0);
          }
        });

        it(`${name} is for the kernel of when it is sent, unless that changed or it was cancelled`, async () => {
          for (const [first, change, looked, times] of [
            // it may start only a kernel that was looked at
            ["python3", ({ chooseKernel }) => chooseKernel(VM), 0, 0],
            [undefined, ({ chooseKernel }) => chooseKernel(VM), 1, 0],
            [undefined, ({ chooseKernel }) => chooseKernel("ir"), 0, 1],
            ["python3", ({ actions }) => void actions.signal(), 0, 0],
            [VM, ({ actions }) => void actions.signal(), 0, 0],
            ["python3", () => {}, 0, 1],
          ] as [string | undefined, (all: any) => void, number, number][]) {
            jest.mocked(whyNotRunOnKernel).mockClear();
            jest.mocked(whyNotRunOnKernel).mockResolvedValue("it is stopped");
            const all = asks();
            const { actions, chooseKernel, sent, result } = all;
            chooseKernel(first);
            const api = await actions.jupyterApi();
            let answer!: () => void;
            actions.jupyterApi = () =>
              new Promise((resolve) => (answer = () => resolve(api)));
            const asking = result();
            change(all);
            answer();
            if (times === 0) expect(await asking).toBe(refused);
            else await asking;
            expect(sent).toHaveBeenCalledTimes(times);
            expect(whyNotRunOnKernel).toHaveBeenCalledTimes(looked);
          }
          // the same while the VM is looked at
          for (const change of [
            ({ chooseKernel }) => chooseKernel("python3"),
            ({ actions }) => void actions.signal(),
          ]) {
            const all = asks();
            jest.mocked(whyNotRunOnKernel).mockImplementation(async () => {
              change(all);
              return undefined;
            });
            expect(await all.result()).toBe(refused);
            expect(all.sent).not.toHaveBeenCalled();
          }
          jest.mocked(whyNotRunOnKernel).mockReset();
        });

        it(`${name} goes to a VM that a view finds only now, if that is ready`, async () => {
          for (const ready of [true, false]) {
            const { actions, sent, result } = asks();
            let vm: any = undefined;
            actions.setRunGate({
              kernel: VM,
              gate: async () => true,
              vm: () => vm,
              look: async () => (vm = { id: "vm-1", ready }),
            });
            await result();
            expect(sent).toHaveBeenCalledTimes(ready ? 1 : 0);
          }
        });

        it(`${name} without a view that knows is looked up, only for a remote kernel`, async () => {
          for (const [why, times] of [
            ["it is stopped", 0],
            [undefined, 1],
          ] as const) {
            jest.mocked(whyNotRunOnKernel).mockResolvedValue(why);
            const { sent, result } = asks();
            await result();
            expect(whyNotRunOnKernel).toHaveBeenLastCalledWith("project-1", VM);
            expect(sent).toHaveBeenCalledTimes(times);
          }
          jest.mocked(whyNotRunOnKernel).mockClear();
          // a view knows that it is on another host; or it isn't remote
          for (const kernel of [VM, "python3"]) {
            const { sent, result, open } = asks(kernel);
            if (kernel === VM) open(() => null);
            await result();
            expect(sent).toHaveBeenCalledTimes(1);
          }
          expect(whyNotRunOnKernel).not.toHaveBeenCalled();
        });
      }
    });

    it("goes to the newest view that knows the VM", async () => {
      const behind = [
        // it shows another kernel, or has not looked yet
        { kernel: "reflect-2", vm: shows("vm-2") },
        { kernel: VM, vm: () => undefined },
      ];
      for (const view of behind) {
        const { actions, ran, gate, open } = setup();
        const oldest = jest.fn(async () => true);
        actions.setRunGate({ kernel: VM, gate: oldest, vm: shows("vm-1") });
        open(shows("vm-1"));
        const declines = jest.fn(async () => false);
        actions.setRunGate({ ...view, gate: declines });
        await actions.runCells(["a"]);
        expect(ran).toHaveLength(1);
        expect(gate).toHaveBeenCalledTimes(1);
        expect(oldest).not.toHaveBeenCalled();
        expect(declines).not.toHaveBeenCalled();
      }
      // (control) what the newest view that knows it says counts
      const { actions, ran, gate, open } = setup();
      open(shows("vm-1"));
      const declines = jest.fn(async () => false);
      actions.setRunGate({
        kernel: VM,
        gate: declines,
        vm: shows("vm-1", false),
      });
      await actions.runCells(["a"]);
      expect(ran).toEqual([]);
      expect(declines).toHaveBeenCalledTimes(1);
      expect(gate).not.toHaveBeenCalled();
    });

    it("says so if there is no connection to send it on", async () => {
      const { actions, ran, open, said } = setup();
      open(shows("vm-1"));
      actions.jupyterClient = undefined;
      actions.getJupyterClient = async () => null;
      await actions.runCells(["a"]);
      expect(ran).toEqual([]);
      expect(said()).toContain("connection to the project failed");
    });

    it("is not made if the views show different VMs", async () => {
      const { actions, ran, open, said, gate } = setup();
      const close = open(shows("vm-1"));
      open(shows("vm-2"));
      await actions.runCells(["a"]);
      expect(gate).not.toHaveBeenCalled();
      expect(ran).toEqual([]);
      expect(said()).toContain("show different VMs");
      // (control)
      close();
      await actions.runCells(["a"]);
      expect(ran).toHaveLength(1);
    });

    it("is dropped with a message if a collaborator changes the kernel while only it is held", async () => {
      for (const [change, message] of [
        [(all: Setup) => syncs(all, "ir"), "kernel was changed"],
        // (control) what the user did needs none
        [({ actions }: Setup) => void actions.signal(), undefined],
      ] as const) {
        const all = setup();
        const { actions, ran, said } = all;
        const { gate, gates } = runnable(all);
        actions.setRunGate({ kernel: VM, gate, vm: shows("vm-1", false) });
        const run = actions.runCells(["a"]);
        await tick();
        expect(gates).toHaveLength(1);
        change(all);
        await run;
        expect(ran).toEqual([]);
        if (message) expect(said()).toContain(message);
        else expect(said()).toBeUndefined();
      }
    });

    describe("on a remote kernel whose VM no open view knows", () => {
      const looked = jest.mocked(whyNotRunOnKernel);
      beforeEach(() => looked.mockReset());
      afterAll(() => looked.mockReset());

      const views: [string, (all: Setup) => unknown][] = [
        ["there is none", () => {}],
        ["it shows another kernel", ({ open }) => open(shows("vm-2"), "ir")],
        ["it doesn't know", ({ open }) => open(() => undefined)],
        [
          "it is closed while it looks",
          ({ actions }) => {
            const close = actions.setRunGate({
              kernel: VM,
              gate: async () => {
                close();
                return false;
              },
              vm: () => undefined,
            });
          },
        ],
        [
          "it is closed while it connects",
          (all) => {
            const { actions, client, open } = all;
            const close = open(() => undefined);
            actions.jupyterClient = undefined;
            actions.getJupyterClient = async () => {
              close();
              client.socket.state = "ready";
              return client;
            };
          },
        ],
      ];
      for (const [name, view] of views) {
        it(`is sent only if a lookup says that it is ready: ${name}`, async () => {
          for (const [look, times] of [
            [async () => "it is stopped", 0],
            [() => Promise.reject(Error("offline")), 0],
            [async () => undefined, 1],
          ] as const) {
            looked.mockReset();
            looked.mockImplementation(look);
            const all = setup();
            const { actions, ran, said } = all;
            actions.set_error = jest.fn();
            view(all);
            const run = actions.runCells(["a"]);
            if (times === 0) await actions.runCells(["b"]); // (dropped with it)
            await run;
            await tick();
            expect(looked).toHaveBeenCalledTimes(1);
            expect(looked).toHaveBeenCalledWith("project-1", VM);
            expect(ran).toHaveLength(times);
            if (times === 1) continue;
            expect(said() ?? actions.set_error.mock.lastCall?.[0]).toEqual(
              await look().catch((err) => err),
            );
          }
        });
      }

      const meanwhile: [
        string,
        (all: Setup) => unknown,
        { sent: number; looks?: number; says?: string },
      ][] = [
        ["nothing happens", () => {}, { sent: 1 }],
        [
          "it is interrupted",
          ({ actions }) => void actions.signal(),
          { sent: 0 },
        ],
        [
          "the kernel is changed",
          ({ chooseKernel }) => chooseKernel("python3"),
          { sent: 0, says: "kernel was changed" },
        ],
        [
          "the connection is lost",
          ({ client }) => (client.socket.state = "closed"),
          { sent: 1, looks: 2 },
        ],
        [
          "a view opens whose VM is ready",
          ({ open }) => open(shows("vm-1")),
          { sent: 1 },
        ],
        [
          "a view opens whose VM isn't ready",
          ({ open }) => open(shows("vm-1", false)),
          { sent: 0, says: "could not be confirmed" },
        ],
      ];
      for (const [name, change, { sent, looks = 1, says }] of meanwhile) {
        it(`is checked again after the lookup: ${name}`, async () => {
          const all = setup();
          const { actions, ran, gate, said } = all;
          looked.mockImplementationOnce(async () => {
            await tick();
            change(all);
            return undefined;
          });
          await actions.runCells(["a"]);
          expect(ran).toHaveLength(sent);
          expect(looked).toHaveBeenCalledTimes(looks);
          // a view that opens is asked, as it may hold the run
          expect(gate).toHaveBeenCalledTimes(/view opens/.test(name) ? 1 : 0);
          if (says) expect(said()).toContain(says);
          else expect(said()).toBeUndefined();
        });
      }

      it("(control) isn't looked up for a kernel that isn't remote, or if a view knows", async () => {
        for (const [kernel, vm] of [
          ["python3", undefined],
          [VM, () => null],
          [VM, shows("vm-1")],
        ] as const) {
          const { actions, ran, open, chooseKernel } = setup();
          chooseKernel(kernel);
          if (vm) open(vm);
          await actions.runCells(["a"]);
          expect(ran).toHaveLength(1);
        }
        expect(looked).not.toHaveBeenCalled();
      });
    });
  });

  it("runs held cells as they are when the gate opens, without those that can't run any more", async () => {
    const all = gateActions();
    const { actions } = all;
    haltable(actions);
    const { ran, gate, gates } = runnable(all);
    actions.setRunGate({ kernel: VM, gate });
    const held = actions.runCells(["a", "b", "c"]);
    await tick();
    const cell = (id: string, extra: object) => ({
      id,
      cell_type: "code",
      input: id,
      pos: 0,
      ...extra,
    });
    actions.store.setState({
      cells: fromJS({
        // (a was deleted)
        b: cell("b", { cell_type: "markdown" }),
        c: cell("c", { input: "2+2" }),
      }),
    });
    gates[0].open(true);
    await held;
    expect(ran).toEqual([["c", "2+2"]]);
  });

  describe("with several views of the notebook", () => {
    it("hands the held run to a view that is still open", async () => {
      const all = gateActions();
      const { actions } = all;
      const { ran, gate, gates } = runnable(all);
      const other = jest.fn(gate);
      const removeOther = actions.setRunGate({ kernel: VM, gate: other });
      const removeNewest = actions.setRunGate({ kernel: VM, gate });
      const held = actions.runCells(["a"]);
      await tick();
      expect(other).not.toHaveBeenCalled();
      // (as the view does when it goes)
      removeNewest();
      gates[0].open(false);
      await tick();
      expect(other).toHaveBeenCalledTimes(1);
      expect(ran).toEqual([]);
      gates[1].open(true);
      await held;
      expect(ran).toEqual([["a", "1+1"]]);
      removeOther();
    });

    it("drops it when no view is left, or the views are of another kernel now", async () => {
      for (const another of [false, true]) {
        const all = gateActions();
        const { actions, chooseKernel } = all;
        const { ran, gate, gates } = runnable(all);
        const remove = actions.setRunGate({
          kernel: VM,
          gate,
          vm: () => ({ id: "vm-1", ready: false }),
        });
        const held = actions.runCells(["a"]);
        await tick();
        remove();
        if (another) {
          chooseKernel("reflect-other");
          actions.setRunGate({
            kernel: "reflect-other",
            gate: async () => true,
          });
        }
        gates[0].open(false);
        await held;
        expect(ran).toEqual([]);
        expect(actions.set_kernel_error).toHaveBeenCalledWith(
          expect.stringContaining("did not run"),
        );
      }
    });
  });
});
