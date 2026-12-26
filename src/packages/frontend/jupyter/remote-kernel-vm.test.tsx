/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import {
  act,
  cleanup,
  fireEvent,
  render as renderBare,
  screen,
  waitFor,
} from "@testing-library/react";
import { Map as iMap } from "immutable";
import { isInsideKeyboardBoundary } from "@cocalc/frontend/keyboard/boundary";
import { FrameContext } from "@cocalc/frontend/frame-editors/frame-tree/frame-context";
import userEvent from "@testing-library/user-event";
import { vmForRemoteKernel } from "./remote-kernel-check";
import type { KernelVmView, RunIntent } from "./browser-actions";
import RemoteKernelVm from "./remote-kernel-vm";
import {
  listKernelVms,
  listKernelVmAliases,
  listRemoteKernelTargets,
  startKernelVm,
  checkVmSsh,
} from "./remote-kernel-service";

jest.mock("./remote-kernel-service", () => ({
  ...jest.requireActual("./remote-kernel-service"),
  listKernelVms: jest.fn(),
  listKernelVmAliases: jest.fn(),
  listRemoteKernelTargets: jest.fn(),
  startKernelVm: jest.fn(),
  checkVmSsh: jest.fn(),
}));
const mockOpenHostsPage = jest.fn();
const mockExtend = jest.fn(async () => undefined);
const mockStopVm = jest.fn(async () => undefined);
jest.mock("@cocalc/frontend/hosts/navigation", () => ({
  openHostsPage: (...args) => mockOpenHostsPage(...args),
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    account_id: "me",
    browser_id: "b",
    conat_client: {
      hub: {
        compute: {
          stopVm: (...a) => mockStopVm(...a),
          extendVmAutoStop: (...a) => mockExtend(...a),
        },
      },
    },
  },
}));
jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  useFreshAuthAction: () => ({
    runFreshAuthAction: async (fn) => {
      await fn();
      return true;
    },
    freshAuthModalProps: {},
  }),
  FreshAuthModal: () => null,
}));

const vm = (state: string) =>
  ({
    id: "vm-1",
    name: "hs2",
    owner_account_id: "me",
    ssh_alias: "hs2",
    public_hostname: "vm-0123.example.com",
    instance_generation: 1,
    ready_at: "2026-01-01T00:00:00Z",
    state,
    desired_state: state === "ready" ? "running" : "stopped",
  }) as any;
const targets = [{ name: "hs2", host: "hs2" }];
// the project's SSH config: which VM (short id) the alias is
const aliases = new Map<string, string | null>([["hs2", "vm1"]]);

/** in the frame of a notebook that is shown */
const mockFrameFocus = jest.fn();
function Frame({ children, isVisible = true }: any) {
  return (
    <FrameContext.Provider
      value={
        {
          id: "frame",
          actions: { focus: mockFrameFocus },
          desc: iMap(),
          isVisible,
          isFocused: true,
        } as any
      }
    >
      {children}
    </FrameContext.Provider>
  );
}
/** Back to real timers, without leaving React's scheduler waiting for work it
 * queued on a fake one. */
async function realTimers() {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(1_000);
  });
  jest.useRealTimers();
}
const render = (ui) => renderBare(ui, { wrapper: Frame });

/** The project's side of a notebook's kernel: it issues identities, and one
 * kernel is replaced by the next. */
function projectKernel(name = "reflect-hs2") {
  let count = 1;
  const project = {
    name,
    identity: "kernel-1",
    live: true,
    halted: [] as string[],
    /** restarted, or another one chosen, e.g. in another browser */
    replace(name = "reflect-hs2") {
      Object.assign(project, {
        name,
        live: true,
        identity: `kernel-${++count}`,
      });
    },
    getLiveKernelIdentity: jest.fn(
      async (): Promise<string | null | undefined> =>
        project.live ? project.identity : null,
    ),
    endKernelIf: jest.fn(
      async ({ identity, kernel }): Promise<boolean | undefined> => {
        if (
          !project.live ||
          identity !== project.identity ||
          kernel !== project.name
        )
          return false;
        project.live = false;
        project.halted.push(identity);
        return true;
      },
    ),
  };
  return project;
}

beforeAll(() => {
  const getComputedStyle = window.getComputedStyle;
  window.getComputedStyle = (element) => getComputedStyle(element);
});
beforeEach(() => {
  jest.clearAllMocks();
  (listRemoteKernelTargets as jest.Mock).mockResolvedValue(targets);
  (listKernelVmAliases as jest.Mock).mockResolvedValue(aliases);
  (checkVmSsh as jest.Mock).mockResolvedValue("ok");
});

describe("the VM behind a remote kernel", () => {
  const find = (
    vms,
    { kernel = "reflect-hs2", hosts = targets, known = aliases } = {},
  ) => vmForRemoteKernel(kernel, hosts, vms, known);

  it("is the one its alias reaches in the project's SSH config", () => {
    expect(find([vm("ready")]).vm?.id).toBe("vm-1");
    // (controls) a local kernel, a non-VM host
    expect(find([vm("ready")], { kernel: "python3" })).toEqual({});
    expect(
      find([vm("ready")], {
        hosts: [{ name: "hs2", host: "user@example.com" }],
      }),
    ).toEqual({});
  });

  it("isn't known if the project doesn't know the kernel's host, unless it has no managed VMs", () => {
    // (one without an alias must not match the missing host)
    const unnamed = { ...vm("ready"), ssh_alias: undefined, name: undefined };
    for (const hosts of [
      [],
      [{ name: "other", host: "hs2" }],
      [{ name: "hs2", host: undefined as any }],
    ]) {
      for (const vms of [[], [vm("ready")], [unnamed]]) {
        const found = find(vms, { hosts });
        expect(found.vm).toBeUndefined();
        expect(found.problem).toContain("doesn't know the host");
        expect(find(vms, { hosts, known: new Map() })).toEqual({});
      }
    }
  });

  it("is not guessed when two owners' VMs share the name, whatever the state of their grants", () => {
    const mine = { ...vm("stopped"), project_access_state: "ready" };
    for (const project_access_state of ["ready", "pending", "degraded"]) {
      const theirs = {
        ...vm("ready"),
        id: "vm-2",
        owner_account_id: "someone-else",
        project_access_state,
      };
      for (const vms of [
        [mine, theirs],
        [theirs, mine],
      ]) {
        const found = find(vms);
        expect(found.vm).toBeUndefined();
        expect(found.problem).toContain("Two VMs named hs2");
      }
    }
  });

  it("is not the listed VM of that name if the project's SSH config says otherwise, or nothing", () => {
    for (const [known, problem] of [
      [new Map([["hs2", "vm2"]]), "another VM of the same name"],
      [new Map([["hs2", null]]), "more than one place"],
      [new Map(), "no entry for hs2"],
    ] as const) {
      const found = find([vm("ready")], { known: known as any });
      expect(found.vm).toBeUndefined();
      expect(found.problem).toContain(problem);
    }
  });

  it("is known, but not usable, while its access is degraded", () => {
    const found = find([{ ...vm("ready"), project_access_state: "degraded" }]);
    expect(found.vm?.id).toBe("vm-1");
    expect(found.problem).toContain("isn't working");
  });
});

it("offers no controls, and says why, when it can't tell which VM the kernel runs on", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([
    vm("stopped"),
    {
      ...vm("ready"),
      id: "vm-2",
      owner_account_id: "someone-else",
      project_access_state: "degraded",
    },
  ]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  expect(await screen.findByText(/Two VMs named hs2/)).toBeInTheDocument();
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
    "VM details",
  ]);
});

