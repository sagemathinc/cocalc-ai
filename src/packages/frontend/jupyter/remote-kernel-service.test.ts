import {
  remoteKernelSetupArgs,
  setupRemoteKernel,
  suggestedEnvironment,
  probeRemoteKernel,
  supportsRemoteKernels,
  isUnknownRemoteSshHost,
  vmAnswersSsh,
  vmHostKeyChangedMessage,
  checkVmSsh,
  listOtherKernelVms,
  connectKernelVmToProject,
} from "./remote-kernel-service";
import { webapp_client } from "@cocalc/frontend/webapp-client";

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    account_id: "me",
    browser_id: "browser",
    project_client: { exec: jest.fn() },
    conat_client: {
      hub: {
        compute: {
          listVms: jest.fn(),
          listProjectVms: jest.fn(),
          grantVmProjectAccess: jest.fn(),
        },
        projects: { generateProjectSshKeySecret: jest.fn() },
      },
    },
  },
}));
jest.mock(
  "@cocalc/frontend/project/settings/project-to-project-ssh-service",
  () => ({ readProjectDeployPublicKey: jest.fn() }),
);
import { readProjectDeployPublicKey } from "@cocalc/frontend/project/settings/project-to-project-ssh-service";
const config = { name: "gpu", host: "jupyter", environment: "teaching" };

function mockExec(result) {
  (webapp_client.project_client.exec as jest.Mock).mockImplementation(
    async ({ args }) =>
      args[0] === "--version" ? { stdout: "0.17.0\n", exit_code: 0 } : result,
  );
}

it.each(["0.17.0", "0.18.0", "1.0.0"])(
  "accepts supported release %s",
  (version) => {
    expect(supportsRemoteKernels(version)).toBe(true);
  },
);
it.each(["0.16.0", "0.9.99", "", "garbage", "0.17.0-dev", "0.16"])(
  "rejects unsupported version %s",
  (version) => {
    expect(supportsRemoteKernels(version)).toBe(false);
  },
);

it("checks version alongside discovery and prioritizes the restart message", async () => {
  let resolveVersion;
  (webapp_client.project_client.exec as jest.Mock).mockImplementation(
    ({ args }) =>
      args[0] === "--version"
        ? new Promise((resolve) => {
            resolveVersion = resolve;
          })
        : Promise.resolve({ exit_code: 1, stderr: "unknown option --json" }),
  );
  const result = probeRemoteKernel("project", "gpu");
  expect(webapp_client.project_client.exec).toHaveBeenCalledWith(
    expect.objectContaining({
      args: ["jupyter", "discover", "--host", "gpu", "--json"],
    }),
  );
  resolveVersion({ stdout: "0.16.0", exit_code: 0 });
  await expect(result).rejects.toThrow("Restart your project");
});

it.each([
  { stdout: "", exit_code: 127 },
  { stdout: "unrecognized", exit_code: 0 },
  { stdout: "0.17.0", exit_code: 1 },
])("blocks setup when version cannot be established: %j", async (result) => {
  (webapp_client.project_client.exec as jest.Mock).mockResolvedValue(result);
  await expect(probeRemoteKernel("project", "gpu")).rejects.toThrow(
    "Restart your project",
  );
});

it("requests JSON explicitly and trusts new hosts only on an explicit retry", async () => {
  mockExec({ stdout: "{}", exit_code: 0 });
  await probeRemoteKernel("project", "gpu");
  expect(webapp_client.project_client.exec).toHaveBeenLastCalledWith(
    expect.objectContaining({
      args: ["jupyter", "discover", "--host", "gpu", "--json"],
    }),
  );
  await probeRemoteKernel("project", "gpu", undefined, true);
  expect(webapp_client.project_client.exec).toHaveBeenLastCalledWith(
    expect.objectContaining({
      args: [
        "jupyter",
        "discover",
        "--host",
        "gpu",
        "--trust-new-host",
        "--json",
      ],
    }),
  );
});

