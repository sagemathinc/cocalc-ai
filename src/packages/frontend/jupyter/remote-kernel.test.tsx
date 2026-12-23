import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import RemoteKernel from "./remote-kernel";
import {
  setupRemoteKernel,
  listRemoteKernelTargets,
  removeRemoteKernelTarget,
  remoteSshTargets,
  probeRemoteKernel,
  listKernelVms,
  listOtherKernelVms,
  listKernelVmAliases,
  connectKernelVmToProject,
  startKernelVm,
} from "./remote-kernel-service";

jest.mock("./remote-kernel-service", () => ({
  ...jest.requireActual("./remote-kernel-service"),
  setupRemoteKernel: jest.fn(),
  listRemoteKernelTargets: jest.fn(),
  removeRemoteKernelTarget: jest.fn(),
  remoteSshTargets: jest.fn(),
  probeRemoteKernel: jest.fn(),
  listKernelVms: jest.fn(),
  listOtherKernelVms: jest.fn(),
  listKernelVmAliases: jest.fn(),
  connectKernelVmToProject: jest.fn(),
  startKernelVm: jest.fn(),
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
jest.mock("@cocalc/frontend/components", () => ({ Icon: () => null }));
jest.mock("@cocalc/frontend/app-framework", () => ({
  useAccountOtherSetting: () => false,
  redux: { getActions: () => ({ erase_active_key_handler: jest.fn() }) },
}));

describe("remote kernel setup", () => {
  const getComputedStyle = window.getComputedStyle;
  beforeAll(() => {
    window.getComputedStyle = (element) => getComputedStyle(element);
  });
  afterAll(() => {
    window.getComputedStyle = getComputedStyle;
  });
  const cpuProbe = {
    platform: "Linux x86_64",
    suggested_name: "jupyter",
    gpu: { status: "absent" },
    kernels: [],
    environments: [],
    warnings: [],
    search_paths: [],
  };
  beforeEach(() => {
    jest.clearAllMocks();
    (remoteSshTargets as jest.Mock).mockResolvedValue({
      aliases: ["jupyter"],
      warnings: [],
    });
    (probeRemoteKernel as jest.Mock).mockResolvedValue(cpuProbe);
    (listKernelVms as jest.Mock).mockResolvedValue([]);
    (listOtherKernelVms as jest.Mock).mockResolvedValue([]);
    (listKernelVmAliases as jest.Mock).mockResolvedValue(
      new Map([
        ["hs2", "vm1"],
        ["lab", "vm2"],
      ]),
    );
  });

  async function connect(user) {
    await user.type(
      screen.getByRole("combobox", { name: "SSH destination or alias" }),
      "jupyter",
    );
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByRole("button", { name: "Set up kernel" });
  }

  it("opens from the keyboard, focuses SSH target, and restores focus on Escape", async () => {
    const user = userEvent.setup();
    render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
    const trigger = screen.getByRole("button", { name: "Remote kernel" });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(
      screen.getByRole("dialog", { name: "Remote Jupyter kernel" }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("combobox", { name: "SSH destination or alias" }),
      ),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("registers an existing interpreter without preparing a new environment", async () => {
    const user = userEvent.setup();
    const onRegistered = jest.fn().mockResolvedValue(undefined);
    (setupRemoteKernel as jest.Mock).mockResolvedValue("reflect-my-vm");
    render(<RemoteKernel project_id="p" onRegistered={onRegistered} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await connect(user);
    await user.click(screen.getByRole("checkbox", { name: "Advanced" }));
    await user.click(screen.getByRole("radio", { name: "Existing Python" }));
    await user.type(
      screen.getByRole("textbox", { name: "Remote Python interpreter" }),
      "/home/user/gpu/bin/python",
    );
    await user.click(screen.getByRole("button", { name: "Set up kernel" }));
    await waitFor(() =>
      expect(setupRemoteKernel).toHaveBeenCalledWith(
        "p",
        {
          name: "jupyter",
          host: "jupyter",
          environment: "jupyter-python",
          python: "/home/user/gpu/bin/python",
        },
        expect.any(Function),
      ),
    );
    expect(onRegistered).toHaveBeenCalledWith("reflect-my-vm");
  });

  it("retries a setup whose SSH connection dropped, and registers the kernel", async () => {
    const user = userEvent.setup();
    const onRegistered = jest.fn().mockResolvedValue(undefined);
    (setupRemoteKernel as jest.Mock)
      .mockRejectedValueOnce(
        Error("~$ ssh jupyter\nConnection to 203.0.113.7 port 22 timed out"),
      )
      .mockResolvedValueOnce("reflect-my-vm");
    render(<RemoteKernel project_id="p" onRegistered={onRegistered} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await connect(user);
    await user.click(screen.getByRole("button", { name: "Set up kernel" }));
    expect(
      await screen.findByText(/SSH connection dropped; retrying, attempt 2/),
    ).toBeInTheDocument();
    await waitFor(
      () => expect(onRegistered).toHaveBeenCalledWith("reflect-my-vm"),
      {
        timeout: 15_000,
      },
    );
    expect(setupRemoteKernel).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  }, 30_000);

  it("sets nothing up after the notebook was closed while it waited to retry", async () => {
    jest.useFakeTimers();
    try {
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      const onRegistered = jest.fn();
      (setupRemoteKernel as jest.Mock).mockRejectedValueOnce(
        Error("Connection to 203.0.113.7 port 22 timed out"),
      );
      const { unmount } = render(
        <RemoteKernel project_id="p" onRegistered={onRegistered} />,
      );
      await user.click(screen.getByRole("button", { name: "Remote kernel" }));
      await connect(user);
      await user.click(screen.getByRole("button", { name: "Set up kernel" }));
      await screen.findByText(/retrying, attempt 2/);
      unmount();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(setupRemoteKernel).toHaveBeenCalledTimes(1);
      expect(onRegistered).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("(control) does not retry a setup that failed for another reason", async () => {
    const user = userEvent.setup();
    const onRegistered = jest.fn();
    (setupRemoteKernel as jest.Mock).mockRejectedValueOnce(
      Error(
        "Environment already exists with another recipe; choose a new environment name",
      ),
    );
    render(<RemoteKernel project_id="p" onRegistered={onRegistered} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await connect(user);
    await user.click(screen.getByRole("button", { name: "Set up kernel" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Environment already exists",
    );
    expect(setupRemoteKernel).toHaveBeenCalledTimes(1);
    expect(onRegistered).not.toHaveBeenCalled();
  });

  it("keeps failures visible without selecting a kernel", async () => {
    const user = userEvent.setup();
    const onRegistered = jest.fn();
    (probeRemoteKernel as jest.Mock).mockRejectedValue(
      Error("~$ ssh jupyter\nSSH host key verification failed"),
    );
    render(<RemoteKernel project_id="p" onRegistered={onRegistered} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await user.type(
      screen.getByRole("combobox", { name: "SSH destination or alias" }),
      "jupyter",
    );
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "SSH host key verification failed",
    );
    expect(screen.getByText(/~\$ ssh jupyter/).textContent).toBe(
      "~$ ssh jupyter\nSSH host key verification failed",
    );
    expect(screen.getByText(/~\$ ssh jupyter/)).toHaveStyle({
      whiteSpace: "pre-wrap",
      overflowWrap: "anywhere",
    });
    expect(onRegistered).not.toHaveBeenCalled();
    expect(screen.queryByRole("checkbox", { name: "Advanced" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Set up kernel" })).toBeNull();
  });

  it("requires explicit keyboard confirmation to trust a new host", async () => {
    const user = userEvent.setup();
    (probeRemoteKernel as jest.Mock).mockRejectedValueOnce(
      Error(
        "No ED25519 host key is known for gpu and you have requested strict checking.\nHost key verification failed.",
      ),
    );
    render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await user.type(
      screen.getByRole("combobox", { name: "SSH destination or alias" }),
      "gpu",
    );
    await user.click(screen.getByRole("button", { name: "Connect" }));
    const trust = await screen.findByRole("button", {
      name: "Trust new host and connect",
    });
    expect(screen.queryByRole("button", { name: "Set up kernel" })).toBeNull();
    expect(probeRemoteKernel).toHaveBeenCalledTimes(1);
    trust.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("button", { name: "Set up kernel" });
    expect(probeRemoteKernel).toHaveBeenLastCalledWith(
      "p",
      "gpu",
      undefined,
      true,
    );
  });

  it.each([
    "REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.",
    "Restart your project to load updated tools.",
  ])(
    "keeps configuration blocked without a trust bypass: %s",
    async (error) => {
      const user = userEvent.setup();
      (probeRemoteKernel as jest.Mock).mockRejectedValueOnce(Error(error));
      render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
      await user.click(screen.getByRole("button", { name: "Remote kernel" }));
      await user.type(
        screen.getByRole("combobox", { name: "SSH destination or alias" }),
        "gpu",
      );
      await user.click(screen.getByRole("button", { name: "Connect" }));
      await screen.findByRole("alert");
      expect(
        screen.queryByRole("button", { name: "Trust new host and connect" }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Set up kernel" }),
      ).toBeNull();
    },
  );

  it("keeps unknown GPU status distinct from CPU-only and preserves advanced names on refresh", async () => {
    const user = userEvent.setup();
    (probeRemoteKernel as jest.Mock).mockResolvedValue({
      ...cpuProbe,
      gpu: { status: "unknown", reason: "Hardware probe timed out" },
    });
    render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await connect(user);
    expect(screen.getByText("Hardware probe timed out")).toBeTruthy();
    await user.click(screen.getByRole("checkbox", { name: "Advanced" }));
    const name = screen.getByRole("textbox", { name: "Kernel name" });
    await user.clear(name);
    await user.type(name, "my-custom-kernel");
    await user.click(screen.getByRole("button", { name: "Refresh discovery" }));
    await screen.findByRole("button", { name: "Set up kernel" });
    expect(screen.getByRole("textbox", { name: "Kernel name" })).toHaveValue(
      "my-custom-kernel",
    );
    await user.click(screen.getByRole("combobox", { name: "Kernel software" }));
    expect(
      screen.queryByText("PyTorch 2.8 / CUDA 12.8 (NVIDIA GPU)"),
    ).toBeNull();
  });

  it("requires confirmation before removing a registered kernel", async () => {
    const user = userEvent.setup();
    const onRemoved = jest.fn().mockResolvedValue(undefined);
    (listRemoteKernelTargets as jest.Mock)
      .mockResolvedValueOnce([
        { name: "gpu", host: "jupyter", environment: "teaching" },
      ])
      .mockResolvedValue([]);
    (removeRemoteKernelTarget as jest.Mock).mockResolvedValue(undefined);
    render(
      <RemoteKernel
        project_id="p"
        onRegistered={jest.fn()}
        onRemoved={onRemoved}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await user.click(screen.getByRole("tab", { name: "Registered kernels" }));
    const remove = await screen.findByRole("button", { name: "Remove gpu" });
    remove.focus();
    await user.keyboard("{Enter}");
    expect(removeRemoteKernelTarget).not.toHaveBeenCalled();
    await user.click(
      await screen.findByRole("button", { name: "Stop kernels and remove" }),
    );
    await waitFor(() =>
      expect(removeRemoteKernelTarget).toHaveBeenCalledWith("p", "gpu"),
    );
    expect(onRemoved).toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remove gpu" })).toBeNull(),
    );
  });

  it("does not select a late setup result after unmount", async () => {
    const user = userEvent.setup();
    let finish!: (value: string) => void;
    (setupRemoteKernel as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const onRegistered = jest.fn();
    const view = render(
      <RemoteKernel project_id="p" onRegistered={onRegistered} />,
    );
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await connect(user);
    await user.click(screen.getByRole("button", { name: "Set up kernel" }));
    await waitFor(() => expect(finish).toBeDefined());
    view.unmount();
    finish("reflect-my-vm");
    await Promise.resolve();
    expect(onRegistered).not.toHaveBeenCalled();
  });

  it("suggests GPU Python with derived names after only selecting an SSH alias", async () => {
    (probeRemoteKernel as jest.Mock).mockResolvedValue({
      ...cpuProbe,
      gpu: { status: "available", description: "L40S" },
    });
    (setupRemoteKernel as jest.Mock).mockResolvedValue("reflect-jupyter");
    const user = userEvent.setup();
    render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await user.click(
      screen.getByRole("combobox", { name: "SSH destination or alias" }),
    );
    await user.click(await screen.findByRole("option", { name: "jupyter" }));
    await user.click(
      await screen.findByRole("button", { name: "Set up kernel" }),
    );
    await waitFor(() =>
      expect(setupRemoteKernel).toHaveBeenCalledWith(
        "p",
        expect.objectContaining({
          host: "jupyter",
          name: "jupyter",
          environment: "jupyter-gpu",
          recipe: "pytorch-cu128",
        }),
        expect.any(Function),
      ),
    );
  });

  it("lists the setup steps reflect reports, the current one last", async () => {
    (probeRemoteKernel as jest.Mock).mockResolvedValue({
      ...cpuProbe,
      gpu: { status: "available", description: "L40S" },
    });
    let report!: (events: any[]) => void;
    let finish!: (value: string) => void;
    (setupRemoteKernel as jest.Mock).mockImplementation(
      (_project, _config, onProgress) =>
        new Promise((resolve) => {
          report = onProgress;
          finish = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await user.click(
      screen.getByRole("combobox", { name: "SSH destination or alias" }),
    );
    await user.click(await screen.findByRole("option", { name: "jupyter" }));
    await user.click(
      await screen.findByRole("button", { name: "Set up kernel" }),
    );
    await waitFor(() => expect(report).toBeDefined());
    act(() =>
      report([
        { step: "connect", message: "Connecting to jupyter", at: 1 },
        { step: "html", message: "<img src=x onerror=alert(1)>", at: 2 },
        { step: "torch", message: "Installing PyTorch for CUDA 12.8", at: 3 },
      ]),
    );
    const steps = await screen.findByRole("list", { name: "Setup steps" });
    const items = within(steps).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Connecting to jupyter ✓");
    // plain text only
    expect(items[1]).toHaveTextContent("<img src=x onerror=alert(1)> ✓");
    expect(steps.querySelector("img")).toBeNull();
    expect(items[2]).toHaveTextContent("Installing PyTorch for CUDA 12.8…");
    expect(items[2]).toHaveAttribute("aria-current", "step");
    finish("reflect-jupyter");
  });

  it("says what a GPU setup is doing while it runs", async () => {
    (probeRemoteKernel as jest.Mock).mockResolvedValue({
      ...cpuProbe,
      gpu: { status: "available", description: "L40S" },
    });
    let finish!: (value: string) => void;
    (setupRemoteKernel as jest.Mock).mockImplementation(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const user = userEvent.setup();
    render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await user.click(
      screen.getByRole("combobox", { name: "SSH destination or alias" }),
    );
    await user.click(await screen.findByRole("option", { name: "jupyter" }));
    await user.click(
      await screen.findByRole("button", { name: "Set up kernel" }),
    );
    const status = await screen.findByText(
      /On jupyter: installing Python with PyTorch for CUDA 12\.8/,
    );
    expect(status.closest('[role="status"]')).toBeInTheDocument();
    // shown, but not announced every second
    expect(screen.getByText(/s elapsed/).closest('[role="status"]')).toBeNull();
    finish("reflect-jupyter");
  });

  it("registers discovered non-Python kernels without an installation recipe", async () => {
    (probeRemoteKernel as jest.Mock).mockResolvedValue({
      ...cpuProbe,
      kernels: [
        {
          id: "/kernels/sagejs/kernel.json",
          name: "sagejs",
          language: "javascript",
          display_name: "SageJS",
        },
      ],
    });
    (setupRemoteKernel as jest.Mock).mockResolvedValue("reflect-jupyter");
    const user = userEvent.setup();
    render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    await connect(user);
    expect(screen.getByText("SageJS (javascript)")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Set up kernel" }));
    await waitFor(() =>
      expect(setupRemoteKernel).toHaveBeenCalledWith(
        "p",
        expect.objectContaining({
          kernel: "/kernels/sagejs/kernel.json",
          recipe: undefined,
          python: undefined,
        }),
        expect.any(Function),
      ),
    );
  });

  it("discards a late probe after the SSH target changes", async () => {
    let finish!: (value: unknown) => void;
    (probeRemoteKernel as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "Remote kernel" }));
    const target = screen.getByRole("combobox", {
      name: "SSH destination or alias",
    });
    await user.type(target, "old");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await user.clear(target);
    await user.type(target, "new");
    finish(cpuProbe);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Set up kernel" }),
      ).toBeNull(),
    );
  });

  describe("the project's VMs", () => {
    const gpuVm = (state: string) => ({
      id: "vm-1",
      name: "hs2",
      ssh_alias: "hs2",
      state,
      desired_state: state === "ready" ? "running" : "stopped",
      gpu_count: 2,
      gpu_type: "RTX-A6000",
    });

    it("connects to a running VM by its alias, trusting it like the project config does", async () => {
      (listKernelVms as jest.Mock).mockResolvedValue([gpuVm("ready")]);
      const user = userEvent.setup();
      render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
      await user.click(screen.getByRole("button", { name: "Remote kernel" }));
      expect(
        await screen.findByText(/2× RTX-A6000 · running/),
      ).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Use hs2" }));
      await waitFor(() =>
        expect(probeRemoteKernel).toHaveBeenCalledWith(
          "p",
          "hs2",
          undefined,
          true,
        ),
      );
      expect(startKernelVm).not.toHaveBeenCalled();
    });

    it("starts a stopped VM, says so, and connects once it is ready", async () => {
      jest.useFakeTimers();
      try {
        (listKernelVms as jest.Mock)
          .mockResolvedValueOnce([gpuVm("stopped")])
          .mockResolvedValueOnce([gpuVm("starting")])
          .mockResolvedValue([gpuVm("ready")]);
        (startKernelVm as jest.Mock).mockResolvedValue(undefined);
        const user = userEvent.setup({
          advanceTimers: jest.advanceTimersByTime,
        });
        render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
        await user.click(screen.getByRole("button", { name: "Remote kernel" }));
        await user.click(
          await screen.findByRole("button", { name: "Start and use hs2" }),
        );
        expect(startKernelVm).toHaveBeenCalled();
        expect(await screen.findByText(/Starting hs2/)).toBeInTheDocument();
        expect(probeRemoteKernel).not.toHaveBeenCalled();
        await act(async () => {
          jest.advanceTimersByTime(5000);
        });
        await act(async () => {
          jest.advanceTimersByTime(5000);
        });
        await waitFor(() =>
          expect(probeRemoteKernel).toHaveBeenCalledWith(
            "p",
            "hs2",
            undefined,
            true,
          ),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it("offers neither of two VMs with the same name, and says why", async () => {
      (listKernelVms as jest.Mock).mockResolvedValue([
        gpuVm("stopped"),
        {
          ...gpuVm("ready"),
          id: "vm-2",
          owner_account_id: "someone-else",
          project_access_state: "degraded",
        },
      ]);
      const user = userEvent.setup();
      render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
      await user.click(screen.getByRole("button", { name: "Remote kernel" }));
      expect(await screen.findAllByText(/Two VMs named hs2/)).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Use hs2" })).toBeDisabled();
      expect(
        screen.getByRole("button", { name: "Start and use hs2" }),
      ).toBeDisabled();
    });

    it("does not offer a VM whose access is pending or degraded", async () => {
      for (const project_access_state of ["pending", "degraded"]) {
        (listKernelVms as jest.Mock).mockResolvedValue([
          { ...gpuVm("ready"), project_access_state },
        ]);
        const user = userEvent.setup();
        const { unmount } = render(
          <RemoteKernel project_id="p" onRegistered={jest.fn()} />,
        );
        await user.click(screen.getByRole("button", { name: "Remote kernel" }));
        expect(
          await screen.findByRole("button", { name: "Use hs2" }),
        ).toBeDisabled();
        unmount();
      }
    });

    it("does not connect if the alias became another VM's meanwhile", async () => {
      (listKernelVms as jest.Mock).mockResolvedValue([gpuVm("ready")]);
      const user = userEvent.setup();
      render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
      await user.click(screen.getByRole("button", { name: "Remote kernel" }));
      const use = await screen.findByRole("button", { name: "Use hs2" });
      (listKernelVmAliases as jest.Mock).mockResolvedValue(
        new Map([["hs2", "vm2"]]),
      );
      await user.click(use);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "another VM of the same name",
      );
      expect(probeRemoteKernel).not.toHaveBeenCalled();
    });

    it("sets nothing up on another VM that got the name while the form was open", async () => {
      for (const [rows, short, message] of [
        [[{ ...gpuVm("ready"), id: "vm-2" }], "vm2", "no longer available"],
        [[], undefined, "no longer available"],
        [[gpuVm("ready")], "vm2", "another VM of the same name"],
        [[gpuVm("ready")], "vm1", undefined],
      ] as const) {
        (setupRemoteKernel as jest.Mock).mockReset();
        (setupRemoteKernel as jest.Mock).mockResolvedValue("reflect-hs2");
        (listKernelVms as jest.Mock).mockResolvedValue([gpuVm("ready")]);
        (listKernelVmAliases as jest.Mock).mockResolvedValue(
          new Map([["hs2", "vm1"]]),
        );
        const user = userEvent.setup();
        const onRegistered = jest.fn();
        const { unmount } = render(
          <RemoteKernel project_id="p" onRegistered={onRegistered} />,
        );
        await user.click(screen.getByRole("button", { name: "Remote kernel" }));
        await user.click(
          await screen.findByRole("button", { name: "Use hs2" }),
        );
        const setup = await screen.findByRole("button", {
          name: "Set up kernel",
        });
        (listKernelVms as jest.Mock).mockResolvedValue(rows);
        (listKernelVmAliases as jest.Mock).mockResolvedValue(
          new Map(short ? [["hs2", short]] : []),
        );
        await user.click(setup);
        if (message) {
          expect(await screen.findByRole("alert")).toHaveTextContent(message);
          expect(setupRemoteKernel).not.toHaveBeenCalled();
        } else {
          await waitFor(() =>
            expect(onRegistered).toHaveBeenCalledWith("reflect-hs2"),
          );
        }
        unmount();
      }
    });

    it("never replaces the VM list by an older one", async () => {
      let answerOld!: (rows: any[]) => void;
      (listKernelVms as jest.Mock)
        .mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)))
        .mockResolvedValue([gpuVm("ready")]);
      const user = userEvent.setup();
      render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
      const trigger = screen.getByRole("button", { name: "Remote kernel" });
      await user.click(trigger);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await user.click(trigger);
      await screen.findByRole("button", { name: "Use hs2" });
      await act(async () => {
        answerOld([gpuVm("stopped")]);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(screen.getByRole("button", { name: "Use hs2" })).toBeEnabled();
    });

    it("can be used again after closing it while a VM was starting", async () => {
      (listKernelVms as jest.Mock).mockResolvedValue([gpuVm("stopped")]);
      (startKernelVm as jest.Mock).mockResolvedValue(undefined);
      const user = userEvent.setup();
      render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
      const trigger = screen.getByRole("button", { name: "Remote kernel" });
      await user.click(trigger);
      await user.click(
        await screen.findByRole("button", { name: "Start and use hs2" }),
      );
      expect(await screen.findByText(/Starting hs2/)).toBeInTheDocument();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await user.click(trigger);
      expect(
        await screen.findByRole("button", { name: "Start and use hs2" }),
      ).toBeEnabled();
      expect(screen.queryByText(/Starting hs2/)).toBeNull();
    });

    it("offers the user's other VMs, collapsed, and connects one to the project before using it", async () => {
      const other = {
        ...gpuVm("ready"),
        id: "vm-2",
        name: "lab",
        ssh_alias: "lab",
      };
      (listOtherKernelVms as jest.Mock).mockResolvedValue([other]);
      (connectKernelVmToProject as jest.Mock).mockImplementation(async () => {
        (listKernelVms as jest.Mock).mockResolvedValue([other]);
        return other;
      });
      const user = userEvent.setup();
      render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
      await user.click(screen.getByRole("button", { name: "Remote kernel" }));
      const summary = await screen.findByRole("button", {
        name: /Your other VMs \(1\), not connected to this project/,
      });
      expect(summary).toHaveAttribute("aria-expanded", "false");
      const name = "Connect lab to this project and use it";
      // collapsed until opened
      expect(screen.queryByRole("button", { name })).toBeNull();
      await user.click(summary);
      expect(summary).toHaveAttribute("aria-expanded", "true");
      const button = screen.getByRole("button", { name });
      expect(button).toBeVisible();
      expect(
        screen.getByText(/gives this project SSH access/),
      ).toBeInTheDocument();
      await user.click(button);
      expect(connectKernelVmToProject).toHaveBeenCalledWith("p", other);
      await waitFor(() =>
        expect(probeRemoteKernel).toHaveBeenCalledWith(
          "p",
          "lab",
          undefined,
          true,
        ),
      );
      // now one of the project's VMs, no longer an "other" one
      expect(
        await screen.findByRole("button", { name: "Use lab" }),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Your other VMs/)).toBeNull();
    });

    it("(control) shows no other-VMs section when there are none, and reports a failed connect", async () => {
      const user = userEvent.setup();
      const { unmount } = render(
        <RemoteKernel project_id="p" onRegistered={jest.fn()} />,
      );
      await user.click(screen.getByRole("button", { name: "Remote kernel" }));
      await waitFor(() => expect(listOtherKernelVms).toHaveBeenCalled());
      expect(screen.queryByText(/Your other VMs/)).toBeNull();
      unmount();

      const other = {
        ...gpuVm("ready"),
        id: "vm-2",
        name: "lab",
        ssh_alias: "lab",
      };
      (listOtherKernelVms as jest.Mock).mockResolvedValue([other]);
      (connectKernelVmToProject as jest.Mock).mockRejectedValue(
        new Error("access denied"),
      );
      render(<RemoteKernel project_id="p" onRegistered={jest.fn()} />);
      await user.click(screen.getByRole("button", { name: "Remote kernel" }));
      await user.click(
        await screen.findByRole("button", { name: /Your other VMs/ }),
      );
      await user.click(
        screen.getByRole("button", {
          name: "Connect lab to this project and use it",
        }),
      );
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "access denied",
      );
      expect(probeRemoteKernel).not.toHaveBeenCalled();
    });
  });
});
