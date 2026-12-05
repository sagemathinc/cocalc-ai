/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Codex device login on a separate host: a one-off sandbox run under the
// project's ids, writing only the handed-over staging CODEX_HOME. The podman
// wrapper and the launch gate are the real ones: an argv that reaches spawn
// passed the gate.

import { EventEmitter } from "node:events";
import { separateUsernsArgs } from "@cocalc/project-runner/run/runtime-identity";
import { OCI_RUNTIME_PATH } from "@cocalc/project-runner/run/oci-runtime";
import { SHELL_ENVIRONMENT_EXCLUDE_CONFIG } from "./shell-snapshots";
import { spawnCodexDeviceLoginSeparate } from "./codex-device-login-separate";

const PROJECT = "00000000-0000-4000-8000-000000000001";
const P = 1073741824;
const INNER = 4194305;
const SEPARATE_ARGS = separateUsernsArgs(INNER, INNER);
const ROOTFS = `/run/cocalc/project-rootfs/${PROJECT}/root`;
const HOME_VIEW = `/run/cocalc/project-views/${PROJECT}/home`;
const STAGING =
  "/mnt/cocalc/data/secrets/codex-subscriptions/a/.pending/00000000-0000-4000-8000-000000000002";
const CODEX_BIN_DIR = "/opt/cocalc/tools/current";

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = new EventEmitter();
  pid: number | undefined = 1234;
  kill = jest.fn();
}

let order: string[] = [];
let identity: any;
let proc: FakeProc;
const spawnMock = jest.fn();
const mockAcquire = jest.fn();
const mockRelease = jest.fn();
const mockRequireOci = jest.fn();
const mockCheckRunDir = jest.fn();
const mockHandOff = jest.fn();
const mockTakeBack = jest.fn();
const mockRemoveDir = jest.fn();
const mockGone = jest.fn();
const mockRemoveContainer = jest.fn();

jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  spawn: (...args: any[]) => spawnMock(...args),
}));
jest.mock("@cocalc/backend/podman/env", () => ({ podmanEnv: () => ({}) }));
jest.mock("@cocalc/backend/logger", () => {
  const factory = () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  });
  return { __esModule: true, default: factory, getLogger: factory };
});
jest.mock("node:fs/promises", () => ({
  ...jest.requireActual("node:fs/promises"),
  readFile: async () => "image-file-in-home:latest\n",
}));
jest.mock("@cocalc/project-runner/run/filesystem", () => ({
  localPath: async () => ({
    home: `/mnt/cocalc/project-${PROJECT}`,
    scratch: `/mnt/cocalc/project-${PROJECT}-scratch`,
  }),
}));
jest.mock("@cocalc/project-runner/run/rootfs", () => ({
  getImageNamePath: () => "/x/current-image.txt",
}));
jest.mock("@cocalc/project-runner/run/podman", () => ({
  networkArgument: () => "--network=pasta",
  projectPoolPodmanLauncher: () => undefined,
  resolveSharedScratchMount: async () => undefined,
  separateIdentityForStart: async () => identity,
  acquireSeparateSandbox: (...args: any[]) => mockAcquire(...args),
  releaseSeparateSandbox: (...args: any[]) => mockRelease(...args),
}));
jest.mock("@cocalc/project-runner/run/oci-runtime", () => ({
  ...jest.requireActual("@cocalc/project-runner/run/oci-runtime"),
  requireOciRuntimeForStart: (...args: any[]) => mockRequireOci(...args),
}));
jest.mock("@cocalc/project-runner/run/sandbox-handoff", () => ({
  checkRunDir: (...args: any[]) => mockCheckRunDir(...args),
  handOffWritableRunDir: (...args: any[]) => mockHandOff(...args),
  takeBackRunDir: (...args: any[]) => mockTakeBack(...args),
  removeHandedOffRunDir: (...args: any[]) => mockRemoveDir(...args),
}));
jest.mock("@cocalc/project-runner/run/sandbox-exec", () => ({
  separateRunGone: (...args: any[]) => mockGone(...args),
  removeContainer: (...args: any[]) => mockRemoveContainer(...args),
}));
jest.mock("@cocalc/project-runner/run/runtime-hardening", () => ({
  checkDaemonStateAfterSeparateStart: async () => {},
}));
jest.mock("./codex-project", () => ({
  resolveCodexBinary: async () => ({
    hostPath: `${CODEX_BIN_DIR}/codex`,
    containerPath: "/opt/codex/bin/codex",
    mount: CODEX_BIN_DIR,
  }),
  getOptionalCertMounts: async () => ({
    mounts: [
      { source: "/etc/ssl/certs", target: "/etc/ssl/certs", readOnly: true },
    ],
    env: {
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      SSL_CERT_DIR: "/etc/ssl/certs",
    },
  }),
}));