it("offers first-use trust only for unknown keys", () => {
  expect(
    isUnknownRemoteSshHost(
      "No ED25519 host key is known for gpu and you have requested strict checking.\nHost key verification failed.",
    ),
  ).toBe(true);
  expect(
    isUnknownRemoteSshHost(
      "REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.",
    ),
  ).toBe(false);
  expect(isUnknownRemoteSshHost("Permission denied (publickey).")).toBe(false);
});

it("shows SSH stderr verbatim without command wrappers or JavaScript stacks", async () => {
  const stderr =
    "** WARNING: connection is not using a post-quantum key exchange algorithm.\n" +
    '** This session may be vulnerable to "store now, decrypt later" attacks.\n' +
    "** The server may need to be upgraded. See https://openssh.com/pq.html\n" +
    "user@vm.example.com: Permission denied (publickey).";
  mockExec({
    exit_code: 1,
    stdout: "",
    stderr: `Error: SSH operation failed (255): ${stderr}\n    at ChildProcess.<anonymous> (file:///opt/cocalc/reflect.mjs:399:1037)\n    at ChildProcess.emit (node:events:514:28)\n`,
  });
  await expect(probeRemoteKernel("project", "gpu")).rejects.toEqual(
    Error(`~$ ssh gpu\n${stderr}`),
  );
  expect(webapp_client.project_client.exec).toHaveBeenLastCalledWith(
    expect.objectContaining({ err_on_exit: false, bash: false }),
  );
});

it.each([
  [
    "Error: Environment already exists\n    at setup (/reflect.mjs:1:2)",
    "Environment already exists",
  ],
  ["", "Remote kernel command failed (exit 1)."],
  [
    "SSH operation failed (1): Python is not installed",
    "SSH operation failed (1): Python is not installed",
  ],
])("preserves non-SSH setup diagnostics: %s", async (stderr, message) => {
  mockExec({
    exit_code: 1,
    stdout: "",
    stderr,
  });
  await expect(setupRemoteKernel("project", config)).rejects.toEqual(
    Error(message),
  );
});

it("preserves transport errors instead of treating them as SSH failures", async () => {
  const error = Error("Project connection closed");
  (webapp_client.project_client.exec as jest.Mock).mockImplementation(
    ({ args }) =>
      args[0] === "--version"
        ? Promise.resolve({ stdout: "0.17.0" })
        : Promise.reject(error),
  );
  await expect(probeRemoteKernel("project", "gpu")).rejects.toBe(error);
});

it("normalizes long environment names while retaining suffixes and existing semantics", () => {
  const padding = "-".repeat(100_000);
  expect(
    suggestedEnvironment(`${padding}Student@GPU${padding}`, "python", []),
  ).toBe("student-gpu-python");
  expect(suggestedEnvironment(padding, "pytorch-cu128", [])).toBe("remote-gpu");
  expect(suggestedEnvironment(`CPU${padding}GPU`, "python", [])).toBe(
    `cpu${"-".repeat(67)}-python`,
  );
  expect(suggestedEnvironment("--A__B--C--", "python", [])).toBe(
    "a__b--c-python",
  );
});

it("uses project-scoped execution with separate arguments and no shell", async () => {
  (webapp_client.project_client.exec as jest.Mock).mockResolvedValue({
    stdout: '{"kernel":"reflect-gpu"}',
  });
  expect(await setupRemoteKernel("project", config)).toBe("reflect-gpu");
  expect(webapp_client.project_client.exec).toHaveBeenCalledWith(
    expect.objectContaining({
      project_id: "project",
      bash: false,
      command: "reflect",
      args: remoteKernelSetupArgs(config),
    }),
  );
});

it.each([
  { ...config, name: "../escape" },
  { ...config, host: "-oProxyCommand=bad" },
  { ...config, host: "user@host\nother" },
  { ...config, python: "python3" },
])("rejects invalid setup fields", (value) => {
  expect(() => remoteKernelSetupArgs(value)).toThrow();
});

