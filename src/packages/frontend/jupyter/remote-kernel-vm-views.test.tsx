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
const vm = (id: string, state = "ready") => ({
  id,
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
    ? undefined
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

/** the notebook, with one cell, as far as running it goes */
function notebook() {
  const actions: any = new JupyterActions("jupyter-vm-views-test", {
    getStore: jest.fn(() => undefined),
    removeActions: jest.fn(),
  } as any);
  let state = fromJS({
    cells: { a: { id: "a", cell_type: "code", input: "1+1", pos: 0 } },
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
    set_kernel_error: jest.fn(),
    set_error: jest.fn(),
  });
  const run = jest.fn(async () => {
    throw Error("done with this test run");
  });
  actions.getJupyterClient = async () => ({ socket: { state: "closed" }, run });
  return { actions, run };
}

const View = ({ actions }: { actions: any }) => (
  <FrameContext.Provider
    value={{ id: "f", actions: {}, desc: iMap(), isVisible: false } as any}
  >
    <RemoteKernelVm project_id="project-1" kernel={KERNEL} actions={actions} />
  </FrameContext.Provider>
);
const pass = async (ms: number) =>
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  jest
    .mocked(listRemoteKernelTargets)
    .mockResolvedValue([{ name: "hs2", host: "hs2" }] as any);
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
  const { actions, run } = notebook();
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
  return { actions, run, ran, older, newer };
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
        await ran;
        await pass(30_000);
        expect(run).toHaveBeenCalledTimes(1);
        older.unmount();
      }
    }
  });
});
