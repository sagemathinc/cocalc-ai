/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import RemoteKernelVm, { vmForRemoteKernel } from "./remote-kernel-vm";
import {
  listKernelVms,
  listRemoteKernelTargets,
  startKernelVm,
  checkVmSsh,
} from "./remote-kernel-service";

jest.mock("./remote-kernel-service", () => ({
  ...jest.requireActual("./remote-kernel-service"),
  listKernelVms: jest.fn(),
  listRemoteKernelTargets: jest.fn(),
  startKernelVm: jest.fn(),
  checkVmSsh: jest.fn(),
}));
const mockOpenHostsPage = jest.fn();
const mockStopVm = jest.fn(async () => undefined);
const mockSetVmMachineType = jest.fn(async () => undefined);
const mockGetCatalog = jest.fn(async () => ({ providers: [] }));
jest.mock("@cocalc/frontend/hosts/navigation", () => ({
  openHostsPage: (...args) => mockOpenHostsPage(...args),
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    browser_id: "b",
    conat_client: {
      hub: {
        compute: {
          stopVm: (...a) => mockStopVm(...a),
          setVmMachineType: (...a) => mockSetVmMachineType(...a),
          getCatalog: (...a) => mockGetCatalog(...a),
        },
      },
    },
  },
}));
// the VMs page's in-stock machine list (tested with that page)
jest.mock("@cocalc/frontend/project/compute-vms", () => ({
  providerErrorSummary: (error: string) =>
    /no capacity/i.test(error) ? "No capacity for this machine" : "failed",
  CapacityAlternatives: ({ vm, catalog, onSwitch }) =>
    catalog ? (
      <button onClick={() => onSwitch(vm, "n1-cpu-small")}>
        Switch to n1-cpu-small and start
      </button>
    ) : null,
  // the machine-change dialog of the VMs page (tested with that page): here,
  // one machine in another region of another provider
  VmMachineTypeModal: ({ okText, onSave }) => (
    <div role="dialog" aria-label="machine">
      <button onClick={() => onSave("l4-x1", "US-TX-3", "runpod", "")}>
        {okText}: RunPod US-TX-3 l4-x1
      </button>
    </div>
  ),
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
    ssh_alias: "hs2",
    state,
    desired_state: state === "ready" ? "running" : "stopped",
  }) as any;
const targets = [{ name: "hs2", host: "hs2" }];

beforeAll(() => {
  const getComputedStyle = window.getComputedStyle;
  window.getComputedStyle = (element) => getComputedStyle(element);
});
beforeEach(() => {
  jest.clearAllMocks();
  (listRemoteKernelTargets as jest.Mock).mockResolvedValue(targets);
  (checkVmSsh as jest.Mock).mockResolvedValue("ok");
});

it("finds the VM behind a remote kernel by its managed SSH alias", () => {
  expect(vmForRemoteKernel("reflect-hs2", targets, [vm("ready")])?.id).toBe(
    "vm-1",
  );
  // (controls) a local kernel, an unknown target, a non-VM host
  expect(vmForRemoteKernel("python3", targets, [vm("ready")])).toBeUndefined();
  expect(
    vmForRemoteKernel("reflect-other", targets, [vm("ready")]),
  ).toBeUndefined();
  expect(
    vmForRemoteKernel(
      "reflect-hs2",
      [{ name: "hs2", host: "user@example.com" }],
      [vm("ready")],
    ),
  ).toBeUndefined();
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

function kernelActions(order: string[] = []) {
  return {
    halt: jest.fn(async () => {
      order.push("halt");
    }),
    show_select_kernel: jest.fn(async () => {
      order.push("select");
    }),
    set_kernel_error: jest.fn(),
  };
}

it("halts the kernel before stopping its VM, without opening the kernel drawer", async () => {
  const user = userEvent.setup();
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  const order: string[] = [];
  mockStopVm.mockImplementation(async () => {
    order.push("stop");
  });
  const actions = kernelActions(order);
  const openDrawer = jest.fn();
  render(
    <div onClick={openDrawer}>
      <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />
    </div>,
  );
  await user.click(await screen.findByRole("button", { name: "Stop VM" }));
  const confirm = await screen.findAllByRole("button", { name: "Stop VM" });
  await user.click(confirm[confirm.length - 1]);
  await waitFor(() => expect(order).toEqual(["halt", "stop"]));
  expect(openDrawer).not.toHaveBeenCalled();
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
  expect(actions.halt).toHaveBeenCalled();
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

it("says why a start failed and switches to a machine in stock", async () => {
  const user = userEvent.setup();
  const order: string[] = [];
  mockSetVmMachineType.mockImplementation(async () => {
    order.push("machine");
  });
  (startKernelVm as jest.Mock).mockImplementation(async () => {
    order.push("start");
  });
  (listKernelVms as jest.Mock).mockResolvedValue([
    {
      ...vm("stopped"),
      machine_type: "n3-RTX-A4000x1",
      error: "no capacity for n3-RTX-A4000x1 in NORWAY-1 right now.",
    },
  ]);
  const actions = kernelActions();
  const openDrawer = jest.fn();
  render(
    <div onClick={openDrawer}>
      <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />
    </div>,
  );
  await user.click(
    await screen.findByRole("button", { name: /No capacity for this machine/ }),
  );
  expect(
    await screen.findByText(/no capacity for n3-RTX-A4000x1/),
  ).toBeInTheDocument();
  await user.click(
    await screen.findByRole("button", {
      name: "Switch to n1-cpu-small and start",
    }),
  );
  await waitFor(() => expect(order).toEqual(["machine", "start"]));
  expect(mockSetVmMachineType).toHaveBeenCalledWith(
    expect.objectContaining({
      id_or_name: "vm-1",
      machine_type: "n1-cpu-small",
    }),
  );
  expect(openDrawer).not.toHaveBeenCalled();
});

it("offers every machine the VM may switch to (the shared picker), then changes and starts it", async () => {
  const user = userEvent.setup();
  const order: string[] = [];
  mockSetVmMachineType.mockImplementation(async () => {
    order.push("machine");
  });
  (startKernelVm as jest.Mock).mockImplementation(async () => {
    order.push("start");
  });
  (listKernelVms as jest.Mock).mockResolvedValue([
    {
      ...vm("stopped"),
      provider: "hyperstack",
      region: "NORWAY-1",
      machine_type: "n3-RTX-A4000x1",
      error: "no capacity for n3-RTX-A4000x1 in NORWAY-1 right now.",
    },
  ]);
  render(
    <RemoteKernelVm
      project_id="p"
      kernel="reflect-hs2"
      actions={kernelActions()}
    />,
  );
  await user.click(
    await screen.findByRole("button", { name: /No capacity for this machine/ }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Choose another machine..." }),
  );
  await user.click(
    await screen.findByRole("button", {
      name: "Change and start: RunPod US-TX-3 l4-x1",
    }),
  );
  await waitFor(() => expect(order).toEqual(["machine", "start"]));
  expect(mockSetVmMachineType).toHaveBeenCalledWith(
    expect.objectContaining({
      id_or_name: "vm-1",
      machine_type: "l4-x1",
      region: "US-TX-3",
      provider: "runpod",
    }),
  );
  expect(
    (mockSetVmMachineType.mock.calls.at(-1) as any[])[0].provider_platform,
  ).toBeUndefined();
});

it("(control) shows no failure for a VM that was simply stopped", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([vm("stopped")]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  await screen.findByText("VM stopped");
  expect(screen.queryByRole("button", { name: /No capacity/ })).toBeNull();
  expect(mockGetCatalog).not.toHaveBeenCalled();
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
    expect(actions.halt).toHaveBeenCalledTimes(1); // only the dialog's halt
    (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
    await act(async () => {
      jest.advanceTimersByTime(16_000);
    });
    expect(await screen.findByText("VM running")).toBeInTheDocument();
    await waitFor(() => expect(actions.halt).toHaveBeenCalledTimes(2));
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
    jest.useRealTimers();
  }
});

it("(control) does not reset the kernel of a VM that was already running", async () => {
  (listKernelVms as jest.Mock).mockResolvedValue([vm("ready")]);
  const actions = kernelActions();
  render(
    <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />,
  );
  await screen.findByText("VM running");
  expect(actions.halt).not.toHaveBeenCalled();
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
  expect(actions.halt).toHaveBeenCalled();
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
  function gated(initial: any) {
    (listKernelVms as jest.Mock).mockResolvedValue([initial]);
    let gate: ((kernel: string) => Promise<boolean>) | undefined;
    let explained: ((kernel: string) => Promise<boolean>) | undefined;
    const actions = {
      ...kernelActions(),
      resetKernelKeepingRuns: jest.fn(async () => undefined),
      setRunGate: jest.fn((g, e) => {
        gate = g;
        explained = e;
        return () => {
          if (gate === g) gate = undefined;
        };
      }),
    };
    const view = render(
      <RemoteKernelVm project_id="p" kernel="reflect-hs2" actions={actions} />,
    );
    return {
      actions,
      view,
      run: (kernel = "reflect-hs2") => gate!(kernel),
      explains: (kernel = "reflect-hs2") => explained!(kernel),
    };
  }

  it("lets runs through at once while the VM runs, and for other kernels", async () => {
    const { run } = gated(vm("ready"));
    await screen.findByText("VM running");
    await expect(run()).resolves.toBe(true);
    await expect(run("python3")).resolves.toBe(true);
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
      // the dead kernel was reset before the run went ahead, keeping the
      // runs queued behind it
      expect(actions.resetKernelKeepingRuns).toHaveBeenCalledTimes(1);
      expect(actions.halt).not.toHaveBeenCalled();
      expect(actions.set_kernel_error).toHaveBeenCalledWith("");
    } finally {
      jest.useRealTimers();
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

  it("shows why a start failed to the held run, with machines in stock", async () => {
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
        { ...vm("stopped"), error: "no capacity for n3-RTX-A4000x1 right now" },
      ]);
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      const dialog = await screen.findByRole("dialog", {
        name: "hs2 is stopped",
      });
      expect(dialog).toHaveTextContent("Its last start failed");
      expect(
        await screen.findByRole("button", {
          name: "Switch to n1-cpu-small and start",
        }),
      ).toBeInTheDocument();
      expect(result).toBeUndefined(); // still held
    } finally {
      jest.useRealTimers();
    }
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
      expect(actions.resetKernelKeepingRuns).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/connecting/)).toBeNull();
    } finally {
      jest.useRealTimers();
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
      await waitFor(() => expect(actions.halt).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(actions.set_kernel_error).toHaveBeenCalledWith(""),
      );
    } finally {
      jest.useRealTimers();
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
        error: "no capacity for n3-L40x1 in CANADA-1 right now.",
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
      error: "no capacity for n3-L40x1 in CANADA-1 right now.",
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
      jest.useRealTimers();
    }
  });

  it("explains a failed run when the VM turns out to have stopped", async () => {
    const { explains } = gated(vm("ready"));
    await screen.findByText(/VM running/);
    // (control) still running: a real error, shown as usual
    await expect(explains()).resolves.toBe(false);
    await expect(explains("python3")).resolves.toBe(false);
    // stopped meanwhile, before the regular refresh noticed
    (listKernelVms as jest.Mock).mockResolvedValue([
      { ...vm("stopping"), desired_state: "stopped" },
    ]);
    await expect(explains()).resolves.toBe(true);
  });
});

it("shows when a running VM stops by itself and keeps it running an hour longer", async () => {
  const user = userEvent.setup();
  const mockStartVm = jest.fn(async () => undefined);
  const { webapp_client } = jest.requireMock("@cocalc/frontend/webapp-client");
  webapp_client.conat_client.hub.compute.startVm = mockStartVm;
  (listKernelVms as jest.Mock).mockResolvedValue([
    {
      ...vm("ready"),
      stop_at: new Date(Date.now() + 8 * 60_000).toISOString(),
    },
  ]);
  render(<RemoteKernelVm project_id="p" kernel="reflect-hs2" />);
  expect(
    await screen.findByText("VM running · stops in 8 min"),
  ).toBeInTheDocument();
  await user.click(
    screen.getByRole("button", { name: "Keep hs2 running 1 hour longer" }),
  );
  await waitFor(() =>
    expect(mockStartVm).toHaveBeenCalledWith(
      expect.objectContaining({ id_or_name: "vm-1", stop_after_minutes: 68 }),
    ),
  );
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
  expect(screen.queryByRole("button", { name: /1 hour longer/ })).toBeNull();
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
