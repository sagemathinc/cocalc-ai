import podman, { execFilePodman } from "./command";
import { setPodmanPinnedRuntime } from "./launch-policy";
import { mintPodmanLaunchPolicy } from "./launch-policy-mint";
import { mintPodmanLauncher } from "./launcher-mint";

// Tests of the wrapper itself: launches carry a policy, as from the gate.
const policy = (verb: "run" | "create") =>
  mintPodmanLaunchPolicy({ kind: "project", verb, usernsArgs: [] });

const executeCodeMock = jest.fn();
const podmanEnvMock = jest.fn(() => ({
  XDG_RUNTIME_DIR: "/tmp/podman-test-runtime",
  CONTAINERS_CGROUP_MANAGER: "cgroupfs",
}));

jest.mock("@cocalc/backend/execute-code", () => ({
  executeCode: (...args: any[]) => executeCodeMock(...args),
}));

jest.mock("./env", () => ({
  podmanEnv: () => podmanEnvMock(),
}));

jest.mock("@cocalc/backend/logger", () => () => ({
  debug: jest.fn(),
  warn: jest.fn(),
}));

const stalePodmanStderr = [
  'time="2026-04-08T15:48:28Z" level=warning msg="The cgroupv2 manager is set to systemd but there is no systemd user session available"',
  'time="2026-04-08T15:48:28Z" level=warning msg="For using systemd, you may need to log in using a user session"',
  'time="2026-04-08T15:48:28Z" level=warning msg="Alternatively, you can enable lingering with: `loginctl enable-linger 1002` (possibly as root)"',
  'time="2026-04-08T15:48:28Z" level=warning msg="Falling back to --cgroup-manager=cgroupfs"',
  'time="2026-04-08T15:48:28Z" level=error msg="invalid internal status, try resetting the pause process with "podman system migrate": could not find any running process: no such process"',
].join("\n");

const stalePodmanShortStderr = [
  'time="2026-04-08T16:14:33Z" level=warning msg="The cgroupv2 manager is set to systemd but there is no systemd user session available"',
  'time="2026-04-08T16:14:33Z" level=warning msg="Falling back to --cgroup-manager=cgroupfs"',
  'time="2026-04-08T16:14:33Z" level=error msg="invalid internal status, try resetting the pause process with "podman system migrate""',
].join("\n");

