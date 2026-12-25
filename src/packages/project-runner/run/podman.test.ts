const mockPodman = jest.fn();
const mockExecuteCode = jest.fn();
const mockGetConmonContainerProcesses = jest.fn();
const mockGetConmonContainerProcessLists = jest.fn();
const mockUnmountAll = jest.fn();
const mockFileServerClient = jest.fn();
const mockPodmanLimits = jest.fn(async () => [] as string[]);
const mockProjectCgroupLimitsFromPodmanArgs = jest.fn(() => ({
  memory_max: "max",
  memory_high: "max",
  memory_low: "0",
  memory_swap_max: "max",
  pids_max: "max",
  cpu_max_quota: "max",
  cpu_max_period: "100000",
  cpu_weight: "100",
  io_weight: "100",
}));
const mockConfiguredContainerRuntimeCurrent = jest.fn<string | undefined, []>(
  () => undefined,
);
let processKillSpy: jest.SpyInstance;

jest.mock("@cocalc/backend/logger", () => {
  const factory = () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  });
  return {
    __esModule: true,
    default: factory,
    getLogger: factory,
  };
});

jest.mock("@cocalc/backend/podman", () => ({
  mountArg: jest.fn(() => ""),
  podman: (...args: any[]) => mockPodman(...args),
  // the wrapper runs podman through executeCode
  executePodman: (args: string[], opts: any = {}) =>
    mockExecuteCode({ command: "podman", args, ...opts }),
}));

jest.mock("@cocalc/backend/execute-code", () => ({
  executeCode: (...args: any[]) => mockExecuteCode(...args),
}));

// not "virtual": that has a name of its own, which isn't used if another test
// file loaded ./podman before in the same worker
jest.mock("@cocalc/backend/podman/conmon", () => ({
  getConmonContainerProcesses: (...args: any[]) =>
    mockGetConmonContainerProcesses(...args),
  getConmonContainerProcessLists: (...args: any[]) =>
    mockGetConmonContainerProcessLists(...args),
}));

jest.mock("@cocalc/backend/podman/env", () => ({
  configuredContainerRuntimeCurrent: () =>
    mockConfiguredContainerRuntimeCurrent(),
  podmanEnv: jest.fn(() => ({})),
}));

jest.mock("@cocalc/backend/get-port", () => ({
  __esModule: true,
  default: jest.fn(async () => 12345),
}));

jest.mock("./mounts", () => ({
  COCALC_LIB: "/lib",
  COCALC_RUNTIME_LIB: "/runtime-lib",
  DEFAULT_PROJECT_TOOLS: "/tools",
  PROJECT_BUNDLE_MOUNT_POINT: "/bundle",
  PROJECT_BUNDLES_MOUNT_POINT: "/bundles",
  projectBundleBinPathPrefix: jest.fn(() => "/bundle/bin"),
  nodePath: "/usr/bin/node",
  getCoCalcMounts: jest.fn(() => ({})),
  COCALC_SRC: "/tmp/cocalc-src",
}));

jest.mock("./util", () => ({
  ensureConfFilesExists: jest.fn(),
  setupDataPath: jest.fn(),
  writeSecretToken: jest.fn(),
}));

jest.mock("./env", () => ({
  DEFAULT_PROJECT_PROXY_PORT: "9000",
  getEnvironment: jest.fn(() => ({})),
}));

jest.mock("./filesystem", () => ({
  fileServerClient: (...args: any[]) => mockFileServerClient(...args),
  setQuota: jest.fn(),
}));

const mockDetachLeftovers = jest.fn(async (..._args: any[]) => {});
const mockUnmountOne = jest.fn(async (..._args: any[]) => {});
const mockHeldLeases = jest.fn((..._args: any[]) => 0);
const mockRetainLease = jest.fn(async (..._args: any[]) => true);
jest.mock("./rootfs", () => ({
  detachLeftovers: (...args: any[]) => mockDetachLeftovers(...args),
  heldLeases: (...args: any[]) => mockHeldLeases(...args),
  retainLease: (...args: any[]) => mockRetainLease(...args),
  mount: jest.fn(),
  unmount: (...args: any[]) => mockUnmountOne(...args),
  unmountAll: (...args: any[]) => mockUnmountAll(...args),
}));

// Separate-runtime-uid starts: the host's decision, the helper's views and
// the view sources are replaced here; everything else is the real module.
let mockRuntimeIdentity: any;
let mockViewSources: Record<string, string> | undefined;
let mockMountinfo: string | undefined;
const mockMountProjectView = jest.fn();
const mockHardenProjectDataRoot = jest.fn(async () => {});
const mockProjectHasViews = jest.fn(async () => false);
const mockUmountProjectViews = jest.fn(async () => {});
const mockViewCurrent = jest.fn(async (..._args: any[]) => true);

// the runtime uid monitor reads the real /proc: not in these tests
// The pinned-runtime checks read the host's files and /proc: here they are
// stubs (oci-runtime.test.ts tests them), recording what the start asked.
import { grantStopPermit } from "@cocalc/conat/project/runner/stop-permits";
import { OCI_RUNTIME_PATH, OciRuntimeUnavailableError } from "./oci-runtime";
const mockRequireOciRuntime = jest.fn(async (..._args: any[]) => {});
const mockVerifyStartedRuntime = jest.fn(async (..._args: any[]) => ({
  matched: true,
}));
jest.mock("./oci-runtime", () => ({
  ...jest.requireActual("./oci-runtime"),
  requireOciRuntimeForStart: (...args: any[]) => mockRequireOciRuntime(...args),
  verifyStartedRuntime: (...args: any[]) => mockVerifyStartedRuntime(...args),
}));
jest.mock("./runtime-uid-monitor", () => ({
  scheduleRuntimeUidCheck: jest.fn(),
}));

jest.mock("./runtime-host", () => {
  const actual = jest.requireActual("./runtime-host");
  return {
    ...actual,
    projectViewSource: (project_id: string, kind: string) =>
      mockViewSources?.[kind] ?? actual.projectViewSource(project_id, kind),
    readMountinfo: async () => mockMountinfo ?? (await actual.readMountinfo()),
    runtimeIdentityForStart: async (...args: any[]) =>
      mockRuntimeIdentity ?? (await actual.runtimeIdentityForStart(...args)),
    mountProjectView: (...args: any[]) => mockMountProjectView(...args),
    hardenProjectDataRoot: (...args: any[]) =>
      mockHardenProjectDataRoot(...args),
    projectHasViews: (...args: any[]) => mockProjectHasViews(...args),
    umountProjectViews: (...args: any[]) => mockUmountProjectViews(...args),
    projectViewCurrent: (...args: any[]) => mockViewCurrent(...args),
  };
});

jest.mock("./limits", () => ({
  podmanLimits: (...args: any[]) => mockPodmanLimits(...args),
  projectCgroupLimitsFromPodmanArgs: (...args: any[]) =>
    mockProjectCgroupLimitsFromPodmanArgs(...args),
  withoutPodmanCgroupLimits: (args: string[]) => args,
}));

jest.mock("./startup-scripts", () => ({
  writeStartupScripts: jest.fn(),
}));

jest.mock("./conat-client", () => ({
  getConatClient: jest.fn(),
}));

const mockLroProgress = jest.fn();
jest.mock("@cocalc/conat/lro/progress", () => ({
  lroProgress: (...args: any[]) => mockLroProgress(...args),
}));

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import getPort from "@cocalc/backend/get-port";
import { mountArg } from "@cocalc/backend/podman";
import { mount as mountRootFs } from "./rootfs";
import { projectViewPath, runtimeUidModeReport } from "./runtime-host";
import { PROJECT_SECCOMP_HOST_ROOT } from "./project-seccomp";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  acquireSeparateSandbox,
  adoptSeparateBrowser,
  BrowserNotSeparateError,
  browserHolderCount,
  proveSeparateBrowser,
  type BrowserProofDeps,
  separateBrowserProven,
  releaseSeparateBrowser,
  releaseSeparateSandbox,
  runSeparateBrowser,
  sandboxHolderCount,
  separateBrowserHolds,
  cleanupProjectSecretsHostPath,
  cleanupStaleProjectContainers,
  cleanupStaleProjectSecretsHostPaths,
  containerConatHostArgs,
  getAll,
  projectSecretsHostPath,
  PROJECT_SECRETS_HOST_ROOT,
  reconcileProjectCgroup,
  reconcileProjectNetworkLimits,
  refreshProjectSecretsHostPath,
  resolveHostContainersInternalAddress,
  podmanRuntimeArgs,
  projectBrowserRunHostPath,
  projectContainersGone,
  redactConfigurationForLog,
  start,
  state,
  projectLifecycleBusy,
  stop,
  verifyProjectContainerInPool,
  writeProjectSecretsHostPath,
} from "./podman";

describe("project-runner Podman runtime selection", () => {
  // keep-id hosts keep exactly today's chain (the pinned runtime is only
  // for separate hosts)
  it("takes COCALC_PODMAN_RUNTIME as given, and default as no --runtime", async () => {
    try {
      process.env.COCALC_PODMAN_RUNTIME = "/opt/x/crun";
      await expect(podmanRuntimeArgs()).resolves.toEqual([
        "--runtime",
        "/opt/x/crun",
      ]);
      process.env.COCALC_PODMAN_RUNTIME = "runc";
      await expect(podmanRuntimeArgs()).resolves.toEqual(["--runtime", "runc"]);
      process.env.COCALC_PODMAN_RUNTIME = "default";
      await expect(podmanRuntimeArgs()).resolves.toEqual([]);
    } finally {
      delete process.env.COCALC_PODMAN_RUNTIME;
    }
  });

  it("uses crun from the active CoCalc container runtime", async () => {
    const current = await mkdtemp("/tmp/cocalc-container-runtime-");
    try {
      await mkdir(`${current}/bin`);
      await writeFile(`${current}/bin/crun`, "#!/bin/sh\n", { mode: 0o755 });
      mockConfiguredContainerRuntimeCurrent.mockReturnValue(current);

      await expect(podmanRuntimeArgs()).resolves.toEqual([
        "--runtime",
        `${current}/bin/crun`,
      ]);
    } finally {
      mockConfiguredContainerRuntimeCurrent.mockReturnValue(undefined);
      await rm(current, { recursive: true, force: true });
    }
  });
});

describe("project-runner Podman host alias resolution", () => {
  afterEach(() => {
    delete process.env.COCALC_PROJECT_RUNNER_PASTA_HOST_ALIAS_ADDR;
    delete process.env.COCALC_PROJECT_RUNNER_SLIRP_CONAT_HOST;
  });

  it("resolves the configured pasta host address", async () => {
    process.env.COCALC_PROJECT_RUNNER_PASTA_HOST_ALIAS_ADDR = "10.206.0.1";
    await expect(
      resolveHostContainersInternalAddress("--network=pasta:--map-gw"),
    ).resolves.toBe("10.206.0.1");
  });

  it("resolves the slirp host gateway", async () => {
    await expect(
      resolveHostContainersInternalAddress(
        "--network=slirp4netns:allow_host_loopback=true",
      ),
    ).resolves.toBe("10.0.2.2");
  });

  it("does not expose a host alias without container networking", async () => {
    await expect(
      resolveHostContainersInternalAddress("--network=none"),
    ).resolves.toBeUndefined();
  });
  it("points an ephemeral container's conat at the host, like the project container", async () => {
    process.env.COCALC_PROJECT_RUNNER_PASTA_HOST_ALIAS_ADDR = "10.206.0.1";
    const env: Record<string, string> = {
      CONAT_SERVER: "http://host.containers.internal:9102",
    };
    await expect(
      containerConatHostArgs("--network=pasta:--map-gw", env),
    ).resolves.toEqual(["--add-host", "host.containers.internal:10.206.0.1"]);
    expect(env.CONAT_SERVER).toBe("http://10.206.0.1:9102/");
    const slirp: Record<string, string> = {
      CONAT_SERVER: "http://host.containers.internal:9102",
    };
    await expect(
      containerConatHostArgs("--network=slirp4netns", slirp),
    ).resolves.toEqual([]);
    expect(slirp.CONAT_SERVER).toBe("http://10.0.2.2:9102/");
    const other: Record<string, string> = {
      CONAT_SERVER: "http://conat.example:9102",
    };
    await expect(
      containerConatHostArgs("--network=pasta:--map-gw", other),
    ).resolves.toEqual([]);
    expect(other.CONAT_SERVER).toBe("http://conat.example:9102");
  });
});

function mockProjectStartPodman(project_id: string) {
  const name = `project-${project_id}`;
  mockPodman.mockImplementation(async (args: string[]) => {
    if (
      args[0] === "inspect" &&
      args.includes(
        "{{.State.Running}}|{{.State.Pid}}|{{.State.ConmonPid}}|{{.NetworkSettings.SandboxKey}}|{{.OCIRuntime}}",
      ) &&
      args.includes(name)
    ) {
      return { stdout: "true|4242|4241|\n" };
    }
    if (
      args[0] === "inspect" &&
      args.includes("{{.State.Pid}}") &&
      args.includes(name)
    ) {
      return { stdout: "4242\n" };
    }
    if (
      args[0] === "ps" &&
      args.includes(`name=${name}`) &&
      args.includes("{{.Names}} {{.State}}")
    ) {
      return { stdout: `${name} running\n` };
    }
    return { stdout: "" };
  });
}

// A project stops its browser containers first (podman refuses to remove a
// project's container while a browser shares its network): none here.
function noBrowserContainers() {
  mockPodman.mockResolvedValueOnce({ stdout: "" });
}

