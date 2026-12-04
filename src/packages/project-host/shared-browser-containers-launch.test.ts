/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The shared browser's container launch, as podman gets it: on a keep-id host
// the whole argv, byte for byte as before separate hosts could run browsers
// (the golden arrays were taken from that code, and the keep-id tests pass
// against it); on a separate host the project's ids, map, pinned runtime,
// idmapped rootfs and browser-run view, and profiles handed to its ids.

const PROJECT = "33333333-3333-4333-8333-333333333333";
const DAEMON = process.getuid?.() ?? 1000;

const mockPodman = jest.fn();
const mockMountRootFs = jest.fn();
const mockUnmountRootFs = jest.fn();
const mockVerifyInPool = jest.fn();
const mockMkdir = jest.fn();
const mockLstat = jest.fn();
const mockChmod = jest.fn();
const mockReaddir = jest.fn();
const mockRm = jest.fn();
let identity: any;
const mockRequireOci = jest.fn();
const mockRunSeparateBrowser = jest.fn();
const mockReleaseSeparateBrowser = jest.fn();
const mockSeparateBrowserHolds = jest.fn();
const mockAdoptSeparateBrowser = jest.fn(async (..._args: any[]) => true);
const mockSeparateBrowserProven = jest.fn((..._args: any[]) => false);
const mockRequireSideCleanup = jest.fn(async () => {});
const mockHandOffPersistent = jest.fn();
const mockDaemonStateCheck = jest.fn();
const LAUNCHER = { name: "pool-launcher" };

jest.mock("@cocalc/backend/podman", () => ({
  ...jest.requireActual("@cocalc/backend/podman"),
  podman: (...args: any[]) => mockPodman(...args),
}));
jest.mock("@cocalc/backend/data", () => ({
  ...jest.requireActual("@cocalc/backend/data"),
  data: "/data",
}));
jest.mock("@cocalc/backend/logger", () => {
  const factory = () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  });
  return { __esModule: true, default: factory, getLogger: factory };
});
jest.mock("node:fs", () => ({
  ...jest.requireActual("node:fs"),
  existsSync: () => true,
}));
jest.mock("node:fs/promises", () => ({
  ...jest.requireActual("node:fs/promises"),
  readFile: async () => "img:1\n",
  mkdir: (...args: any[]) => mockMkdir(...args),
  lstat: (...args: any[]) => mockLstat(...args),
  chmod: (...args: any[]) => mockChmod(...args),
  readdir: (...args: any[]) => mockReaddir(...args),
  rm: (...args: any[]) => mockRm(...args),
}));
jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  // no aa-exec here: the plain pool launcher
  execFile: (_cmd: string, _args: string[], _opts: any, cb: any) =>
    cb(new Error("no aa-exec")),
}));
jest.mock("@cocalc/project-runner/run/filesystem", () => ({
  localPath: async () => ({
    home: `/mnt/cocalc/project-${PROJECT}`,
    scratch: `/mnt/cocalc/project-${PROJECT}-scratch`,
  }),
}));
jest.mock("@cocalc/project-runner/run/mounts", () => ({
  getCoCalcMounts: () => ({
    "/opt/cocalc/bin": "/opt/cocalc/bin",
    "/opt/cocalc/bin2": "/opt/cocalc/bin2",
  }),
}));
jest.mock("@cocalc/project-runner/run/rootfs", () => ({
  getImageNamePath: () => "/x/current-image.txt",
  mount: (...args: any[]) => mockMountRootFs(...args),
  unmount: (...args: any[]) => mockUnmountRootFs(...args),
}));
jest.mock("@cocalc/project-runner/run/podman", () => ({
  networkArgument: () => "--network=pasta:--map-gw",
  podmanRuntimeArgs: async () => ["--runtime", "crun"],
  projectBrowserRunHostPath: (id: string) => `/tmp/cocalc-browser-run/${id}`,
  projectPoolPodmanLauncher: () => LAUNCHER,
  projectPoolPodmanLauncherUnderAppArmor: () => ({ name: "aa" }),
  verifyProjectContainerInPool: (...args: any[]) => mockVerifyInPool(...args),
  resolveSharedScratchMount: async () => undefined,
  separateIdentityForStart: async () => identity,
  runSeparateBrowser: (...args: any[]) => mockRunSeparateBrowser(...args),
  releaseSeparateBrowser: (...args: any[]) =>
    mockReleaseSeparateBrowser(...args),
  separateBrowserHolds: (...args: any[]) => mockSeparateBrowserHolds(...args),
  adoptSeparateBrowser: (...args: any[]) => mockAdoptSeparateBrowser(...args),
  separateBrowserProven: (...args: any[]) => mockSeparateBrowserProven(...args),
}));
jest.mock("@cocalc/project-runner/run/runtime-uid-monitor", () => ({
  requireSideCleanupForBrowserStart: () => mockRequireSideCleanup(),
}));
jest.mock("@cocalc/project-runner/run/oci-runtime", () => ({
  ...jest.requireActual("@cocalc/project-runner/run/oci-runtime"),
  requireOciRuntimeForStart: (...args: any[]) => mockRequireOci(...args),
}));
jest.mock("@cocalc/project-runner/run/runtime-hardening", () => ({
  checkDaemonStateAfterSeparateStart: (...args: any[]) =>
    mockDaemonStateCheck(...args),
}));
jest.mock("@cocalc/project-runner/run/sandbox-handoff", () => {
  const actual = jest.requireActual(
    "@cocalc/project-runner/run/sandbox-handoff",
  );
  return {
    ...actual,
    handOffPersistentDir: (...args: any[]) => mockHandOffPersistent(...args),
  };
});
jest.mock("./network-policy", () => ({
  projectNetworkPolicyFromRunQuota: () => "normal",
}));
jest.mock("./sqlite/projects", () => ({ getProject: () => ({}) }));