it("offers no controls for a VM whose access is degraded", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([
    { ...vm("stopped"), project_access_state: "degraded" },
  ]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  await screen.findByText("VM stopped");
  expect(screen.getByText(/isn't working/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Start VM" })).toBeNull();
});

it("shows a stopped VM and starts it from the notebook", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  expect(await screen.findByText("VM stopped")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Start VM" }));
  await waitFor(() => expect(startKernelVm).toHaveBeenCalled());
  await user.click(screen.getByRole("button", { name: "VM details" }));
  expect(mockOpenHostsPage).toHaveBeenCalledWith("vms");
});

it("offers Stop for a running VM and nothing for a local kernel", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  const { unmount } = render(
    <RemoteKernelVm project_id="p" kernel="reflect-hs2" />,
  );
  expect(await screen.findByText("VM running")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Stop VM" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Start VM" })).toBeNull();
  unmount();
  const calls = (listKernelVms as jest.Mock).mock.calls.length;
  const { container } = render(
    <RemoteKernelVm project_id="p" kernel="python3" />,
  );
  expect(container).toBeEmptyDOMElement();
  // a local kernel looks nothing up
  expect(listKernelVms).toHaveBeenCalledTimes(calls);
});

/** render, then request a run (as when a cell is run in the notebook) */
async function renderThenRun(props: {
  project_id: string;
  kernel: string;
  actions?: any;
}) {
  const view = render(<RemoteKernelVm {...props} />);
  await screen.findByText(/^VM (stopped|running|starting|stopping)/);
  view.rerender(<RemoteKernelVm {...props} runRequested />);
  return view;
}

function kernelActions(order: string[] = [], project = projectKernel()) {
  const set_kernel_error = jest.fn();
  return {
    halt: jest.fn(async () => {
      order.push("halt");
    }),
    show_select_kernel: jest.fn(async () => {
      order.push("select");
    }),
    set_kernel_error,
    sayNotRun: set_kernel_error,
    project,
    getLiveKernelIdentity: project.getLiveKernelIdentity,
    endKernelIf: project.endKernelIf,
  };
}

it("halts the kernel before stopping its VM", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  const order: string[] = [];
  mockStopVm.mockImplementation(async () => {
    order.push("stop");
  });
  const actions = kernelActions(order);
  render(
    <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />,
  );
  await user.click(await screen.findByRole("button", { name: "Stop VM" }));
  const confirm = await screen.findAllByRole("button", { name: "Stop VM" });
  await user.click(confirm[confirm.length - 1]);
  await waitFor(() => expect(order).toEqual(["halt", "stop"]));
});

it("offers to start the VM or choose another kernel when a cell runs while it is stopped", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  const actions = kernelActions();
  const { rerender } = render(
    <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />,
  );
  await screen.findByText("VM stopped");
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(
    <RemoteKernelVm
      project_id="p"
      kernel="reflect-hs2"
      actions={actions}
      runRequested
    />,
  );
  const dialog = await screen.findByRole("dialog", { name: "hs2 is stopped" });
  expect(dialog).toBeInTheDocument();
  await user.click(
    screen.getByRole("button", { name: "Choose another kernel" }),
  );
  await waitFor(() =>
    expect(actions.show_select_kernel).toHaveBeenCalledWith("user request"),
  );
  // the kernel that was started against the stopped VM is ended, by identity
  await waitFor(() => expect(actions.project.halted).toEqual(["kernel-1"]));
  expect(actions.halt).not.toHaveBeenCalled();
  expect(startKernelVm).not.toHaveBeenCalled();
});

it("starts the VM from that dialog", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  const actions = kernelActions();
  await renderThenRun({ project_id: "p", kernel: "reflect-hs2", actions });
  await user.click(await screen.findByRole("button", { name: "Start hs2" }));
  await waitFor(() => expect(startKernelVm).toHaveBeenCalled());
});

it("says why a start failed", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([
    {
      ...vm("stopped"),
      machine_type: "gpu-1x",
      error: "no capacity for gpu-1x in region-1 right now.",
    },
  ]);
  const actions = kernelActions();
  render(
    <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />,
  );
  await user.click(
    await screen.findByRole("button", { name: /No capacity for this machine/ }),
  );
  expect(await screen.findByText(/no capacity for gpu-1x/)).toBeInTheDocument();
});

it("says in plain words why the VM failed, with the error itself as a detail", async () => {
  const user = userEvent.setup();
  const error =
    "could not start after 5 attempts: Error: SSH readiness timed out: Error: connect ETIMEDOUT 192.0.2.1:22";
  (listKernelVms as jest.Mock).mockResolvedValue([{ ...vm("stopped"), error }]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  await user.click(
    await screen.findByRole("button", { name: /CoCalc can't reach this VM/ }),
  );
  expect(await screen.findByText(/couldn't connect to it/)).toBeInTheDocument();
  const details = screen.getByText("Technical details").closest("details")!;
  expect(details).not.toHaveAttribute("open");
  expect(details).toHaveTextContent(error);
});

it("(control) shows no failure for a VM that was simply stopped", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  await screen.findByText("VM stopped");
  expect(screen.queryByRole("button", { name: /No capacity/ })).toBeNull();
});

it("resets the kernel when the VM comes up and offers the dialog again after the next stop", async () => {
  jest.useFakeTimers();
  try {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
    const actions = kernelActions();
    const props = { project_id: "p", kernel: "reflect-hs2", actions };
    const { rerender } = await renderThenRun(props);
    await user.click(await screen.findByRole("button", { name: "Start hs2" }));
    await waitFor(() => expect(startKernelVm).toHaveBeenCalled());
    // the read right after the start can still say "stopped"
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    rerender(<RemoteKernelVm {...props} />);
    // the dialog ended the kernel that could not start; then another run
    // started one, which can't have reached the VM either
    await waitFor(() => expect(actions.project.halted).toEqual(["kernel-1"]));
    actions.project.replace();
    await act(async () => {
      jest.advanceTimersByTime(16_000);
    });
    (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
    await act(async () => {
      jest.advanceTimersByTime(16_000);
    });
    expect(await screen.findByText("VM running")).toBeInTheDocument();
    await waitFor(() =>
      expect(actions.project.halted).toEqual(["kernel-1", "kernel-2"]),
    );
    expect(actions.halt).not.toHaveBeenCalled();
    expect(actions.set_kernel_error).toHaveBeenCalledWith("");
    // stopped again (elsewhere); a run asks again
    (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
    await act(async () => {
      jest.advanceTimersByTime(16_000);
    });
    await screen.findByText("VM stopped");
    rerender(<RemoteKernelVm {...props} runRequested />);
    expect(
      await screen.findByRole("dialog", { name: "hs2 is stopped" }),
    ).toBeInTheDocument();
  } finally {
    await realTimers();
  }
});

it("(control) does not reset the kernel of a VM that was already running", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  const actions = kernelActions();
  render(
    <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />,
  );
  await screen.findByText("VM running");
  expect(actions.project.halted).toEqual([]);
  expect(actions.set_kernel_error).not.toHaveBeenCalled();
});

it("does not ask to start a VM the user just stopped from here, even if a cell was running", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  const actions = kernelActions();
  const props = { project_id: "p", kernel: "reflect-hs2", actions };
  const { rerender } = await renderThenRun(props);
  await user.click(await screen.findByRole("button", { name: "Stop VM" }));
  const confirm = await screen.findAllByRole("button", { name: "Stop VM" });
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  await user.click(confirm[confirm.length - 1]);
  await screen.findByText("VM stopped");
  expect(actions.set_kernel_error).toHaveBeenCalledWith("");
  rerender(<RemoteKernelVm {...props} runRequested />);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole("dialog", { name: "hs2 is stopped" })).toBeNull();
});

it("says to run the cell again once a starting VM is running", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([
    { ...vm("starting"), desired_state: "running" },
  ]);
  const actions = kernelActions();
  await renderThenRun({ project_id: "p", kernel: "reflect-hs2", actions });
  const dialog = await screen.findByRole("dialog", {
    name: "hs2 is starting",
  });
  expect(dialog).toHaveTextContent("run the cell again once the VM is running");
  expect(screen.queryByRole("button", { name: "Start hs2" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "OK" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "hs2 is starting" }),
    ).toBeNull(),
  );
  // the kernel that was started against the stopped VM is ended, by identity
  await waitFor(() => expect(actions.project.halted).toEqual(["kernel-1"]));
  expect(actions.halt).not.toHaveBeenCalled();
  expect(startKernelVm).not.toHaveBeenCalled();
});

it("after the user's own stop and a start, a run while starting gets the starting dialog", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  const actions = kernelActions();
  const props = { project_id: "p", kernel: "reflect-hs2", actions };
  const { rerender } = render(<RemoteKernelVm {...props} />);
  await user.click(await screen.findByRole("button", { name: "Stop VM" }));
  const confirm = await screen.findAllByRole("button", { name: "Stop VM" });
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  await user.click(confirm[confirm.length - 1]);
  const startButton = await screen.findByRole("button", { name: "Start VM" });
  // the start's refresh reads "starting"
  (listKernelVms as jest.Mock).mockResolvedValue([
    { ...vm("starting"), desired_state: "running" },
  ]);
  await user.click(startButton);
  await screen.findByText(/VM starting/);
  rerender(<RemoteKernelVm {...props} runRequested />);
  expect(
    await screen.findByRole("dialog", { name: "hs2 is starting" }),
  ).toBeInTheDocument();
});

