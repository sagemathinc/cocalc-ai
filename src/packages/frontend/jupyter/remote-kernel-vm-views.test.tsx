/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Two open views of one notebook, each with the VM of its remote kernel, on
// the notebook's real actions: a run that waits in one view, which is closed.

import { act, render } from "@testing-library/react";
import { fromJS, Map as iMap, Set as iSet } from "immutable";

jest.mock("./remote-kernel-service", () => ({
  ...jest.requireActual("./remote-kernel-service"),
  listKernelVms: jest.fn(),
  listKernelVmAliases: jest.fn(),
  listRemoteKernelTargets: jest.fn(),
  checkVmSsh: jest.fn(),
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    account_id: "me",
    browser_id: "b",
    conat_client: { hub: { compute: {} } },
    project_client: {
      conatApi: () => ({
        jupyter: { getKernelStatus: async () => ({ backend_state: "off" }) },
      }),
    },
  },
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
jest.mock("./widgets/frame/relay", () => ({
  WidgetRelay: class WidgetRelay {},
}));
jest.mock("@cocalc/frontend/hosts/navigation", () => ({
  openHostsPage: jest.fn(),
}));
jest.mock("@cocalc/frontend/project/compute-vms", () => ({
  providerErrorSummary: (error: string) => error,
}));
jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  useFreshAuthAction: () => ({
    runFreshAuthAction: jest.fn(),
    freshAuthModalProps: {},
  }),
  FreshAuthModal: () => null,
}));

import { FrameContext } from "@cocalc/frontend/frame-editors/frame-tree/frame-context";
import { JupyterActions } from "./browser-actions";
import RemoteKernelVm from "./remote-kernel-vm";
import {
  checkVmSsh,
  listKernelVmAliases,
  listKernelVms,
  listRemoteKernelTargets,
} from "./remote-kernel-service";

const KERNEL = "reflect-hs2";
const vm = (id: string, state = "ready", start = 1) => ({
  id,
  instance_generation: 1,
  ready_at: new Date(Date.UTC(2026, 0, start)).toISOString(),
  name: "hs2",
  owner_account_id: "me",
  ssh_alias: "hs2",
  public_hostname: `${id}.example.com`,
  state,
  desired_state: state === "stopped" ? "stopped" : "running",
});

/** which VMs the project has, and which one its SSH config names hs2 */
function project(
  rows: ReturnType<typeof vm>[] | Error,
  short: string | undefined = rows instanceof Error
    ? "vm1"
    : rows[0]?.id.replace("-", ""),
) {
  if (rows instanceof Error) {
    jest.mocked(listKernelVms).mockRejectedValue(rows);
  } else {
    jest.mocked(listKernelVms).mockResolvedValue(rows as any);
  }
  jest
    .mocked(listKernelVmAliases)
    .mockResolvedValue(new Map(short ? [["hs2", short]] : []));
}

/** the notebook, with two cells, as far as running it goes */
function notebook() {
  const actions: any = new JupyterActions("jupyter-vm-views-test", {
    getStore: jest.fn(() => undefined),
    removeActions: jest.fn(),
  } as any);
  let state = fromJS({
    cells: {
      a: { id: "a", cell_type: "code", input: "1+1", pos: 0 },
      b: { id: "b", cell_type: "code", input: "2+2", pos: 1 },
    },
  }).set("pendingCells", iSet()) as any;
  actions.store = {
    get: (key: string) => (key === "kernel" ? KERNEL : state.get(key)),
    getIn: (path: string[]) => state.getIn(path),
    setState: (patch: object) => {
      state = state.merge(patch);
    },
  };
  actions._state = "ready";
  actions.project_id = "project-1";
  actions.path = "notebook.ipynb";
  Object.assign(actions, {
    runDebug: jest.fn(),
    set_local_runtime_cell_state: jest.fn(),
    isClosed: () => false,
    getProjectRuntimeState: () => "running",
    waitUntilProjectIsRunning: async () => {},
    ensureKernelForRun: async () => KERNEL,
    clearMoreOutput: jest.fn(),
    _set: jest.fn(),
    syncdb: { save: jest.fn() },
    markKernelBusyForLocalRun: jest.fn(),
    requireLiveRunCompletionReplay: jest.fn(),
    replaySharedLiveRuns: async () => {},
    set_kernel_error: jest.fn((kernel_error: string) => {
      state = state.merge({ kernel_error });
    }),
    set_error: jest.fn(),
  });
  const run = jest.fn(async (): Promise<AsyncIterable<object>> => {
    socket.state = "closed";
    throw Error("done with this test run");
  });
  const socket = { state: "connecting" };
  const client = { socket, run };
  const project = { connected: Promise.resolve() };
  actions.getJupyterClient = async () => {
    await project.connected;
    socket.state = "ready";
    return (actions.jupyterClient = client);
  };
  /** connecting to the project takes until the returned function is called */
  const connectSlowly = () => {
    let done!: () => void;
    project.connected = new Promise((resolve) => (done = resolve));
    return done;
  };
  return { actions, run, connectSlowly };
}