import { OCI_RUNTIME_PATH } from "@cocalc/project-runner/run/oci-runtime";
import { RuntimeUidModeUnavailableError } from "@cocalc/project-runner/run/podman-launch";
import type { HandoffDeps } from "@cocalc/project-runner/run/sandbox-handoff";
import {
  cleanupStaleSharedBrowserProfiles,
  prepareSharedBrowserProfiles,
  startSharedBrowserContainer,
  stopSharedBrowserContainer,
} from "./shared-browser-containers";

const FP = "0123456789abcdef0123456789abcdef";
const NAME = `cocalc-browser-${PROJECT}`;

const dirInfo = (uid: number, mode = 0o40700) => ({
  uid,
  gid: uid,
  mode,
  isDirectory: () => true,
  isSymbolicLink: () => false,
});

const runArgs = (): string[] =>
  mockPodman.mock.calls
    .map(([args]) => args as string[])
    .filter((args) => args[0] === "run")
    .at(-1)!;

const savedMode = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
afterAll(() => {
  if (savedMode == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
  else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = savedMode;
});

describe("keep-id: the browser's argv is byte-identical", () => {
  beforeEach(() => {
    delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    mockSeparateBrowserHolds.mockReset().mockReturnValue(false);
    mockPodman.mockReset().mockResolvedValue({ stdout: "" });
    mockMountRootFs.mockReset().mockResolvedValue("/rootfs/merged");
    mockUnmountRootFs.mockReset().mockResolvedValue(undefined);
    mockVerifyInPool.mockReset().mockResolvedValue(undefined);
    mockMkdir.mockReset().mockResolvedValue(undefined);
    mockLstat.mockReset().mockResolvedValue(dirInfo(DAEMON));
    mockChmod.mockReset().mockResolvedValue(undefined);
  });

  const HEAD = [
    "run",
    "--runtime",
    "crun",
    "--cgroups=disabled",
    "--detach",
    "--rm",
    "--userns=keep-id:uid=2001,gid=2001",
    "--user",
    "2001:2001",
  ];
  const FLAGS = [
    "--cap-drop=all",
    "--cap-add=SYS_CHROOT",
    "--cap-add=NET_BIND_SERVICE",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,size=1g,mode=1777",
    "--tmpfs",
    "/dev/shm:rw,size=512m",
    "--pids-limit",
    "2048",
    "-e",
    "HOME=/tmp",
    "-e",
    "PATH=/usr/local/bin:/usr/bin:/bin",
  ];
  const MOUNTS = [
    "--mount=type=bind,source=/opt/cocalc/bin,target=/opt/cocalc/bin,ro",
    "--mount=type=bind,source=/opt/cocalc/bin2,target=/opt/cocalc/bin2,ro",
    `--mount=type=bind,source=/tmp/cocalc-browser-run/${PROJECT},target=/run/cocalc-browser,rw`,
    `--mount=type=bind,source=/data/shared-browser-profiles/${PROJECT},target=/profiles,rw`,
    "--rootfs",
    "/rootfs/merged",
  ];

  it("its own network, kept sign-ins and pages to reopen", async () => {
    expect(
      await startSharedBrowserContainer(PROJECT, {
        appId: "cocalc-browser",
        keyFingerprint: FP,
        urls: ["https://example.com/", "http://localhost:3000/x"],
      }),
    ).toEqual({
      name: NAME,
      network: "own",
      socket: "/run/cocalc-browser/cocalc-browser/cdp.sock",
    });
    expect(runArgs()).toEqual([
      ...HEAD,
      "--network=pasta:--no-map-gw",
      "--name",
      NAME,
      "--label",
      "cocalc.browser.network=own",
      "--label",
      `cocalc.browser.key=${FP}`,
      ...FLAGS,
      "--hostname",
      "browser",
      ...MOUNTS,
      "/opt/cocalc/bin/node",
      "/opt/cocalc/bin2/cocalc-cli.js",
      "project",
      "browser",
      "container-entry",
      "--run-dir",
      "/run/cocalc-browser/cocalc-browser",
      "--profile-dir",
      "/profiles/cocalc-browser",
      "--key-fingerprint",
      FP,
      "--url",
      "https://example.com/",
      "http://localhost:3000/x",
    ]);
    const run = mockPodman.mock.calls.find(([args]) => args[0] === "run")!;
    expect(run[1].launcher).toBe(LAUNCHER);
    expect(run[1].timeout).toBe(120);
    expect(run[1].policy.kind).toBe("shared-browser");
    expect(run[1].policy.runtime).toBeUndefined();
    expect(mockMountRootFs).toHaveBeenCalledWith({
      project_id: PROJECT,
      home: `/mnt/cocalc/project-${PROJECT}`,
      config: { image: "img:1" },
    });
    expect(mockMkdir).toHaveBeenCalledWith(
      `/data/shared-browser-profiles/${PROJECT}`,
      { recursive: true, mode: 0o700 },
    );
    expect(mockVerifyInPool).toHaveBeenCalledWith({
      project_id: PROJECT,
      name: NAME,
    });
  });

  it("the project's network, no kept sign-ins", async () => {
    const appId = "cocalc-browser-0123456789abcdef";
    await startSharedBrowserContainer(PROJECT, { appId, network: "project" });
    expect(runArgs()).toEqual([
      ...HEAD,
      `--network=container:project-${PROJECT}`,
      "--name",
      `${NAME}-0123456789abcdef`,
      "--label",
      "cocalc.browser.network=project",
      "--label",
      "cocalc.browser.key=",
      ...FLAGS,
      ...MOUNTS,
      "/opt/cocalc/bin/node",
      "/opt/cocalc/bin2/cocalc-cli.js",
      "project",
      "browser",
      "container-entry",
      "--run-dir",
      `/run/cocalc-browser/${appId}`,
    ]);
  });
});

const P = 1073741824;
const INNER = 4194305;
const SEPARATE_ARGS = [
  "--uidmap=0:1:2001",
  "--uidmap=2001:4194305:1",
  "--gidmap=0:1:2001",
  "--gidmap=2001:4194305:1",
];
const VIEW = `/run/cocalc/project-views/${PROJECT}/browser-run`;
const ROOTFS = `/run/cocalc/project-rootfs/${PROJECT}/root`;
const PROFILES = `/data/shared-browser-profiles/${PROJECT}`;

describe("a separate host's browser", () => {
  beforeEach(() => {
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
    identity = {
      mode: "separate",
      uid: P,
      gid: P,
      innerUid: INNER,
      innerGid: INNER,
      usernsArgs: SEPARATE_ARGS,
      status: { configured: "separate", effective: "separate" },
    };
    mockPodman.mockReset().mockResolvedValue({ stdout: "" });
    mockMountRootFs.mockReset().mockResolvedValue("/rootfs/plain");
    mockUnmountRootFs.mockReset().mockResolvedValue(undefined);
    mockVerifyInPool.mockReset().mockResolvedValue(undefined);
    mockMkdir.mockReset().mockResolvedValue(undefined);
    mockLstat.mockReset().mockResolvedValue(dirInfo(DAEMON));
    mockChmod.mockReset().mockResolvedValue(undefined);
    mockRequireOci.mockReset().mockResolvedValue(undefined);
    mockDaemonStateCheck.mockReset().mockResolvedValue(undefined);
    mockHandOffPersistent.mockReset().mockResolvedValue("handed-over");
    mockSeparateBrowserHolds.mockReset().mockReturnValue(false);
    mockSeparateBrowserProven.mockReset().mockReturnValue(false);
    mockRequireSideCleanup.mockReset().mockResolvedValue(undefined);
    mockAdoptSeparateBrowser.mockReset().mockResolvedValue(true);
    mockReleaseSeparateBrowser.mockReset().mockResolvedValue(true);
    // the project runs with its browser-run view: the share is given
    mockRunSeparateBrowser
      .mockReset()
      .mockImplementation(async (_opts, launch) =>
        launch({ rootfs: ROOTFS, browserRun: VIEW }),
      );
  });

  it("runs under the project's map and user, the pinned runtime, its idmapped rootfs and browser-run view", async () => {
    await startSharedBrowserContainer(PROJECT, {
      appId: "cocalc-browser",
      network: "project",
      keyFingerprint: FP,
    });
    const args = runArgs();
    expect(args.slice(0, 12)).toEqual([
      "run",
      "--runtime",
      OCI_RUNTIME_PATH,
      "--cgroups=disabled",
      "--detach",
      "--rm",
      ...SEPARATE_ARGS,
      "--user",
      "2001:2001",
    ]);
    expect(args).toContain(`--network=container:project-${PROJECT}`);
    // the view, never the raw dir
    expect(args).toContain(
      `--mount=type=bind,source=${VIEW},target=/run/cocalc-browser,rw`,
    );
    expect(args.join(" ")).not.toContain("/tmp/cocalc-browser-run");
    expect(args).toContain(
      `--mount=type=bind,source=${PROFILES},target=/profiles,rw`,
    );
    expect(
      args.slice(args.indexOf("--rootfs"), args.indexOf("--rootfs") + 2),
    ).toEqual(["--rootfs", ROOTFS]);
    // every browser flag as on keep-id
    for (const flag of [
      "--cap-drop=all",
      "--cap-add=SYS_CHROOT",
      "--cap-add=NET_BIND_SERVICE",
      "--security-opt=no-new-privileges",
      "--read-only",
      "/tmp:rw,size=1g,mode=1777",
      "/dev/shm:rw,size=512m",
      "2048",
      "HOME=/tmp",
    ])
      expect(args).toContain(flag);
    const run = mockPodman.mock.calls.find(([a]) => a[0] === "run")!;
    expect(run[1].launcher).toBe(LAUNCHER);
    expect(run[1].policy.kind).toBe("shared-browser");
    expect(run[1].policy.runtime).toBe(OCI_RUNTIME_PATH);
    expect(run[1].policy.usernsArgs).toEqual([
      ...SEPARATE_ARGS,
      "--user",
      "2001:2001",
    ]);
    expect(mockRequireOci).toHaveBeenCalledWith(PROJECT, { mode: "separate" });
    expect(mockRunSeparateBrowser).toHaveBeenCalledWith(
      {
        project_id: PROJECT,
        name: NAME,
        home: `/mnt/cocalc/project-${PROJECT}`,
        image: "img:1",
        uid: P,
      },
      expect.any(Function),
    );
    expect(mockHandOffPersistent).toHaveBeenCalledWith(
      PROFILES,
      {
        uid: P,
        gid: P,
        innerUid: INNER,
        innerGid: INNER,
      },
      expect.anything(),
    );
    // never the plain (non-idmapped) rootfs
    expect(mockMountRootFs).not.toHaveBeenCalled();
    expect(mockVerifyInPool).toHaveBeenCalledWith({
      project_id: PROJECT,
      name: NAME,
    });
    expect(mockDaemonStateCheck).toHaveBeenCalled();
  });

  it("its own network too", async () => {
    await startSharedBrowserContainer(PROJECT, { appId: "cocalc-browser" });
    expect(runArgs()).toContain("--network=pasta:--no-map-gw");
    expect(runArgs()).toContain("--hostname");
  });

  it("is refused, without any podman call, unless the identity is separate or the runtime is the pinned one", async () => {
    identity = {
      mode: "keep-id",
      usernsArgs: ["--userns=keep-id:uid=2001,gid=2001"],
      status: {
        configured: "separate",
        effective: "keep-id",
        reason: "host-unsafe",
      },
    };
    await expect(
      startSharedBrowserContainer(PROJECT, { appId: "cocalc-browser" }),
    ).rejects.toThrow(RuntimeUidModeUnavailableError);
    identity = { ...identity, mode: "separate", uid: P, gid: P };
    identity.usernsArgs = SEPARATE_ARGS;
    mockRequireOci.mockRejectedValueOnce(new Error("runtime unverified"));
    await expect(
      startSharedBrowserContainer(PROJECT, { appId: "cocalc-browser" }),
    ).rejects.toThrow("runtime unverified");
    expect(mockPodman).not.toHaveBeenCalled();
    expect(mockRunSeparateBrowser).not.toHaveBeenCalled();
    expect(mockHandOffPersistent).not.toHaveBeenCalled();
  });

  it("is refused when the share is (no current browser-run view, project not running)", async () => {
    mockRunSeparateBrowser.mockRejectedValueOnce(
      new Error("this project's browser directory is not mounted"),
    );
    await expect(
      startSharedBrowserContainer(PROJECT, { appId: "cocalc-browser" }),
    ).rejects.toThrow("not mounted");
    expect(runArgs()).toBeUndefined();
  });

  it("is refused when the profiles can't be handed to the project's ids", async () => {
    mockHandOffPersistent.mockRejectedValueOnce(
      new Error("sandbox handoff: the directory is 1:1, not the run's"),
    );
    await expect(
      startSharedBrowserContainer(PROJECT, { appId: "cocalc-browser" }),
    ).rejects.toThrow("not the run's");
    expect(runArgs()).toBeUndefined();
    // the handoff is made under the project's lifecycle lock (inside
    // runSeparateBrowser), so the refusal comes from there
    expect(mockRunSeparateBrowser).toHaveBeenCalledTimes(1);
  });

  it("a failed run removes its container, and leaves the lease to runSeparateBrowser", async () => {
    mockPodman.mockImplementation(async (args: string[]) => {
      if (args[0] === "run") throw new Error("crun failed");
      return { stdout: "" };
    });
    await expect(
      startSharedBrowserContainer(PROJECT, { appId: "cocalc-browser" }),
    ).rejects.toThrow("crun failed");
    expect(mockPodman.mock.calls.map(([a]) => a).at(-1)).toEqual([
      "rm",
      "-f",
      "-t",
      "5",
      NAME,
    ]);
    expect(mockUnmountRootFs).not.toHaveBeenCalled();
    expect(mockReleaseSeparateBrowser).not.toHaveBeenCalled();
  });

  it("a same browser found running without a lease here (it outlived a daemon restart) gets one", async () => {
    mockAdoptSeparateBrowser.mockReset().mockResolvedValue(true);
    // Podman lists it, with this network and key
    mockPodman.mockImplementation(async (args: string[]) => {
      if (args[0] === "ps") return { stdout: `${NAME}\n` };
      if (args[0] === "inspect")
        return {
          stdout: args[2].includes("network") ? "project\n" : `${FP}\n`,
        };
      return { stdout: "" };
    });
    const request = {
      appId: "cocalc-browser",
      network: "project" as const,
      keyFingerprint: FP,
    };
    await startSharedBrowserContainer(PROJECT, request);
    expect(mockAdoptSeparateBrowser).toHaveBeenCalledWith({
      project_id: PROJECT,
      name: NAME,
      home: expect.any(String),
      image: "img:1",
      uid: P,
      gid: P,
    });
    expect(mockRunSeparateBrowser).not.toHaveBeenCalled();
    // it stopped meanwhile (the adoption's checks under the lock): no
    // stale success
    mockAdoptSeparateBrowser.mockResolvedValueOnce(false);
    await expect(startSharedBrowserContainer(PROJECT, request)).rejects.toThrow(
      "stopped while it was being started",
    );
    // a lease alone (e.g. a stop gave it one) is no proof: adopted (proven)
    mockAdoptSeparateBrowser.mockClear();
    mockSeparateBrowserHolds.mockReturnValue(true);
    await startSharedBrowserContainer(PROJECT, request);
    expect(mockAdoptSeparateBrowser).toHaveBeenCalledTimes(1);
    // one already proven separate here: nothing to adopt
    mockAdoptSeparateBrowser.mockClear();
    mockSeparateBrowserProven.mockReturnValue(true);
    await startSharedBrowserContainer(PROJECT, request);
    expect(mockAdoptSeparateBrowser).not.toHaveBeenCalled();
  });

  it("a same-name pre-switch keep-id browser is refused: no handoff, no run", async () => {
    mockAdoptSeparateBrowser.mockRejectedValueOnce(
      new Error(
        "this project's browser was not running as the project's own user; it was removed: start it again",
      ),
    );
    mockPodman.mockImplementation(async (args: string[]) => {
      if (args[0] === "ps") return { stdout: `${NAME}\n` };
      if (args[0] === "inspect")
        return {
          stdout: args[2].includes("network") ? "project\n" : `${FP}\n`,
        };
      return { stdout: "" };
    });
    await expect(
      startSharedBrowserContainer(PROJECT, {
        appId: "cocalc-browser",
        network: "project",
        keyFingerprint: FP,
      }),
    ).rejects.toThrow("it was removed");
    expect(mockHandOffPersistent).not.toHaveBeenCalled();
    expect(mockRunSeparateBrowser).not.toHaveBeenCalled();
    expect(runArgs()).toBeUndefined();
  });

  describe("a second browser and the profiles handoff while an older one is listed", () => {
    const OTHER_APP = "cocalc-browser-0123456789abcdef";
    const OTHER = `${NAME}-0123456789abcdef`;
    // Podman lists the old (first) browser; the start asks for a second one
    let listed: string[];
    beforeEach(() => {
      listed = [NAME];
      mockPodman.mockImplementation(async (args: string[]) => {
        if (args[0] === "ps") return { stdout: listed.join("\n") };
        return { stdout: "" };
      });
    });
    const second = async () =>
      await startSharedBrowserContainer(PROJECT, { appId: OTHER_APP });

    it("an old browser not proven separate (keep-id): refused, no handoff, no run", async () => {
      mockAdoptSeparateBrowser.mockRejectedValueOnce(
        new Error(
          "this project's browser was not running as the project's own user; it was removed: start it again",
        ),
      );
      await expect(second()).rejects.toThrow("it was removed");
      expect(mockAdoptSeparateBrowser).toHaveBeenCalledWith(
        expect.objectContaining({ name: NAME, uid: P, gid: P }),
      );
      expect(mockHandOffPersistent).not.toHaveBeenCalled();
      expect(mockRunSeparateBrowser).not.toHaveBeenCalled();
    });

    it("an old browser that can't be checked and is still listed: refused", async () => {
      mockAdoptSeparateBrowser.mockResolvedValueOnce(false);
      await expect(second()).rejects.toThrow("could not be checked");
      expect(mockHandOffPersistent).not.toHaveBeenCalled();
    });

    it("an old browser that is gone meanwhile: the second starts", async () => {
      mockAdoptSeparateBrowser.mockImplementationOnce(async () => {
        listed = [];
        return false;
      });
      await second();
      expect(mockHandOffPersistent).toHaveBeenCalledTimes(1);
      expect(runArgs()).toBeDefined();
    });

    it("under the lock, an old browser still not proven separate: no handoff", async () => {
      // adopted (true) but, under the lock, not known to be separate
      await expect(second()).rejects.toThrow("profiles are not handed over");
      expect(mockHandOffPersistent).not.toHaveBeenCalled();
      expect(runArgs()).toBeUndefined();
    });

    it("an old browser proven separate: the handoff and the run go ahead (positive control)", async () => {
      mockSeparateBrowserProven.mockImplementation(
        (_project: string, name: string) => name === NAME,
      );
      await second();
      expect(mockAdoptSeparateBrowser).not.toHaveBeenCalled();
      expect(mockHandOffPersistent).toHaveBeenCalledTimes(1);
      expect(runArgs()).toContain(OTHER);
    });

    it("a PAUSED old browser (listed only by ps -a) is checked too: refused if not separate", async () => {
      // plain ps shows no browser; ps -a shows the paused old one
      mockPodman.mockImplementation(async (args: string[]) => {
        if (args[0] === "ps")
          return { stdout: args.includes("-a") ? NAME : "" };
        return { stdout: "" };
      });
      mockAdoptSeparateBrowser.mockRejectedValueOnce(
        new Error(
          "this project's browser was not running as the project's own user; it was removed: start it again",
        ),
      );
      await expect(second()).rejects.toThrow("it was removed");
      expect(mockAdoptSeparateBrowser).toHaveBeenCalledWith(
        expect.objectContaining({ name: NAME }),
      );
      expect(mockHandOffPersistent).not.toHaveBeenCalled();
      expect(runArgs()).toBeUndefined();
    });

    it("an old browser proven by the adoption at this start: the handoff goes ahead (positive control)", async () => {
      mockAdoptSeparateBrowser.mockImplementationOnce(async () => {
        mockSeparateBrowserProven.mockImplementation(
          (_project: string, name: string) => name === NAME,
        );
        return true;
      });
      await second();
      expect(mockAdoptSeparateBrowser).toHaveBeenCalledTimes(1);
      expect(mockHandOffPersistent).toHaveBeenCalledTimes(1);
    });
  });

  it("waits for the startup cleanup; refused, without any podman call, if it failed", async () => {
    // a start that arrives while the cleanup runs waits for it
    let finish!: () => void;
    mockRequireSideCleanup.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const started = startSharedBrowserContainer(PROJECT, {
      appId: "cocalc-browser",
    });
    await new Promise((r) => setImmediate(r));
    expect(mockPodman).not.toHaveBeenCalled();
    expect(mockRunSeparateBrowser).not.toHaveBeenCalled();
    finish();
    await started;
    expect(mockRunSeparateBrowser).toHaveBeenCalledTimes(1);
    // a failed cleanup refuses every start
    mockPodman.mockClear();
    mockRunSeparateBrowser.mockClear();
    mockRequireSideCleanup.mockRejectedValueOnce(
      new Error(
        "containers left from this host's earlier runtime mode could not be removed (remove-failed:1); browsers stay off until they are",
      ),
    );
    await expect(
      startSharedBrowserContainer(PROJECT, { appId: "cocalc-browser" }),
    ).rejects.toThrow("browsers stay off");
    expect(mockPodman).not.toHaveBeenCalled();
    expect(mockRunSeparateBrowser).not.toHaveBeenCalled();
    expect(mockAdoptSeparateBrowser).not.toHaveBeenCalled();
  });

  it("its stop gives the lease back through the proof that it is gone", async () => {
    mockSeparateBrowserHolds.mockReturnValue(true);
    mockReleaseSeparateBrowser.mockResolvedValue(false);
    await stopSharedBrowserContainer(PROJECT, "cocalc-browser");
    expect(mockPodman.mock.calls[0][0]).toEqual(["rm", "-f", "-t", "5", NAME]);
    expect(mockReleaseSeparateBrowser).toHaveBeenCalledWith(PROJECT, NAME);
    // never the keep-id release
    expect(mockUnmountRootFs).not.toHaveBeenCalled();
  });
});

describe("a project's browser profiles across modes", () => {
  const IDS = { uid: P, gid: P, innerUid: INNER, innerGid: INNER };
  // the host's owner of the profiles dir: before and after podman unshare
  // chown (to the inner ids or back to 0:0)
  const deps = (owner: number, { chowns = true } = {}) => {
    const calls: string[][] = [];
    let shown = owner;
    const d: HandoffDeps = {
      daemonUid: DAEMON,
      podman: async (args) => {
        calls.push(args);
        if (args[1] === "chown" && chowns)
          shown = args.at(-2) === "0:0" ? DAEMON : P;
        return { stdout: "" };
      },
      lstat: (async (path: string) =>
        path === PROFILES
          ? { ...dirInfo(shown), gid: shown, isDirectory: () => true }
          : dirInfo(DAEMON)) as any,
    };
    return { d, calls };
  };
  beforeEach(() => {
    mockMkdir.mockReset().mockResolvedValue(undefined);
    mockChmod.mockReset().mockResolvedValue(undefined);
    mockHandOffPersistent
      .mockReset()
      .mockImplementation((...args: any[]) =>
        jest
          .requireActual("@cocalc/project-runner/run/sandbox-handoff")
          .handOffPersistentDir(...args),
      );
  });

  it("separate: the daemon's dir (new, or from keep-id) is handed to the project's ids", async () => {
    const { d, calls } = deps(DAEMON);
    expect(await prepareSharedBrowserProfiles(PROJECT, IDS, { deps: d })).toBe(
      PROFILES,
    );
    expect(calls).toEqual([
      [
        "unshare",
        "chown",
        "-R",
        "-P",
        "-h",
        "--",
        `${INNER}:${INNER}`,
        PROFILES,
      ],
    ]);
    // the private parent, and the dir made without following anything
    expect(mockMkdir).toHaveBeenCalledWith("/data/shared-browser-profiles", {
      recursive: true,
      mode: 0o700,
    });
    expect(mockMkdir).toHaveBeenCalledWith(PROFILES, { mode: 0o700 });
  });

  it("separate: an earlier run's dir is used as it is; a wrong owner afterwards refuses", async () => {
    const kept = deps(P);
    await prepareSharedBrowserProfiles(PROJECT, IDS, { deps: kept.d });
    expect(kept.calls).toEqual([]);
    const stuck = deps(DAEMON, { chowns: false });
    await expect(
      prepareSharedBrowserProfiles(PROJECT, IDS, { deps: stuck.d }),
    ).rejects.toThrow("not the run's");
  });

  it("separate: refuses a profiles root that isn't the daemon's", async () => {
    const { d } = deps(DAEMON);
    d.lstat = (async () => dirInfo(4242)) as any;
    await expect(
      prepareSharedBrowserProfiles(PROJECT, IDS, { deps: d }),
    ).rejects.toThrow("not the host's");
  });

  it("keep-id: the daemon's dir as before; one left by a separate host is taken back, never under a live browser", async () => {
    const mine = deps(DAEMON);
    await prepareSharedBrowserProfiles(PROJECT, undefined, {
      deps: mine.d,
      browsersListed: async () => {
        throw Error("not asked");
      },
    });
    expect(mine.calls).toEqual([]);

    const left = deps(P);
    await expect(
      prepareSharedBrowserProfiles(PROJECT, undefined, {
        deps: left.d,
        browsersListed: async () => true,
      }),
    ).rejects.toThrow("still running");
    expect(left.calls).toEqual([]);
    await prepareSharedBrowserProfiles(PROJECT, undefined, {
      deps: left.d,
      browsersListed: async () => false,
    });
    expect(left.calls).toEqual([
      ["unshare", "chown", "-R", "-P", "-h", "--", "0:0", PROFILES],
    ]);

    const stuck = deps(P, { chowns: false });
    await expect(
      prepareSharedBrowserProfiles(PROJECT, undefined, {
        deps: stuck.d,
        browsersListed: async () => false,
      }),
    ).rejects.toThrow("not the daemon's");
  });

  it("stale profiles: the daemon's go with rm, a separate run's through podman unshare rm", async () => {
    const gone = "44444444-4444-4444-8444-444444444444";
    const theirs = "55555555-5555-4555-8555-555555555555";
    const stuck = "66666666-6666-4666-8666-666666666666";
    mockReaddir.mockResolvedValue([gone, theirs, stuck, PROJECT, "x"]);
    const calls: string[][] = [];
    const removed = new Set<string>();
    const root = "/data/shared-browser-profiles";
    mockRm.mockReset().mockImplementation(async (path: string) => {
      if (path === `${root}/${stuck}`) throw new Error("EACCES");
      removed.add(path);
    });
    const d: HandoffDeps = {
      daemonUid: DAEMON,
      podman: async (args) => {
        calls.push(args);
        removed.add(args.at(-1)!);
        return { stdout: "" };
      },
      lstat: (async (path: string) => {
        if (path === root) return dirInfo(DAEMON);
        if (removed.has(path))
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return dirInfo(path.endsWith(theirs) ? P : DAEMON);
      }) as any,
    };
    await cleanupStaleSharedBrowserProfiles((id) => id === PROJECT, d);
    expect(mockRm.mock.calls.map(([p]) => p)).toEqual([
      `${root}/${gone}`,
      `${root}/${stuck}`,
    ]);
    expect(calls).toEqual([
      ["unshare", "rm", "-rf", "--one-file-system", "--", `${root}/${theirs}`],
      ["unshare", "rm", "-rf", "--one-file-system", "--", `${root}/${stuck}`],
    ]);
  });
});