it("a start from the stopped dialog does not then ask about the same run while starting", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  const actions = kernelActions();
  await renderThenRun({ project_id: "p", kernel: "reflect-hs2", actions });
  const startButton = await screen.findByRole("button", { name: "Start hs2" });
  (listKernelVms as jest.Mock).mockResolvedValue([
    { ...vm("starting"), desired_state: "running" },
  ]);
  await user.click(startButton);
  await screen.findByText(/VM starting/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole("dialog", { name: "hs2 is starting" })).toBeNull();
});

describe("the run gate", () => {
  /** what the notebook would know of the view */
  const viewOf = (actions: any): Required<KernelVmView> =>
    actions.setRunGate.mock.lastCall[0];
  const runOn = (signal = new AbortController().signal): RunIntent => ({
    kernel: "reflect-hs2",
    signal,
  });

  function gated(initial: any) {
    (listKernelVms as jest.Mock).mockResolvedValue([initial]);
    const actions = { ...kernelActions(), setRunGate: jest.fn(() => () => {}) };
    const view = render(
      <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />,
    );
    return {
      actions,
      view,
      run: (signal?: AbortSignal) => viewOf(actions).gate(runOn(signal)),
      explains: () => viewOf(actions).errorExplained(),
    };
  }

  it("lets runs through at once while the VM runs", async () => {
    const { actions, run } = gated(vm("ready"));
    await screen.findByText("VM running");
    await expect(run()).resolves.toBe(true);
    expect(viewOf(actions).kernel).toBe("reflect-hs2");
    expect(viewOf(actions).vm()).toEqual({ id: "vm-1", ready: true });
  });

  it("says that a VM is ready only while all of that is so", async () => {
    jest.useFakeTimers();
    try {
      const { actions } = gated(vm("ready"));
      const shown = () => viewOf(actions).vm();
      const ready = { id: "vm-1", ready: true };
      const notReady = { id: "vm-1", ready: false };
      await pass(100);
      await pass(100);
      expect(shown()).toEqual(ready);
      // from the moment that a lookup says so, not when React shows it
      for (const now of [
        vm("stopped"),
        { ...vm("ready"), desired_state: "stopped" },
        { ...vm("ready"), project_access_state: "degraded" },
      ]) {
        (listKernelVms as jest.Mock).mockResolvedValue([now]);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(16_000);
          expect(shown()).toEqual(notReady);
        });
        // it has to answer SSH again
        (checkVmSsh as jest.Mock).mockResolvedValue("unreachable");
        (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
        await pass(16_000);
        await pass(100);
        expect(shown()).toEqual(notReady);
        (checkVmSsh as jest.Mock).mockResolvedValue("ok");
        await pass(6_000);
        await pass(100);
        expect(shown()).toEqual(ready);
      }
      // a lookup counts from when it was asked for
      const answers: (() => void)[] = [];
      (listKernelVms as jest.Mock).mockImplementation(
        () =>
          new Promise((resolve) => answers.push(() => resolve([vm("ready")]))),
      );
      await pass(40_000);
      expect(shown()).toEqual(notReady);
      await act(async () => {
        answers[0]();
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(shown()).toEqual(notReady);
      // and so does the kernel's registration, which is not read each time
      const read = (listRemoteKernelTargets as jest.Mock).mock.calls.length;
      await act(async () => {
        answers.at(-1)!();
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(shown()).toEqual(notReady);
      expect(listRemoteKernelTargets).toHaveBeenCalledTimes(read);
      const { look } = viewOf(actions);
      await act(async () => {
        void look();
        await jest.advanceTimersByTimeAsync(10);
        answers.at(-1)!();
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(listRemoteKernelTargets).toHaveBeenCalledTimes(read + 1);
      expect(shown()).toEqual(ready);
    } finally {
      await realTimers();
    }
  });

  it("tells a kernel that isn't on a managed VM from one that can't be told", async () => {
    for (const [set, expected] of [
      [
        () =>
          (listRemoteKernelTargets as jest.Mock).mockResolvedValue([
            { name: "hs2", host: "lab" },
          ]),
        null,
      ],
      // (another VM of that name)
      [
        () =>
          (listKernelVmAliases as jest.Mock).mockResolvedValue(
            new Map([["hs2", "other"]]),
          ),
        undefined,
      ],
    ] as const) {
      const { actions } = gated(vm("ready"));
      set();
      const { vm: shown, look } = viewOf(actions);
      expect(shown()).toBeUndefined(); // (not looked yet)
      await act(async () => void (await look()));
      expect(shown()).toBe(expected);
      cleanup();
      (listRemoteKernelTargets as jest.Mock).mockResolvedValue(targets);
      (listKernelVmAliases as jest.Mock).mockResolvedValue(aliases);
    }
  });

  it("leaves nothing on the signal of a run that it let through", async () => {
    const { actions } = gated(vm("stopped"));
    await screen.findByText("VM stopped");
    const { signal } = new AbortController();
    const added = jest.spyOn(signal, "addEventListener");
    const removed = jest.spyOn(signal, "removeEventListener");
    let passed: Promise<boolean>;
    act(() => {
      passed = viewOf(actions).gate({ kernel: "reflect-hs2", signal });
    });
    await screen.findByText(/a run is waiting/);
    cleanup();
    await expect(passed!).resolves.toBe(false);
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed.mock.calls).toEqual(added.mock.calls);
  });

  it("holds a run on a stopped VM, starts it from the dialog, and runs once it is up", async () => {
    jest.useFakeTimers();
    try {
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      const { actions, run } = gated(vm("stopped"));
      await screen.findByText("VM stopped");
      let result: boolean | undefined;
      void run().then((r) => (result = r));
      const start = await screen.findByRole("button", {
        name: "Start hs2 and run",
      });
      (listKernelVms as jest.Mock).mockResolvedValue([
        { ...vm("starting"), desired_state: "running" },
      ]);
      await user.click(start);
      await waitFor(() => expect(startKernelVm).toHaveBeenCalled());
      expect(await screen.findByText(/a run is waiting/)).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: /hs2 is/ })).toBeNull();
      expect(result).toBeUndefined();
      expect(actions.halt).not.toHaveBeenCalled();
      (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      await waitFor(() => expect(result).toBe(true));
      // the dead kernel was ended before the run went ahead; not by a halt,
      // which drops the runs queued behind it
      expect(actions.project.halted).toEqual(["kernel-1"]);
      expect(actions.halt).not.toHaveBeenCalled();
      expect(actions.set_kernel_error).toHaveBeenCalledWith("");
    } finally {
      await realTimers();
    }
  });

  it("drops the run when the user chooses another kernel", async () => {
    const user = userEvent.setup();
    const { actions, run } = gated(vm("stopped"));
    await screen.findByText("VM stopped");
    const result = run();
    await user.click(
      await screen.findByRole("button", { name: "Choose another kernel" }),
    );
    await expect(result).resolves.toBe(false);
    expect(actions.show_select_kernel).toHaveBeenCalledWith("user request");
    expect(startKernelVm).not.toHaveBeenCalled();
  });

  it("waits without asking while the VM is already starting; Cancel run drops it", async () => {
    const user = userEvent.setup();
    const { run } = gated({ ...vm("starting"), desired_state: "running" });
    await screen.findByText(/VM starting/);
    const result = run();
    expect(await screen.findByText(/a run is waiting/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancel run" }));
    await expect(result).resolves.toBe(false);
  });

  it("shows why a start failed to the held run", async () => {
    jest.useFakeTimers();
    try {
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      const { run } = gated(vm("stopped"));
      await screen.findByText("VM stopped");
      let result: boolean | undefined;
      void run().then((r) => (result = r));
      const start = await screen.findByRole("button", {
        name: "Start hs2 and run",
      });
      (listKernelVms as jest.Mock).mockResolvedValue([
        { ...vm("starting"), desired_state: "running" },
      ]);
      await user.click(start);
      await screen.findByText(/VM starting/);
      (listKernelVms as jest.Mock).mockResolvedValue([
        { ...vm("stopped"), error: "no capacity for gpu-1x right now" },
      ]);
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      const dialog = await screen.findByRole("dialog", {
        name: "hs2 is stopped",
      });
      expect(dialog).toHaveTextContent("Its last start failed");
      expect(dialog).toHaveTextContent("no capacity for gpu-1x right now");
      expect(result).toBeUndefined(); // still held
    } finally {
      await realTimers();
    }
  });

  it("doesn't call a stop because of the Spot price a failed start", async () => {
    const error =
      "Nebius stopped this Spot VM because its spot price rose above this VM's cap.";
    const { run } = gated({ ...vm("stopped"), error });
    await screen.findByRole("button", { name: /its Spot price/ });
    void run();
    const dialog = await screen.findByRole("dialog", {
      name: "hs2 is stopped",
    });
    expect(dialog).toHaveTextContent("Stopped because of its Spot price.");
    expect(dialog).toHaveTextContent(error);
    expect(dialog).not.toHaveTextContent("last start failed");
  });

  it("drops held runs when the kernel changes", async () => {
    const { view, run } = gated(vm("stopped"));
    await screen.findByText("VM stopped");
    const result = run();
    view.rerender(<RemoteKernelVm project_id="p" kernel="python3" />);
    await expect(result).resolves.toBe(false);
  });

  it("holds runs after the VM comes up until it answers SSH from the project", async () => {
    jest.useFakeTimers();
    try {
      const { actions, run } = gated({
        ...vm("starting"),
        desired_state: "running",
      });
      await screen.findByText(/VM starting/);
      let first: boolean | undefined;
      void run().then((r) => (first = r));
      // the project's SSH entry still points nowhere for a while
      (checkVmSsh as jest.Mock).mockResolvedValue("unreachable");
      (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      expect(
        await screen.findByText(/VM running · connecting/),
      ).toBeInTheDocument();
      // a run made now waits too
      let second: boolean | undefined;
      void run().then((r) => (second = r));
      await act(async () => {
        jest.advanceTimersByTime(11_000);
      });
      expect(first).toBeUndefined();
      expect(second).toBeUndefined();
      expect(checkVmSsh).toHaveBeenCalledWith("p", "hs2");
      (checkVmSsh as jest.Mock).mockResolvedValue("ok");
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      await waitFor(() => expect(first).toBe(true));
      expect(second).toBe(true);
      expect(actions.project.halted).toEqual(["kernel-1"]);
      expect(screen.queryByText(/connecting/)).toBeNull();
    } finally {
      await realTimers();
    }
  });

  it("ends the kernel cleanly when the VM stops by itself", async () => {
    jest.useFakeTimers();
    try {
      const { actions } = gated(vm("ready"));
      await screen.findByText("VM running");
      (listKernelVms as jest.Mock).mockResolvedValue([
        { ...vm("stopping"), desired_state: "stopped" },
      ]);
      await act(async () => {
        jest.advanceTimersByTime(16_000);
      });
      await screen.findByText(/VM stopping/);
      await waitFor(() => expect(actions.project.halted).toEqual(["kernel-1"]));
      await waitFor(() =>
        expect(actions.set_kernel_error).toHaveBeenCalledWith(""),
      );
    } finally {
      await realTimers();
    }
  });

  it("reopens the dialog when the start fails before it was ever seen starting", async () => {
    const user = userEvent.setup();
    const { run } = gated({ ...vm("stopped"), stop_generation: 4 });
    await screen.findByText("VM stopped");
    let result: boolean | undefined;
    void run().then((r) => (result = r));
    const start = await screen.findByRole("button", {
      name: "Start hs2 and run",
    });
    // (the read right after the click may still be the old record)
    (listKernelVms as jest.Mock).mockResolvedValue([
      {
        ...vm("stopped"),
        stop_generation: 5,
        error: "no capacity for gpu-1x in region-1 right now.",
      },
    ]);
    await user.click(start);
    await waitFor(() => expect(startKernelVm).toHaveBeenCalled());
    const dialog = await screen.findByRole("dialog", {
      name: "hs2 is stopped",
    });
    expect(dialog).toHaveTextContent("Its last start failed");
    expect(result).toBeUndefined(); // still held, the user decides
  });

  it("(control) does not reopen it for the old error before the start is processed", async () => {
    const user = userEvent.setup();
    const old = {
      ...vm("stopped"),
      stop_generation: 4,
      error: "no capacity for gpu-1x in region-1 right now.",
    };
    const { run } = gated(old);
    await screen.findByText("VM stopped");
    void run();
    const start = await screen.findByRole("button", {
      name: "Start hs2 and run",
    });
    await user.click(start); // the refresh still returns generation 4
    await waitFor(() => expect(startKernelVm).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("dialog", { name: "hs2 is stopped" })).toBeNull();
  });

  it("does not wait out a changed SSH host key: it says so and drops the run", async () => {
    jest.useFakeTimers();
    try {
      const { actions, run } = gated({
        ...vm("starting"),
        desired_state: "running",
      });
      await screen.findByText(/VM starting/);
      let result: boolean | undefined;
      void run().then((r) => (result = r));
      (checkVmSsh as jest.Mock).mockResolvedValue("host-key-changed");
      (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      await waitFor(() => expect(result).toBe(false));
      expect(actions.set_kernel_error).toHaveBeenCalledWith(
        expect.stringContaining("SSH host key of hs2 changed"),
      );
      // one check, not four minutes of them
      expect(checkVmSsh).toHaveBeenCalledTimes(1);
    } finally {
      await realTimers();
    }
  });

  it("drops a held run and closes the dialog when the kernel is halted or interrupted", async () => {
    const { run } = gated(vm("stopped"));
    await screen.findByText("VM stopped");
    const held = new AbortController();
    const result = run(held.signal);
    await screen.findByRole("dialog", { name: "hs2 is stopped" });
    act(() => held.abort());
    await expect(result).resolves.toBe(false);
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "hs2 is stopped" }),
      ).toBeNull(),
    );
    expect(screen.queryByText(/waiting/)).toBeNull();
  });

  it("drops a held run, saying why, when the VM is deleted or access to it is removed", async () => {
    jest.useFakeTimers();
    try {
      const { actions, run } = gated(vm("stopped"));
      await screen.findByText("VM stopped");
      const result = run();
      await screen.findByRole("dialog", { name: "hs2 is stopped" });
      (listKernelVms as jest.Mock).mockResolvedValue([]);
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      await expect(result).resolves.toBe(false);
      expect(actions.set_kernel_error).toHaveBeenCalledWith(
        expect.stringContaining("no longer available to this project"),
      );
      expect(screen.queryByText("VM stopped")).toBeNull();
      // the kernel would still be on that VM, as far as the project's SSH
      // config says: a later run is not held, and doesn't run either
      await expect(run()).resolves.toBe(false);
      expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
        expect.stringContaining("code did not run"),
      );
    } finally {
      await realTimers();
    }
  });

  // Browser B saw the VM starting, then slept while browser A brought the
  // kernel up again.
  for (const replacement of ["reflect-hs2", "python3"]) {
    it(`a delayed browser does not end the ${replacement} kernel that another browser runs since`, async () => {
      jest.useFakeTimers();
      try {
        const { actions, run } = gated({
          ...vm("starting"),
          desired_state: "running",
        });
        await screen.findByText(/VM starting/);
        await act(async () => {
          jest.advanceTimersByTime(6_000); // sees kernel-1, which is dead
        });
        const result = run();
        actions.project.replace(replacement);
        (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
        await act(async () => {
          jest.advanceTimersByTime(6_000);
        });
        await expect(result).resolves.toBe(true);
        expect(actions.project.endKernelIf).toHaveBeenCalledWith({
          identity: "kernel-1",
          kernel: "reflect-hs2",
        });
        expect(actions.project.halted).toEqual([]);
        expect(actions.project.live).toBe(true);
        expect(actions.halt).not.toHaveBeenCalled();
      } finally {
        await realTimers();
      }
    });
  }

  it("does not take a kernel started while its VM list was on its way for the old one", async () => {
    jest.useFakeTimers();
    try {
      const { actions } = gated({
        ...vm("starting"),
        desired_state: "running",
      });
      await screen.findByText(/VM starting/);
      // the VM is up by the time the look at the kernel is answered
      (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
      actions.project.halted.length = 0;
      actions.project.live = true;
      actions.project.endKernelIf.mockClear();
      const seen = actions.project.getLiveKernelIdentity;
      seen.mockImplementationOnce(async () => {
        actions.project.replace();
        return actions.project.identity;
      });
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      await screen.findByText("VM running");
      for (const [{ identity }] of actions.project.endKernelIf.mock.calls) {
        expect(identity).not.toBe("kernel-2");
      }
      expect(actions.project.live).toBe(true);
    } finally {
      await realTimers();
    }
  });

  const upAndStarting = { ...vm("starting"), desired_state: "running" };
  const pass = async (ms: number) =>
    await act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  const settled = async (result: Promise<boolean>) => {
    let run: boolean | undefined;
    void result.then((r) => (run = r));
    await pass(300);
    return run;
  };

  describe("in a project that can't end just the kernel that lost its VM", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(realTimers);

    async function comesUp(held: boolean) {
      const all = gated(upAndStarting);
      all.actions.project.endKernelIf.mockResolvedValue(undefined);
      await screen.findByText(/VM starting/);
      await pass(6_000); // sees kernel-1, which is dead
      const result = held ? all.run() : undefined;
      (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
      await pass(6_000);
      await screen.findByText(/restart the kernel/);
      return { ...all, result };
    }

    it("refuses to run code, saying why, every time until that kernel is gone", async () => {
      const { actions, run, result } = await comesUp(true);
      await expect(result).resolves.toBe(false);
      for (let i = 0; i < 3; i++) {
        actions.set_kernel_error.mockClear();
        expect(await settled(run())).toBe(false);
        expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
          expect.stringContaining("Restart the kernel"),
        );
        // restarting the project may not change anything about it
        expect(actions.set_kernel_error).not.toHaveBeenCalledWith(
          expect.stringMatching(/restart\w* the project/i),
        );
        await pass(20_000);
      }
      // it is not told to halt whatever runs
      expect(actions.halt).not.toHaveBeenCalled();
      // and nothing was tried on the VM with it
      expect(checkVmSsh).not.toHaveBeenCalled();
    });

    it("also if no run was waiting when the VM came up", async () => {
      const { actions, run } = await comesUp(false);
      expect(actions.set_kernel_error).not.toHaveBeenCalledWith(
        expect.stringContaining("Restart the kernel"),
      );
      expect(await settled(run())).toBe(false);
      expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
        expect.stringContaining("Restart the kernel"),
      );
    });

    it("also in a view of the notebook that is opened after that", async () => {
      const { actions, view } = await comesUp(false);
      view.unmount();
      render(
        <RemoteKernelVm
          project_id="p"
          kernel="reflect-hs2"
          actions={actions}
        />,
      );
      await screen.findByText(/restart the kernel/);
      expect(await settled(viewOf(actions).gate(runOn()))).toBe(false);
    });

    it("asks about the kernel for the VM as it was when the code was run", async () => {
      for (const closed of [false, true]) {
        const { actions, view } = await comesUp(false);
        let answer!: (identity: string | null) => void;
        actions.project.getLiveKernelIdentity.mockReturnValue(
          new Promise((resolve) => (answer = resolve)),
        );
        const note = runOn();
        const result = viewOf(actions).gate(note);
        await pass(100);
        // meanwhile the name becomes that of another VM, which is ready
        (listKernelVms as jest.Mock).mockResolvedValue([
          { ...vm("ready"), id: "vm-2" },
        ]);
        (listKernelVmAliases as jest.Mock).mockResolvedValue(
          new Map([["hs2", "vm2"]]),
        );
        if (closed) view.unmount();
        else await pass(16_000);
        answer(null);
        expect(await settled(result)).toBe(false);
        // (for the view that takes the run over)
        expect(note.vmId).toBe("vm-1");
        if (!closed) {
          expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
            expect.stringContaining("another VM of the same name"),
          );
          view.unmount();
          (listKernelVmAliases as jest.Mock).mockResolvedValue(
            new Map([["hs2", "vm1"]]),
          );
        }
      }
    });

    it("runs code once the kernel was restarted and the VM answers SSH", async () => {
      const { actions, run } = await comesUp(false);
      (checkVmSsh as jest.Mock).mockResolvedValue("unreachable");
      actions.project.replace();
      // held at once, not refused: nothing had to notice the restart before
      const result = run();
      expect(await settled(result)).toBeUndefined();
      await pass(6_000);
      await screen.findByText(/connecting/);
      expect(await settled(result)).toBeUndefined();
      (checkVmSsh as jest.Mock).mockResolvedValue("ok");
      await pass(6_000);
      expect(await settled(result)).toBe(true);
      expect(actions.project.live).toBe(true);
      // and by itself, without a run
      expect(screen.queryByText(/restart the kernel/)).toBeNull();
    });

    it("recovers by itself when the kernel is gone, and takes no answer for no", async () => {
      const { actions, run } = await comesUp(false);
      actions.project.getLiveKernelIdentity.mockResolvedValue(undefined);
      await pass(6_000);
      expect(checkVmSsh).not.toHaveBeenCalled();
      actions.project.getLiveKernelIdentity.mockResolvedValue(null);
      await pass(6_000);
      await screen.findByText("VM running");
      expect(await settled(run())).toBe(true);
    });
  });

  describe("a run held for one VM", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(realTimers);

    // another VM of the same name, which the SSH config now means
    const other = { ...vm("ready"), id: "vm-2" };
    const replace = () => {
      (listKernelVms as jest.Mock).mockResolvedValue([other]);
      (listKernelVmAliases as jest.Mock).mockResolvedValue(
        new Map([["hs2", "vm2"]]),
      );
    };

    it("does not run on another one that takes its place between two looks", async () => {
      const { actions, run } = gated(upAndStarting);
      await screen.findByText(/VM starting/);
      const result = run();
      await screen.findByText(/a run is waiting/);
      replace();
      await pass(6_000);
      expect(await settled(result)).toBe(false);
      expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
        expect.stringContaining("another VM of the same name"),
      );
      // that one is as good as any for code run from now on
      await pass(6_000);
      expect(await settled(run())).toBe(true);
    });

    it("does not run on another one that answers a check made for it", async () => {
      let answer!: (ssh: string) => void;
      (checkVmSsh as jest.Mock).mockReturnValueOnce(
        new Promise((resolve) => (answer = resolve)),
      );
      const { actions, run } = gated(vm("ready"));
      await screen.findByText(/VM running/);
      const result = run();
      await screen.findByText(/a run is waiting/);
      replace(); // both are running; no look has shown the other one yet
      await act(async () => answer("ok"));
      expect(await settled(result)).toBe(false);
      expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
        expect.stringContaining("another VM of the same name"),
      );
    });

    it("does not run if the kernel was moved to another host while it waited", async () => {
      const { run } = gated(upAndStarting);
      await screen.findByText(/VM starting/);
      const result = run();
      await screen.findByText(/a run is waiting/);
      (listRemoteKernelTargets as jest.Mock).mockResolvedValue([
        { name: "hs2", host: "user@example.com" },
      ]);
      (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
      await pass(6_000);
      expect(await settled(result)).toBe(false);
    });

    it("does not run if the VM was stopped by the time it goes ahead", async () => {
      let answer!: (ssh: string) => void;
      (checkVmSsh as jest.Mock).mockReturnValueOnce(
        new Promise((resolve) => (answer = resolve)),
      );
      const { run } = gated(vm("ready"));
      await screen.findByText(/VM running/);
      const result = run();
      await screen.findByText(/a run is waiting/);
      (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
      await act(async () => answer("ok"));
      expect(await settled(result)).toBeUndefined();
      await screen.findByRole("dialog", { name: "hs2 is stopped" });
    });

    it("does not run once the project's access to it is degraded, though it answers SSH", async () => {
      const { actions, run } = gated(upAndStarting);
      await screen.findByText(/VM starting/);
      const result = run();
      await screen.findByText(/a run is waiting/);
      (listKernelVms as jest.Mock).mockResolvedValue([
        { ...vm("ready"), project_access_state: "degraded" },
      ]);
      await pass(6_000);
      expect(await settled(result)).toBe(false);
      // nor does a later one
      for (const _ of [1, 2]) {
        expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
          expect.stringMatching(/isn't working.*did not run/),
        );
        actions.set_kernel_error.mockClear();
        expect(await settled(run())).toBe(false);
      }
      // until it works again, which also ends the message
      (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
      await pass(16_000);
      expect(actions.set_kernel_error).toHaveBeenLastCalledWith("");
      expect(await settled(run())).toBe(true);
    });
  });

  it("does not run code on a VM known not to be the listed one, unlike on a host that is no VM", async () => {
    (listKernelVmAliases as jest.Mock).mockResolvedValue(
      new Map([["hs2", "vm2"]]),
    );
    const { actions, run } = gated(vm("ready"));
    await screen.findByText(/another VM of the same name/);
    await expect(run()).resolves.toBe(false);
    expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
      expect.stringContaining("another VM of the same name"),
    );
  });

  it("keeps held runs, and asks, when the VM stops again before it answers SSH", async () => {
    jest.useFakeTimers();
    try {
      (checkVmSsh as jest.Mock).mockResolvedValue("unreachable");
      const { actions, run } = gated({
        ...vm("starting"),
        desired_state: "running",
      });
      await screen.findByText(/VM starting/);
      let result: boolean | undefined;
      void run().then((r) => (result = r));
      (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      await screen.findByText(/connecting/);
      (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      await screen.findByRole("button", { name: "Start hs2 and run" });
      expect(result).toBeUndefined();
      // (a plain halt would drop the queued runs)
      expect(actions.halt).not.toHaveBeenCalled();
    } finally {
      await realTimers();
    }
  });

  /** a held run on a VM that came up, and doesn't answer SSH */
  async function unreachable() {
    (checkVmSsh as jest.Mock).mockResolvedValue("unreachable");
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    const all = gated({ ...vm("starting"), desired_state: "running" });
    await screen.findByText(/VM starting/);
    const result: { run?: boolean } = {};
    void all.run().then((run) => (result.run = run));
    (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
    await act(async () => {
      jest.advanceTimersByTime(6_000);
    });
    await screen.findByText(/connecting/);
    // the clock jumps past the wait; the next check then finds it over
    const wait = async (minutes: number) => {
      jest.setSystemTime(Date.now() + minutes * 60_000);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(6_000);
      });
    };
    await wait(3);
    expect(screen.queryByRole("dialog")).toBeNull();
    await wait(2);
    await screen.findByRole("dialog", { name: "hs2 can't be reached yet" });
    expect(result.run).toBeUndefined();
    return { ...all, user, result, wait };
  }

  it("asks about a held run when the VM doesn't answer SSH in time, and runs it only once it does", async () => {
    jest.useFakeTimers();
    try {
      const { user, result, wait } = await unreachable();
      await user.click(screen.getByRole("button", { name: "Keep waiting" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await wait(3);
      expect(screen.queryByRole("dialog")).toBeNull();
      await wait(2); // and asks again
      await screen.findByRole("dialog", { name: "hs2 can't be reached yet" });
      expect(result.run).toBeUndefined();
      // it answers after all: no need to decide
      (checkVmSsh as jest.Mock).mockResolvedValue("ok");
      await wait(0);
      await waitFor(() => expect(result.run).toBe(true));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    } finally {
      await realTimers();
    }
  });

  it("doesn't run it if the user says so", async () => {
    jest.useFakeTimers();
    try {
      const { user, result, actions } = await unreachable();
      await user.click(screen.getByRole("button", { name: "Don't run" }));
      await waitFor(() => expect(result.run).toBe(false));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(actions.halt).not.toHaveBeenCalled();
    } finally {
      await realTimers();
    }
  });

  it("always asks about a held run on a VM that is neither up nor starting, however it got there", async () => {
    jest.useFakeTimers();
    try {
      const starting = { ...vm("starting"), desired_state: "running" };
      const { run } = gated(starting);
      await screen.findByText(/VM starting/);
      let result: boolean | undefined;
      void run().then((r) => (result = r));
      await screen.findByText(/a run is waiting/);
      for (const [row, name] of [
        // stopped from elsewhere while it was starting, without an error
        [vm("stopping"), "hs2 is stopping"],
        [vm("stopped"), "hs2 is stopped"],
        [starting, undefined],
        [vm("failed"), "hs2 is not running"],
        [starting, undefined],
        [vm("stopped"), "hs2 is stopped"],
      ] as const) {
        (listKernelVms as jest.Mock).mockResolvedValue([row]);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(6_000);
        });
        if (name) await screen.findByRole("dialog", { name });
        else
          await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(result).toBeUndefined();
      }
    } finally {
      await realTimers();
    }
  });

  it("never shows an older answer about the VM after a newer one", async () => {
    jest.useFakeTimers();
    try {
      gated({ ...vm("starting"), desired_state: "running" });
      await screen.findByText(/VM starting/);
      let answerOld!: (rows: any[]) => void;
      (listKernelVms as jest.Mock)
        .mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)))
        .mockResolvedValue([
          { ...vm("starting"), desired_state: "running", name: "newer" },
        ]);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(11_000);
      });
      await screen.findByRole("group", { name: "VM newer: starting" });
      // (no further look that would put it right)
      (listKernelVms as jest.Mock).mockReturnValue(new Promise(() => {}));
      await act(async () => {
        answerOld([vm("stopped")]);
        await jest.advanceTimersByTimeAsync(100);
      });
      expect(
        screen.getByRole("group", { name: "VM newer: starting" }),
      ).toBeInTheDocument();
    } finally {
      await realTimers();
    }
  });

  it("waits with its question until the notebook is shown", async () => {
    const { run, view } = gated(vm("stopped"));
    await screen.findByText("VM stopped");
    view.unmount();
    const actions = { ...kernelActions(), setRunGate: jest.fn(() => () => {}) };
    const ui = (isVisible: boolean) => (
      <Frame isVisible={isVisible}>
        <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />
      </Frame>
    );
    const hidden = renderBare(ui(false));
    await screen.findByText("VM stopped");
    void viewOf(actions).gate(runOn());
    await screen.findByText(/a run is waiting/);
    expect(screen.queryByRole("dialog")).toBeNull();
    hidden.rerender(ui(true));
    await screen.findByRole("dialog", { name: "hs2 is stopped" });
    expect(run).toBeDefined();
  });

  it("neither delays runs nor hides errors of a remote kernel that is not on a VM", async () => {
    (listRemoteKernelTargets as jest.Mock).mockResolvedValue([
      { name: "hs2", host: "user@example.com" },
    ]);
    const { run, explains } = gated(vm("stopped"));
    await waitFor(() => expect(listKernelVms).toHaveBeenCalled());
    await expect(run()).resolves.toBe(true);
    await expect(explains()).resolves.toBe(false);
  });

  it("runs on a host that is no managed VM when the VMs can't be listed, but not if that can't be told", async () => {
    for (const [host, known, passes] of [
      ["lab", aliases, true],
      ["hs2", new Map(), true],
      ["hs2", aliases, false],
    ] as const) {
      (listRemoteKernelTargets as jest.Mock).mockResolvedValue([
        { name: "hs2", host },
      ]);
      (listKernelVmAliases as jest.Mock).mockResolvedValue(known);
      const { actions, run } = gated(vm("ready"));
      (listKernelVms as jest.Mock).mockRejectedValue(Error("offline"));
      cleanup();
      render(
        <RemoteKernelVm
          project_id="p"
          kernel="reflect-hs2"
          actions={actions}
        />,
      );
      await expect(run()).resolves.toBe(passes);
      if (passes) expect(actions.set_kernel_error).not.toHaveBeenCalled();
      else {
        expect(actions.set_kernel_error).toHaveBeenLastCalledWith(
          expect.stringContaining("could not be looked up"),
        );
      }
      cleanup();
    }
  });

  it("goes by an answer that it isn't on a VM only for a while", async () => {
    jest.useFakeTimers();
    try {
      (listRemoteKernelTargets as jest.Mock).mockResolvedValue([
        { name: "hs2", host: "lab" },
      ]);
      const { actions, run } = gated(vm("stopped"));
      const read = () =>
        (listRemoteKernelTargets as jest.Mock).mock.calls.length;
      await pass(1_000);
      expect(viewOf(actions).vm()).toBeNull();
      const before = read();
      expect(await settled(run())).toBe(true);
      expect(read()).toBe(before);
      // set up on a VM since, e.g. in another browser
      (listRemoteKernelTargets as jest.Mock).mockResolvedValue(targets);
      await pass(25_000);
      expect(viewOf(actions).vm()).toBeUndefined();
      const run2 = runOn();
      expect(await settled(viewOf(actions).gate(run2))).toBeUndefined();
      expect(run2.vmId).toBe("vm-1");
      expect(read()).toBe(before + 1);
      await screen.findByRole("dialog", { name: "hs2 is stopped" });
    } finally {
      await realTimers();
    }
  });

  it("never takes a VM for ready if its start can't be told from another", async () => {
    jest.useFakeTimers();
    try {
      for (const ready_at of [undefined, null, "?", "2026-01-01T00:00:00Z"]) {
        const { actions } = gated({ ...vm("ready"), ready_at });
        await pass(1_000);
        await pass(6_000);
        expect(checkVmSsh).toHaveBeenCalled();
        expect(viewOf(actions).vm()).toEqual({
          id: "vm-1",
          ready: ready_at === "2026-01-01T00:00:00Z",
        });
        cleanup();
      }
    } finally {
      await realTimers();
    }
  });

  it("does not take another kernel's running VM for this one coming up", async () => {
    const { actions, view } = gated(vm("stopped"));
    await screen.findByText("VM stopped");
    (listRemoteKernelTargets as jest.Mock).mockResolvedValue([
      { name: "other", host: "other" },
    ]);
    (listKernelVmAliases as jest.Mock).mockResolvedValue(
      new Map([["other", "vm2"]]),
    );
    (listKernelVms as jest.Mock).mockResolvedValue([
      { ...vm("ready"), id: "vm-2", name: "other", ssh_alias: "other" },
    ]);
    view.rerender(
      <RemoteKernelVm
        project_id="p"
        kernel="reflect-other"
        actions={actions}
      />,
    );
    await screen.findByText("VM running");
    await waitFor(() => expect(checkVmSsh).toHaveBeenCalled());
    expect(actions.project.endKernelIf).not.toHaveBeenCalled();
    expect(actions.halt).not.toHaveBeenCalled();
  });

  it("explains a failed run when the VM turns out to have stopped", async () => {
    const { explains } = gated(vm("ready"));
    await screen.findByText(/VM running/);
    // (control) still running: a real error, shown as usual
    await expect(explains()).resolves.toBe(false);
    // stopped meanwhile, before the regular refresh noticed
    (listKernelVms as jest.Mock).mockResolvedValue([
      { ...vm("stopping"), desired_state: "stopped" },
    ]);
    await expect(explains()).resolves.toBe(true);
  });
});