it("registers any language using a kernelspec, not a Python recipe", () => {
  const args = remoteKernelSetupArgs({
    ...config,
    kernel: "/opt/sagejs/kernel.json",
  });
  expect(args).toEqual(
    expect.arrayContaining(["--kernel", "/opt/sagejs/kernel.json"]),
  );
  expect(args).not.toContain("--recipe");
  expect(() =>
    remoteKernelSetupArgs({ ...config, kernel: "relative/kernel.json" }),
  ).toThrow();
  expect(() =>
    remoteKernelSetupArgs({
      ...config,
      kernel: "/kernel.json",
      python: "/bin/python",
    }),
  ).toThrow();
});

it("avoids unknown and incompatible environment names and reuses matching recipes", () => {
  expect(
    suggestedEnvironment("student@gpu", "pytorch-cu128", [
      { name: "student-gpu-gpu", recipe: null },
      { name: "student-gpu-gpu-2", recipe: "python" },
      { name: "student-gpu-gpu-3", recipe: "pytorch-cu128" },
    ]),
  ).toBe("student-gpu-gpu-3");
});

describe("parseRemoteKernelProgress", () => {
  it("reads the steps written so far, skipping a partial last line", () => {
    const { parseRemoteKernelProgress } = jest.requireActual(
      "./remote-kernel-service",
    );
    expect(
      parseRemoteKernelProgress(
        '{"step":"uv","message":"Installing uv","at":1}\n' +
          '{"step":"torch","message":"Installing PyTorch","at":2}\n' +
          '{"step":"gpu-te',
      ).map((event) => event.step),
    ).toEqual(["uv", "torch"]);
    expect(parseRemoteKernelProgress("")).toEqual([]);
    // whatever is in the file, only a bounded part is shown
    const line = JSON.stringify({ step: "s", message: "m".repeat(5_000) });
    const events = parseRemoteKernelProgress(`${line}\n`.repeat(500));
    expect(events).toHaveLength(40);
    expect(events[0].message).toHaveLength(300);
  });
});