describe("project-runner podman orphan fallback", () => {
  const project1 = "11111111-1111-4111-8111-111111111111";
  const project2 = "22222222-2222-4222-8222-222222222222";

  beforeEach(() => {
    jest.clearAllMocks();
    mockUnmountAll.mockResolvedValue(undefined);
    mockExecuteCode.mockResolvedValue({ stdout: "", exit_code: 0 });
    mockGetConmonContainerProcessLists.mockResolvedValue(new Map());
    mockFileServerClient.mockReturnValue({
      beginRestoreStaging: jest.fn(async () => null),
    });
    delete process.env.COCALC_SHARED_SCRATCH_ENABLED;
    delete process.env.COCALC_SHARED_SCRATCH_HOST_MOUNT;
    delete process.env.COCALC_SHARED_SCRATCH_PROJECT_MOUNT;
    processKillSpy = jest.spyOn(process, "kill").mockImplementation(() => true);
  });

  afterEach(() => {
    processKillSpy.mockRestore();
  });

  it("reapplies project cgroup limits without restarting the container", async () => {
    mockPodmanLimits.mockResolvedValue(["--memory=2000000000"]);
    mockProjectCgroupLimitsFromPodmanArgs.mockReturnValue({
      memory_max: "2000000000",
      memory_high: "max",
      memory_low: "1600000000",
      memory_swap_max: "0",
      pids_max: "4096",
      cpu_max_quota: "max",
      cpu_max_period: "100000",
      cpu_weight: "100",
      io_weight: "100",
    });
    mockGetConmonContainerProcessLists.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          [
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 400,
              child_pids: [401],
            },
          ],
        ],
      ]),
    );

    await expect(
      reconcileProjectCgroup({
        project_id: project1,
        config: { memory: 2_000_000_000 },
        force: true,
      }),
    ).resolves.toMatchObject({ status: "repaired" });

    expect(mockExecuteCode).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "sudo",
        args: expect.arrayContaining([
          "attach-project-cgroup",
          project1,
          "2000000000",
          "0",
        ]),
      }),
    );
    expect(mockExecuteCode).not.toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.arrayContaining(["finish-project-startup-cgroup"]),
      }),
    );
    expect(mockPodman).not.toHaveBeenCalledWith(
      expect.arrayContaining(["rm", `project-${project1}`]),
      expect.anything(),
    );
  });

  // PR S (OOM Phase 0): the REAL limits translation gives a project with no
  // swap allowance memory.swap.max = 0, in the helper's swap position, both on
  // reconcile and at startup (podman itself runs with --cgroups=disabled).
  async function withRealLimits<T>(fn: () => Promise<T>): Promise<T> {
    const actual = jest.requireActual("./limits");
    const podmanLimitsImpl = mockPodmanLimits.getMockImplementation();
    const cgroupLimitsImpl =
      mockProjectCgroupLimitsFromPodmanArgs.getMockImplementation();
    mockPodmanLimits.mockImplementation(actual.podmanLimits);
    mockProjectCgroupLimitsFromPodmanArgs.mockImplementation(
      actual.projectCgroupLimitsFromPodmanArgs,
    );
    try {
      return await fn();
    } finally {
      mockPodmanLimits.mockImplementation(podmanLimitsImpl!);
      mockProjectCgroupLimitsFromPodmanArgs.mockImplementation(
        cgroupLimitsImpl!,
      );
    }
  }

  it("reconciles a project with no swap allowance to memory.swap.max 0", async () => {
    mockGetConmonContainerProcessLists.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          [
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 400,
              child_pids: [401],
            },
          ],
        ],
      ]),
    );
    await withRealLimits(async () => {
      await expect(
        reconcileProjectCgroup({
          project_id: project1,
          config: { memory: 2_000_000_000, swap: false },
          force: true,
        }),
      ).resolves.toMatchObject({ status: "repaired" });
    });
    const attach = mockExecuteCode.mock.calls
      .map(([opts]) => opts)
      .find((opts) => opts?.args?.[2] === "attach-project-cgroup");
    expect(attach).toBeDefined();
    // args: -n, helper, attach-project-cgroup, project, sandbox, memory.max,
    // memory.high, memory.low, memory.swap.max, ...
    expect(attach.args.slice(3, 9)).toEqual([
      project1,
      expect.any(String),
      "2000000000",
      "max",
      "1600000000",
      "0",
    ]);
  });

  it("reconciles network containment once at host scope", async () => {
    mockGetConmonContainerProcessLists.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          [
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 400,
              child_pids: [401],
            },
          ],
        ],
      ]),
    );

    await reconcileProjectNetworkLimits();

    expect(mockExecuteCode).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "sudo",
        args: [
          "-n",
          "/usr/local/sbin/cocalc-runtime-storage",
          "reconcile-project-network-limits",
        ],
      }),
    );
  });

  it("rejects a timed-out host network reconciliation", async () => {
    mockExecuteCode.mockResolvedValueOnce({
      stdout: "",
      stderr: "timed out",
      exit_code: null,
    });

    await expect(reconcileProjectNetworkLimits()).rejects.toThrow(
      "failed to reconcile project network containment: timed out",
    );
  });

  it("treats a project as running when podman misses it but conmon sees it", async () => {
    mockPodman.mockResolvedValue({ stdout: "" });
    mockGetConmonContainerProcesses.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          {
            name: `project-${project1}`,
            project_id: project1,
            conmon_pid: 100,
            child_pids: [101],
          },
        ],
      ]),
    );

    await expect(state(project1)).resolves.toBe("running");
  });

  it("includes conmon-only projects in getAll", async () => {
    mockPodman.mockResolvedValue({ stdout: `${project1}\n` });
    mockGetConmonContainerProcesses.mockResolvedValue(
      new Map([
        [
          `project-${project2}`,
          {
            name: `project-${project2}`,
            project_id: project2,
            conmon_pid: 200,
            child_pids: [201],
          },
        ],
      ]),
    );

    await expect(getAll()).resolves.toEqual([project1, project2]);
  });

  it("force-kills an orphaned live project when podman metadata is missing", async () => {
    noBrowserContainers();
    mockPodman
      .mockRejectedValueOnce(new Error("no such container"))
      .mockRejectedValueOnce(new Error("no such container"));
    mockGetConmonContainerProcesses.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          {
            name: `project-${project1}`,
            project_id: project1,
            conmon_pid: 300,
            child_pids: [301],
          },
        ],
      ]),
    );
    mockGetConmonContainerProcessLists.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          [
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 300,
              child_pids: [301],
            },
          ],
        ],
      ]),
    );

    await stop({ project_id: project1 });

    expect(mockExecuteCode).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "podman",
        args: [
          "inspect",
          "--format",
          "{{.State.Pid}} {{.State.ConmonPid}}",
          `project-${project1}`,
        ],
      }),
    );
    expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
      immediate: false,
    });
  });

  it("a start waits for the stop before it, and the project counts as busy until then", async () => {
    let answer!: (value: unknown) => void;
    mockPodman.mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    expect(projectLifecycleBusy(project1)).toBe(false);
    const stopping = stop({ project_id: project1 }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const podmanCalls = mockPodman.mock.calls.length;
    const executeCalls = mockExecuteCode.mock.calls.length;
    expect(podmanCalls).toBeGreaterThan(0);

    const starting = start({ project_id: project1, config: {} as any }).catch(
      () => undefined,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    // the start has done nothing at all yet
    expect(mockPodman.mock.calls.length).toBe(podmanCalls);
    expect(mockExecuteCode.mock.calls.length).toBe(executeCalls);
    expect(projectLifecycleBusy(project1)).toBe(true);

    mockPodman.mockReset();
    mockPodman.mockResolvedValue({ stdout: "" });
    answer({ stdout: "" });
    await Promise.all([stopping, starting]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(projectLifecycleBusy(project1)).toBe(false);
  });

  it("a stop whose permit was withdrawn while it waited does nothing", async () => {
    let answer!: (value: unknown) => void;
    mockPodman.mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    const first = stop({ project_id: project1 }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { permit, withdraw } = grantStopPermit();
    const late = stop({ project_id: project1, permit });
    late.catch(() => undefined);
    withdraw();
    mockPodman.mockReset();
    mockPodman.mockResolvedValue({ stdout: "" });
    answer({ stdout: "" });
    await first;
    const calls = mockPodman.mock.calls.length;
    await expect(late).rejects.toThrow("came too late");
    expect(mockPodman.mock.calls.length).toBe(calls);
  });

  it("force-kills a live project when podman rm reports success but conmon is still alive", async () => {
    noBrowserContainers();
    mockPodman
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ stdout: "" });
    mockGetConmonContainerProcesses
      .mockResolvedValueOnce(
        new Map([
          [
            `project-${project1}`,
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 400,
              child_pids: [401],
            },
          ],
        ]),
      )
      .mockResolvedValueOnce(
        new Map([
          [
            `project-${project1}`,
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 400,
              child_pids: [401],
            },
          ],
        ]),
      );
    mockGetConmonContainerProcessLists.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          [
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 400,
              child_pids: [401],
            },
          ],
        ],
      ]),
    );

    await stop({ project_id: project1 });

    expect(mockPodman).toHaveBeenNthCalledWith(
      1,
      [
        "ps",
        "-a",
        "--format",
        "{{.Names}}",
        "--filter",
        `name=^cocalc-browser-${project1}`,
      ],
      { timeout: 30 },
    );
    expect(mockPodman).toHaveBeenNthCalledWith(2, [
      "container",
      "exists",
      `project-${project1}`,
    ]);
    expect(mockPodman).toHaveBeenNthCalledWith(
      3,
      ["rm", "-f", "-t", "5", `project-${project1}`],
      { timeout: 10 },
    );
    expect(mockPodman).toHaveBeenNthCalledWith(
      4,
      ["rm", "-f", "-t", "5", `project-${project1}`],
      { timeout: 10 },
    );
    expect(mockExecuteCode).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "podman",
        args: [
          "inspect",
          "--format",
          "{{.State.Pid}} {{.State.ConmonPid}}",
          `project-${project1}`,
        ],
      }),
    );
    expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
      immediate: false,
    });
  });

  it("force-kills a live project when podman rm times out and the retry still leaves conmon alive", async () => {
    noBrowserContainers();
    mockPodman
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    mockGetConmonContainerProcesses.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          {
            name: `project-${project1}`,
            project_id: project1,
            conmon_pid: 500,
            child_pids: [501],
          },
        ],
      ]),
    );
    mockGetConmonContainerProcessLists.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          [
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 500,
              child_pids: [501],
            },
          ],
        ],
      ]),
    );

    await stop({ project_id: project1 });

    expect(mockPodman).toHaveBeenNthCalledWith(2, [
      "container",
      "exists",
      `project-${project1}`,
    ]);
    expect(mockPodman).toHaveBeenNthCalledWith(
      3,
      ["rm", "-f", "-t", "5", `project-${project1}`],
      { timeout: 10 },
    );
    expect(mockPodman).toHaveBeenNthCalledWith(
      4,
      ["rm", "-f", "-t", "5", `project-${project1}`],
      { timeout: 10 },
    );
    expect(mockPodman).toHaveBeenNthCalledWith(
      5,
      ["rm", "-f", "-t", "5", `project-${project1}`],
      { timeout: 10 },
    );
    expect(processKillSpy).toHaveBeenCalledWith(500, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(-500, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(501, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(-501, "SIGKILL");
    expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
      immediate: false,
    });
  });

  it("force-kills every duplicate main conmon tree for one project", async () => {
    noBrowserContainers();
    mockPodman
      .mockRejectedValueOnce(new Error("no such container"))
      .mockRejectedValueOnce(new Error("no such container"));
    mockGetConmonContainerProcesses.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          {
            name: `project-${project1}`,
            project_id: project1,
            conmon_pid: 701,
            child_pids: [702],
          },
        ],
      ]),
    );
    mockGetConmonContainerProcessLists.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          [
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 601,
              child_pids: [602],
            },
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 701,
              child_pids: [702],
            },
          ],
        ],
      ]),
    );

    await stop({ project_id: project1 });

    expect(processKillSpy).toHaveBeenCalledWith(601, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(-601, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(602, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(-602, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(701, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(-701, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(702, "SIGKILL");
    expect(processKillSpy).toHaveBeenCalledWith(-702, "SIGKILL");
    expect(mockExecuteCode).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "podman",
        args: [
          "inspect",
          "--format",
          "{{.State.Pid}} {{.State.ConmonPid}}",
          `project-${project1}`,
        ],
      }),
    );
    expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
      immediate: false,
    });
  });

  it("mounts the root-owned node runtime library that bootstrap published", async () => {
    mockProjectStartPodman(project1);
    const libatomic = `/tmp/cocalc-test-libatomic-pub-${project1}`;
    const published = `/tmp/cocalc-test-runtime-libs-pub-${project1}`;
    const compatLibs = `/tmp/cocalc-test-runtime-libs-own-${project1}`;
    await writeFile(libatomic, "host-libatomic");
    await mkdir(published, { recursive: true });
    await writeFile(`${published}/libatomic.so.1`, "host-libatomic");
    process.env.COCALC_NODE_RUNTIME_LIBATOMIC = libatomic;
    process.env.COCALC_NODE_RUNTIME_PUBLISHED_LIBS = published;
    process.env.COCALC_NODE_RUNTIME_COMPAT_LIBS = compatLibs;
    try {
      await start({
        project_id: project1,
        localPath: async () => ({ home: `/tmp/project-${project1}` }),
        config: { image: "docker.io/library/ubuntu:latest" },
      });
      // the published copy serves; no copy of its own
      await expect(stat(compatLibs)).rejects.toThrow();
      // an outdated published copy is not used
      await writeFile(`${published}/libatomic.so.1`, "older-libatomic");
      await start({
        project_id: project1,
        localPath: async () => ({ home: `/tmp/project-${project1}` }),
        config: { image: "docker.io/library/ubuntu:latest" },
      });
      expect(await readFile(`${compatLibs}/libatomic.so.1`, "utf8")).toBe(
        "host-libatomic",
      );
    } finally {
      delete process.env.COCALC_NODE_RUNTIME_LIBATOMIC;
      delete process.env.COCALC_NODE_RUNTIME_PUBLISHED_LIBS;
      delete process.env.COCALC_NODE_RUNTIME_COMPAT_LIBS;
      await rm(libatomic, { force: true }).catch(() => {});
      await rm(published, { force: true, recursive: true }).catch(() => {});
      await rm(compatLibs, { force: true, recursive: true }).catch(() => {});
    }
  });

  it("starts a project with no swap allowance with memory.swap.max 0", async () => {
    mockProjectStartPodman(project1);
    await withRealLimits(async () => {
      await start({
        project_id: project1,
        localPath: async () => ({ home: `/tmp/project-${project1}` }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          memory: 2_000_000_000,
          swap: false,
        },
      });
    });
    const startCall = mockPodman.mock.calls.find(
      ([args]) => args?.[0] === "start" && args?.[1] === `project-${project1}`,
    );
    expect(startCall).toBeDefined();
    const { argsPrefix } = startCall![1].launcher;
    // The launcher script hands "$2".."$12" to the helper after "$1" "$$":
    // memory.max, memory.high, memory.low, memory.swap.max, ...
    expect(argsPrefix[1]).toContain(
      'prepare-project-startup-runtime-cgroup "$1" "$$" "$2" "$3" "$4" "$5"',
    );
    expect(argsPrefix.slice(2, 8)).toEqual([
      "cocalc-project-podman",
      project1,
      "2000000000",
      "max",
      "1600000000",
      "0",
    ]);
  });

  it("uses caller-provided host ports when starting a project", async () => {
    mockProjectStartPodman(project1);
    const libatomic = `/tmp/cocalc-test-libatomic-${project1}`;
    const compatLibs = `/tmp/cocalc-test-runtime-libs-${project1}`;
    await writeFile(libatomic, "test-libatomic");
    await mkdir(compatLibs, { recursive: true });
    const publishedLibatomic = `${compatLibs}/libatomic.so.1`;
    await writeFile(publishedLibatomic, "previous-libatomic");
    const previousLibatomic = await open(publishedLibatomic, "r");
    process.env.COCALC_NODE_RUNTIME_LIBATOMIC = libatomic;
    process.env.COCALC_NODE_RUNTIME_COMPAT_LIBS = compatLibs;

    let status;
    let publishedLibatomicContents: string | undefined;
    let previousLibatomicContents: string | undefined;
    try {
      status = await start({
        project_id: project1,
        localPath: async () => ({
          home: `/tmp/project-${project1}`,
        }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          ssh_port: 30123,
          http_port: 45123,
        },
      });
      publishedLibatomicContents = await readFile(publishedLibatomic, "utf8");
      previousLibatomicContents = await previousLibatomic.readFile({
        encoding: "utf8",
      });
    } finally {
      delete process.env.COCALC_NODE_RUNTIME_LIBATOMIC;
      delete process.env.COCALC_NODE_RUNTIME_COMPAT_LIBS;
      await previousLibatomic.close();
      await rm(libatomic, { force: true }).catch(() => {});
      await rm(compatLibs, { force: true, recursive: true }).catch(() => {});
    }

    expect(publishedLibatomicContents).toBe("test-libatomic");
    expect(previousLibatomicContents).toBe("previous-libatomic");

    expect(getPort).not.toHaveBeenCalled();
    expect(mockPodman).toHaveBeenCalledWith(
      expect.arrayContaining([
        "create",
        "--cgroups=disabled",
        "-p",
        "127.0.0.1:30123:22",
        "-p",
        "127.0.0.1:45123:9000",
        "-e",
        "LD_LIBRARY_PATH=/runtime-lib:/lib",
        "-e",
        expect.stringContaining("COCALC_PROJECT_SSH_START_SCRIPT="),
        "--sshd",
        "--init",
        ".local/share/cocalc/startup.sh",
      ]),
      expect.objectContaining({
        launcher: expect.objectContaining({
          command: "bash",
          argsPrefix: expect.arrayContaining([
            "cocalc-project-podman-create",
            project1,
          ]),
        }),
      }),
    );
    expect(mockPodman).toHaveBeenCalledWith(
      ["start", `project-${project1}`],
      expect.objectContaining({
        launcher: expect.objectContaining({
          command: "bash",
          argsPrefix: expect.arrayContaining([
            expect.stringContaining("prepare-project-startup-runtime-cgroup"),
            "cocalc-project-podman",
            project1,
            "10000",
            "10000",
          ]),
        }),
      }),
    );
    expect(mockPodman).toHaveBeenCalledWith(
      expect.arrayContaining([
        "create",
        "--security-opt",
        expect.stringMatching(/^seccomp=.*cocalc-project-[0-9a-f]{16}\.json$/),
      ]),
      expect.anything(),
    );
    expect(mockExecuteCode).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "sudo",
        args: [
          "-n",
          "/usr/local/sbin/cocalc-runtime-storage",
          "attach-prepared-project-runtime",
          project1,
          "-",
          "4242",
          "4241",
          "100",
          "100",
        ],
      }),
    );
    expect(mockExecuteCode).not.toHaveBeenCalledWith(
      expect.objectContaining({
        command: "sudo",
        args: [
          "-n",
          "/usr/local/sbin/cocalc-runtime-storage",
          "verify-project-pool",
          project1,
          "4242",
        ],
      }),
    );
    expect(status).toMatchObject({
      state: "running",
      ssh_port: 30123,
      http_port: 45123,
    });
  });

  it("fails closed when the container init is outside the project pool", async () => {
    mockPodman.mockResolvedValueOnce({ stdout: "4242\n" });
    mockExecuteCode.mockResolvedValueOnce({
      exit_code: 1,
      stdout: "",
      stderr: "project cgroup verification failed",
    });

    await expect(
      verifyProjectContainerInPool({
        project_id: project1,
        name: `project-${project1}`,
      }),
    ).rejects.toThrow("escaped project cgroup containment");
  });

  it("fails closed when the startup CPU weight cannot be restored", async () => {
    mockProjectStartPodman(project1);
    mockExecuteCode.mockImplementation(async ({ args }) =>
      args?.includes("attach-prepared-project-runtime")
        ? {
            exit_code: 1,
            stdout: "",
            stderr: "unable to restore cpu weight",
          }
        : { exit_code: 0, stdout: "", stderr: "" },
    );

    await expect(
      start({
        project_id: project1,
        localPath: async () => ({
          home: `/tmp/project-${project1}`,
          quota_applied: true,
        }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          ssh_port: 30123,
          http_port: 45123,
        },
      }),
    ).rejects.toThrow("failed to finalize project runtime cgroup");
    expect(mockPodman).toHaveBeenCalledWith(
      ["rm", "-f", "-t", "0", `project-${project1}`],
      { timeout: 10 },
    );
  });

  describe("an earlier stop whose cgroup cleanup was not confirmed", () => {
    const refused = {
      exit_code: 1,
      stdout: "",
      stderr: "Managed job containment unavailable or cleanup unconfirmed\n",
    };
    const lockBusy = {
      exit_code: 1,
      stdout: "",
      stderr: "project cgroup lock timeout\n",
    };
    const ok = { exit_code: 0, stdout: "", stderr: "" };

    function helperCalls(subcommand: string) {
      return mockExecuteCode.mock.calls.filter(([opts]) =>
        opts?.args?.includes(subcommand),
      );
    }

    function startProject() {
      return start({
        project_id: project1,
        localPath: async () => ({
          home: `/tmp/project-${project1}`,
          quota_applied: true,
        }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          ssh_port: 30123,
          http_port: 45123,
          lro_op_id: "op-1",
        },
      });
    }

    function reportedErrors() {
      return mockLroProgress.mock.calls
        .map(([opts]) => opts)
        .filter((opts) => opts?.op_id === "op-1" && opts.error != null)
        .map((opts) => `${opts.error?.message ?? opts.error}`);
    }

    it("retries the cleanup once when the helper call itself rejects", async () => {
      noBrowserContainers();
      let calls = 0;
      mockExecuteCode.mockImplementation(async ({ args }) => {
        if (!args?.includes("cleanup-project-cgroup")) return ok;
        calls += 1;
        if (calls === 1) {
          throw "killed command 'sudo -n cleanup-project-cgroup'";
        }
        return ok;
      });

      await stop({ project_id: project1 });

      expect(helperCalls("cleanup-project-cgroup")).toHaveLength(2);
    });

    it("names a rejected helper call in a failed stop's error without its raw output", async () => {
      noBrowserContainers();
      mockExecuteCode.mockImplementation(async ({ args }) => {
        if (args?.includes("cleanup-project-cgroup")) {
          throw "killed command 'sudo -n cleanup-project-cgroup'";
        }
        return ok;
      });

      const err = await stop({ project_id: project1 }).catch((e) => e);
      expect(err.message).toBe(
        "the project container stopped, but cleanup of the project's processes could not be confirmed (the cleanup did not finish in time); starting the project again retries it",
      );
      expect(err.message).not.toContain("sudo");
      expect(helperCalls("cleanup-project-cgroup")).toHaveLength(2);
    });

    it("names an unrecognized helper failure generically", async () => {
      noBrowserContainers();
      mockExecuteCode.mockImplementation(async ({ args }) =>
        args?.includes("cleanup-project-cgroup")
          ? { exit_code: 1, stdout: "", stderr: "internal helper detail\n" }
          : ok,
      );

      const err = await stop({ project_id: project1 }).catch((e) => e);
      expect(err.message).toContain("(the cleanup helper reported an error)");
      expect(err.message).not.toContain("internal helper detail");
    });

    it("retries the cleanup once when a stop finds the host cgroup lock busy", async () => {
      noBrowserContainers();
      const cleanup = [lockBusy, ok];
      mockExecuteCode.mockImplementation(async ({ args }) =>
        args?.includes("cleanup-project-cgroup") ? cleanup.shift() : ok,
      );

      await stop({ project_id: project1 });

      const calls = helperCalls("cleanup-project-cgroup");
      expect(calls).toHaveLength(2);
      expect(calls[0][0]).toMatchObject({ timeout: 30 });
    });

    it("reports a stop as failed when the cleanup cannot be confirmed", async () => {
      noBrowserContainers();
      mockExecuteCode.mockImplementation(async ({ args }) =>
        args?.includes("cleanup-project-cgroup") ? lockBusy : ok,
      );

      const err = await stop({ project_id: project1 }).catch((e) => e);
      expect(err.message).toBe(
        "the project container stopped, but cleanup of the project's processes could not be confirmed (the host was busy starting or stopping another project); starting the project again retries it",
      );
      expect(helperCalls("cleanup-project-cgroup")).toHaveLength(2);
    });

    it("cleans up and retries a start once when job admission is refused", async () => {
      mockProjectStartPodman(project1);
      const attach = [refused, ok];
      mockExecuteCode.mockImplementation(async ({ args }) =>
        args?.includes("attach-prepared-project-runtime") ? attach.shift() : ok,
      );

      await expect(startProject()).resolves.toMatchObject({
        state: "running",
      });

      const attachCalls = helperCalls("attach-prepared-project-runtime");
      expect(attachCalls).toHaveLength(2);
      expect(attachCalls[0][0]).toMatchObject({ timeout: 30 });
      // The failed first start removed its container and confirmed the
      // cleanup before the second start launched a new one.
      expect(helperCalls("cleanup-project-cgroup")).toHaveLength(1);
      expect(mockPodman).toHaveBeenCalledWith(
        ["rm", "-f", "-t", "0", `project-${project1}`],
        { timeout: 10 },
      );
      // The recovered attempt is not reported as an error.
      expect(reportedErrors()).toEqual([]);
    });

    it("does not retry a start when its cleanup is not confirmed", async () => {
      mockProjectStartPodman(project1);
      mockExecuteCode.mockImplementation(async ({ args }) =>
        args?.includes("attach-prepared-project-runtime")
          ? refused
          : args?.includes("cleanup-project-cgroup")
            ? lockBusy
            : ok,
      );

      const message =
        "a previous run of this project did not finish cleaning up its processes, and that cleanup could not be confirmed yet";
      await expect(startProject()).rejects.toThrow(message);
      expect(helperCalls("attach-prepared-project-runtime")).toHaveLength(1);
      const errors = reportedErrors();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(message);
    });

    it("retries a start only once", async () => {
      mockProjectStartPodman(project1);
      mockExecuteCode.mockImplementation(async ({ args }) =>
        args?.includes("attach-prepared-project-runtime") ? refused : ok,
      );

      const message =
        "job admission still could not be confirmed after cleaning up this project's processes; try starting the project again in a minute";
      await expect(startProject()).rejects.toThrow(message);
      expect(helperCalls("attach-prepared-project-runtime")).toHaveLength(2);
      // Only the final attempt reports its failure.
      const errors = reportedErrors();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(message);
    });
  });

  it("removes a partial container when podman create fails", async () => {
    mockProjectStartPodman(project1);
    const defaultPodman = mockPodman.getMockImplementation()!;
    mockPodman.mockImplementation(async (args: string[]) => {
      if (args[0] === "create") {
        throw Error("create failed");
      }
      return await defaultPodman(args);
    });

    await expect(
      start({
        project_id: project1,
        localPath: async () => ({
          home: `/tmp/project-${project1}`,
          quota_applied: true,
        }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          ssh_port: 30123,
          http_port: 45123,
        },
      }),
    ).rejects.toThrow("create failed");
    expect(mockPodman).not.toHaveBeenCalledWith(
      ["start", `project-${project1}`],
      expect.anything(),
    );
    expect(mockPodman).toHaveBeenCalledWith(
      ["rm", "-f", "-t", "0", `project-${project1}`],
      { timeout: 10 },
    );
  });

  it("removes a created container when podman start fails", async () => {
    mockProjectStartPodman(project1);
    const defaultPodman = mockPodman.getMockImplementation()!;
    mockPodman.mockImplementation(async (args: string[]) => {
      if (args[0] === "start") {
        throw Error("start failed");
      }
      return await defaultPodman(args);
    });

    await expect(
      start({
        project_id: project1,
        localPath: async () => ({
          home: `/tmp/project-${project1}`,
          quota_applied: true,
        }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          ssh_port: 30123,
          http_port: 45123,
        },
      }),
    ).rejects.toThrow("start failed");
    expect(mockPodman).toHaveBeenCalledWith(
      ["rm", "-f", "-t", "0", `project-${project1}`],
      { timeout: 10 },
    );
  });

  describe("checking that a started container is running", () => {
    const runningFormat =
      "{{.State.Running}}|{{.State.Pid}}|{{.State.ConmonPid}}|{{.NetworkSettings.SandboxKey}}|{{.OCIRuntime}}";
    let skew = 0;
    let dateNowSpy: jest.SpyInstance;
    beforeEach(() => {
      skew = 0;
      // The clock moves only by skew: a real millisecond between the
      // deadline and the first inspect would make its timeout 59s, not 60s.
      const base = Date.now();
      dateNowSpy = jest
        .spyOn(Date, "now")
        .mockImplementation(() => base + skew);
    });
    afterEach(() => dateNowSpy.mockRestore());

    const startProject = () =>
      start({
        project_id: project1,
        localPath: async () => ({
          home: `/tmp/project-${project1}`,
          quota_applied: true,
        }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          ssh_port: 30123,
          http_port: 45123,
        },
      });

    it("reports podman not answering in time, not an exited container", async () => {
      mockProjectStartPodman(project1);
      const defaultPodman = mockPodman.getMockImplementation()!;
      const inspectTimeouts: number[] = [];
      mockPodman.mockImplementation(async (args: string[], opts?: any) => {
        if (args[0] === "inspect" && args.includes(runningFormat)) {
          inspectTimeouts.push(opts?.timeout);
          skew += 61_000;
          throw Error("timeout");
        }
        return await defaultPodman(args);
      });

      await expect(startProject()).rejects.toThrow(
        `podman did not report whether project container project-${project1} is running within 60s`,
      );
      expect(inspectTimeouts).toEqual([60]);
      expect(mockPodman).toHaveBeenCalledWith(
        ["rm", "-f", "-t", "0", `project-${project1}`],
        { timeout: 10 },
      );
    });

    it("gives a retried inspect only what is left of one deadline", async () => {
      mockProjectStartPodman(project1);
      const defaultPodman = mockPodman.getMockImplementation()!;
      const inspectTimeouts: number[] = [];
      mockPodman.mockImplementation(async (args: string[], opts?: any) => {
        if (args[0] === "inspect" && args.includes(runningFormat)) {
          inspectTimeouts.push(opts?.timeout);
          if (inspectTimeouts.length === 1) {
            // Slow, and not running yet, though its conmon is alive.
            skew += 50_000;
            mockGetConmonContainerProcessLists.mockResolvedValue(
              new Map([
                [
                  `project-${project1}`,
                  [
                    {
                      name: `project-${project1}`,
                      project_id: project1,
                      conmon_pid: 4241,
                      child_pids: [4242],
                    },
                  ],
                ],
              ]),
            );
            return { stdout: "false|0|0|\n" };
          }
        }
        return await defaultPodman(args);
      });

      await expect(startProject()).resolves.toMatchObject({
        state: "running",
      });
      expect(inspectTimeouts[0]).toBe(60);
      expect(inspectTimeouts[1]).toBeLessThanOrEqual(10);
    });
  });

  it("does not set project quota twice when localPath already applied it", async () => {
    mockProjectStartPodman(project1);
    const { setQuota } = jest.requireMock("./filesystem");

    await start({
      project_id: project1,
      localPath: async () => ({
        home: `/tmp/project-${project1}`,
        quota_applied: true,
      }),
      config: {
        disk: 1024,
        image: "docker.io/library/ubuntu:latest",
        ssh_port: 30123,
        http_port: 45123,
      },
    });

    expect(setQuota).not.toHaveBeenCalled();
  });

  it("resets scratch before launching a fresh project container", async () => {
    mockProjectStartPodman(project1);
    const localPath = jest.fn(async () => ({
      home: `/tmp/project-${project1}`,
      scratch: `/tmp/project-${project1}-scratch`,
      quota_applied: true,
    }));

    await start({
      project_id: project1,
      localPath,
      config: {
        disk: 1024,
        image: "docker.io/library/ubuntu:latest",
        ssh_port: 30123,
        http_port: 45123,
      },
    });

    expect(localPath).toHaveBeenNthCalledWith(1, {
      project_id: project1,
      disk: 1024,
      scratch: undefined,
      ensure: false,
      applyQuota: true,
    });
    expect(localPath).toHaveBeenNthCalledWith(2, {
      project_id: project1,
      disk: 1024,
      scratch: undefined,
      ensure: true,
      resetScratch: true,
      applyQuota: true,
    });
    expect(mountArg).toHaveBeenCalledWith({
      source: `/tmp/project-${project1}-scratch`,
      target: "/tmp",
    });
  });

  it("does not reset scratch when a live project container is already running", async () => {
    mockGetConmonContainerProcessLists.mockResolvedValue(
      new Map([
        [
          `project-${project1}`,
          [
            {
              name: `project-${project1}`,
              project_id: project1,
              conmon_pid: 400,
              child_pids: [401],
            },
          ],
        ],
      ]),
    );
    mockProjectStartPodman(project1);
    const localPath = jest.fn(async () => ({
      home: `/tmp/project-${project1}`,
      scratch: `/tmp/project-${project1}-scratch`,
      quota_applied: true,
    }));

    await start({
      project_id: project1,
      localPath,
      config: {
        disk: 1024,
        image: "docker.io/library/ubuntu:latest",
        ssh_port: 30123,
        http_port: 45123,
      },
    });

    expect(localPath).toHaveBeenNthCalledWith(2, {
      project_id: project1,
      disk: 1024,
      scratch: undefined,
      ensure: true,
      resetScratch: false,
      applyQuota: true,
    });
  });

  it("trusts host-prepared storage without resetting scratch or applying quotas", async () => {
    mockProjectStartPodman(project1);
    const localPath = jest.fn(async () => ({
      home: `/tmp/project-${project1}`,
      scratch: `/tmp/project-${project1}-scratch`,
      quota_applied: true,
    }));

    await start({
      project_id: project1,
      localPath,
      config: {
        disk: 1024,
        image: "docker.io/library/ubuntu:latest",
        ssh_port: 30123,
        http_port: 45123,
        storage_quota_prepared: true,
        scratch_prepared: true,
      },
    });

    expect(localPath).toHaveBeenCalledTimes(1);
    expect(localPath).toHaveBeenCalledWith({
      project_id: project1,
      disk: 1024,
      scratch: undefined,
      ensure: false,
      applyQuota: false,
    });
  });

  it("bind mounts host shared scratch into started project containers", async () => {
    mockProjectStartPodman(project1);
    process.env.COCALC_SHARED_SCRATCH_ENABLED = "1";
    process.env.COCALC_SHARED_SCRATCH_HOST_MOUNT = "/";
    process.env.COCALC_SHARED_SCRATCH_PROJECT_MOUNT = "/scratch";

    await start({
      project_id: project1,
      localPath: async () => ({
        home: `/tmp/project-${project1}`,
      }),
      config: {
        image: "docker.io/library/ubuntu:latest",
        ssh_port: 30123,
        http_port: 45123,
      },
    });

    expect(mountArg).toHaveBeenCalledWith({
      source: "/",
      target: "/scratch",
    });
  });

  it("fails project start when configured shared scratch is not mounted", async () => {
    mockProjectStartPodman(project1);
    process.env.COCALC_SHARED_SCRATCH_ENABLED = "1";
    process.env.COCALC_SHARED_SCRATCH_HOST_MOUNT = `/tmp/missing-scratch-${project1}`;

    await expect(
      start({
        project_id: project1,
        localPath: async () => ({
          home: `/tmp/project-${project1}`,
        }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          ssh_port: 30123,
          http_port: 45123,
        },
      }),
    ).rejects.toThrow(
      "shared scratch is enabled but host mount /tmp/missing-scratch-11111111-1111-4111-8111-111111111111 does not exist",
    );
  });

  describe("with a separate runtime uid", () => {
    // the host is configured for separate: the launch gate allows the start
    const previousMode = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    beforeEach(() => {
      process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
    });
    afterEach(() => {
      if (previousMode == null)
        delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
      else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = previousMode;
    });
    const P = 1073741824;
    const SEPARATE_ARGS = ["--uidmap=0:1:2001", "--uidmap=2001:4194305:1"];
    const separate = {
      mode: "separate",
      uid: P,
      gid: P,
      usernsArgs: SEPARATE_ARGS,
      status: { configured: "separate", effective: "separate" },
    };
    const home = `/tmp/project-${project1}`;
    const SAFE =
      "22 1 8:1 / / rw,nosuid,nodev,relatime shared:1 - ext4 /dev/sda1 rw";
    const raw = () => [
      home,
      projectSecretsHostPath(project1),
      projectBrowserRunHostPath(project1),
    ];

    beforeEach(() => {
      mockRuntimeIdentity = separate;
      mockViewSources = {
        home,
        secrets: projectSecretsHostPath(project1),
        "browser-run": projectBrowserRunHostPath(project1),
      };
      mockMountinfo = SAFE;
      mockMountProjectView.mockImplementation(async ({ project_id, kind }) =>
        projectViewPath(project_id, kind),
      );
      mockProjectHasViews.mockResolvedValue(false);
      mockGetConmonContainerProcesses.mockResolvedValue(new Map());
    });

    afterEach(() => {
      mockRuntimeIdentity = undefined;
      mockViewSources = undefined;
      mockMountinfo = undefined;
      // no test here may leave a failing podman or conmon behind
      mockPodman.mockReset();
      mockPodman.mockResolvedValue({ stdout: "" });
      mockGetConmonContainerProcesses.mockReset();
      mockGetConmonContainerProcesses.mockResolvedValue(new Map());
    });

    const startProject = async () => {
      mockProjectStartPodman(project1);
      await start({
        project_id: project1,
        localPath: async () => ({ home }),
        config: { image: "docker.io/library/ubuntu:latest" },
      });
    };
    const sources = () =>
      (mountArg as jest.Mock).mock.calls.map(([arg]) => arg.source);
    const createArgs = (): string[] =>
      mockPodman.mock.calls
        .map(([args]) => args as string[])
        .find((args) => args.includes("--name"))!;

    it("hands Podman only the views, the idmapped rootfs and the separate map", async () => {
      process.env.COCALC_SHARED_SCRATCH_ENABLED = "1";
      process.env.COCALC_SHARED_SCRATCH_HOST_MOUNT = "/";
      await startProject();

      expect(mockHardenProjectDataRoot).toHaveBeenCalled();
      for (const kind of ["home", "secrets", "browser-run"]) {
        expect(mockMountProjectView).toHaveBeenCalledWith({
          project_id: project1,
          kind,
          uid: P,
        });
        expect(sources()).toContain(projectViewPath(project1, kind));
      }
      expect(mountArg).toHaveBeenCalledWith({
        source: projectViewPath(project1, "secrets"),
        target: expect.any(String),
        readOnly: true,
      });
      // no raw project dir and no shared scratch reaches the container
      for (const path of raw()) expect(sources()).not.toContain(path);
      expect(mountArg).not.toHaveBeenCalledWith(
        expect.objectContaining({ target: "/scratch" }),
      );
      expect(mountRootFs).toHaveBeenCalledWith(
        expect.objectContaining({ project_id: project1, idmapUid: P }),
      );
      const args = createArgs();
      expect(args).toEqual(expect.arrayContaining(SEPARATE_ARGS));
      expect(args.some((a) => `${a}`.startsWith("--userns=keep-id"))).toBe(
        false,
      );
    });

    it("the real create argv passes the launch gate with its policy", async () => {
      await startProject();
      const call = mockPodman.mock.calls.find(([args]) =>
        (args as string[]).includes("--name"),
      )!;
      const [mocked, opts] = call as [string[], { policy?: any }];
      // what the mocks leave out: mountArg's --mount=... and the rootfs path
      const args = mocked.map((a) =>
        a === ""
          ? "--mount=type=bind,source=/src,target=/dst,rw"
          : a == null
            ? "/rootfs"
            : a,
      );
      const { checkPodmanLaunch } = jest.requireActual(
        "@cocalc/backend/podman/launch-policy",
      );
      expect(opts.policy?.runtime).toBe(OCI_RUNTIME_PATH);
      expect(() => checkPodmanLaunch(args, opts.policy)).not.toThrow();
      // and the same argv with the runtime only after the image is refused
      const i = args.indexOf("--runtime");
      const moved = [
        ...args.slice(0, i),
        ...args.slice(i + 2),
        "--runtime",
        OCI_RUNTIME_PATH,
      ];
      expect(() => checkPodmanLaunch(moved, opts.policy)).toThrow(
        /exactly the launch policy's OCI runtime/,
      );
    });

    it("passes exactly the pinned runtime, checks it first, and verifies the start", async () => {
      mockRequireOciRuntime.mockClear();
      mockVerifyStartedRuntime.mockClear();
      await startProject();
      const args = createArgs();
      const i = args.indexOf("--runtime");
      expect(args[i + 1]).toBe(OCI_RUNTIME_PATH);
      expect(args.filter((a) => a === "--runtime")).toHaveLength(1);
      expect(mockRequireOciRuntime).toHaveBeenCalledWith(project1, {
        mode: "separate",
      });
      expect(mockVerifyStartedRuntime).toHaveBeenCalledWith(
        expect.objectContaining({ project_id: project1 }),
      );
    });

    it.each([
      "runtime-missing",
      "runtime-symlink",
      "runtime-not-regular",
      "runtime-owner",
      "runtime-mode",
      "runtime-ancestor",
      "runtime-writable",
      "runtime-writable-unknown",
      "runtime-digest",
      "runtime-override",
      "runtime-by-name",
      "runtime-mismatch",
      "runtime-quarantine-unreadable",
    ] as const)(
      "refuses before any create when the pinned runtime isn't verified (%s)",
      async (reason) => {
        mockRequireOciRuntime.mockImplementationOnce(async () => {
          throw new OciRuntimeUnavailableError([reason]);
        });
        await expect(startProject()).rejects.toThrow(
          "This host can't start projects right now",
        );
        expect(
          mockPodman.mock.calls.some(([args]) =>
            ["create", "run"].includes((args as string[])[0]),
          ),
        ).toBe(false);
        expect(mountRootFs).not.toHaveBeenCalled();
      },
    );

    it("after a post-start mismatch, runs no podman rm and refuses the start", async () => {
      mockVerifyStartedRuntime.mockImplementationOnce(async () => ({
        matched: false,
      }));
      await expect(startProject()).rejects.toThrow(
        "This host can't start projects right now",
      );
      const afterCreate = mockPodman.mock.calls
        .map(([args]) => args as string[])
        .slice(
          mockPodman.mock.calls.findIndex(
            ([args]) => (args as string[])[0] === "create",
          ),
        );
      expect(afterCreate.some((args) => args[0] === "rm")).toBe(false);
    });

    // A host configured for separate never starts a project as keep-id: the
    // launch gate refuses, before any view, rootfs mount or podman create.
    const expectRefused = async (detail: RegExp) => {
      let err: any;
      try {
        await startProject();
      } catch (e) {
        err = e;
      }
      expect(err?.name).toBe("RuntimeUidModeUnavailableError");
      expect(err.reason).toBe("host-unsafe");
      expect(err.detail).toMatch(detail);
      expect(err.message).toBe(
        "This host can't start projects right now. Please try again later or contact support.",
      );
      expect(mockMountProjectView).not.toHaveBeenCalled();
      expect(mountRootFs).not.toHaveBeenCalled();
      expect(
        mockPodman.mock.calls.some(([args]) =>
          ["create", "run"].includes((args as string[])[0]),
        ),
      ).toBe(false);
      expect(runtimeUidModeReport()).toMatchObject({ reason: "host-unsafe" });
    };

    it("refuses the start when a source is not where the helper takes it", async () => {
      mockViewSources!.home = "/mnt/cocalc/elsewhere";
      await expectRefused(/is not/);
    });

    it("refuses the start when a view source's mount allows setuid", async () => {
      mockMountinfo = SAFE.replace("rw,nosuid,nodev,relatime", "rw,relatime");
      await expectRefused(/not mounted nosuid/);
    });

    it("proves the rootfs unused only when none of the project's containers is alive", async () => {
      const ps = (rows: string[]) =>
        mockPodman.mockImplementation(async (args: string[]) =>
          args[0] === "ps" && args.includes("{{.Names}}|{{.State}}")
            ? { stdout: rows.join("\n") }
            : { stdout: "" },
        );
      mockGetConmonContainerProcesses.mockResolvedValue(new Map());
      const other = "22222222-2222-4222-8222-222222222222";

      ps([`project-${project1}|exited`, `project-${other}|running`]);
      expect(await projectContainersGone(project1)).toBe(true);
      // a sidecar still running (e.g. after a daemon restart)
      for (const name of [
        `codex-${project1}-0123456789ab`,
        `sandbox-${project1}-1-ab`,
        `acp-${project1}-x`,
        `cocalc-browser-${project1}-app`,
        `project-${project1}`,
      ]) {
        ps([`${name}|running`]);
        expect(await projectContainersGone(project1)).toBe(false);
      }
      ps([`codex-${project1}-0123456789ab|paused`]);
      expect(await projectContainersGone(project1)).toBe(false);
      ps([`codex-${project1}-0123456789ab|some-new-state`]);
      expect(await projectContainersGone(project1)).toBe(false);
      // conmon still sees one that Podman doesn't
      ps([]);
      mockGetConmonContainerProcesses.mockResolvedValue(
        new Map([[`project-${project1}`, { project_id: project1 }]]),
      );
      expect(await projectContainersGone(project1)).toBe(false);
      // a conmon process known by its project id, whatever its name
      mockGetConmonContainerProcesses.mockResolvedValue(
        new Map([["some-other-name", { project_id: project1 }]]),
      );
      expect(await projectContainersGone(project1)).toBe(false);
      mockGetConmonContainerProcesses.mockResolvedValue(new Map());
      // not a project id: never "gone"
      expect(await projectContainersGone("not-a-uuid")).toBe(false);
      expect(await projectContainersGone("")).toBe(false);
      // podman failing is not a proof
      mockPodman.mockRejectedValue(new Error("podman failed"));
      await expect(projectContainersGone(project1)).rejects.toThrow();
    });

    it("takes down leftover views only through the locked, proven detach", async () => {
      mockProjectHasViews.mockResolvedValue(true);
      await startProject();
      expect(mockDetachLeftovers).toHaveBeenCalledTimes(1);
      const [id, opts] = mockDetachLeftovers.mock.calls[0] as any[];
      expect(id).toBe(project1);
      // nothing else takes them down
      expect(mockUmountProjectViews).not.toHaveBeenCalled();
      expect(mockUnmountAll).not.toHaveBeenCalledWith(project1, {
        immediate: true,
      });
      // its proof is the containers' absence
      mockGetConmonContainerProcesses.mockResolvedValue(new Map());
      mockPodman.mockImplementation(async (args: string[]) =>
        args[0] === "ps" && args.includes("{{.Names}}|{{.State}}")
          ? { stdout: `sandbox-${project1}-1-ab|running\n` }
          : { stdout: "" },
      );
      expect(await opts.proveUnused()).toBe(false);
      mockPodman.mockImplementation(async () => ({ stdout: "" }));
      expect(await opts.proveUnused()).toBe(true);
      // and what it also takes down is the views
      await opts.alsoDetach();
      expect(mockUmountProjectViews).toHaveBeenCalledWith(project1);
    });

    it("fails the start, and takes down nothing, when the leftovers may be in use", async () => {
      mockProjectHasViews.mockResolvedValue(true);
      mockDetachLeftovers.mockRejectedValueOnce(
        new Error(
          "this project's earlier views and RootFS may still be in use",
        ),
      );
      await expect(startProject()).rejects.toThrow("may still be in use");
      expect(mockUmountProjectViews).not.toHaveBeenCalled();
      expect(mockUnmountAll).not.toHaveBeenCalled();
    });

    it("lets only the start prove the rootfs unused, by its containers", async () => {
      await startProject();
      const [opts] = (mountRootFs as jest.Mock).mock.calls.at(-1)!;
      mockGetConmonContainerProcesses.mockResolvedValue(new Map());
      mockPodman.mockImplementation(async (args: string[]) =>
        args[0] === "ps" && args.includes("{{.Names}}|{{.State}}")
          ? { stdout: `codex-${project1}-0123456789ab|running\n` }
          : { stdout: "" },
      );
      expect(await opts.proveUnused()).toBe(false);
      mockPodman.mockImplementation(async () => ({ stdout: "" }));
      expect(await opts.proveUnused()).toBe(true);
    });

    it("takes the views down at stop only after the idmapped rootfs is detached", async () => {
      noBrowserContainers();
      mockProjectHasViews.mockResolvedValue(true);
      let detached = false;
      let detachedFirst: boolean | undefined;
      mockUnmountAll.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        detached = true;
      });
      mockUmountProjectViews.mockImplementationOnce(async () => {
        detachedFirst = detached;
      });
      await stop({ project_id: project1 });

      expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
        immediate: true,
      });
      expect(mockUmountProjectViews).toHaveBeenCalledWith(project1);
      expect(detachedFirst).toBe(true);
    });

    describe("sharing the views with ephemeral sandbox runs", () => {
      const viewLine = (kind: string) =>
        `30 22 8:1 / ${projectViewPath(project1, kind)} rw,nosuid,nodev - ext4 /dev/sda1 rw`;
      const mountinfo = (...kinds: string[]) =>
        [SAFE, ...kinds.map(viewLine)].join("\n");
      // the podman ps -a the containers-gone proof reads, and the live
      // sandbox listing a stop reads
      const containers = (rows: string[]) =>
        mockPodman.mockImplementation(async (args: string[]) =>
          args[0] === "ps"
            ? {
                stdout: rows
                  .filter((row) =>
                    args.includes("name=^sandbox-" + project1 + "-")
                      ? row.startsWith("sandbox-")
                      : true,
                  )
                  .join("\n"),
              }
            : { stdout: "" },
        );
      const acquire = async (scratch = false) =>
        await acquireSeparateSandbox({
          project_id: project1,
          home,
          scratch,
          image: "docker.io/library/ubuntu:latest",
          uid: P,
        });
      beforeEach(async () => {
        (mountRootFs as jest.Mock).mockReset();
        (mountRootFs as jest.Mock).mockResolvedValue("/rootfs");
        for (const m of [
          mockMountProjectView,
          mockUmountProjectViews,
          mockUnmountAll,
          mockUnmountOne,
          mockDetachLeftovers,
        ])
          m.mockClear();
        mockViewCurrent.mockReset().mockResolvedValue(true);
        mockHeldLeases.mockReset().mockReturnValue(0);
        mockUnmountAll.mockResolvedValue(undefined);
        mockExecuteCode.mockResolvedValue({ stdout: "", exit_code: 0 });
        mockGetConmonContainerProcessLists.mockResolvedValue(new Map());
        containers([]);
      });
      afterEach(async () => {
        // leave no holder behind for the next test
        mockProjectHasViews.mockResolvedValue(false);
        while (sandboxHolderCount(project1) > 0)
          await releaseSeparateSandbox(project1);
      });

      it("a sandbox mounts only the missing views, takes a rootfs lease and counts itself", async () => {
        mockMountinfo = mountinfo("home");
        const runtime = await acquire(true);
        expect(runtime).toEqual({
          rootfs: "/rootfs",
          views: {
            home: projectViewPath(project1, "home"),
            scratch: projectViewPath(project1, "scratch"),
          },
        });
        // home was mounted (and still shows its source): not mounted again
        expect(mockMountProjectView.mock.calls).toEqual([
          [{ project_id: project1, kind: "scratch", uid: P }],
        ]);
        expect(mockViewCurrent).toHaveBeenCalledWith(project1, "home", P);
        expect(mountRootFs).toHaveBeenCalledWith({
          project_id: project1,
          home,
          config: { image: "docker.io/library/ubuntu:latest" },
          idmapUid: P,
        });
        expect(sandboxHolderCount(project1)).toBe(1);
      });

      it("after a daemon restart, a sandbox first takes the running container's rootfs lease again", async () => {
        mockMountinfo = mountinfo("home");
        // the container runs from before the restart: no lease in this daemon
        mockPodman.mockImplementation(async (args: string[]) =>
          args[0] === "ps" && args.includes("label=role=project")
            ? { stdout: `project-${project1} running` }
            : { stdout: "" },
        );
        await acquire();
        // one for the container (its stop gives it back), one for the run
        expect(mountRootFs).toHaveBeenCalledTimes(2);
        expect(sandboxHolderCount(project1)).toBe(1);
        // a second run, or a run while this daemon holds the container's
        // lease, takes only its own
        (mountRootFs as jest.Mock).mockClear();
        await acquire();
        expect(mountRootFs).toHaveBeenCalledTimes(1);
        await releaseSeparateSandbox(project1);
        await releaseSeparateSandbox(project1);
        (mountRootFs as jest.Mock).mockClear();
        mockHeldLeases.mockReturnValue(1);
        await acquire();
        expect(mountRootFs).toHaveBeenCalledTimes(1);
      });

      it("the last sandbox takes the rootfs and views down when no container of the project is alive", async () => {
        mockMountinfo = mountinfo();
        await acquire();
        await acquire();
        expect(sandboxHolderCount(project1)).toBe(2);
        mockProjectHasViews.mockResolvedValue(true);
        await releaseSeparateSandbox(project1);
        expect(mockUnmountOne).toHaveBeenCalledTimes(1);
        expect(mockUnmountAll).not.toHaveBeenCalled();
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        await releaseSeparateSandbox(project1);
        expect(sandboxHolderCount(project1)).toBe(0);
        expect(mockUnmountOne).toHaveBeenCalledTimes(2);
        expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
          immediate: true,
        });
        expect(mockUmountProjectViews).toHaveBeenCalledWith(project1);
      });

      it("the last sandbox leaves them to the project container when it is running", async () => {
        mockMountinfo = mountinfo("home");
        await acquire();
        mockProjectHasViews.mockResolvedValue(true);
        containers([`project-${project1}|running`]);
        await releaseSeparateSandbox(project1);
        expect(mockUnmountOne).toHaveBeenCalledTimes(1);
        expect(mockUnmountAll).not.toHaveBeenCalled();
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        // and when podman can't tell, nothing is taken down either
        await acquire();
        mockPodman.mockRejectedValue(new Error("podman failed"));
        await releaseSeparateSandbox(project1);
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
      });

      it("a stop while a sandbox runs keeps its views and rootfs, releasing only the container's lease", async () => {
        mockMountinfo = mountinfo("home", "secrets", "browser-run");
        await acquire();
        mockProjectHasViews.mockResolvedValue(true);
        // the container's lease and the sandbox's
        mockHeldLeases.mockReturnValue(2);
        await writeProjectSecretsHostPath({
          project_id: project1,
          secrets: { API_KEY: "x" },
        });
        const secretsDir = await stat(projectSecretsHostPath(project1));
        await stop({ project_id: project1 });
        expect(mockUnmountAll).not.toHaveBeenCalled();
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        expect(mockUnmountOne).toHaveBeenCalledTimes(1);
        expect(mockUnmountOne).toHaveBeenCalledWith(project1, {
          immediate: false,
        });
        // the secrets are gone, the dir their view shows is kept
        const after = await stat(projectSecretsHostPath(project1));
        expect(after.ino).toBe(secretsDir.ino);
        await expect(
          readFile(join(projectSecretsHostPath(project1), "API_KEY")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        // the last sandbox then takes everything down, the kept dirs too
        mockUnmountOne.mockClear();
        await releaseSeparateSandbox(project1);
        expect(mockUnmountOne).toHaveBeenCalledTimes(1);
        expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
          immediate: true,
        });
        expect(mockUmountProjectViews).toHaveBeenCalledWith(project1);
        await expect(
          stat(projectSecretsHostPath(project1)),
        ).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("a stop never releases a lease a sandbox holds", async () => {
        mockMountinfo = mountinfo("home");
        await acquire();
        mockProjectHasViews.mockResolvedValue(true);
        // only the sandbox's lease (e.g. the container's went with a daemon
        // restart)
        mockHeldLeases.mockReturnValue(1);
        await stop({ project_id: project1 });
        expect(mockUnmountOne).not.toHaveBeenCalled();
        expect(mockUnmountAll).not.toHaveBeenCalled();
      });

      it("a stop keeps the views while Podman lists a live sandbox the count doesn't know", async () => {
        mockProjectHasViews.mockResolvedValue(true);
        containers([`sandbox-${project1}-1-ab|running`]);
        await stop({ project_id: project1 });
        expect(mockUnmountAll).not.toHaveBeenCalled();
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        // an exited one holds nothing
        containers([`sandbox-${project1}-1-ab|exited`]);
        await stop({ project_id: project1 });
        expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
          immediate: true,
        });
        expect(mockUmountProjectViews).toHaveBeenCalledWith(project1);
      });

      it("a start while a sandbox runs reuses its views and rootfs, mounting only the rest", async () => {
        mockMountinfo = mountinfo("home");
        await acquire();
        mockMountProjectView.mockClear();
        mockProjectHasViews.mockResolvedValue(true);
        await startProject();
        // no leftovers detach: the views are in use, by count
        expect(mockDetachLeftovers).not.toHaveBeenCalled();
        expect(
          mockMountProjectView.mock.calls.map(([o]) => o.kind).sort(),
        ).toEqual(["browser-run", "secrets"]);
        expect(sources()).toContain(projectViewPath(project1, "home"));
        expect(mountRootFs).toHaveBeenLastCalledWith(
          expect.objectContaining({ idmapUid: P }),
        );
        // a later stop (the sandbox still runs) keeps them too
        mockHeldLeases.mockReturnValue(2);
        await stop({ project_id: project1 });
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
      });

      it("a start while a sandbox runs fills the secrets dir its view shows, in place", async () => {
        mockMountinfo = mountinfo("home", "secrets", "browser-run");
        await writeProjectSecretsHostPath({
          project_id: project1,
          secrets: {},
        });
        await mkdir(projectBrowserRunHostPath(project1), { recursive: true });
        await writeFile(join(projectBrowserRunHostPath(project1), "old"), "x");
        const before = await stat(projectSecretsHostPath(project1));
        const browserBefore = await stat(projectBrowserRunHostPath(project1));
        await acquire();
        mockMountProjectView.mockClear();
        mockProjectStartPodman(project1);
        await start({
          project_id: project1,
          localPath: async () => ({ home }),
          config: {
            image: "docker.io/library/ubuntu:latest",
            secrets: { API_KEY: "secret-value" },
          },
        });
        expect(mockMountProjectView).not.toHaveBeenCalled();
        expect((await stat(projectSecretsHostPath(project1))).ino).toBe(
          before.ino,
        );
        expect(
          await readFile(
            join(projectSecretsHostPath(project1), "API_KEY"),
            "utf8",
          ),
        ).toBe("secret-value");
        expect((await stat(projectBrowserRunHostPath(project1))).ino).toBe(
          browserBefore.ino,
        );
        await expect(
          stat(join(projectBrowserRunHostPath(project1), "old")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("a start refuses, and takes nothing down, when a shared view no longer shows its source", async () => {
        mockMountinfo = mountinfo("home");
        await acquire();
        mockViewCurrent.mockResolvedValue(false);
        await expect(startProject()).rejects.toThrow(
          "a running sandbox of this project still uses its earlier files",
        );
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        expect(mockUnmountAll).not.toHaveBeenCalled();
        // only the start's own rootfs lease went back
        expect(mockUnmountOne).toHaveBeenCalledTimes(1);
        expect(sandboxHolderCount(project1)).toBe(1);
      });

      it("a sandbox replaces stale leftovers only with the proof nothing uses them", async () => {
        mockMountinfo = mountinfo("home");
        mockViewCurrent.mockResolvedValue(false);
        await acquire();
        expect(mockDetachLeftovers).toHaveBeenCalledTimes(1);
        expect(mockMountProjectView).toHaveBeenCalledWith({
          project_id: project1,
          kind: "home",
          uid: P,
        });
        // with another sandbox holding them, a stale view refuses instead
        mockDetachLeftovers.mockClear();
        await expect(acquire()).rejects.toThrow(
          "a running sandbox of this project still uses its earlier files",
        );
        expect(mockDetachLeftovers).not.toHaveBeenCalled();
        expect(sandboxHolderCount(project1)).toBe(1);
      });

      it("a sandbox that fails to get its rootfs takes back what it mounted", async () => {
        mockMountinfo = mountinfo();
        (mountRootFs as jest.Mock).mockRejectedValueOnce(
          new Error("is mounted with another image"),
        );
        mockProjectHasViews.mockResolvedValue(true);
        await expect(acquire()).rejects.toThrow("another image");
        expect(sandboxHolderCount(project1)).toBe(0);
        expect(mockUmountProjectViews).toHaveBeenCalledWith(project1);
      });
    });

    // A project's shared browsers (project-host shared-browser-containers.ts)
    describe("sharing the views and rootfs with the project's browsers", () => {
      const NAME = `cocalc-browser-${project1}`;
      let listed: string[] = [];
      let listingFails = false;
      let running = true;
      beforeEach(() => {
        listed = [];
        listingFails = false;
        running = true;
        (mountRootFs as jest.Mock).mockReset();
        (mountRootFs as jest.Mock).mockResolvedValue("/rootfs");
        for (const m of [
          mockUmountProjectViews,
          mockUnmountAll,
          mockUnmountOne,
          mockDetachLeftovers,
        ])
          m.mockClear();
        mockViewCurrent.mockReset().mockResolvedValue(true);
        mockHeldLeases.mockReset().mockReturnValue(1);
        mockUnmountAll.mockResolvedValue(undefined);
        mockExecuteCode.mockResolvedValue({ stdout: "", exit_code: 0 });
        mockGetConmonContainerProcessLists.mockResolvedValue(new Map());
        // the project's state, the browsers Podman lists (by a name
        // filter: a prefix, or exactly one with ^...$), and every
        // container of the project (the containers-gone proof)
        mockPodman.mockImplementation(async (args: string[]) => {
          if (args[0] !== "ps") return { stdout: "" };
          if (args.includes("label=role=project"))
            return { stdout: running ? `project-${project1} running` : "" };
          const i = args.indexOf("--filter");
          const filter = i < 0 ? "" : args[i + 1];
          if (filter.startsWith("name=^cocalc-browser-")) {
            if (listingFails) throw new Error("podman failed");
            const pattern = filter.slice("name=^".length);
            return {
              stdout: listed
                .filter((name) =>
                  pattern.endsWith("$")
                    ? name === pattern.slice(0, -1)
                    : name.startsWith(pattern),
                )
                .join("\n"),
            };
          }
          if (i < 0)
            return {
              stdout: [...listed, ...(running ? [`project-${project1}`] : [])]
                .map((name) => `${name}|running`)
                .join("\n"),
            };
          return { stdout: "" };
        });
      });
      afterEach(async () => {
        listed = [];
        listingFails = false;
        mockProjectHasViews.mockResolvedValue(false);
        while (browserHolderCount(project1) > 0)
          await releaseSeparateBrowser(project1, NAME);
      });
      const browser = async (
        launch: (share: any) => Promise<void> = async () => {
          listed = [NAME];
        },
      ) =>
        await runSeparateBrowser(
          {
            project_id: project1,
            name: NAME,
            home,
            image: "docker.io/library/ubuntu:latest",
            uid: P,
          },
          launch,
        );

      it("a browser runs on the idmapped rootfs and the browser-run view, only while the project runs with that view current", async () => {
        let share: any;
        await browser(async (s) => {
          share = s;
          listed = [NAME];
        });
        expect(share).toEqual({
          rootfs: "/rootfs",
          browserRun: projectViewPath(project1, "browser-run"),
        });
        expect(mockViewCurrent).toHaveBeenCalledWith(
          project1,
          "browser-run",
          P,
        );
        expect(mountRootFs).toHaveBeenCalledTimes(1);
        expect(mountRootFs).toHaveBeenCalledWith({
          project_id: project1,
          home,
          config: { image: "docker.io/library/ubuntu:latest" },
          idmapUid: P,
        });
        expect(separateBrowserHolds(project1, NAME)).toBe(true);
        // it never mounts a view
        expect(mockMountProjectView).not.toHaveBeenCalled();

        (mountRootFs as jest.Mock).mockClear();
        const other = `${NAME}-0123456789abcdef`;
        mockViewCurrent.mockResolvedValue(false);
        await expect(
          runSeparateBrowser(
            { project_id: project1, name: other, home, image: "i", uid: P },
            async () => {},
          ),
        ).rejects.toThrow("not mounted for its runtime user");
        mockViewCurrent.mockResolvedValue(true);
        running = false;
        await expect(
          runSeparateBrowser(
            { project_id: project1, name: other, home, image: "i", uid: P },
            async () => {},
          ),
        ).rejects.toThrow("not running");
        expect(mountRootFs).not.toHaveBeenCalled();
        expect(browserHolderCount(project1)).toBe(1);
      });

      it("after a daemon restart, a browser first takes the running container's rootfs lease again", async () => {
        mockHeldLeases.mockReturnValue(0);
        await browser();
        expect(mountRootFs).toHaveBeenCalledTimes(2);
      });

      it("a browser's lease goes back only once Podman lists no container of its name", async () => {
        await browser();
        // still listed, even after rm --force: kept
        expect(await releaseSeparateBrowser(project1, NAME)).toBe(false);
        expect(mockUnmountOne).not.toHaveBeenCalled();
        expect(separateBrowserHolds(project1, NAME)).toBe(true);
        expect(mockPodman).toHaveBeenCalledWith(
          ["rm", "--force", "-t", "0", NAME],
          { timeout: 60 },
        );
        // podman can't tell: kept
        listingFails = true;
        expect(await releaseSeparateBrowser(project1, NAME)).toBe(false);
        expect(mockUnmountOne).not.toHaveBeenCalled();
        // gone: released (the project still runs: nothing is taken down)
        listingFails = false;
        listed = [];
        expect(await releaseSeparateBrowser(project1, NAME)).toBe(true);
        expect(mockUnmountOne).toHaveBeenCalledTimes(1);
        expect(browserHolderCount(project1)).toBe(0);
        expect(mockUnmountAll).not.toHaveBeenCalled();
      });

      it("a failed launch keeps the lease while its container is listed", async () => {
        await expect(
          browser(async () => {
            listed = [NAME];
            throw new Error("verify failed");
          }),
        ).rejects.toThrow("verify failed");
        expect(mockUnmountOne).not.toHaveBeenCalled();
        expect(separateBrowserHolds(project1, NAME)).toBe(true);
        // a new start of the same name is refused while it is listed
        await expect(browser()).rejects.toThrow("may still be running");
        // and a failed launch whose container is gone gives it back
        listed = [];
        await expect(
          browser(async () => {
            throw new Error("run failed");
          }),
        ).rejects.toThrow("run failed");
        expect(browserHolderCount(project1)).toBe(0);
        expect(mockUnmountOne).toHaveBeenCalledTimes(2);
      });

      it("a stop doesn't take the views or rootfs down while a browser of the project is listed", async () => {
        await browser();
        mockProjectHasViews.mockResolvedValue(true);
        // the container's lease and the browser's
        mockHeldLeases.mockReturnValue(2);
        await stop({ project_id: project1 });
        expect(mockUnmountAll).not.toHaveBeenCalled();
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        // only the container's own lease
        expect(mockUnmountOne).toHaveBeenCalledTimes(1);
        expect(mockUnmountOne).toHaveBeenCalledWith(project1, {
          immediate: false,
        });
        expect(separateBrowserHolds(project1, NAME)).toBe(true);

        // Podman can't tell: the same
        mockUnmountOne.mockClear();
        mockHeldLeases.mockReturnValue(1);
        listingFails = true;
        await stop({ project_id: project1 });
        expect(mockUnmountAll).not.toHaveBeenCalled();
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        expect(mockUnmountOne).not.toHaveBeenCalled();
        expect(separateBrowserHolds(project1, NAME)).toBe(true);
      });

      it("a browser that outlived a daemon restart gets a lease at stop, never losing the last one", async () => {
        const NAME2 = `${NAME}-0123456789abcdef`;
        mockProjectHasViews.mockResolvedValue(true);
        mockRetainLease.mockReset().mockResolvedValue(true);
        // after a restart: a sandbox run adopts the project container's
        // lease and takes its own, then ends (its lease goes back)
        mockHeldLeases.mockReturnValue(0);
        mockMountinfo = [
          SAFE,
          `30 22 8:1 / ${projectViewPath(project1, "home")} rw - ext4 /dev/sda1 rw`,
        ].join("\n");
        listed = [NAME];
        await acquireSeparateSandbox({
          project_id: project1,
          home,
          image: "docker.io/library/ubuntu:latest",
          uid: P,
        });
        expect(mountRootFs).toHaveBeenCalledTimes(2);
        await releaseSeparateSandbox(project1);
        expect(mockUnmountOne).toHaveBeenCalledTimes(1);
        mockUnmountOne.mockClear();
        // left: the adopted lease; the browser, unknown to this daemon,
        // can't be removed by the stop
        mockHeldLeases.mockReturnValue(1);
        await stop({ project_id: project1 });
        // the spare lease became the browser's: nothing is released
        expect(mockUnmountOne).not.toHaveBeenCalled();
        expect(mockUnmountAll).not.toHaveBeenCalled();
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        expect(separateBrowserHolds(project1, NAME)).toBe(true);
        expect(mockRetainLease).not.toHaveBeenCalled();

        // a second unknown browser gets a new lease on the mounted rootfs
        listed = [NAME, NAME2];
        await stop({ project_id: project1 });
        expect(mockRetainLease).toHaveBeenCalledTimes(1);
        expect(separateBrowserHolds(project1, NAME2)).toBe(true);
        expect(mockUnmountOne).not.toHaveBeenCalled();
        listed = [];
        expect(await releaseSeparateBrowser(project1, NAME2)).toBe(true);
        mockUnmountOne.mockClear();
        listed = [NAME];
      });

      it("adopts a browser seen running only if, under the lock, it still runs in a running project with a current view", async () => {
        const adopt = async () =>
          await adoptSeparateBrowser({
            project_id: project1,
            name: NAME,
            home,
            image: "docker.io/library/ubuntu:latest",
            uid: P,
            gid: P,
            proofDeps: proofDeps(),
          });
        // the start saw it listed (with its labels); then a stop completed:
        // the browser, the project and its views are gone
        listed = [NAME];
        mockProjectHasViews.mockResolvedValue(true);
        mockPodman.mockImplementation(
          ((impl) => async (args: string[]) => {
            if (args[0] === "rm" && args.includes(NAME)) listed = [];
            return await impl(args);
          })(mockPodman.getMockImplementation()!),
        );
        await stop({ project_id: project1 });
        running = false;
        mockViewCurrent.mockResolvedValue(false);
        (mountRootFs as jest.Mock).mockClear();
        expect(await adopt()).toBe(false);
        // each check alone refuses, and so does one that can't be told
        running = true;
        expect(await adopt()).toBe(false); // view not current
        mockViewCurrent.mockResolvedValue(true);
        expect(await adopt()).toBe(false); // not listed
        listed = [NAME];
        listingFails = true;
        expect(await adopt()).toBe(false); // podman can't tell
        listingFails = false;
        running = false;
        expect(await adopt()).toBe(false); // project not running
        expect(mountRootFs).not.toHaveBeenCalled();
        expect(separateBrowserHolds(project1, NAME)).toBe(false);
        // all hold: adopted (with the container's lease, none held here)
        running = true;
        mockHeldLeases.mockReturnValue(0);
        expect(await adopt()).toBe(true);
        expect(mountRootFs).toHaveBeenCalledTimes(2);
        expect(separateBrowserHolds(project1, NAME)).toBe(true);
        // already held: nothing more
        expect(await adopt()).toBe(true);
        expect(mountRootFs).toHaveBeenCalledTimes(2);
      });

      // The proof's reads (podman inspect, the post-start check, /proc maps)
      // as fakes: a browser that runs as the project's separate user (P)
      // with the pinned runtime, unless a test says otherwise.
      const RUNTIME_UID = 1000;
      const SEPARATE_MAP = [
        "0 1001 2001", // container 0..2000 -> rootless inner -> host subuids
        `2001 ${P} 1`, // the project user -> the separate host uid
        "2002 3002 63535",
      ].join("\n");
      // what keep-id gives: the project user is the runtime user
      const KEEP_ID_MAP = [
        "0 100001 2001",
        `2001 ${RUNTIME_UID} 1`,
        "2002 102002 63535",
      ].join("\n");
      const proofDeps = (over: Partial<BrowserProofDeps> = {}) => {
        const calls: string[] = [];
        const deps: BrowserProofDeps = {
          inspect: async (name) => {
            calls.push(`inspect ${name}`);
            return "true|4242|4241";
          },
          checkRuntime: async (c) => {
            calls.push(`runtime ${c.container_name}`);
            return {
              init_pid: c.init_pid,
              conmon_pid: c.conmon_pid,
              init_starttime: "77",
              matched: true,
              tries: 1,
              checked_at: "now",
            };
          },
          startTime: async () => "77",
          readIdMap: async () => SEPARATE_MAP,
          runtimeUid: RUNTIME_UID,
          runtimeGid: RUNTIME_UID,
          ...over,
        };
        return Object.assign(deps, { calls });
      };

      describe("the proof that a running browser is separate", () => {
        const prove = async (over: Partial<BrowserProofDeps> = {}) =>
          await proveSeparateBrowser(
            { name: NAME, uid: P, gid: P },
            proofDeps(over),
          );

        it("proves a browser with the pinned runtime and the project's separate map (positive control)", async () => {
          expect(await prove()).toEqual({ proven: true });
        });

        it("a pre-switch keep-id browser (the project user is the runtime user) is not separate", async () => {
          expect(await prove({ readIdMap: async () => KEEP_ID_MAP })).toEqual(
            { proven: false, reason: "uid_map:project-user" },
          );
        });

        it("a map that also reaches the runtime user is not separate", async () => {
          expect(
            await prove({
              readIdMap: async () => `${SEPARATE_MAP}\n70000 ${RUNTIME_UID} 1`,
            }),
          ).toEqual({ proven: false, reason: "uid_map:runtime-user" });
        });

        it("the wrong group is not separate", async () => {
          expect(
            await prove({
              readIdMap: async (_pid, which) =>
                which === "gid_map" ? KEEP_ID_MAP : SEPARATE_MAP,
            }),
          ).toEqual({ proven: false, reason: "gid_map:project-group" });
        });

        it("another runtime is not separate; an unjudgeable one is unknown", async () => {
          const runtime = (matched: false | "unknown") =>
            prove({
              checkRuntime: async (c) => ({
                init_pid: c.init_pid,
                conmon_pid: c.conmon_pid,
                matched,
                reason: "conmon-runtime",
                tries: 1,
                checked_at: "now",
              }),
            });
          expect(await runtime(false)).toEqual({
            proven: false,
            reason: "runtime:conmon-runtime",
          });
          expect((await runtime("unknown")).proven).toBe("unknown");
        });

        it("anything that can't be read or told is unknown, never proven", async () => {
          const failing = async () => {
            throw new Error("podman failed");
          };
          for (const over of [
            { inspect: failing },
            { inspect: async () => "false|0|0" },
            { inspect: async () => "true|x|4241" },
            { checkRuntime: failing },
            { readIdMap: failing },
            { readIdMap: async () => "garbage" },
            // a different process between the reads
            {
              startTime: (() => {
                let n = 0;
                return async () => `${77 + n++}`;
              })(),
            },
            { startTime: async () => "78" }, // not the one the check saw
            { runtimeUid: -1 },
          ] as Partial<BrowserProofDeps>[]) {
            expect((await prove(over)).proven).toBe("unknown");
          }
        });
      });

      describe("adopting a browser at a start: keep-id -> separate", () => {
        const adopt = async (deps = proofDeps()) =>
          await adoptSeparateBrowser({
            project_id: project1,
            name: NAME,
            home,
            image: "docker.io/library/ubuntu:latest",
            uid: P,
            gid: P,
            proofDeps: deps,
          });
        beforeEach(() => {
          listed = [NAME];
          running = true;
          mockHeldLeases.mockReturnValue(0);
          (mountRootFs as jest.Mock).mockClear();
          mockPodman.mockClear(); // the calls, not the implementation
        });

        it("a proven separate browser is adopted, with a lease (positive control)", async () => {
          expect(await adopt()).toBe(true);
          expect(separateBrowserProven(project1, NAME)).toBe(true);
          expect(separateBrowserHolds(project1, NAME)).toBe(true);
          expect(mockPodman).not.toHaveBeenCalledWith(
            expect.arrayContaining(["rm"]),
            expect.anything(),
          );
        });

        it("a same-name pre-switch keep-id browser is refused and removed, with no lease", async () => {
          mockPodman.mockImplementation(
            ((impl) => async (args: string[]) => {
              if (args[0] === "rm" && args.includes(NAME)) listed = [];
              return await impl(args);
            })(mockPodman.getMockImplementation()!),
          );
          const err = await adopt(
            proofDeps({ readIdMap: async () => KEEP_ID_MAP }),
          ).catch((e) => e);
          expect(err).toBeInstanceOf(BrowserNotSeparateError);
          expect(err.message).toMatch("it was removed");
          expect(err.reason).toBe("uid_map:project-user");
          expect(mockPodman).toHaveBeenCalledWith(
            ["rm", "--force", "-t", "0", NAME],
            { timeout: 60 },
          );
          expect(mountRootFs).not.toHaveBeenCalled();
          expect(separateBrowserHolds(project1, NAME)).toBe(false);
          expect(separateBrowserProven(project1, NAME)).toBe(false);
        });

        it("an unknown proof is refused, and the browser removed", async () => {
          mockPodman.mockImplementation(
            ((impl) => async (args: string[]) => {
              if (args[0] === "rm" && args.includes(NAME)) listed = [];
              return await impl(args);
            })(mockPodman.getMockImplementation()!),
          );
          const err = await adopt(
            proofDeps({
              inspect: async () => {
                throw new Error("podman failed");
              },
            }),
          ).catch((e) => e);
          expect(err).toBeInstanceOf(BrowserNotSeparateError);
          expect(err.reason).toBe("inspect-failed");
          expect(listed).toEqual([]);
          expect(separateBrowserHolds(project1, NAME)).toBe(false);
        });

        it("an EXITED (or created) leftover browser, listed by ps -a, is removed on the first start and does not block the next", async () => {
          // the real re-check (state, view, containerNameListed = ps -a) runs
          // here: only the proof's reads are fakes; inspect says not running
          mockPodman.mockImplementation(
            ((impl) => async (args: string[]) => {
              if (args[0] === "rm" && args.includes(NAME)) listed = [];
              return await impl(args);
            })(mockPodman.getMockImplementation()!),
          );
          const err = await adopt(
            proofDeps({ inspect: async () => "false|0|0" }),
          ).catch((e) => e);
          expect(err).toBeInstanceOf(BrowserNotSeparateError);
          expect(err.reason).toBe("inspect-running:false");
          expect(err.message).toMatch("it was removed");
          expect(mockPodman).toHaveBeenCalledWith(
            ["ps", "-a", "--filter", `name=^${NAME}$`, "--format", "{{.Names}}"],
            { timeout: 30 },
          );
          expect(listed).toEqual([]);
          expect(separateBrowserHolds(project1, NAME)).toBe(false);
          // the next start finds nothing listed: no adoption, no refusal
          expect(await adopt(proofDeps())).toBe(false);
        });

        it("a PAUSED browser goes through the real re-check to the proof (podman's Running value for paused decides proven or unknown; both fail closed unless the runtime+map proof passes)", async () => {
          // listed (ps -a), inspect reports it running: the proof decides
          const keepId = proofDeps({ readIdMap: async () => KEEP_ID_MAP });
          mockPodman.mockImplementation(
            ((impl) => async (args: string[]) => {
              if (args[0] === "rm" && args.includes(NAME)) listed = [];
              return await impl(args);
            })(mockPodman.getMockImplementation()!),
          );
          await expect(adopt(keepId)).rejects.toBeInstanceOf(
            BrowserNotSeparateError,
          );
          expect(keepId.calls).toEqual([`inspect ${NAME}`, `runtime ${NAME}`]);
          expect(listed).toEqual([]);
        });

        it("a failed or unproven removal is refused too (never adopted)", async () => {
          // podman rm fails and the browser stays listed
          mockPodman.mockImplementation(
            ((impl) => async (args: string[]) => {
              if (args[0] === "rm") throw new Error("rm failed");
              return await impl(args);
            })(mockPodman.getMockImplementation()!),
          );
          const err = await adopt(
            proofDeps({ readIdMap: async () => KEEP_ID_MAP }),
          ).catch((e) => e);
          expect(err).toBeInstanceOf(BrowserNotSeparateError);
          expect(err.message).toMatch("could not be removed");
          expect(listed).toEqual([NAME]);
          expect(mountRootFs).not.toHaveBeenCalled();
          expect(separateBrowserHolds(project1, NAME)).toBe(false);
          expect(separateBrowserProven(project1, NAME)).toBe(false);
        });

        it("a lease a stop gave it is not a proof: the start proves it, and removes it if keep-id", async () => {
          // the stop adopts the listed (pre-switch) browser's lease
          mockProjectHasViews.mockResolvedValue(true);
          mockHeldLeases.mockReturnValue(1);
          await stop({ project_id: project1 });
          expect(separateBrowserHolds(project1, NAME)).toBe(true);
          expect(separateBrowserProven(project1, NAME)).toBe(false);
          // the start proves it: keep-id, so removed, its lease back, refused
          mockPodman.mockImplementation(
            ((impl) => async (args: string[]) => {
              if (args[0] === "rm" && args.includes(NAME)) listed = [];
              return await impl(args);
            })(mockPodman.getMockImplementation()!),
          );
          const deps = proofDeps({ readIdMap: async () => KEEP_ID_MAP });
          await expect(adopt(deps)).rejects.toBeInstanceOf(
            BrowserNotSeparateError,
          );
          expect(deps.calls).toContain(`inspect ${NAME}`);
          expect(separateBrowserHolds(project1, NAME)).toBe(false);
        });

        it("a lease a stop gave a separate browser: proven at the start, kept (positive control)", async () => {
          mockProjectHasViews.mockResolvedValue(true);
          mockHeldLeases.mockReturnValue(1);
          await stop({ project_id: project1 });
          expect(separateBrowserProven(project1, NAME)).toBe(false);
          (mountRootFs as jest.Mock).mockClear();
          const deps = proofDeps();
          expect(await adopt(deps)).toBe(true);
          expect(deps.calls).toContain(`inspect ${NAME}`);
          // it held its lease already: no second one
          expect(mountRootFs).not.toHaveBeenCalled();
          expect(separateBrowserProven(project1, NAME)).toBe(true);
        });

        it("a failed launch whose removal can't be proven keeps its lease but no proof; the next start proves it", async () => {
          // the launch fails, and podman keeps listing the container
          mockPodman.mockImplementation(
            ((impl) => async (args: string[]) => {
              if (args[0] === "rm") throw new Error("rm failed");
              return await impl(args);
            })(mockPodman.getMockImplementation()!),
          );
          await expect(
            browser(async () => {
              listed = [NAME];
              throw new Error("crun failed");
            }),
          ).rejects.toThrow("crun failed");
          expect(separateBrowserHolds(project1, NAME)).toBe(true);
          expect(separateBrowserProven(project1, NAME)).toBe(false);
          // the next same-name start: the proof runs (a keep-id-like map
          // here, so refused), never a silent adoption
          const deps = proofDeps({ readIdMap: async () => KEEP_ID_MAP });
          await expect(adopt(deps)).rejects.toBeInstanceOf(
            BrowserNotSeparateError,
          );
          expect(deps.calls).toContain(`inspect ${NAME}`);
          expect(separateBrowserProven(project1, NAME)).toBe(false);
          // and a separate one is proven then (positive control)
          const ok = proofDeps();
          expect(await adopt(ok)).toBe(true);
          expect(ok.calls).toContain(`inspect ${NAME}`);
          expect(separateBrowserProven(project1, NAME)).toBe(true);
        });

        it("a browser this daemon launched is separate by construction", async () => {
          await browser();
          expect(separateBrowserProven(project1, NAME)).toBe(true);
          const deps = proofDeps();
          expect(await adopt(deps)).toBe(true);
          expect(deps.calls).toEqual([]);
        });
      });

      it("a stop that can't give an unknown browser a lease, or can't list browsers, releases none", async () => {
        const NAME2 = `${NAME}-0123456789abcdef`;
        mockProjectHasViews.mockResolvedValue(true);
        // no spare lease, and none can be retained
        mockHeldLeases.mockReturnValue(0);
        mockRetainLease.mockReset().mockResolvedValue(false);
        listed = [NAME2];
        await stop({ project_id: project1 });
        expect(separateBrowserHolds(project1, NAME2)).toBe(false);
        expect(mockUnmountOne).not.toHaveBeenCalled();
        expect(mockUnmountAll).not.toHaveBeenCalled();
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        // Podman can't list them: one spare lease, still kept
        mockHeldLeases.mockReturnValue(1);
        listingFails = true;
        await stop({ project_id: project1 });
        expect(mockUnmountOne).not.toHaveBeenCalled();
        expect(mockUnmountAll).not.toHaveBeenCalled();
        listingFails = false;
        listed = [];
        mockRetainLease.mockReset().mockResolvedValue(true);
      });

      it("a stop whose browsers are gone gives their leases back and takes everything down", async () => {
        await browser();
        mockProjectHasViews.mockResolvedValue(true);
        // stop removes it
        mockPodman.mockImplementation(
          ((impl) => async (args: string[]) => {
            if (args[0] === "rm" && args.includes(NAME)) listed = [];
            return await impl(args);
          })(mockPodman.getMockImplementation()!),
        );
        await stop({ project_id: project1 });
        expect(mockUnmountOne).toHaveBeenCalledWith(project1, {
          immediate: false,
        });
        expect(browserHolderCount(project1)).toBe(0);
        expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
          immediate: true,
        });
        expect(mockUmountProjectViews).toHaveBeenCalledWith(project1);
      });

      it("the last browser of a stopped project takes the views down, once nothing of it is alive", async () => {
        await browser();
        mockProjectHasViews.mockResolvedValue(true);
        mockHeldLeases.mockReturnValue(1);
        running = false;
        await stop({ project_id: project1 });
        expect(mockUmountProjectViews).not.toHaveBeenCalled();
        listed = [];
        mockHeldLeases.mockReturnValue(0);
        expect(await releaseSeparateBrowser(project1, NAME)).toBe(true);
        expect(mockUnmountAll).toHaveBeenCalledWith(project1, {
          immediate: true,
        });
        expect(mockUmountProjectViews).toHaveBeenCalledWith(project1);
      });

      it("a start gives back the leases of browsers no longer listed before its proven detach", async () => {
        await browser();
        listed = [];
        mockProjectHasViews.mockResolvedValue(true);
        const order: string[] = [];
        mockUnmountOne.mockImplementationOnce(async () => {
          order.push("browser lease");
        });
        mockDetachLeftovers.mockImplementationOnce(async () => {
          order.push("detach");
        });
        await startProject().catch(() => {});
        expect(order.slice(0, 2)).toEqual(["browser lease", "detach"]);
        expect(browserHolderCount(project1)).toBe(0);
      });
    });

    it("leaves the views mounted when the rootfs couldn't be detached at stop", async () => {
      noBrowserContainers();
      mockProjectHasViews.mockResolvedValue(true);
      mockUnmountAll.mockRejectedValueOnce(
        new Error("could not unmount this project's RootFS"),
      );
      await expect(stop({ project_id: project1 })).rejects.toThrow(
        "could not unmount",
      );
      expect(mockUmountProjectViews).not.toHaveBeenCalled();
    });
  });

  it("materializes project secrets as private runtime files", async () => {
    await cleanupProjectSecretsHostPath(project1);

    const path = await writeProjectSecretsHostPath({
      project_id: project1,
      secrets: { API_KEY: "secret" },
    });

    expect(path).toBe(projectSecretsHostPath(project1));
    await expect(readFile(`${path}/API_KEY`, "utf8")).resolves.toBe("secret");
    const info = await stat(`${path}/API_KEY`);
    expect(info.mode & 0o777).toBe(0o400);

    await cleanupProjectSecretsHostPath(project1);
    await expect(stat(`${path}/API_KEY`)).rejects.toThrow();
  });

  it("atomically refreshes and removes mounted secrets for a running project", async () => {
    await cleanupProjectSecretsHostPath(project1);
    const path = await writeProjectSecretsHostPath({
      project_id: project1,
      secrets: { API_KEY: "old", REMOVE_ME: "gone" },
    });
    mockPodman.mockImplementation(async (args: string[]) => {
      if (args[0] === "ps") {
        return { stdout: `project-${project1} running\n` };
      }
      if (args[0] === "inspect") {
        return {
          stdout: JSON.stringify([
            {
              Source: path,
              Destination: "/run/secrets/cocalc",
            },
          ]),
        };
      }
      return { stdout: "" };
    });

    await expect(
      refreshProjectSecretsHostPath({
        project_id: project1,
        secrets: { API_KEY: "new", ADDED: "value" },
      }),
    ).resolves.toBe("updated_live");
    await expect(readFile(`${path}/API_KEY`, "utf8")).resolves.toBe("new");
    await expect(readFile(`${path}/ADDED`, "utf8")).resolves.toBe("value");
    await expect(stat(`${path}/REMOVE_ME`)).rejects.toThrow();
    expect((await stat(`${path}/API_KEY`)).mode & 0o777).toBe(0o400);

    await cleanupProjectSecretsHostPath(project1);
  });

  it("removes stale project secret runtime directories on startup cleanup", async () => {
    await cleanupProjectSecretsHostPath(project1);
    await cleanupProjectSecretsHostPath(project2);
    await writeProjectSecretsHostPath({
      project_id: project1,
      secrets: { API_KEY: "active" },
    });
    await writeProjectSecretsHostPath({
      project_id: project2,
      secrets: { API_KEY: "stale" },
    });
    await mkdir(`${PROJECT_SECRETS_HOST_ROOT}/.tmp-stale`, {
      recursive: true,
    });
    mockPodman.mockResolvedValueOnce({ stdout: `${project1}\n` });

    await cleanupStaleProjectSecretsHostPaths();

    await expect(
      stat(`${projectSecretsHostPath(project1)}/API_KEY`),
    ).resolves.toBeDefined();
    await expect(stat(projectSecretsHostPath(project2))).rejects.toThrow();
    await expect(
      stat(`${PROJECT_SECRETS_HOST_ROOT}/.tmp-stale`),
    ).rejects.toThrow();
    await cleanupProjectSecretsHostPath(project1);
  });

  it("removes non-running project containers with runtime-only secret mounts on startup cleanup", async () => {
    mockPodman
      .mockResolvedValueOnce({
        stdout: [
          `project-${project1}|created`,
          `project-${project2}|running`,
        ].join("\n"),
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify([
          {
            Source: `${PROJECT_SECRETS_HOST_ROOT}/${project1}`,
            Destination: "/run/secrets/cocalc",
          },
        ]),
      })
      .mockResolvedValueOnce(undefined);

    await cleanupStaleProjectContainers();

    expect(mockPodman).toHaveBeenNthCalledWith(1, [
      "ps",
      "-a",
      "--filter",
      "label=role=project",
      "--format",
      "{{.Names}}|{{.State}}",
    ]);
    expect(mockPodman).toHaveBeenNthCalledWith(2, [
      "inspect",
      "--format",
      "{{json .Mounts}}",
      `project-${project1}`,
    ]);
    expect(mockPodman).toHaveBeenNthCalledWith(
      3,
      ["rm", "-f", "-t", "0", `project-${project1}`],
      { timeout: 10 },
    );
  });

  it("does not remove non-running containers without project secret mounts", async () => {
    mockPodman
      .mockResolvedValueOnce({
        stdout: `project-${project1}|exited\n`,
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify([
          {
            Source: `/mnt/cocalc/project-${project1}`,
            Destination: "/home/user",
          },
        ]),
      });

    await cleanupStaleProjectContainers();

    expect(mockPodman).toHaveBeenCalledTimes(2);
  });

  it("redacts runtime secrets before logging project start config", () => {
    expect(
      redactConfigurationForLog({
        secret: "project-token",
        secrets: { API_KEY: "secret", SSH_KEY: "private" },
        env: { PUBLIC: "ok" },
      }),
    ).toEqual({
      secret: "[redacted]",
      secrets: { API_KEY: "[redacted]", SSH_KEY: "[redacted]" },
      env: { PUBLIC: "ok" },
    });
  });

  it("preserves staging and aborts startup on incomplete inventory without an index fallback", async () => {
    mockProjectStartPodman(project1);
    const getBackups = jest
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "rustic snapshots output truncated while listing backups for project-11111111-1111-4111-8111-111111111111",
        ),
      )
      .mockResolvedValueOnce([
        {
          id: "backup-1",
          time: new Date("2026-05-01T00:00:00.000Z"),
          summary: {},
        },
      ]);
    const restoreBackup = jest.fn(async () => undefined);
    mockFileServerClient.mockReturnValue({
      beginRestoreStaging: jest.fn(async () => ({
        project_id: project1,
        home: `/tmp/project-${project1}`,
        restore: "auto",
        homeExists: true,
        stagingRoot: `/tmp/project-${project1}/.restore-staging`,
        stagingPath: `/tmp/project-${project1}/.restore-staging/project-${project1}`,
        markerPath: `/tmp/project-${project1}/.restore-staging/project-${project1}.json`,
      })),
      getBackups,
      ensureRestoreStaging: jest.fn(async () => undefined),
      restoreBackup,
      finalizeRestoreStaging: jest.fn(async () => undefined),
      releaseRestoreStaging: jest.fn(async () => undefined),
    });

    await expect(
      start({
        project_id: project1,
        localPath: async () => ({
          home: `/tmp/project-${project1}`,
        }),
        config: {
          image: "docker.io/library/ubuntu:latest",
          restore: "auto",
        },
      }),
    ).rejects.toThrow("rustic snapshots output truncated");

    expect(getBackups).toHaveBeenCalledTimes(1);
    expect(getBackups).toHaveBeenCalledWith({
      project_id: project1,
      for_restore: true,
    });
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(
      mockFileServerClient().finalizeRestoreStaging,
    ).not.toHaveBeenCalled();
    expect(mockFileServerClient().releaseRestoreStaging).toHaveBeenCalledWith(
      expect.objectContaining({ cleanupStaging: false }),
    );
  });

  it("cleans staging and continues auto startup only after a successful empty inventory", async () => {
    mockProjectStartPodman(project1);
    const getBackups = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "backup-from-index",
          time: new Date("2026-05-01T00:00:00.000Z"),
          summary: {},
        },
      ]);
    const restoreBackup = jest.fn(async () => undefined);
    mockFileServerClient.mockReturnValue({
      beginRestoreStaging: jest.fn(async () => ({
        project_id: project1,
        home: `/tmp/project-${project1}`,
        restore: "auto",
        homeExists: true,
        stagingRoot: `/tmp/project-${project1}/.restore-staging`,
        stagingPath: `/tmp/project-${project1}/.restore-staging/project-${project1}`,
        markerPath: `/tmp/project-${project1}/.restore-staging/project-${project1}.json`,
      })),
      getBackups,
      ensureRestoreStaging: jest.fn(async () => undefined),
      restoreBackup,
      finalizeRestoreStaging: jest.fn(async () => undefined),
      releaseRestoreStaging: jest.fn(async () => undefined),
    });

    const status = await start({
      project_id: project1,
      localPath: async () => ({
        home: `/tmp/project-${project1}`,
      }),
      config: {
        image: "docker.io/library/ubuntu:latest",
        restore: "auto",
      },
    });

    expect(getBackups).toHaveBeenCalledTimes(1);
    expect(getBackups).toHaveBeenCalledWith({
      project_id: project1,
      for_restore: true,
    });
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(mockFileServerClient().releaseRestoreStaging).toHaveBeenCalledWith(
      expect.objectContaining({ cleanupStaging: true }),
    );
    expect(status).toMatchObject({ state: "running" });
  });

  it("forces required restore for an explicit backup id in auto mode", async () => {
    mockProjectStartPodman(project1);
    const getBackups = jest.fn();
    const restoreBackup = jest.fn(async () => undefined);
    const beginRestoreStaging = jest.fn(async () => ({
      project_id: project1,
      home: `/tmp/project-${project1}`,
      restore: "required",
      homeExists: true,
      stagingRoot: `/tmp/project-${project1}/.restore-staging`,
      stagingPath: `/tmp/project-${project1}/.restore-staging/project-${project1}`,
      markerPath: `/tmp/project-${project1}/.restore-staging/project-${project1}.json`,
    }));
    mockFileServerClient.mockReturnValue({
      beginRestoreStaging,
      getBackups,
      ensureRestoreStaging: jest.fn(async () => undefined),
      restoreBackup,
      finalizeRestoreStaging: jest.fn(async () => undefined),
      releaseRestoreStaging: jest.fn(async () => undefined),
    });

    const status = await start({
      project_id: project1,
      localPath: async () => ({
        home: `/tmp/project-${project1}`,
      }),
      config: {
        image: "docker.io/library/ubuntu:latest",
        restore: "auto",
        restore_backup_id: "backup-explicit",
      },
    });

    expect(getBackups).not.toHaveBeenCalled();
    expect(beginRestoreStaging).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: project1,
        restore: "required",
      }),
    );
    expect(restoreBackup).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: project1,
        id: "backup-explicit",
      }),
    );
    expect(status).toMatchObject({ state: "running" });
  });

  it("uses recovery restore mode for an unprovisioned project", async () => {
    mockProjectStartPodman(project1);
    const beginRestoreStaging = jest.fn(async () => ({
      project_id: project1,
      home: `/tmp/project-${project1}`,
      restore: "recover" as const,
      homeExists: true,
      stagingRoot: `/tmp/project-${project1}/.restore-staging`,
      stagingPath: `/tmp/project-${project1}/.restore-staging/project-${project1}`,
      markerPath: `/tmp/project-${project1}/.restore-staging/project-${project1}.json`,
    }));
    const restoreBackup = jest.fn(async () => undefined);
    mockFileServerClient.mockReturnValue({
      beginRestoreStaging,
      getBackups: jest.fn(async () => [
        {
          id: "backup-latest",
          time: new Date("2026-08-16T00:00:00.000Z"),
          summary: {},
        },
        {
          id: "backup-older",
          time: new Date("2026-08-15T00:00:00.000Z"),
          summary: {},
        },
      ]),
      ensureRestoreStaging: jest.fn(async () => undefined),
      restoreBackup,
      finalizeRestoreStaging: jest.fn(async () => undefined),
      releaseRestoreStaging: jest.fn(async () => undefined),
    });

    const status = await start({
      project_id: project1,
      localPath: async () => ({ home: `/tmp/project-${project1}` }),
      config: {
        image: "docker.io/library/ubuntu:latest",
        restore: "recover",
      },
    });

    expect(beginRestoreStaging).toHaveBeenCalledWith(
      expect.objectContaining({ restore: "recover" }),
    );
    expect(restoreBackup).toHaveBeenCalledWith(
      expect.objectContaining({ id: "backup-latest" }),
    );
    expect(status).toMatchObject({ state: "running" });
  });

  it.each(["empty", "restore-failure", "finalize-failure"])(
    "does not start an empty runtime after required restore: %s",
    async (scenario) => {
      mockProjectStartPodman(project1);
      const handle = {
        project_id: project1,
        home: `/tmp/project-${project1}`,
        restore: "required",
        homeExists: true,
        stagingRoot: `/tmp/project-${project1}/.restore-staging`,
        stagingPath: `/tmp/project-${project1}/.restore-staging/project-${project1}`,
        markerPath: `/tmp/project-${project1}/.restore-staging/project-${project1}.json`,
      };
      const restoreBackup = jest.fn(async () => {
        if (scenario === "restore-failure") throw Error("restore failed");
      });
      const finalizeRestoreStaging = jest.fn(async () => {
        if (scenario === "finalize-failure") throw Error("finalize failed");
      });
      const releaseRestoreStaging = jest.fn(async () => undefined);
      mockFileServerClient.mockReturnValue({
        beginRestoreStaging: jest.fn(async () => handle),
        getBackups: jest.fn(async () =>
          scenario === "empty"
            ? []
            : [{ id: "backup", time: new Date(), summary: {} }],
        ),
        ensureRestoreStaging: jest.fn(async () => undefined),
        restoreBackup,
        finalizeRestoreStaging,
        releaseRestoreStaging,
      });
      await expect(
        start({
          project_id: project1,
          localPath: async () => ({ home: handle.home }),
          config: {
            image: "docker.io/library/ubuntu:latest",
            restore: "required",
          },
        }),
      ).rejects.toThrow(
        scenario === "empty"
          ? "no backups available"
          : scenario === "restore-failure"
            ? "restore failed"
            : "finalize failed",
      );
      expect(releaseRestoreStaging).toHaveBeenCalledWith({
        handle,
        cleanupStaging: scenario === "empty",
      });
      if (scenario === "empty") expect(restoreBackup).not.toHaveBeenCalled();
      if (scenario !== "finalize-failure")
        expect(finalizeRestoreStaging).not.toHaveBeenCalled();
    },
  );
});