it("shows when a running VM stops by itself and keeps it running an hour longer", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([
    {
      ...vm("ready"),
      stop_generation: 7,
      stop_at: new Date(Date.now() + 8 * 60_000).toISOString(),
    },
  ]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  await screen.findByText("VM running");
  expect(screen.getByRole("group", { name: /VM hs2/ })).toHaveTextContent(
    "VM running · stops in 8 min",
  );
  // (the name starts with the visible label)
  await user.click(
    screen.getByRole("button", {
      name: /^\+1 h: hs2's auto-stop. Each click .* one hour later/,
    }),
  );
  // from the deadline it has when the server gets to it, for the start that
  // is shown here; never a start
  await waitFor(() =>
    expect(mockExtend).toHaveBeenCalledWith(
      expect.objectContaining({
        id_or_name: "vm-1",
        extend_minutes: 60,
        stop_generation: 7,
      }),
    ),
  );
  expect(startKernelVm).not.toHaveBeenCalled();
});

it("says so when the VM stopped before it could be extended", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([
    {
      ...vm("ready"),
      stop_at: new Date(Date.now() + 8 * 60_000).toISOString(),
    },
  ]);
  mockExtend.mockRejectedValueOnce(Error("hs2 is no longer running"));
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  await user.click(await screen.findByRole("button", { name: /^\+1 h/ }));
  await user.click(
    await screen.findByRole("button", { name: /Could not extend/ }),
  );
  expect(await screen.findByText(/no longer running/)).toBeInTheDocument();
});

