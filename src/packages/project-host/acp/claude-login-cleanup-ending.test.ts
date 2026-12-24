/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Reading /proc/PID/stat of a process that is ending can give ESRCH.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Read = (path: any, ...args: any[]) => Promise<any>;
let mockRead: ((read: Read, path: any, args: any[]) => Promise<any>) | null =
  null;
jest.mock("node:fs/promises", () => {
  const real = jest.requireActual("node:fs/promises");
  return {
    ...real,
    readFile: (path: any, ...args: any[]) =>
      mockRead == null
        ? real.readFile(path, ...args)
        : mockRead(real.readFile, path, args),
  };
});

import { killClaudeLoginProcesses } from "./claude-login-cleanup";
import { harnessOwner } from "./harness-reaper";
import { ClaudeSubscriptionLoginService } from "./claude-subscription-login";

const failure = (code: string) =>
  Object.assign(Error(`${code}: read`), { code });

describe("a sign-in process that is ending", () => {
  let home: string;
  let child: ReturnType<typeof spawn>;
  let exited: Promise<unknown>;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "login-ending-test-"));
    child = spawn(
      process.execPath,
      ["-e", 'console.log("ready"); setInterval(()=>{}, 1000)'],
      { detached: true, env: { CLAUDE_CONFIG_DIR: home }, stdio: "pipe" },
    );
    exited = once(child, "exit");
    await once(child.stdout!, "data");
  });
  afterEach(async () => {
    mockRead = null;
    jest.restoreAllMocks();
    child.kill("SIGKILL");
    await exited;
    await rm(home, { recursive: true, force: true });
  });

  // Once it was killed, its stat is still there for so many reads, then the
  // read fails with code.
  function endsWith(code: string, readsBefore: number) {
    let before = "";
    let killed = false;
    let failures = 0;
    const kill = process.kill.bind(process);
    jest.spyOn(process, "kill").mockImplementation((pid, signal) => {
      killed ||= Math.abs(pid) === child.pid;
      return kill(pid, signal);
    });
    mockRead = async (read, path, args) => {
      if (path !== `/proc/${child.pid}/stat`) return await read(path, ...args);
      if (!killed) return (before = await read(path, ...args));
      if (readsBefore-- > 0) return before;
      failures++;
      throw failure(code);
    };
    return () => failures;
  }

  it.each([0, 1])(
    "has ended when its stat gives ESRCH (after %s)",
    async (n) => {
      const failures = endsWith("ESRCH", n);
      await killClaudeLoginProcesses(home);
      expect(failures()).toBe(1);
    },
  );

  it("another failure is still one", async () => {
    endsWith("EIO", 0);
    await expect(killClaudeLoginProcesses(home)).rejects.toMatchObject({
      code: "EIO",
    });
  });

  it("is gone for harnessOwner as well", async () => {
    mockRead = async (read, path, args) => {
      if (path === `/proc/${child.pid}/stat`) throw failure("ESRCH");
      return await read(path, ...args);
    };
    await expect(harnessOwner(child.pid)).rejects.toMatchObject({
      code: "ACP_WORKER_NOT_FOUND",
    });
  });

  it("the service's cleanup error keeps its cause", async () => {
    const cause = failure("EIO");
    const service = new ClaudeSubscriptionLoginService({
      cliPath: process.execPath,
      publish: async () => "",
    });
    const completion = Promise.reject(cause);
    completion.catch(() => {});
    (service as any).sessions.set("x", { state: "failed", completion, home });
    await expect(service.close()).rejects.toMatchObject({
      message: "Claude sign-in cleanup failed",
      cause,
    });
  });
});