describe("setup progress", () => {
  afterEach(() => jest.useRealTimers());

  function execWith(helpText: string, progressText: string) {
    let setupArgs: string[] = [];
    let finishSetup!: () => void;
    (webapp_client.project_client.exec as jest.Mock).mockImplementation(
      async ({ command, args }) => {
        if (command === "reflect" && args.includes("--help")) {
          return { stdout: helpText, exit_code: 0 };
        }
        if (command === "tail") return { stdout: progressText, exit_code: 0 };
        if (command === "rm") return { stdout: "", exit_code: 0 };
        setupArgs = args;
        await new Promise<void>((resolve) => (finishSetup = resolve));
        return { stdout: '{"kernel":"reflect-gpu"}', exit_code: 0 };
      },
    );
    return { args: () => setupArgs, finish: () => finishSetup() };
  }

  it("reads the steps from reflect's progress file while the setup runs", async () => {
    jest.useFakeTimers();
    const exec = execWith(
      "  --progress-file <path>  append one JSON line per setup step",
      '{"step":"torch","message":"Installing PyTorch","at":1}\n',
    );
    const seen: string[][] = [];
    const done = setupRemoteKernel("project-progress", config, (events) =>
      seen.push(events.map((e) => e.step)),
    );
    await jest.advanceTimersByTimeAsync(2000);
    expect(exec.args()).toContain("--progress-file");
    expect(seen.at(-1)).toEqual(["torch"]);
    exec.finish();
    await expect(done).resolves.toBe("reflect-gpu");
    // only the end of the file is read
    expect(
      (webapp_client.project_client.exec as jest.Mock).mock.calls.find(
        ([{ command }]) => command === "tail",
      )[0].args,
    ).toEqual(["-c", "32768", expect.stringMatching(/^\/tmp\/cocalc-/)]);
    // the progress file is removed afterwards
    expect(webapp_client.project_client.exec).toHaveBeenCalledWith(
      expect.objectContaining({ command: "rm" }),
    );
  });

  it("(control) an older reflect gets no progress option", async () => {
    const exec = execWith("  --recipe <recipe>  python or pytorch-cu128", "");
    const done = setupRemoteKernel("project-old", config, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    exec.finish();
    await expect(done).resolves.toBe("reflect-gpu");
    expect(exec.args()).not.toContain("--progress-file");
  });
});

describe("vmAnswersSsh", () => {
  it("runs a non-interactive ssh to the alias in the project", async () => {
    const exec = webapp_client.project_client.exec as jest.Mock;
    exec.mockReset();
    exec.mockResolvedValueOnce({ exit_code: 0, stdout: "", stderr: "" });
    await expect(vmAnswersSsh("p", "norway-a4000")).resolves.toBe(true);
    expect(exec).toHaveBeenLastCalledWith(
      expect.objectContaining({
        project_id: "p",
        command: "ssh",
        args: [
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=10",
          "norway-a4000",
          "true",
        ],
        bash: false,
      }),
    );
    // not reachable yet (e.g. the "VM is not running" entry), or exec failed
    exec.mockResolvedValueOnce({ exit_code: 255, stdout: "", stderr: "x" });
    await expect(vmAnswersSsh("p", "norway-a4000")).resolves.toBe(false);
    exec.mockRejectedValueOnce(new Error("timeout"));
    await expect(vmAnswersSsh("p", "norway-a4000")).resolves.toBe(false);
    // never an ssh option
    await expect(vmAnswersSsh("p", "-oProxyCommand=x")).resolves.toBe(false);
    expect(exec).toHaveBeenCalledTimes(3);
    // a changed host key is told apart from "not reachable yet"
    exec.mockResolvedValueOnce({
      exit_code: 255,
      stdout: "",
      stderr:
        "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.",
    });
    await expect(checkVmSsh("p", "gpu-test")).resolves.toBe("host-key-changed");
    exec.mockResolvedValueOnce({
      exit_code: 255,
      stdout: "",
      stderr: "Connection timed out",
    });
    await expect(checkVmSsh("p", "gpu-test")).resolves.toBe("unreachable");
  });

  it("names the old host key as known_hosts does: by the VM's host name", () => {
    expect(
      vmHostKeyChangedMessage({
        name: "gpu",
        public_hostname: "VM-0123.example.com",
      }),
    ).toMatch(/ssh-keygen -R vm-0123\.example\.com$/);
  });
});

describe("the user's other VMs", () => {
  const compute = webapp_client.conat_client.hub.compute as any;
  const vm = (id: string, extra = {}) => ({
    id,
    name: id,
    owner_account_id: "me",
    state: "stopped",
    ...extra,
  });

  it("are the user's own live VMs this project isn't connected to", async () => {
    compute.listVms.mockResolvedValue([
      vm("connected"),
      vm("other"),
      vm("theirs", { owner_account_id: "someone-else" }),
      vm("gone", { deleted_at: "2026-12-01" }),
      vm("deleting", { state: "deleting" }),
      vm("project-vm", { project_id: "p" }),
    ]);
    const others = await listOtherKernelVms("p", [vm("connected")] as any);
    expect(others.map((x) => x.id)).toEqual(["other"]);
  });

  it("connecting one authorizes the project's deploy key on it and waits until the project lists it", async () => {
    (readProjectDeployPublicKey as jest.Mock).mockResolvedValue(
      "ssh-ed25519 AAAA project",
    );
    compute.grantVmProjectAccess.mockResolvedValue({ state: "pending" });
    compute.listProjectVms
      .mockResolvedValueOnce([])
      // listed, but the project's SSH config isn't written yet
      .mockResolvedValueOnce([
        vm("other", { state: "ready", project_access_state: "pending" }),
      ])
      .mockResolvedValue([
        vm("other", { state: "ready", project_access_state: "ready" }),
      ]);
    jest.useFakeTimers();
    try {
      const pending = connectKernelVmToProject("p", vm("other") as any);
      await jest.advanceTimersByTimeAsync(4000);
      await expect(pending).resolves.toMatchObject({
        id: "other",
        state: "ready",
        project_access_state: "ready",
      });
    } finally {
      jest.useRealTimers();
    }
    expect(compute.grantVmProjectAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        id_or_name: "other",
        project_id: "p",
        ssh_public_key: "ssh-ed25519 AAAA project",
      }),
    );
    // (control) the project already had a deploy key: none was generated
    expect(
      webapp_client.conat_client.hub.projects.generateProjectSshKeySecret,
    ).not.toHaveBeenCalled();
  });
});