describe("podman command wrapper", () => {
  beforeEach(() => {
    executeCodeMock.mockReset();
    podmanEnvMock.mockClear();
  });

  it("retries once after podman stale pause-process errors in raw stderr", async () => {
    executeCodeMock
      .mockResolvedValueOnce({
        stdout: "",
        stderr: stalePodmanStderr,
        exit_code: 1,
      })
      .mockResolvedValueOnce({
        stdout: "stopped abc\n",
        stderr: "",
        exit_code: 0,
      })
      .mockResolvedValueOnce({
        stdout: "container-id\n",
        stderr: "",
        exit_code: 0,
      });

    const result = await podman(["run", "--rm", "example"], {
      timeout: 30,
      policy: policy("run"),
    });

    expect(result).toEqual({
      stdout: "container-id\n",
      stderr: "",
      exit_code: 0,
    });
    expect(executeCodeMock).toHaveBeenCalledTimes(3);
    expect(executeCodeMock.mock.calls[0][0]).toMatchObject({
      command: "podman",
      args: ["run", "--rm", "example"],
      err_on_exit: false,
      env: {
        XDG_RUNTIME_DIR: "/tmp/podman-test-runtime",
        CONTAINERS_CGROUP_MANAGER: "cgroupfs",
      },
    });
    expect(executeCodeMock.mock.calls[1][0]).toMatchObject({
      command: "podman",
      args: ["system", "migrate"],
      err_on_exit: true,
    });
    expect(executeCodeMock.mock.calls[2][0]).toMatchObject({
      command: "podman",
      args: ["run", "--rm", "example"],
      err_on_exit: false,
    });
  });

  it("retries when podman emits the shorter stale pause-process signature", async () => {
    executeCodeMock
      .mockResolvedValueOnce({
        stdout: "",
        stderr: stalePodmanShortStderr,
        exit_code: 1,
      })
      .mockResolvedValueOnce({
        stdout: "",
        stderr: "",
        exit_code: 0,
      })
      .mockResolvedValueOnce({
        stdout: "container-id\n",
        stderr: "",
        exit_code: 0,
      });

    const result = await podman(["run", "--rm", "example"], {
      timeout: 30,
      policy: policy("run"),
    });

    expect(result).toEqual({
      stdout: "container-id\n",
      stderr: "",
      exit_code: 0,
    });
    expect(executeCodeMock.mock.calls[1][0]).toMatchObject({
      command: "podman",
      args: ["system", "migrate"],
    });
  });

  it("does not retry unrelated podman failures", async () => {
    executeCodeMock.mockResolvedValueOnce({
      stdout: "",
      stderr: "boom",
      exit_code: 125,
    });

    await expect(podman(["ps", "-a"], { timeout: 30 })).rejects.toMatch("boom");
    expect(executeCodeMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the end of long stderr and shortens long argument lists", async () => {
    const stderr = `${"w".repeat(5000)}\nError: the real cause`;
    executeCodeMock.mockResolvedValueOnce({
      stdout: "",
      stderr,
      exit_code: 125,
    });

    let err = "";
    try {
      await podman(["create", ...Array(2000).fill("-e X=1")], {
        timeout: 30,
        policy: policy("create"),
      });
    } catch (e) {
      err = `${e}`;
    }
    expect(err).toContain("exited with nonzero code 125");
    expect(err).toContain("Error: the real cause'");
    expect(err).toContain(`characters omitted]`);
    expect(err.startsWith("command ''podman' (args=create -e X=1")).toBe(true);
    expect(err.length).toBeLessThan(10000);
  });

  it("runs Podman through a pre-exec launcher when requested", async () => {
    executeCodeMock.mockResolvedValueOnce({
      stdout: "container-id\n",
      stderr: "",
      exit_code: 0,
    });

    await podman(["run", "example"], {
      policy: policy("run"),
      timeout: 30,
      launcher: mintPodmanLauncher("bash", [
        "-c",
        'prepare; exec podman "$@"',
        "launcher",
      ]),
    });

    expect(executeCodeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "bash",
        args: ["-c", 'prepare; exec podman "$@"', "launcher", "run", "example"],
      }),
    );
  });
});

describe("the pinned runtime (separate hosts)", () => {
  const P = "/usr/local/libexec/cocalc/crun";
  beforeEach(() => {
    executeCodeMock.mockReset();
    executeCodeMock.mockResolvedValue({ stdout: "", stderr: "", exit_code: 0 });
  });
  afterEach(() => setPodmanPinnedRuntime(undefined));

  it("a start runs as `podman --runtime P start`, so the cleanup names P", async () => {
    setPodmanPinnedRuntime(P);
    await podman(["start", "project-x"]);
    expect(executeCodeMock.mock.calls[0][0].args).toEqual([
      "--runtime",
      P,
      "start",
      "project-x",
    ]);
  });

  it("unpinned (keep-id), the start argv is byte-identical", async () => {
    await podman(["start", "project-x"]);
    expect(executeCodeMock.mock.calls[0][0].args).toEqual([
      "start",
      "project-x",
    ]);
  });
});

describe("launchers and environment", () => {
  it("refuses a launcher project-runner didn't make", async () => {
    await expect(
      podman(["ps"], {
        launcher: { command: "bash", argsPrefix: ["-c", "evil"] } as any,
      }),
    ).rejects.toThrow(/only project-runner's launchers/);
  });

  it("refuses caller overrides of where podman finds its configuration", () => {
    for (const key of [
      "CONTAINERS_CONF",
      "PODMAN_USERNS",
      "HOME",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "CONTAINER_HOST",
      "CONTAINER_CONNECTION",
    ])
      expect(() =>
        execFilePodman(["ps"], { env: { [key]: "/elsewhere" } }, () => {}),
      ).toThrow(/can't be set by the caller/);
  });
});