it("(control) shows no auto-stop for a stopped VM", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([
    {
      ...vm("stopped"),
      stop_at: new Date(Date.now() + 8 * 60_000).toISOString(),
    },
  ]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  await screen.findByText("VM stopped");
  expect(screen.queryByText(/stops in/)).toBeNull();
  expect(screen.queryByRole("button", { name: /^\+1 h/ })).toBeNull();
});

it("does not pop up the stopped-VM dialog for a run state saved before the notebook opened", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  const actions = kernelActions();
  // e.g. the kernel still marked busy by a cell the VM's stop cut off
  render(
    <RemoteKernelVm
      project_id="p"
      kernel="reflect-hs2"
      actions={actions}
      runRequested
    />,
  );
  await screen.findByText("VM stopped");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole("dialog", { name: "hs2 is stopped" })).toBeNull();
});

it("offers a collaborator who doesn't own the VM no controls that would be refused", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([
    { ...vm("stopped"), owner_account_id: "someone-else" },
  ]);
  await renderThenRun({
    project_id: "p",
    kernel: "reflect-hs2",
    actions: kernelActions(),
  });
  const dialog = await screen.findByRole("dialog", { name: "hs2 is stopped" });
  expect(dialog).toHaveTextContent("It belongs to another collaborator");
  expect(screen.queryByRole("button", { name: /^Start/ })).toBeNull();
  expect(screen.getByRole("button", { name: "OK" })).toBeInTheDocument();
});

