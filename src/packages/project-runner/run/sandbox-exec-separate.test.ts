/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// The ephemeral sandbox run on a separate host: the project's own map and
// user, the pinned runtime, the project's views and idmapped rootfs (shared
// with the project container through podman.ts's holder count), and run
// directories handed to the run's ids. The podman wrapper and the launch
// gate are the real ones: an argv that reaches execFile passed the gate.

import { sandboxExec } from "./sandbox-exec";
import { OCI_RUNTIME_PATH } from "./oci-runtime";
import { separateUsernsArgs } from "./runtime-identity";

const PROJECT = "00000000-0000-4000-8000-000000000001";
const P = 1073741824;
const INNER = 4194305;
const SEPARATE_ARGS = separateUsernsArgs(INNER, INNER);
const VIEW = (kind: string) => `/run/cocalc/project-views/${PROJECT}/${kind}`;
const ROOTFS = `/run/cocalc/project-rootfs/${PROJECT}/root`;

const execFileMock = jest.fn();
let identity: any;
const mockAcquire = jest.fn();
const mockRelease = jest.fn(async (..._args: any[]) => {});
const mockRequireOci = jest.fn(async (..._args: any[]) => {});
const mockHandOff = jest.fn(async (..._args: any[]) => {});
const mockCheckRunDir = jest.fn(async (..._args: any[]) => {});
const mockRemove = jest.fn(async (..._args: any[]) => {});
const mockPodmanRuntimeArgs = jest.fn(async () => ["--runtime", "crun"]);
const mockKeepIdMount = jest.fn(async (..._args: any[]) => "/roots/project");

jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  execFile: (...args: any[]) => execFileMock(...args),
}));
jest.mock("@cocalc/backend/podman/env", () => ({ podmanEnv: () => ({}) }));
jest.mock("./filesystem", () => ({
  localPath: async () => ({
    home: `/mnt/cocalc/project-${PROJECT}`,
    scratch: `/mnt/cocalc/project-${PROJECT}-scratch`,
  }),
}));
jest.mock("fs/promises", () => ({
  ...jest.requireActual("fs/promises"),
  readFile: async () => "image-file-in-home:latest",
}));
jest.mock("./env", () => ({
  getEnvironment: async () => ({ PATH: "/usr/bin", HOME: "/home/user" }),
}));
jest.mock("./mounts", () => ({
  getCoCalcMounts: () => ({ "/opt/cocalc/lib": "/opt/cocalc/lib" }),
}));
jest.mock("./rootfs", () => ({
  getImageNamePath: () => "/x/current-image.txt",
  mount: (...args: any[]) => mockKeepIdMount(...args),
  unmount: async () => {},
}));
jest.mock("./podman", () => ({
  getImage: (config?: { image?: string }) => config?.image || "default-image",
  networkArgument: () => "--network=pasta",
  containerConatHostArgs: async () => [],
  podmanRuntimeArgs: () => mockPodmanRuntimeArgs(),
  projectPoolPodmanLauncher: () => undefined,
  resolveSharedScratchMount: async () => undefined,
  separateIdentityForStart: async () => identity,
  acquireSeparateSandbox: (...args: any[]) => mockAcquire(...args),
  releaseSeparateSandbox: (...args: any[]) => mockRelease(...args),
}));
jest.mock("./oci-runtime", () => ({
  ...jest.requireActual("./oci-runtime"),
  requireOciRuntimeForStart: (...args: any[]) => mockRequireOci(...args),
}));
jest.mock("./sandbox-handoff", () => ({
  checkRunDir: (...args: any[]) => mockCheckRunDir(...args),
  handOffRunDir: (...args: any[]) => mockHandOff(...args),
  removeHandedOffRunDir: (...args: any[]) => mockRemove(...args),
}));
jest.mock("./runtime-hardening", () => ({
  checkDaemonStateAfterSeparateStart: async () => {},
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

const RUN_DIR = "/mnt/cocalc/data/cache/sensor-runs/r1";
const isPs = (args: string[]) => args.includes("ps") && args.includes("-a");
const isRm = (args: string[]) =>
  args.includes("rm") && args.includes("--force");
const sensor = (extra: any = {}) =>
  sandboxExec({
    project_id: PROJECT,
    script: "",
    useEphemeral: true,
    argv: ["/bin/bash", "-lc", "true"],
    extraMounts: [
      {
        source: RUN_DIR,
        target: "/run/cocalc-sensor",
        readOnly: true,
        handoff: true,
      },
    ],
    tmpfs: ["/tmp"],
    noNewPrivileges: true,
    ...extra,
  });

describe("sandboxExec on a separate host", () => {
  const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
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
    // podman ps (is the run's container gone?) lists nothing
    execFileMock
      .mockReset()
      .mockImplementation((_c, a, _o, callback) =>
        callback(undefined, isPs(a) ? "" : "ok\n", ""),
      );
    mockAcquire.mockReset().mockImplementation(async ({ scratch }) => ({
      rootfs: ROOTFS,
      views: {
        home: VIEW("home"),
        ...(scratch ? { scratch: VIEW("scratch") } : {}),
      },
    }));
    for (const m of [
      mockRelease,
      mockRequireOci,
      mockHandOff,
      mockCheckRunDir,
      mockRemove,
      mockPodmanRuntimeArgs,
      mockKeepIdMount,
    ])
      m.mockClear();
  });
  afterAll(() => {
    if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
  });
  const runArgs = (): string[] => execFileMock.mock.calls[0][1];
  const sources = (args: string[]) =>
    args
      .filter((a) => a.startsWith("--mount="))
      .map((a) => /source=([^,]*)/.exec(a)![1]);

  it("runs under the project's own map and user, with the pinned runtime", async () => {
    await expect(sensor()).resolves.toMatchObject({ code: 0 });
    const args = runArgs();
    expect(execFileMock.mock.calls[0][0]).toBe("podman");
    // the same map as the project container (same identity), then its user
    const at = args.indexOf(SEPARATE_ARGS[0]);
    expect(args.slice(at, at + SEPARATE_ARGS.length + 2)).toEqual([
      ...SEPARATE_ARGS,
      "--user",
      "2001:2001",
    ]);
    expect(args.some((a) => a.startsWith("--userns"))).toBe(false);
    expect(args.filter((a) => a === "--runtime")).toHaveLength(1);
    expect(args[args.indexOf("--runtime") + 1]).toBe(OCI_RUNTIME_PATH);
    // keep-id's runtime choice and rootfs mount are not used
    expect(mockPodmanRuntimeArgs).not.toHaveBeenCalled();
    expect(mockKeepIdMount).not.toHaveBeenCalled();
    expect(args[args.indexOf("--rootfs") + 1]).toBe(ROOTFS);
    expect(mockRequireOci).toHaveBeenCalledWith(PROJECT, { mode: "separate" });
  });

  it("mounts the project's views, never its raw dirs", async () => {
    await sensor({ tmpfs: undefined, extraMounts: [] });
    const args = runArgs();
    expect(mockAcquire).toHaveBeenCalledWith({
      project_id: PROJECT,
      home: `/mnt/cocalc/project-${PROJECT}`,
      scratch: true,
      image: "image-file-in-home:latest",
      uid: P,
    });
    expect(sources(args)).toEqual([
      VIEW("home"),
      VIEW("scratch"),
      "/opt/cocalc/lib",
    ]);
    expect(args).toContain(
      "--mount=type=bind,source=/opt/cocalc/lib,target=/opt/cocalc/lib,ro",
    );
    expect(args.join(" ")).not.toContain(`/mnt/cocalc/project-${PROJECT}`);
    // an in-memory /tmp needs no scratch view
    execFileMock.mockClear();
    await sensor();
    expect(mockAcquire).toHaveBeenLastCalledWith(
      expect.objectContaining({ scratch: false }),
    );
    expect(sources(runArgs())).toEqual([
      VIEW("home"),
      RUN_DIR,
      "/opt/cocalc/lib",
    ]);
    expect(runArgs()).toContain(
      `--mount=type=bind,source=${RUN_DIR},target=/run/cocalc-sensor,ro`,
    );
  });

  it("hands each run directory to the run's ids before the run, removes it and releases after", async () => {
    const order: string[] = [];
    mockAcquire.mockImplementationOnce(async () => {
      order.push("acquire");
      return { rootfs: ROOTFS, views: { home: VIEW("home") } };
    });
    mockHandOff.mockImplementationOnce(async () => void order.push("handoff"));
    execFileMock.mockImplementationOnce((_c, _a, _o, cb) => {
      order.push("run");
      cb(undefined, "", "");
    });
    mockRemove.mockImplementationOnce(async () => void order.push("remove"));
    mockRelease.mockImplementationOnce(async () => void order.push("release"));
    await sensor();
    expect(order).toEqual(["acquire", "handoff", "run", "remove", "release"]);
    expect(mockHandOff).toHaveBeenCalledWith(RUN_DIR, {
      uid: P,
      gid: P,
      innerUid: INNER,
      innerGid: INNER,
    });
    expect(mockRemove).toHaveBeenCalledWith(RUN_DIR);
    expect(mockRelease).toHaveBeenCalledWith(PROJECT);
  });

  it("refuses the run when the handoff fails, and still cleans up", async () => {
    mockHandOff.mockRejectedValueOnce(new Error("sandbox handoff: not owned"));
    await expect(sensor()).rejects.toThrow("sandbox handoff");
    expect(execFileMock).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith(RUN_DIR);
    expect(mockRelease).toHaveBeenCalledWith(PROJECT);
  });

  it("never removes a directory that isn't a private run directory", async () => {
    mockCheckRunDir.mockRejectedValueOnce(new Error("not private"));
    await expect(sensor()).rejects.toThrow("not private");
    expect(mockHandOff).not.toHaveBeenCalled();
    expect(mockRemove).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
    expect(mockRelease).toHaveBeenCalledWith(PROJECT);
  });

  it("refuses any other extra mount before anything runs", async () => {
    for (const mount of [
      { source: "/somewhere", target: "/x", readOnly: true },
      { source: RUN_DIR, target: "/x", handoff: true },
      { source: RUN_DIR, target: "/x", readOnly: false, handoff: true },
    ]) {
      await expect(sensor({ extraMounts: [mount] })).rejects.toThrow(
        "mounts only its own read-only run directories",
      );
    }
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockRequireOci).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("refuses when the pinned runtime isn't verified, before any mount", async () => {
    mockRequireOci.mockRejectedValueOnce(new Error("runtime-digest"));
    await expect(sensor()).rejects.toThrow("runtime-digest");
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockRelease).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("refuses when the project's identity isn't separate (as its start would)", async () => {
    identity = {
      mode: "keep-id",
      usernsArgs: ["--userns=keep-id:uid=2001,gid=2001"],
      status: {
        configured: "separate",
        effective: "keep-id",
        reason: "host-unsafe",
      },
    };
    await expect(sensor()).rejects.toThrow("can't start projects right now");
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("releases its share even when the run fails", async () => {
    execFileMock.mockImplementationOnce((_c, _a, _o, cb) =>
      cb(Object.assign(new Error("exit 3"), { code: 3 }), "", "bad"),
    );
    await expect(sensor()).resolves.toMatchObject({ code: 3 });
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it("keeps its share while its container may still be alive", async () => {
    // the run returns, but podman still lists its container and can't remove it
    let listed = true;
    execFileMock.mockImplementation((_c, a, _o, cb) => {
      if (isPs(a)) {
        const name = a[a.indexOf("--filter") + 1].replace(/^name=\^|\$$/g, "");
        return cb(undefined, listed ? `${name}\n` : "", "");
      }
      if (isRm(a)) return cb(new Error("container is busy"), "", "");
      cb(undefined, "", "");
    });
    await sensor();
    const ps = execFileMock.mock.calls.filter(([, a]) => isPs(a));
    expect(ps).toHaveLength(2);
    // the very container this run started
    expect(ps[0][1]).toContain(
      `name=^${runArgs()[runArgs().indexOf("--name") + 1]}$`,
    );
    expect(execFileMock.mock.calls.filter(([, a]) => isRm(a))).toHaveLength(1);
    expect(mockRelease).not.toHaveBeenCalled();
    // the run directory is removed all the same (the run loses access)
    expect(mockRemove).toHaveBeenCalledWith(RUN_DIR);

    // podman can't tell: no proof, kept too
    execFileMock
      .mockReset()
      .mockImplementation((_c, a, _o, cb) =>
        isPs(a)
          ? cb(new Error("podman failed"), "", "")
          : cb(undefined, "", ""),
      );
    await sensor();
    expect(mockRelease).not.toHaveBeenCalled();

    // removed on the second try: released
    listed = true;
    execFileMock.mockReset().mockImplementation((_c, a, _o, cb) => {
      if (isPs(a)) return cb(undefined, listed ? "x\n" : "", "");
      if (isRm(a)) listed = false;
      cb(undefined, "", "");
    });
    await sensor();
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it("keeps the managed (streaming) path refused for ephemeral runs", async () => {
    await expect(
      sandboxExec({
        project_id: PROJECT,
        script: "x",
        useEphemeral: true,
        signal: new AbortController().signal,
        onOutput: () => {},
      }),
    ).rejects.toThrow("existing project container");
    expect(mockAcquire).not.toHaveBeenCalled();
  });
});