/** on which host the kernel is */
const registered = (host: string) =>
  jest
    .mocked(listRemoteKernelTargets)
    .mockResolvedValue([{ name: "hs2", host }] as any);

const View = ({
  actions,
  kernel = KERNEL,
}: {
  actions: any;
  kernel?: string;
}) => (
  <FrameContext.Provider
    value={{ id: "f", actions: {}, desc: iMap(), isVisible: false } as any}
  >
    <RemoteKernelVm project_id="project-1" kernel={kernel} actions={actions} />
  </FrameContext.Provider>
);
const pass = async (ms: number) =>
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  registered("hs2");
  jest.mocked(checkVmSsh).mockResolvedValue("ok");
});
afterEach(async () => {
  await pass(1_000);
  jest.useRealTimers();
});

/** A run waits for vm-1, which is starting, in the newer of two views. The
 * older one looks at the VM first, unless it could not when it opened. */
async function held({ olderKnows = true } = {}) {
  const starting = [vm("vm-1", "starting")];
  project(olderKnows ? starting : Error("offline"));
  const { actions, run, connectSlowly } = notebook();
  const older = render(<View actions={actions} />);
  await pass(100);
  project(starting);
  const newer = render(<View actions={actions} />);
  await pass(100);
  const ran = actions.runCells(["a"]);
  await pass(100);
  expect(newer.container.textContent).toContain("a run is waiting");
  expect(older.container.textContent).toBe(
    olderKnows ? "VM startingVM details" : "",
  );
  return { actions, run, ran, older, newer, connectSlowly };
}

/** until the older view has looked again, but not the newer one */
const olderLooks = async () => {
  await pass(4_850);
  await pass(50);
};
const refusal = (actions: any) => actions.set_kernel_error.mock.lastCall?.[0];