const step =
  (name: string, value?: any) =>
  async (..._args: any[]) => {
    order.push(name);
    return value;
  };

describe("Codex device login on a separate host", () => {
  const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
  beforeEach(() => {
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
    order = [];
    identity = {
      mode: "separate",
      uid: P,
      gid: P,
      innerUid: INNER,
      innerGid: INNER,
      usernsArgs: SEPARATE_ARGS,
      status: { configured: "separate", effective: "separate" },
    };
    proc = new FakeProc();
    spawnMock.mockReset().mockImplementation(() => {
      order.push("run");
      return proc;
    });
    mockAcquire
      .mockReset()
      .mockImplementation(
        step("acquire", { rootfs: ROOTFS, views: { home: HOME_VIEW } }),
      );
    mockRelease.mockReset().mockImplementation(step("release"));
    mockRequireOci.mockReset().mockImplementation(step("oci"));
    mockCheckRunDir.mockReset().mockImplementation(step("check"));
    mockHandOff.mockReset().mockImplementation(step("handoff"));
    mockTakeBack.mockReset().mockImplementation(step("take-back"));
    mockRemoveDir.mockReset().mockImplementation(step("remove-dir"));
    mockGone.mockReset().mockImplementation(step("gone", true));
    mockRemoveContainer.mockReset().mockImplementation(step("rm-container"));
  });
  afterAll(() => {
    if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
  });

  const start = () =>
    spawnCodexDeviceLoginSeparate({ projectId: PROJECT, codexHome: STAGING });
  const runArgs = (): string[] => spawnMock.mock.calls[0][1];

  it("runs codex login under the project's map and user, the pinned runtime and its rootfs only", async () => {
    const login = await start();
    expect(spawnMock.mock.calls[0][0]).toBe("podman");
    const args = runArgs();
    const name = login.containerName;
    expect(name).toMatch(
      new RegExp(`^sandbox-${PROJECT}-codex-login-\\d+-[0-9a-f]{8}$`),
    );
    expect(args).toEqual([
      "run",
      "--runtime",
      OCI_RUNTIME_PATH,
      "--cgroups=disabled",
      "--rm",
      "-i",
      ...SEPARATE_ARGS,
      "--user",
      "2001:2001",
      "--read-only",
      "--security-opt=no-new-privileges",
      "--network=pasta",
      "--name",
      name,
      "--workdir",
      "/home/user",
      "-e",
      "CODEX_HOME=/run/cocalc/codex-subscription",
      "-e",
      "HOME=/home/user",
      "-e",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "-e",
      "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt",
      "-e",
      "SSL_CERT_DIR=/etc/ssl/certs",
      "--tmpfs",
      "/home/user",
      `--mount=type=bind,source=${CODEX_BIN_DIR},target=/opt/codex/bin,ro`,
      "--mount=type=bind,source=/etc/ssl/certs,target=/etc/ssl/certs,ro",
      `--mount=type=bind,source=${STAGING},target=/run/cocalc/codex-subscription,rw`,
      "--rootfs",
      ROOTFS,
      "/opt/codex/bin/codex",
      "--config",
      SHELL_ENVIRONMENT_EXCLUDE_CONFIG,
      "login",
      "--device-auth",
    ]);
    // no project home or scratch (not even the home view), no tokens or keys
    const joined = args.join(" ");
    expect(joined).not.toContain(`/mnt/cocalc/project-${PROJECT}`);
    expect(joined).not.toContain(HOME_VIEW);
    const envKeys = args
      .filter((_, i) => args[i - 1] === "-e")
      .map((kv) => kv.split("=")[0]);
    expect(envKeys).toEqual([
      "CODEX_HOME",
      "HOME",
      "PATH",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
    ]);
    // nor through the client's own environment
    expect(Object.keys(spawnMock.mock.calls[0][2].env ?? {})).toEqual([]);
    expect(mockAcquire).toHaveBeenCalledWith({
      project_id: PROJECT,
      home: `/mnt/cocalc/project-${PROJECT}`,
      scratch: false,
      image: "image-file-in-home:latest",
      uid: P,
    });
    expect(mockRequireOci).toHaveBeenCalledWith(PROJECT, { mode: "separate" });
    expect(mockHandOff).toHaveBeenCalledWith(STAGING, {
      uid: P,
      gid: P,
      innerUid: INNER,
      innerGid: INNER,
    });
    // the client's output is live
    const out: string[] = [];
    login.proc.stdout.on("data", (chunk) => out.push(`${chunk}`));
    proc.stdout.emit("data", "Enter this one-time code\n ABCD-12345\n");
    expect(out).toEqual(["Enter this one-time code\n ABCD-12345\n"]);
    proc.emit("close", 0, null);
    await expect(login.settled).resolves.toEqual({ code: 0, signal: null });
  });

  it("acquires, hands over, runs; then proves the container gone, takes back, releases", async () => {
    const login = await start();
    expect(order).toEqual(["oci", "check", "acquire", "handoff", "run"]);
    proc.emit("close", 1, null);
    await expect(login.settled).resolves.toEqual({ code: 1, signal: null });
    expect(order).toEqual([
      "oci",
      "check",
      "acquire",
      "handoff",
      "run",
      "gone",
      "take-back",
      "release",
    ]);
    expect(mockGone).toHaveBeenCalledWith(login.containerName);
    expect(mockTakeBack).toHaveBeenCalledWith(STAGING);
    expect(mockRelease).toHaveBeenCalledWith(PROJECT);
    expect(mockRemoveDir).not.toHaveBeenCalled();
  });

  it("keeps the share and fails when the container isn't provably gone", async () => {
    mockGone.mockImplementation(step("gone", false));
    const login = await start();
    proc.emit("close", 0, null);
    await expect(login.settled).rejects.toThrow("could not be stopped");
    expect(mockTakeBack).not.toHaveBeenCalled();
    expect(mockRelease).not.toHaveBeenCalled();
    // the staging home (whatever the login wrote) is removed all the same
    expect(mockRemoveDir).toHaveBeenCalledWith(STAGING);
  });

  it("fails, and still releases, when the staging home can't be taken back", async () => {
    mockTakeBack.mockRejectedValue(new Error("untrusted and removed"));
    const login = await start();
    proc.emit("close", 0, null);
    await expect(login.settled).rejects.toThrow("untrusted");
    // taken back (and failed) only after the proof, released after that
    expect(order.slice(-2)).toEqual(["gone", "release"]);
    expect(mockTakeBack).toHaveBeenCalledWith(STAGING);
    expect(mockRelease).toHaveBeenCalledWith(PROJECT);
  });

  it("cancel kills the client and removes the container; settles after close", async () => {
    const login = await start();
    login.cancel();
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    expect(mockRemoveContainer).toHaveBeenCalledWith(login.containerName);
    expect(mockGone).not.toHaveBeenCalled();
    proc.emit("close", null, "SIGTERM");
    await expect(login.settled).resolves.toEqual({
      code: null,
      signal: "SIGTERM",
    });
    expect(order.slice(-3)).toEqual(["gone", "take-back", "release"]);
  });

  it("refuses when the handoff fails: nothing runs, the staging home goes, the share is released", async () => {
    mockHandOff.mockRejectedValue(new Error("sandbox handoff: not owned"));
    await expect(start()).rejects.toThrow("sandbox handoff");
    expect(spawnMock).not.toHaveBeenCalled();
    expect(mockRemoveDir).toHaveBeenCalledWith(STAGING);
    expect(mockRelease).toHaveBeenCalledWith(PROJECT);
  });

  it("never removes a directory that isn't a private staging directory", async () => {
    mockCheckRunDir.mockRejectedValue(new Error("not private"));
    await expect(start()).rejects.toThrow("not private");
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockHandOff).not.toHaveBeenCalled();
    expect(mockRemoveDir).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses when the pinned runtime isn't verified, before any mount", async () => {
    mockRequireOci.mockRejectedValue(new Error("runtime-digest"));
    await expect(start()).rejects.toThrow("runtime-digest");
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockRelease).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses when the project's identity isn't separate", async () => {
    identity = {
      mode: "keep-id",
      usernsArgs: ["--userns=keep-id:uid=2001,gid=2001"],
      status: {
        configured: "separate",
        effective: "keep-id",
        reason: "host-unsafe",
      },
    };
    await expect(start()).rejects.toThrow("can't start projects right now");
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses on a host that isn't separate", async () => {
    process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "keep-id";
    await expect(start()).rejects.toThrow("only on a separate host");
    expect(mockRequireOci).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
