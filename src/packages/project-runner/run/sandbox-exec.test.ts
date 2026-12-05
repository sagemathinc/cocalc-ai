/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { sandboxExec } from "./sandbox-exec";
import { runContainedSandboxCommand } from "./sandbox-command-containment";
import { MANAGED_SANDBOX_COMMAND_SUPERVISOR } from "./sandbox-command-supervisor";

jest.mock("./sandbox-command-containment", () => ({
  runContainedSandboxCommand: jest.fn(async () => ({
    code: 0,
    stdout: "",
    stderr: "",
  })),
}));

const execFileMock = jest.fn();
const podmanEnvMock = jest.fn(() => ({
  PATH: "/usr/bin",
  XDG_RUNTIME_DIR: "/mnt/cocalc/data/tmp/cocalc-podman-runtime-2000",
  CONTAINERS_CGROUP_MANAGER: "cgroupfs",
}));

jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  execFile: (...args: any[]) => execFileMock(...args),
}));

jest.mock("@cocalc/backend/podman/env", () => ({
  podmanEnv: () => podmanEnvMock(),
}));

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

describe("sandboxExec", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    podmanEnvMock.mockClear();
  });

  it("uses the shared Podman runtime environment for container exec", async () => {
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback(undefined, "marker\n", "");
    });

    await expect(
      sandboxExec({
        project_id: "00000000-0000-4000-8000-000000000001",
        script: "printf marker",
      }),
    ).resolves.toEqual({
      stdout: "marker\n",
      stderr: "",
      code: 0,
    });

    expect(podmanEnvMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).toHaveBeenCalledWith(
      "bash",
      expect.arrayContaining([
        "cocalc-project-podman",
        "exec",
        "project-00000000-0000-4000-8000-000000000001",
      ]),
      expect.objectContaining({
        cwd: "/",
        env: {
          PATH: "/usr/bin",
          XDG_RUNTIME_DIR: "/mnt/cocalc/data/tmp/cocalc-podman-runtime-2000",
          CONTAINERS_CGROUP_MANAGER: "cgroupfs",
        },
      }),
      expect.any(Function),
    );
  });

  // (a separate host runs it under the project's ids: sandbox-exec-separate.test.ts)
  it("the ephemeral sidecar is refused on an invalid host, without any podman call", async () => {
    const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    try {
      for (const mode of ["Separate", "x", "separate "]) {
        process.env.COCALC_PROJECT_RUNTIME_UID_MODE = mode;
        await expect(
          sandboxExec({
            project_id: "00000000-0000-4000-8000-000000000001",
            script: "true",
            useEphemeral: true,
          }),
        ).rejects.toThrow("not available on this host yet");
      }
      expect(execFileMock).not.toHaveBeenCalled();
      expect(runContainedSandboxCommand).not.toHaveBeenCalled();
    } finally {
      if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
      else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
    }
  });

  it("an invalid mode refuses even an exec into the project's own container, without any podman call", async () => {
    const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    try {
      process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "Separate";
      await expect(
        sandboxExec({
          project_id: "00000000-0000-4000-8000-000000000001",
          script: "true",
        }),
      ).rejects.toThrow("not available on this host yet");
      expect(execFileMock).not.toHaveBeenCalled();
      expect(runContainedSandboxCommand).not.toHaveBeenCalled();
    } finally {
      if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
      else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
    }
  });

  it("an exec into the project's own container is allowed on a separate host (its map)", async () => {
    const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback(undefined, "ok", "");
    });
    try {
      process.env.COCALC_PROJECT_RUNTIME_UID_MODE = "separate";
      await sandboxExec({
        project_id: "00000000-0000-4000-8000-000000000001",
        script: "true",
      });
      const args = execFileMock.mock.calls[0][1] as string[];
      expect(args).toContain("exec");
      expect(args).toContain("project-00000000-0000-4000-8000-000000000001");
      expect(args.some((x) => x.startsWith("--userns"))).toBe(false);
    } finally {
      if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
      else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
    }
  });

  it("passes scoped CLI file paths only to the project exec", async () => {
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback(undefined, "", "");
    });
    await sandboxExec({
      project_id: "00000000-0000-4000-8000-000000000001",
      script: "true",
      env: { COCALC_BEARER_TOKEN_FILE: "/tmp/scoped/token" },
    });
    const args = execFileMock.mock.calls[0][1] as string[];
    expect(args).toContain("COCALC_BEARER_TOKEN_FILE=/tmp/scoped/token");
    expect(args).not.toContain("COCALC_BEARER_TOKEN=/tmp/scoped/token");
    expect(execFileMock.mock.calls[0][2].env).not.toHaveProperty(
      "COCALC_BEARER_TOKEN_FILE",
    );
  });

  it("streams through the same supervised project launcher and scoped environment", async () => {
    const signal = new AbortController().signal;
    const onOutput = jest.fn();
    const onCleanupConfirmed = jest.fn();
    await sandboxExec({
      project_id: "00000000-0000-4000-8000-000000000001",
      script: "long-build",
      env: { COCALC_BEARER_TOKEN_FILE: "/tmp/scoped/token" },
      signal,
      onOutput,
      onCleanupConfirmed,
      timeoutMs: 3600000,
    });
    expect(execFileMock).not.toHaveBeenCalled();
    expect(runContainedSandboxCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "00000000-0000-4000-8000-000000000001",
        signal,
        onOutput,
        onCleanupConfirmed,
        timeoutMs: 3600000,
        args: expect.arrayContaining([
          "project-00000000-0000-4000-8000-000000000001",
          MANAGED_SANDBOX_COMMAND_SUPERVISOR,
          "long-build",
          "COCALC_BEARER_TOKEN_FILE=/tmp/scoped/token",
        ]),
      }),
    );
    await expect(
      sandboxExec({ project_id: "fixture", script: "x", onOutput }),
    ).rejects.toThrow("lease");
  });
});