// The project start's podman calls as they reach the executor: the real
// backend wrappers (and their launch gate) run, only executeCode is replaced.
describe("item 4: the project start at the executor boundary", () => {
  const project1 = "11111111-1111-4111-8111-111111111111";
  const name = `project-${project1}`;
  const home = `/tmp/project-${project1}`;
  const actual = jest.requireActual("@cocalc/backend/podman");
  const gate = jest.requireActual("@cocalc/backend/podman/launch-policy");
  // every executeCode call (podman directly, or through a launcher, whose
  // own argv prefixes podman's)
  const executorCalls = () =>
    mockExecuteCode.mock.calls
      .map(([o]) => o)
      .map((o) => ({
        command: o.command,
        args: o.args as string[],
        env: o.env,
      }))
      // as JSON stores it (an undefined argument becomes null)
      .map((c) => JSON.parse(JSON.stringify(c)));
  // the podman argv inside a call (after a launcher's prefix)
  // (a launcher runs `bash -c <script> <$0> <params...> <podman argv...>`;
  // its params are ids and numbers, so podman's argv starts at the first
  // podman word)
  const PODMAN_FIRST = new Set(["--runtime", "create", "start", "exec", "run"]);
  const podmanArgv = (c: { command: string; args: string[] }): string[] => {
    if (c.command === "podman") return c.args;
    if (c.command !== "bash") return [];
    const i = c.args.findIndex((a, j) => j >= 3 && PODMAN_FIRST.has(a));
    return i >= 0 ? c.args.slice(i) : [];
  };
  const answer = async ({ args }: { args: string[] }) => {
    // the pinned runtime, when set, comes first: answer by the verb
    const a = args[0] === "--runtime" ? args.slice(2) : args;
    if (
      a[0] === "inspect" &&
      a.some((x) =>
        x.startsWith(
          "{{.State.Running}}|{{.State.Pid}}|{{.State.ConmonPid}}|{{.NetworkSettings.SandboxKey}}",
        ),
      )
    )
      return { stdout: "true|4242|4241|\n", stderr: "", exit_code: 0 };
    if (a[0] === "inspect" && a.includes("{{.State.Pid}}"))
      return { stdout: "4242\n", stderr: "", exit_code: 0 };
    if (a[0] === "ps" && a.includes("{{.Names}} {{.State}}"))
      return { stdout: `${name} running\n`, stderr: "", exit_code: 0 };
    return { stdout: "", stderr: "", exit_code: 0 };
  };

  // The fixture's host: Podman's default runtime for the create, and a
  // project bundle at bundle/index.js. (The runner's own host differs: CI
  // has /usr/bin/crun and no /opt/cocalc/project-bundles.)
  let bundlesRoot = "";
  const savedEnv = {
    COCALC_PODMAN_RUNTIME: process.env.COCALC_PODMAN_RUNTIME,
    COCALC_PROJECT_BUNDLES: process.env.COCALC_PROJECT_BUNDLES,
  };
  beforeAll(async () => {
    bundlesRoot = await mkdtemp("/tmp/cocalc-executor-bundles-");
    await mkdir(join(bundlesRoot, "current", "bundle"), { recursive: true });
    await writeFile(join(bundlesRoot, "current", "bundle", "index.js"), "");
  });
  afterAll(async () => {
    await rm(bundlesRoot, { recursive: true, force: true });
  });
  // the seccomp profile's host path is under the runner's tmpdir()
  const hostIndependent = (calls: any[]) =>
    JSON.parse(
      JSON.stringify(calls)
        .split(PROJECT_SECCOMP_HOST_ROOT)
        .join("/tmp/cocalc-project-seccomp"),
    );

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.COCALC_PODMAN_RUNTIME = "default";
    process.env.COCALC_PROJECT_BUNDLES = bundlesRoot;
    mockUnmountAll.mockResolvedValue(undefined);
    mockFileServerClient.mockReturnValue({
      beginRestoreStaging: jest.fn(async () => null),
    });
    mockGetConmonContainerProcessLists.mockResolvedValue(new Map());
    mockGetConmonContainerProcesses.mockResolvedValue(new Map());
    // the defaults (earlier tests set other limits)
    mockPodmanLimits.mockResolvedValue([]);
    mockProjectCgroupLimitsFromPodmanArgs.mockReturnValue({
      memory_max: "max",
      memory_high: "max",
      memory_low: "0",
      memory_swap_max: "max",
      pids_max: "max",
      cpu_max_quota: "max",
      cpu_max_period: "100000",
      cpu_weight: "100",
      io_weight: "100",
    });
    // podman() is the real wrapper here
    mockPodman.mockImplementation((args: string[], opts: any) =>
      actual.podman(args, opts),
    );
    (mountRootFs as jest.Mock).mockResolvedValue(`/tmp/rootfs-${project1}`);
    mockExecuteCode.mockImplementation(answer);
    processKillSpy = jest.spyOn(process, "kill").mockImplementation(() => true);
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
    processKillSpy.mockRestore();
    gate.setPodmanPinnedRuntime(undefined);
    mockPodman.mockReset();
    mockPodman.mockResolvedValue({ stdout: "" });
    mockExecuteCode.mockReset();
    mockExecuteCode.mockResolvedValue({ stdout: "", exit_code: 0 });
  });

  it("keep-id: every podman argv and env is byte-identical to main's", async () => {
    await start({
      project_id: project1,
      localPath: async () => ({ home }),
      config: { image: "docker.io/library/ubuntu:latest" },
    });
    const calls = hostIndependent(executorCalls());
    const fixture = join(
      __dirname,
      "fixtures",
      "project-start-executor-keepid-main.json",
    );
    // The fixture is this test's capture on main (92e0e538), unchanged. The
    // one difference this branch makes on a keep-id host is a read: the
    // post-start inspect also asks for .OCIRuntime (the report's observation).
    // The create, the start and every other call are byte-identical.
    const MAIN_INSPECT =
      "{{.State.Running}}|{{.State.Pid}}|{{.State.ConmonPid}}|{{.NetworkSettings.SandboxKey}}";
    const THIS_INSPECT = `${MAIN_INSPECT}|{{.OCIRuntime}}`;
    let differences = 0;
    const asOnMain = calls.map((c: { args: string[] }) => {
      if (!c.args.includes(THIS_INSPECT)) return c;
      differences++;
      return {
        ...c,
        args: c.args.map((a) => (a === THIS_INSPECT ? MAIN_INSPECT : a)),
      };
    });
    if (process.env.RECORD_EXECUTOR_FIXTURE === "1")
      writeFileSync(fixture, JSON.stringify(calls, null, 2) + "\n");
    expect(asOnMain).toEqual(JSON.parse(readFileSync(fixture, "utf8")));
    expect(differences).toBe(1);
    expect(JSON.stringify(calls)).not.toContain(OCI_RUNTIME_PATH);
  });

  it("separate: exactly one global --runtime P reaches the executor for the start, and the create takes P from its policy", async () => {
    const previousMode = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
    // as oci-runtime.ts does at import on a separate host
    gate.setPodmanPinnedRuntime(OCI_RUNTIME_PATH);
    mockRuntimeIdentity = {
      mode: "separate",
      uid: 1073741824,
      gid: 1073741824,
      usernsArgs: ["--uidmap=0:1:2001", "--uidmap=2001:4194305:1"],
      status: { configured: "separate", effective: "separate" },
    };
    mockViewSources = {
      home,
      secrets: projectSecretsHostPath(project1),
      "browser-run": projectBrowserRunHostPath(project1),
    };
    mockMountinfo =
      "22 1 8:1 / / rw,nosuid,nodev,relatime shared:1 - ext4 /dev/sda1 rw";
    mockMountProjectView.mockImplementation(async ({ project_id, kind }) =>
      projectViewPath(project_id, kind),
    );
    mockProjectHasViews.mockResolvedValue(false);
    try {
      await start({
        project_id: project1,
        localPath: async () => ({ home }),
        config: { image: "docker.io/library/ubuntu:latest" },
      });
      const calls = executorCalls().map((c) => ({ ...c, argv: podmanArgv(c) }));
      const startCalls = calls.filter((c) => c.argv.includes("start"));
      expect(startCalls.map((c) => c.argv)).toEqual([
        ["--runtime", OCI_RUNTIME_PATH, "start", name],
      ]);
      const creates = calls.filter((c) => c.argv[0] === "create");
      expect(creates).toHaveLength(1);
      const create = creates[0].argv;
      // the create's own --runtime (from its policy), once, and no global one
      expect(create[0]).toBe("create");
      expect(create.filter((a) => a === "--runtime")).toHaveLength(1);
      expect(create[create.indexOf("--runtime") + 1]).toBe(OCI_RUNTIME_PATH);
      // no other call carries a global --runtime
      for (const c of calls)
        if (c.argv[0] === "--runtime")
          expect(["start", "exec"]).toContain(c.argv[2]);
      // the env is the wrapper's, unchanged by the pin
      for (const c of startCalls) expect(c.env).toEqual(creates[0].env);
    } finally {
      if (previousMode == null)
        delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
      else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = previousMode;
      mockRuntimeIdentity = undefined;
      mockViewSources = undefined;
      mockMountinfo = undefined;
    }
  });
});