it("says so when the VM could not be stopped", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  mockStopVm.mockRejectedValueOnce(Error("the hub is busy"));
  render(
    <RemoteKernelVm
      project_id="p"
      kernel="reflect-hs2"
      actions={kernelActions()}
    />,
  );
  await user.click(await screen.findByRole("button", { name: "Stop VM" }));
  const confirm = await screen.findAllByRole("button", { name: "Stop VM" });
  await user.click(confirm[confirm.length - 1]);
  await user.click(
    await screen.findByRole("button", { name: /Could not stop/ }),
  );
  expect(await screen.findByText(/the hub is busy/)).toBeInTheDocument();
});

it("does not pop up a dialog when the VM stops while a cell runs, only for a run started after that", async () => {
  jest.useFakeTimers();
  try {
    (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
    const props = {
      project_id: "p",
      kernel: "reflect-hs2",
      actions: kernelActions(),
    };
    const { rerender } = await renderThenRun(props); // a cell is running
    for (const state of ["stopping", "stopped"]) {
      (listKernelVms as jest.Mock).mockResolvedValue([vm(state)]);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(16_000);
      });
      await screen.findByText(`VM ${state}`);
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    // the cut-off run ends; then the user runs something
    rerender(<RemoteKernelVm {...props} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(<RemoteKernelVm {...props} runRequested />);
    await screen.findByRole("dialog", { name: "hs2 is stopped" });
  } finally {
    await realTimers();
  }
});

describe("the keyboard", () => {
  // as the notebook's: "d d" deletes a cell
  const shortcut = jest.fn();
  beforeEach(() => window.addEventListener("keydown", shortcut));
  afterEach(() => window.removeEventListener("keydown", shortcut));

  async function withCell(state: string, runRequested = false) {
    (listKernelVms as jest.Mock).mockResolvedValue([vm(state)]);
    const props = {
      project_id: "p",
      kernel: "reflect-hs2",
      actions: kernelActions(),
    };
    const ui = (runRequested: boolean) => (
      <>
        <div tabIndex={-1} data-testid="cell" />
        <RemoteKernelVm {...props} runRequested={runRequested} />
      </>
    );
    const view = render(ui(false));
    await screen.findByText(/^VM (stopped|running)/);
    const cell = screen.getByTestId("cell");
    cell.focus();
    if (runRequested) view.rerender(ui(true));
    return { cell, ...props };
  }

  it("belongs to the dialog from when it opens until it is gone, then to the cell again", async () => {
    const user = userEvent.setup();
    const { cell } = await withCell("stopped", true);
    // from the first moment, wherever the focus still is
    expect(screen.getByText("hs2 is stopped")).toBeInTheDocument();
    for (const target of [cell, document.body]) {
      fireEvent.keyDown(target, { key: "d", which: 68 });
    }
    expect(shortcut).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", {
      name: "hs2 is stopped",
    });
    await waitFor(() =>
      expect(dialog.parentElement).toContainElement(
        document.activeElement as HTMLElement,
      ),
    );
    fireEvent.keyDown(document.activeElement!, { key: "d", which: 68 });
    expect(shortcut).not.toHaveBeenCalled();
    // not on the button that starts (and bills) the VM
    expect(screen.getByRole("button", { name: "Start hs2" })).not.toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "hs2 is stopped" }),
      ).toBeNull(),
    );
    await waitFor(() => expect(cell).toHaveFocus());
    await waitFor(() => expect(mockFrameFocus).toHaveBeenCalled());
    shortcut.mockClear();
    fireEvent.keyDown(cell, { key: "d", which: 68 });
    expect(shortcut).toHaveBeenCalledTimes(1);
    expect(startKernelVm).not.toHaveBeenCalled();
  });

  it("is not kept from the notebook if the VM goes away under the dialog", async () => {
    jest.useFakeTimers();
    try {
      const { cell } = await withCell("stopped", true);
      (listKernelVms as jest.Mock).mockResolvedValue([]);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(16_000);
      });
      expect(screen.queryByText("VM stopped")).toBeNull();
      fireEvent.keyDown(cell, { key: "d", which: 68 });
      expect(shortcut).toHaveBeenCalledTimes(1);
    } finally {
      await realTimers();
    }
  });

  it("starts the VM with Tab and Enter", async () => {
    const user = userEvent.setup();
    await withCell("stopped", true);
    const start = await screen.findByRole("button", { name: "Start hs2" });
    for (let i = 0; i < 8 && document.activeElement !== start; i++) {
      await user.tab();
    }
    expect(start).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(startKernelVm).toHaveBeenCalledTimes(1));
  });

  it("moves into the stop question, and back to its button on Escape or Cancel", async () => {
    const user = userEvent.setup();
    await withCell("ready");
    const trigger = screen.getByRole("button", { name: "Stop VM" });
    for (const leave of ["{Escape}", "{Enter}"]) {
      trigger.focus();
      await user.keyboard("{Enter}");
      const question = await screen.findByRole("dialog", { name: "Stop hs2?" });
      await waitFor(() => expect(question).toHaveFocus());
      // the shared boundary: the notebook's shortcuts ignore these events
      expect(isInsideKeyboardBoundary(question)).toBe(true);
      shortcut.mockClear();
      await user.keyboard("dd");
      expect(shortcut).not.toHaveBeenCalled();
      if (leave === "{Enter}") {
        await user.tab();
        expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
      }
      await user.keyboard(leave);
      await waitFor(() => expect(trigger).toHaveFocus());
    }
    expect(mockStopVm).not.toHaveBeenCalled();
    // and the confirmation works from the keyboard
    await user.keyboard("{Enter}");
    const question = await screen.findByRole("dialog", { name: "Stop hs2?" });
    await waitFor(() => expect(question).toHaveFocus());
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(mockStopVm).toHaveBeenCalledTimes(1));
  });

  it("is inside the boundary on every control beside the VM's state", async () => {
    await withCell("ready");
    for (const button of screen.getAllByRole("button")) {
      expect(isInsideKeyboardBoundary(button)).toBe(true);
    }
  });
});