describe("a run held for one VM, when the view that holds it is closed", () => {
  it("does not run on another VM of that name that the other view knows to be ready", async () => {
    const { actions, run, ran, older, newer } = await held();
    project([vm("vm-2")]);
    await olderLooks();
    expect(older.container.textContent).toContain("VM running");
    expect(checkVmSsh).toHaveBeenCalledTimes(1);
    expect(newer.container.textContent).toContain("VM starting");
    newer.unmount();
    await pass(1_000);
    await ran;
    expect(run).not.toHaveBeenCalled();
    expect(refusal(actions)).toContain("another VM of the same name");
    // (control) code that is run now is meant for that VM
    void actions.runCells(["a"]);
    await pass(1_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not run on another VM of that name that the other view has not seen yet", async () => {
    for (const olderKnows of [true, false]) {
      const { actions, run, ran, older, newer } = await held({ olderKnows });
      project([vm("vm-2")]);
      newer.unmount();
      await pass(10_000);
      await ran;
      expect(run).not.toHaveBeenCalled();
      expect(refusal(actions)).toContain("another VM of the same name");
      older.unmount();
    }
  });

  it("does not run if that VM is gone, unusable, or can't be looked up", async () => {
    for (const [now, message] of [
      [() => project([]), "no longer available"],
      [
        () =>
          project([{ ...vm("vm-1"), project_access_state: "degraded" } as any]),
        "isn't working",
      ],
      [() => project([vm("vm-1")], "other"), "another VM of the same name"],
      [() => project(Error("offline")), "could not be looked up"],
    ] as const) {
      for (const olderKnows of [true, false]) {
        // (then it waits on: see below)
        if (olderKnows && message === "could not be looked up") continue;
        const { actions, run, ran, older, newer } = await held({ olderKnows });
        now();
        newer.unmount();
        await pass(10_000);
        await ran;
        expect(run).not.toHaveBeenCalled();
        expect(refusal(actions)).toContain(message);
        expect(refusal(actions)).toContain("did not run");
        older.unmount();
      }
    }
  });

  it("does not run at once if that VM, last seen ready by the other view, has stopped since", async () => {
    project([vm("vm-1")]);
    const { actions, run } = notebook();
    const older = render(<View actions={actions} />);
    await pass(1_000);
    // held by the newer view, which has no answer over SSH yet
    jest.mocked(checkVmSsh).mockReturnValue(new Promise(() => {}));
    const newer = render(<View actions={actions} />);
    await pass(100);
    void actions.runCells(["a"]);
    await pass(100);
    expect(newer.container.textContent).toContain("a run is waiting");
    project([vm("vm-1", "stopped")]);
    await pass(16_000);
    newer.unmount();
    await pass(1_000);
    expect(run).not.toHaveBeenCalled();
    expect(older.container.textContent).toContain(
      "VM stopped · a run is waiting",
    );
  });

  it("runs once if it is still that VM: at once if it is ready, else when it is", async () => {
    for (const ready of [true, false]) {
      for (const olderKnows of [true, false]) {
        const { run, ran, older, newer } = await held({ olderKnows });
        if (ready) project([vm("vm-1")]);
        newer.unmount();
        await pass(1_000);
        if (!ready) {
          expect(older.container.textContent).toContain("a run is waiting");
          expect(run).not.toHaveBeenCalled();
          project([vm("vm-1")]);
          await pass(6_000);
        }
        await pass(1_000);
        await ran;
        await pass(30_000);
        expect(run).toHaveBeenCalledTimes(1);
        older.unmount();
      }
    }
  });

  it("waits on while lookups fail, and runs once it is known to be ready", async () => {
    const { run, ran, older, newer } = await held();
    project(Error("offline"));
    newer.unmount();
    await pass(60_000);
    expect(older.container.textContent).toContain("a run is waiting");
    expect(run).not.toHaveBeenCalled();
    project([vm("vm-1")]);
    await pass(6_000);
    await pass(1_000);
    await ran;
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("runs only on that VM also if connecting to the project takes long after the view that took it over let it pass", async () => {
    for (const [now, message] of [
      [() => project([vm("vm-1")]), undefined],
      [() => project([vm("vm-2")]), "another VM of the same name"],
      [() => project([]), "no longer available"],
      [() => project(Error("offline")), "could not be looked up"],
    ] as const) {
      for (const seen of [true, false]) {
        const { actions, run, ran, older, newer, connectSlowly } = await held();
        const connected = connectSlowly();
        project([vm("vm-1")]);
        newer.unmount();
        await pass(2_000);
        // it passed: nothing waits here any more
        expect(older.container.textContent).toBe("VM runningStop VMVM details");
        expect(run).not.toHaveBeenCalled();
        if (seen) {
          now();
          await pass(21_000);
        } else {
          // lookups hang meanwhile: what the view knows gets too old
          jest.mocked(listKernelVms).mockReturnValue(new Promise(() => {}));
          await pass(21_000);
          now();
        }
        expect(run).not.toHaveBeenCalled();
        connected();
        await pass(2_000);
        await ran;
        await pass(30_000);
        expect(run).toHaveBeenCalledTimes(message ? 0 : 1);
        if (message) expect(refusal(actions)).toContain(message);
        older.unmount();
      }
    }
  });

  it("waits again if that VM stopped while it connected, and runs once it is back", async () => {
    const { run, ran, older, newer, connectSlowly } = await held();
    const connected = connectSlowly();
    project([vm("vm-1")]);
    newer.unmount();
    await pass(2_000);
    project([vm("vm-1", "stopped")]);
    await pass(16_000);
    connected();
    await pass(2_000);
    expect(older.container.textContent).toContain(
      "VM stopped · a run is waiting",
    );
    expect(run).not.toHaveBeenCalled();
    project([vm("vm-1")]);
    await pass(8_000);
    await ran;
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not run on a VM whose changed SSH host key the other view knows of", async () => {
    project([vm("vm-1")]);
    const { actions, run } = notebook();
    jest.mocked(checkVmSsh).mockResolvedValue("host-key-changed");
    const older = render(<View actions={actions} />);
    await pass(1_000);
    expect(actions.set_kernel_error).not.toHaveBeenCalled();
    // the newer view is still trying
    jest.mocked(checkVmSsh).mockReturnValueOnce(new Promise(() => {}));
    const newer = render(<View actions={actions} />);
    await pass(1_000);
    const ran = actions.runCells(["a"]);
    await pass(1_000);
    expect(newer.container.textContent).toContain("a run is waiting");
    newer.unmount();
    await pass(2_000);
    await ran;
    expect(run).not.toHaveBeenCalled();
    expect(refusal(actions)).toContain("SSH host key of hs2 changed");
    expect(older.container.textContent).not.toContain("waiting");
    // nor does code that is run later, until the old key is removed
    const later = actions.runCells(["a"]);
    await pass(2_000);
    await later;
    expect(run).not.toHaveBeenCalled();
    expect(refusal(actions)).toContain("SSH host key of hs2 changed");
    jest.mocked(checkVmSsh).mockResolvedValue("ok");
    void actions.runCells(["a"]);
    for (let i = 0; i < 4; i++) await pass(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(refusal(actions)).toBe("");
  });
});

describe("a VM that stopped and came up again between two lookups", () => {
  const other = {
    "the same instance again": vm("vm-1", "ready", 2),
    "a new instance": { ...vm("vm-1"), instance_generation: 2 },
  };
  for (const [name, again] of Object.entries(other)) {
    it(`has to answer SSH again: ${name}`, async () => {
      project([vm("vm-1")]);
      const { actions, run } = notebook();
      const view = render(<View actions={actions} />);
      await pass(1_000);
      expect(checkVmSsh).toHaveBeenCalledTimes(1);
      // (control) it doesn't while it is the same start
      await pass(60_000);
      expect(checkVmSsh).toHaveBeenCalledTimes(1);
      jest.mocked(checkVmSsh).mockResolvedValue("unreachable");
      project([again]);
      await pass(16_000);
      expect(view.container.textContent).toContain("VM running");
      const ran = actions.runCells(["a"]);
      await pass(20_000);
      expect(run).not.toHaveBeenCalled();
      expect(view.container.textContent).toContain("a run is waiting");
      jest.mocked(checkVmSsh).mockResolvedValue("ok");
      await pass(6_000);
      await pass(1_000);
      await ran;
      expect(run).toHaveBeenCalledTimes(1);
      expect(actions.set_kernel_error.mock.lastCall?.[0] ?? "").toBe("");
    });
  }

  it("is not taken for ready by a run that already passed, from the lookup on", async () => {
    project([vm("vm-1")]);
    const { actions, run, connectSlowly } = notebook();
    render(<View actions={actions} />);
    await pass(1_000);
    const connected = connectSlowly();
    void actions.runCells(["a"]);
    await pass(1_000);
    jest.mocked(checkVmSsh).mockResolvedValue("unreachable");
    project([vm("vm-1", "ready", 2)]);
    await act(async () => {
      // (React shows it only after this)
      await jest.advanceTimersByTimeAsync(16_000);
      connected();
      await jest.advanceTimersByTimeAsync(1_000);
    });
    await pass(10_000);
    expect(run).not.toHaveBeenCalled();
  });

  it("is not taken to have answered if it did so only before", async () => {
    project([vm("vm-1")]);
    const { actions, run } = notebook();
    let answer!: () => void;
    jest
      .mocked(checkVmSsh)
      .mockReturnValueOnce(
        new Promise((resolve) => (answer = () => resolve("ok"))),
      )
      .mockResolvedValue("unreachable");
    render(<View actions={actions} />);
    await pass(1_000);
    void actions.runCells(["a"]);
    await pass(1_000);
    project([vm("vm-1", "ready", 2)]);
    answer();
    await pass(4_000);
    await pass(10_000);
    expect(run).not.toHaveBeenCalled();
    jest.mocked(checkVmSsh).mockResolvedValue("ok");
    await pass(6_000);
    await pass(1_000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("a newer view that is behind", () => {
  it("doesn't decline a run that an older view knows the VM of", async () => {
    project([vm("vm-1")]);
    const { actions, run } = notebook();
    render(<View actions={actions} />);
    await pass(1_000);
    // it shows the kernel that the notebook had before
    render(<View actions={actions} kernel="reflect-other" />);
    await pass(1_000);
    void actions.runCells(["a"]);
    for (let i = 0; i < 4; i++) await pass(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(actions.set_kernel_error).not.toHaveBeenCalled();
  });

  it("still declines it if no other view knows", async () => {
    project([vm("vm-1")]);
    const { actions, run } = notebook();
    const older = render(<View actions={actions} />);
    await pass(1_000);
    render(<View actions={actions} kernel="reflect-other" />);
    await pass(1_000);
    let up!: () => void;
    actions.waitUntilProjectIsRunning = () =>
      new Promise<void>((resolve) => (up = resolve));
    void actions.runCells(["a"]);
    await pass(100);
    older.unmount();
    up();
    await pass(4_000);
    expect(run).not.toHaveBeenCalled();
    expect(refusal(actions)).toContain("did not run");
  });
});

describe("a VM that wasn't known when the user ran the code", () => {
  it("is waited for, whichever view knows it by the time that the project is up", async () => {
    for (const newest of ["another kernel", "failed", "pending"]) {
      const lookups: ((rows: any) => void)[] = [];
      project([vm("vm-1", "stopped")]);
      jest
        .mocked(listKernelVms)
        .mockImplementation(
          () => new Promise((resolve) => lookups.push(resolve)),
        );
      const { actions, run } = notebook();
      const older = render(<View actions={actions} />);
      await pass(100);
      if (newest === "failed") {
        jest.mocked(listKernelVms).mockRejectedValueOnce(Error("offline"));
      }
      const newer = render(
        <View
          actions={actions}
          kernel={newest === "another kernel" ? "reflect-other" : KERNEL}
        />,
      );
      await pass(100);
      let up!: () => void;
      actions.waitUntilProjectIsRunning = () =>
        new Promise<void>((resolve) => (up = resolve));
      const ran = actions.runCells(["a"]);
      await pass(100);
      lookups[0]([vm("vm-1", "stopped")]);
      await pass(100);
      expect(older.container.textContent).toContain("VM stopped");
      expect(newer.container.textContent).toBe("");
      up();
      await pass(1_000);
      expect(run).not.toHaveBeenCalled();
      expect(older.container.textContent).toContain("a run is waiting");
      project([vm("vm-1")]);
      for (let i = 0; i < 8; i++) await pass(1_000);
      await ran;
      expect(run).toHaveBeenCalledTimes(1);
      older.unmount();
      newer.unmount();
    }
  });
});

describe("a kernel that was not on a VM and is set up on one, that is stopped", () => {
  const setup = async () => {
    registered("lab");
    project([vm("vm-1", "stopped")]);
    const { actions, run } = notebook();
    const view = render(<View actions={actions} />);
    await pass(1_000);
    actions.waitUntilProjectIsRunning = async () => {};
    const api = {
      complete: jest.fn(async () => ({ status: "error" })),
      introspect: jest.fn(async () => ({ status: "error" })),
      getConnectionFile: jest.fn(async () => "file"),
    };
    Object.assign(actions, {
      jupyterApi: async () => api,
      setState: jest.fn(),
      getFrameActions: () => undefined,
    });
    return { actions, run, view, api };
  };

  it("runs nothing there until that VM is up", async () => {
    const { actions, run, view } = await setup();
    // (control)
    void actions.runCells(["a"]);
    await pass(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    registered("hs2");
    await pass(25_000);
    void actions.runCells(["b"]);
    await pass(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain("a run is waiting");
    project([vm("vm-1")]);
    for (let i = 0; i < 8; i++) await pass(1_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  const requests: [string, (actions: any) => Promise<any>][] = [
    ["complete", (actions) => actions.complete("x", 1, "a")],
    ["introspect", (actions) => actions.introspect("x", 0)],
    ["getConnectionFile", (actions) => actions.getConnectionFile()],
  ];
  for (const [name, ask] of requests) {
    it(`does not start it there: ${name}`, async () => {
      const { actions, api } = await setup();
      void ask(actions).catch(() => {});
      await pass(1_000);
      expect(api[name]).toHaveBeenCalledTimes(1); // (control)
      registered("hs2");
      await pass(25_000);
      void ask(actions).catch(() => {});
      await pass(1_000);
      expect(api[name]).toHaveBeenCalledTimes(1);
      project([vm("vm-1")]);
      for (let i = 0; i < 18; i++) await pass(1_000);
      void ask(actions).catch(() => {});
      await pass(1_000);
      expect(api[name]).toHaveBeenCalledTimes(2);
    });
  }
});

describe("a remote kernel whose VM no open view knows", () => {
  it("runs nothing on a VM that isn't up, or can't be looked up", async () => {
    for (const kernel of ["reflect-other", undefined]) {
      for (const [rows, times] of [
        [[vm("vm-1", "stopped")], 0],
        [Error("offline"), 0],
        [[vm("vm-1")], 1], // (control)
      ] as const) {
        project(rows as any);
        const { actions, run } = notebook();
        // the header still shows the kernel from before, or there is no view
        const view =
          kernel && render(<View actions={actions} kernel={kernel} />);
        await pass(100);
        const ran = actions.runCells(["a"]);
        await pass(1_000);
        await ran;
        expect(run).toHaveBeenCalledTimes(times);
        if (times === 0) expect(refusal(actions)).toContain("did not run");
        if (view) view.unmount();
      }
    }
  });

  it("runs nothing if the project doesn't list the kernel, but has managed VMs", async () => {
    for (const [known, times] of [
      [[], 0],
      [[{ name: "hs2", host: "lab" }], 1], // (control)
    ] as const) {
      jest.mocked(listRemoteKernelTargets).mockResolvedValue(known as any);
      project([vm("vm-1")]);
      const { actions, run } = notebook();
      const view = render(<View actions={actions} />);
      await pass(100);
      const ran = actions.runCells(["a"]);
      await pass(1_000);
      await ran;
      expect(run).toHaveBeenCalledTimes(times);
      if (times === 0) {
        expect(refusal(actions)).toContain("doesn't know the host");
        expect(view.container.textContent).toContain("doesn't know the host");
      } else expect(view.container.textContent).toBe("");
      view.unmount();
    }
  });
});

it("says why a view refused a run only until code runs again", async () => {
  const lab = [{ name: "hs2", host: "lab" }] as any;
  for (const [message, breaks, mends] of [
    [
      "doesn't know the host",
      () => jest.mocked(listRemoteKernelTargets).mockResolvedValue([]),
      () => jest.mocked(listRemoteKernelTargets).mockResolvedValue(lab),
    ],
    [
      "could not be looked up",
      () => project(Error("offline")),
      () => project([vm("vm-1")]),
    ],
  ] as const) {
    project([vm("vm-1")]);
    registered("hs2");
    breaks();
    const { actions, run } = notebook();
    const view = render(<View actions={actions} />);
    await pass(100);
    void actions.runCells(["a"]);
    await pass(1_000);
    expect(refusal(actions)).toContain(message);
    mends();
    await pass(25_000);
    expect(run).not.toHaveBeenCalled();
    expect(refusal(actions)).toContain(message);
    void actions.runCells(["a"]);
    await pass(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(refusal(actions)).toBe("");
    view.unmount();
  }
});

describe("code that waits its turn", () => {
  it("runs on that VM also in a view that could not look it up yet", async () => {
    project([vm("vm-1")]);
    const { actions, run } = notebook();
    const older = render(<View actions={actions} />);
    await pass(1_000);
    project(Error("offline"));
    const newer = render(<View actions={actions} />);
    await pass(1_000);
    expect(older.container.textContent).toContain("VM running");
    expect(newer.container.textContent).toBe("");
    project([vm("vm-1")]);
    void actions.runCells(["a"]);
    for (let i = 0; i < 4; i++) await pass(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(actions.set_kernel_error).not.toHaveBeenCalled();
  });

  it("runs only on the VM that was there when the user ran it", async () => {
    for (const replaced of [true, false]) {
      project([vm("vm-1")]);
      const { actions, run } = notebook();
      const view = render(<View actions={actions} />);
      await pass(1_000);
      // the project is not up yet; or another run is going on
      let up!: () => void;
      actions.waitUntilProjectIsRunning = () =>
        new Promise<void>((resolve) => (up = resolve));
      void actions.runCells(["a"]);
      await actions.runCells(["b"]);
      if (replaced) project([vm("vm-2")]);
      await pass(20_000);
      expect(view.container.textContent).toContain("VM running");
      actions.waitUntilProjectIsRunning = async () => {};
      up();
      await pass(4_000);
      expect(run.mock.calls.length).toBe(replaced ? 0 : 2);
      if (replaced) {
        expect(refusal(actions)).toContain("another VM of the same name");
        // (control)
        void actions.runCells(["a"]);
        await pass(4_000);
        expect(run).toHaveBeenCalledTimes(1);
      }
      view.unmount();
    }
  });

  it("is not sent on the strength of an old lookup, however lookups fail", async () => {
    for (const [lookups, now, sent] of [
      ["fail", vm("vm-2"), 1],
      ["hang", vm("vm-2"), 1],
      // (control) the same VM: looked up again, and sent once
      ["fail", vm("vm-1"), 2],
      ["hang", vm("vm-1"), 2],
      // (control) lookups that never work again
      ["fail", undefined, 1],
      ["hang", undefined, 1],
    ] as const) {
      project([vm("vm-1")]);
      const { actions, run } = notebook();
      const view = render(<View actions={actions} />);
      await pass(1_000);
      let finish!: () => void;
      const running = new Promise<void>((resolve) => (finish = resolve));
      run.mockImplementationOnce(async () => {
        await running;
        return (async function* () {})(); // no output
      });
      void actions.runCells(["a"]);
      await pass(1_000);
      void actions.runCells(["b"]);
      if (lookups === "fail") project(Error("offline"));
      else jest.mocked(listKernelVms).mockReturnValue(new Promise(() => {}));
      await pass(10 * 60_000);
      // as far as this view knows, nothing changed
      expect(view.container.textContent).toContain("VM running");
      if (now) project([now]);
      finish();
      expect(actions.jupyterClient.socket.state).toBe("ready");
      await pass(25_000);
      expect(run).toHaveBeenCalledTimes(sent);
      if (sent === 1) {
        expect(refusal(actions)).toContain(
          now ? "another VM of the same name" : "could not be looked up",
        );
      }
      view.unmount();
    }
  });

  it("is sent at once after a full lookup, and else after one of its own", async () => {
    project([vm("vm-1")]);
    const { actions, run } = notebook();
    render(<View actions={actions} />);
    await actions.getJupyterClient();
    for (const [ms, own] of [
      [1_000, 0],
      [14_000, 0], // (another regular lookup)
      // the kernel's registration was read too long ago
      [10_000, 1],
      [10_000, 0],
    ]) {
      await pass(ms);
      const asked = () =>
        [
          listKernelVms,
          listKernelVmAliases,
          listRemoteKernelTargets,
          checkVmSsh,
        ].map((f) => jest.mocked(f).mock.calls.length);
      const [vms, aliases, targets, ssh] = asked();
      run.mockClear();
      actions.jupyterClient.socket.state = "ready";
      void actions.runCells(["a"]);
      await pass(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect(asked()).toEqual([vms + own, aliases + own, targets + own, ssh]);
    }
  });

  it("does not go to the old VM of a kernel that was set up on another one", async () => {
    const other = { ...vm("vm-2"), name: "hs3", ssh_alias: "hs3" };
    for (const views of [1, 2]) {
      project([vm("vm-1"), other]);
      jest.mocked(listKernelVmAliases).mockResolvedValue(
        new Map([
          ["hs2", "vm1"],
          ["hs3", "vm2"],
        ]),
      );
      registered("hs2");
      const { actions, run } = notebook();
      const open = Array.from({ length: views }, () =>
        render(<View actions={actions} />),
      );
      await pass(1_000);
      // only the kernel's registration changes, e.g. in another browser
      registered("hs3");
      await pass(5 * 60_000);
      const ran = actions.runCells(["a"]);
      await pass(4_000);
      await ran;
      expect(run).not.toHaveBeenCalled();
      expect(refusal(actions)).toContain("on another VM now");
      // run again, it goes to that VM, and all views know it
      await pass(16_000);
      void actions.runCells(["a"]);
      for (let i = 0; i < 4; i++) await pass(1_000);
      expect(run).toHaveBeenCalledTimes(1);
      expect(jest.mocked(checkVmSsh).mock.lastCall?.[1]).toBe("hs3");
      for (const { unmount } of open) unmount();
    }
  });

  it("runs in turn on the VM that each was run for", async () => {
    project([vm("vm-1")]);
    const { actions, run } = notebook();
    render(<View actions={actions} />);
    await pass(1_000);
    let finish!: () => void;
    const running = new Promise<void>((resolve) => (finish = resolve));
    run.mockImplementationOnce(async () => {
      await running;
      return (async function* () {})(); // no output
    });
    void actions.runCells(["a"]);
    await pass(3_000);
    expect(run).toHaveBeenCalledTimes(1);
    void actions.runCells(["b"]);
    project([vm("vm-2")]);
    await pass(20_000);
    finish();
    await pass(4_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(refusal(actions)).toContain("another VM of the same name");
  });
});
