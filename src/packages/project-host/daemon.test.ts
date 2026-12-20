import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

process.env.DEBUG_FILE ??= path.join(
  os.tmpdir(),
  "cocalc-project-host-daemon-test.log",
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  __test__,
  ensureDaemon,
  ensureHostAgent,
  handleDaemonCli,
  startDaemon,
  startHostAgent,
  stopDaemon,
} = require("./daemon");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  projectHostActivityFilePath,
  resetProjectHostActivityStateForTesting,
} = require("./health-progress");

type ProcessRuntimeSpawn = typeof __test__.processRuntime.spawn;

function mockSpawn(): jest.MockedFunction<ProcessRuntimeSpawn> {
  return __test__.processRuntime
    .spawn as jest.MockedFunction<ProcessRuntimeSpawn>;
}

describe("project-host daemon stop", () => {
  const originalEnv = { ...process.env };
  let runtimeDir: string;
  let tempDirs: string[] = [];

  function mkTempDir(prefix: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    jest.restoreAllMocks();
    tempDirs = [];
    process.env = { ...originalEnv };
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "0";
    __test__.resetHealthFailureStreaks();
    resetProjectHostActivityStateForTesting();
    runtimeDir = mkTempDir("cocalc-project-host-runtime-");
    process.env.COCALC_PODMAN_RUNTIME_DIR = runtimeDir;
    process.env.DEBUG_FILE = path.join(runtimeDir, "debug.log");
    jest.spyOn(__test__.processRuntime, "spawn").mockImplementation(((
      command: string,
      args: readonly string[] = [],
    ) => {
      throw new Error(
        `unexpected processRuntime.spawn in daemon.test.ts: ${command} ${args.join(" ")}`.trim(),
      );
    }) as ProcessRuntimeSpawn);
  });

  afterEach(() => {
    for (const dir of tempDirs.reverse()) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("archives the previous project-host log before a new daemon starts", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const logPath = path.join(dataDir, "log");
    fs.writeFileSync(logPath, "last line before crash\n", { mode: 0o600 });

    const archived = __test__.archivePreviousComponentLog(dataDir, logPath);

    expect(archived).toBeDefined();
    expect(fs.existsSync(logPath)).toBe(false);
    expect(fs.readFileSync(archived!, "utf8")).toBe("last line before crash\n");
    expect(path.dirname(archived!)).toBe(path.join(dataDir, "log-history"));
  });

  it("resolves an explicitly staged project-host runtime beside current", () => {
    const root = mkTempDir("cocalc-project-host-versions-");
    const current = path.join(root, "current");
    const v1 = path.join(root, "artifact-v1");
    const v2 = path.join(root, "artifact-v2");
    fs.mkdirSync(v1);
    fs.mkdirSync(v2);
    fs.symlinkSync(v1, current);

    expect(
      __test__.projectHostRuntimeRootForVersion(
        { COCALC_PROJECT_HOST_CURRENT: current },
        "artifact-v2",
      ),
    ).toBe(fs.realpathSync(v2));
    expect(() =>
      __test__.projectHostRuntimeRootForVersion(
        { COCALC_PROJECT_HOST_CURRENT: current },
        "../artifact-v2",
      ),
    ).toThrow("invalid project-host runtime version");
    expect(() =>
      __test__.projectHostRuntimeRootForVersion(
        { COCALC_PROJECT_HOST_CURRENT: current },
        "artifact-v3",
      ),
    ).toThrow("project-host runtime version is not installed");
  });

  it("bounds retained project-host log history", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const logPath = path.join(dataDir, "log");
    process.env.COCALC_PROJECT_HOST_LOG_HISTORY_LIMIT = "2";
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(logPath, `log ${i}\n`, { mode: 0o600 });
      __test__.archivePreviousComponentLog(dataDir, logPath);
    }

    expect(
      fs
        .readdirSync(path.join(dataDir, "log-history"))
        .filter((name) => name.endsWith(".log")),
    ).toHaveLength(2);
  });

  it("gives a component's stdout/stderr their own file, never its rotating debug log", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const logPath = path.join(dataDir, "log");
    fs.writeFileSync(`${logPath}.stdio`, "previous crash trace\n");
    const old = process.umask(0o022);
    try {
      const { stdout, stderr, stdioPath } = __test__.openComponentStdio({
        dataDir,
        logPath,
        archivePrefix: __test__.PROJECT_HOST_STDIO_HISTORY_PREFIX,
      });
      try {
        expect(stdioPath).toBe(`${logPath}.stdio`);
        const stdio = fs.statSync(stdioPath);
        const log = fs.statSync(logPath);
        // both fds are the stdio file, not the DEBUG_FILE the logger rotates
        for (const fd of [stdout, stderr]) {
          expect(fs.fstatSync(fd).ino).toBe(stdio.ino);
          expect(fs.fstatSync(fd).ino).not.toBe(log.ino);
        }
        expect(stdio.mode & 0o777).toBe(0o600);
        expect(log.mode & 0o777).toBe(0o600);
        // a rotation of the debug log does not move the stdio file
        fs.renameSync(logPath, `${logPath}.1`);
        fs.writeSync(stdout, "crash trace\n");
        expect(fs.readFileSync(stdioPath, "utf8")).toBe("crash trace\n");
      } finally {
        fs.closeSync(stdout);
        fs.closeSync(stderr);
      }
    } finally {
      process.umask(old);
    }
    // the previous stdio file was archived under its own prefix
    const archived = fs.readdirSync(path.join(dataDir, "log-history"));
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatch(/^stdio-project-host-.*\.log$/);
    expect(
      fs.readFileSync(path.join(dataDir, "log-history", archived[0]), "utf8"),
    ).toBe("previous crash trace\n");
  });

  it("keeps archived stdio files out of the project-host log retention count", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const logPath = path.join(dataDir, "log");
    process.env.COCALC_PROJECT_HOST_LOG_HISTORY_LIMIT = "1";
    fs.writeFileSync(logPath, "debug log\n", { mode: 0o600 });
    __test__.archivePreviousComponentLog(dataDir, logPath);
    fs.writeFileSync(`${logPath}.stdio`, "stdio\n", { mode: 0o600 });
    const { stdout, stderr } = __test__.openComponentStdio({
      dataDir,
      logPath,
      archivePrefix: __test__.PROJECT_HOST_STDIO_HISTORY_PREFIX,
    });
    fs.closeSync(stdout);
    fs.closeSync(stderr);
    const archived = fs.readdirSync(path.join(dataDir, "log-history")).sort();
    expect(archived).toHaveLength(2);
    expect(archived[0]).toMatch(/^project-host-/);
    expect(archived[1]).toMatch(/^stdio-project-host-/);
  });

  it("removes the old stdio file when the component truncates its log on start", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const logPath = path.join(dataDir, "conat-router.log");
    fs.writeFileSync(`${logPath}.stdio`, "old router output\n");
    const { stdout, stderr, stdioPath } = __test__.openComponentStdio({
      dataDir,
      logPath,
    });
    fs.closeSync(stdout);
    fs.closeSync(stderr);
    expect(fs.readFileSync(stdioPath, "utf8")).toBe("");
    expect(fs.existsSync(path.join(dataDir, "log-history"))).toBe(false);
  });

  it("retains persist logs separately from project-host logs", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const projectHostLog = path.join(dataDir, "log");
    const persistLog = path.join(dataDir, "conat-persist.log");
    process.env.COCALC_PROJECT_HOST_LOG_HISTORY_LIMIT = "1";
    fs.writeFileSync(projectHostLog, "project host log\n", { mode: 0o600 });
    fs.writeFileSync(persistLog, "persist log\n", { mode: 0o600 });

    const projectHostArchive = __test__.archivePreviousComponentLog(
      dataDir,
      projectHostLog,
    );
    const persistArchive = __test__.archivePreviousComponentLog(
      dataDir,
      persistLog,
      "conat-persist-",
    );

    expect(fs.readFileSync(projectHostArchive!, "utf8")).toBe(
      "project host log\n",
    );
    expect(fs.readFileSync(persistArchive!, "utf8")).toBe("persist log\n");
    expect(path.basename(persistArchive!)).toMatch(/^conat-persist-/);
  });

  it("records an immediate project-host spawn failure", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";
    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const child = Object.assign(new EventEmitter(), {
      pid: 4646,
      unref: jest.fn(),
    });
    mockSpawn().mockReturnValue(child as any);

    startDaemon(0);
    child.emit("error", new Error("spawn failed"));

    const events = fs
      .readFileSync(path.join(dataDir, "supervision-events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({
      component: "project-host",
      action: "spawn_failed",
      pid: 4646,
      metadata: {
        error_name: "Error",
        error_message: "spawn failed",
      },
    });
  });

  it("uses the persistent app supervisor when the bundle provides it", () => {
    const root = mkTempDir("cocalc-project-host-bundle-");
    fs.mkdirSync(path.join(root, "supervisor"));
    fs.writeFileSync(path.join(root, "supervisor", "index.js"), "");

    expect(
      __test__.resolveSupervisedProjectHostExec({
        root,
        command: "/usr/bin/node",
        args: [path.join(root, "main", "index.js")],
      }),
    ).toEqual({
      command: process.execPath,
      args: [path.join(root, "supervisor", "index.js")],
      supervised: true,
    });
  });

  it("waits for SIGTERM exit before removing the pid file", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    fs.writeFileSync(pidPath, "4242");
    process.env.COCALC_DATA = dataDir;
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS = "50";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS = "1";

    let running = true;
    let checks = 0;
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      expect(pid).toBe(4242);
      if (signal === 0 || signal === undefined) {
        checks += 1;
        if (checks >= 3) {
          running = false;
        }
        if (running) {
          return true;
        }
        throw new Error("not running");
      }
      if (signal === "SIGTERM") {
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);

    stopDaemon(0);

    expect(killSpy).toHaveBeenCalledWith(4242, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(4242, "SIGKILL");
    expect(fs.existsSync(pidPath)).toBe(false);
  });

  it("treats a ready:false health payload as unhealthy", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: false }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (address == null || typeof address === "string") {
        throw new Error("expected server to listen on a TCP port");
      }
      process.env.HOST = "127.0.0.1";
      process.env.PORT = String(address.port);

      expect(__test__.checkHealthSync(process.env)).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("escalates to SIGKILL when SIGTERM does not stop the daemon", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    fs.writeFileSync(pidPath, "5252");
    process.env.COCALC_DATA = dataDir;
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS = "5";
    process.env.COCALC_PROJECT_HOST_DAEMON_KILL_TIMEOUT_MS = "20";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS = "1";

    let state: "running" | "killed" = "running";
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      expect(pid).toBe(5252);
      if (signal === 0 || signal === undefined) {
        if (state === "running") {
          return true;
        }
        throw new Error("not running");
      }
      if (signal === "SIGTERM") {
        return true;
      }
      if (signal === "SIGKILL") {
        state = "killed";
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);

    stopDaemon(0);

    expect(killSpy).toHaveBeenCalledWith(5252, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(5252, "SIGKILL");
    expect(fs.existsSync(pidPath)).toBe(false);
  });

  it("cleans up stray project-host processes when the pid file is stale", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    fs.writeFileSync(pidPath, "9999");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.PROJECT_HOST_SSH_SERVER = "localhost:2222";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS = "20";
    process.env.COCALC_PROJECT_HOST_DAEMON_KILL_TIMEOUT_MS = "20";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS = "1";

    const realReadFileSync = fs.readFileSync;
    const realReaddirSync = fs.readdirSync;
    jest.spyOn(fs, "readdirSync").mockImplementation(((
      file: any,
      opts?: any,
    ) => {
      if (file === "/proc") {
        return [
          { name: "111", isDirectory: () => true },
          { name: "222", isDirectory: () => true },
          { name: "333", isDirectory: () => true },
          { name: "444", isDirectory: () => true },
        ] as any;
      }
      return (realReaddirSync as any)(file, opts);
    }) as typeof fs.readdirSync);
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === pidPath) {
        return "9999" as any;
      }
      if (file === "/proc/111/cmdline") {
        return Buffer.from(
          "node\u0000/opt/cocalc/project-host/bundles/old/main/index.js\u0000",
        ) as any;
      }
      if (file === "/proc/111/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000PORT=9002\u0000`,
        ) as any;
      }
      if (file === "/proc/222/cmdline") {
        return Buffer.from(
          "/opt/cocalc/tools/current/sshpiperd\u0000--port=2222\u0000",
        ) as any;
      }
      if (file === "/proc/222/environ") {
        return Buffer.from("") as any;
      }
      if (file === "/proc/333/cmdline") {
        return Buffer.from("node\u0000/something-else\u0000") as any;
      }
      if (file === "/proc/333/environ") {
        return Buffer.from(`COCALC_DATA=/other\u0000PORT=9003\u0000`) as any;
      }
      if (file === "/proc/444/cmdline") {
        return Buffer.from("project-host:acp-worker\u0000") as any;
      }
      if (file === "/proc/444/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_ACP_WORKER=1\u0000`,
        ) as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);

    const alive = new Set([111, 222, 444]);
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0 || signal === undefined) {
        if (alive.has(pid)) {
          return true;
        }
        throw new Error("not running");
      }
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        alive.delete(pid);
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);

    stopDaemon(0);

    expect(killSpy).toHaveBeenCalledWith(111, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(222, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(444, "SIGTERM");
    expect(fs.existsSync(pidPath)).toBe(false);
  });

  it("preserves detached ACP workers while recovering a stale daemon pid", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    fs.writeFileSync(pidPath, "9999");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
    fs.writeFileSync(path.join(dataDir, "conat-router.pid"), "555");
    fs.writeFileSync(path.join(dataDir, "conat-persist.pid"), "666");

    const realReadFileSync = fs.readFileSync;
    const realReaddirSync = fs.readdirSync;
    jest.spyOn(fs, "readdirSync").mockImplementation(((
      file: any,
      opts?: any,
    ) => {
      if (file === "/proc") {
        return [
          { name: "111", isDirectory: () => true },
          { name: "444", isDirectory: () => true },
        ] as any;
      }
      return (realReaddirSync as any)(file, opts);
    }) as typeof fs.readdirSync);
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/111/cmdline") {
        return Buffer.from(
          "node\u0000/opt/cocalc/project-host/bundles/old/main/index.js\u0000",
        ) as any;
      }
      if (file === "/proc/111/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000PORT=9002\u0000`,
        ) as any;
      }
      if (file === "/proc/444/cmdline") {
        return Buffer.from("project-host:acp-worker\u0000") as any;
      }
      if (file === "/proc/444/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_ACP_WORKER=1\u0000`,
        ) as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);

    const alive = new Set([111, 444, 555, 666]);
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0 || signal === undefined) {
        if (alive.has(pid)) return true;
        throw new Error("not running");
      }
      if (pid === 111 && signal === "SIGTERM") {
        alive.delete(pid);
        return true;
      }
      throw new Error(`unexpected signal ${signal} for pid ${pid}`);
    }) as typeof process.kill);
    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    mockSpawn().mockReturnValue({ pid: 3333, unref: () => {} } as any);

    ensureDaemon(0);

    expect(killSpy).toHaveBeenCalledWith(111, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(444, "SIGTERM");
    expect(fs.readFileSync(pidPath, "utf8")).toBe("3333");
  });

  it("treats a stale daemon pid file with no live process as a successful stop", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    fs.writeFileSync(pidPath, "9999");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";

    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      expect(pid).toBe(9999);
      expect(signal).toBe(0);
      throw new Error("not running");
    }) as typeof process.kill);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    expect(() => stopDaemon(0)).not.toThrow();

    expect(killSpy).toHaveBeenCalledWith(9999, 0);
    expect(fs.existsSync(pidPath)).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      `No running process for pid 9999; removed stale ${pidPath} and treated stop as complete.`,
    );
  });

  it("does nothing when the daemon is healthy", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    fs.writeFileSync(pidPath, "7373");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";

    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      expect(pid).toBe(7373);
      if (signal === 0 || signal === undefined) {
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);
    const healthSpy = jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockImplementation(((
      _command: any,
      _args: any,
      opts?: any,
    ) => {
      const env = opts?.env ?? {};
      if (env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1") {
        return { pid: 9102, unref: () => {} } as any;
      }
      if (env.COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON === "1") {
        return { pid: 9202, unref: () => {} } as any;
      }
      throw new Error(`unexpected spawn for healthy daemon test`);
    }) as typeof __test__.processRuntime.spawn);
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    ensureDaemon(0);

    expect(healthSpy).toHaveBeenCalled();
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON: "1",
      PORT: "9102",
    });
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON: "1",
      COCALC_PERSIST_MAINTENANCE_ENABLED: "1",
      COCALC_PERSIST_MAINTENANCE_DRY_RUN: "1",
      PORT: "9202",
    });
    expect(killSpy).toHaveBeenCalledWith(7373, 0);
    expect(killSpy).not.toHaveBeenCalledWith(7373, "SIGTERM");
    expect(logSpy).toHaveBeenCalledWith("project-host healthy (pid 7373)");
  });

  it("starts a separate host-agent process with the managed local router env", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const bundleRoot = mkTempDir("cocalc-project-host-bundle-");
    const runtimeRoot = path.join(bundleRoot, "1776319000001");
    fs.mkdirSync(path.join(runtimeRoot, "main"), { recursive: true });
    fs.writeFileSync(path.join(runtimeRoot, "main", "index.js"), "");
    const currentLink = path.join(bundleRoot, "current");
    fs.symlinkSync(runtimeRoot, currentLink);
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_CURRENT = currentLink;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;

    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 7878,
      unref: () => {},
    } as any);
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    startHostAgent(0);

    expect(spawnSpy).toHaveBeenCalledWith(
      process.execPath,
      [path.join(runtimeRoot, "main", "index.js"), "--index", "0"],
      expect.objectContaining({
        argv0: "project-host:host-agent:0",
        env: expect.objectContaining({
          COCALC_PROJECT_HOST_AGENT: "1",
          COCALC_PROJECT_HOST_AGENT_INDEX: "0",
        }),
        detached: true,
      }),
    );
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_ROUTER_HOST: "127.0.0.1",
      COCALC_PROJECT_HOST_CONAT_ROUTER_PORT: "9102",
      COCALC_PROJECT_HOST_CONAT_ROUTER_URL: "http://127.0.0.1:9102",
    });
    expect(fs.readFileSync(path.join(dataDir, "host-agent.pid"), "utf8")).toBe(
      "7878",
    );
    expect(logSpy).toHaveBeenCalledWith(
      "project-host host-agent started (pid 7878); log=" +
        path.join(dataDir, "host-agent.log"),
    );
  });

  it("archives the previous host-agent log instead of deleting it", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const bundleRoot = mkTempDir("cocalc-project-host-bundle-");
    const runtimeRoot = path.join(bundleRoot, "1776319000002");
    fs.mkdirSync(path.join(runtimeRoot, "main"), { recursive: true });
    fs.writeFileSync(path.join(runtimeRoot, "main", "index.js"), "");
    const currentLink = path.join(bundleRoot, "current");
    fs.symlinkSync(runtimeRoot, currentLink);
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_CURRENT = currentLink;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    fs.writeFileSync(
      path.join(dataDir, "host-agent.log"),
      "why the previous agent stopped\n",
    );
    mockSpawn().mockReturnValue({ pid: 7879, unref: () => {} } as any);
    jest.spyOn(console, "log").mockImplementation(() => {});

    startHostAgent(0);

    const archived = fs
      .readdirSync(path.join(dataDir, "log-history"))
      .filter((name) => name.startsWith("host-agent-"));
    expect(archived).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(dataDir, "log-history", archived[0]), "utf8"),
    ).toBe("why the previous agent stopped\n");
  });

  it("rejects an explicitly configured external router URL for host-agent", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL = "https://router.example";

    expect(() => startHostAgent(0)).toThrow(/external conat router/i);
  });

  it("ensureHostAgent treats a running agent as healthy without a second reconcile", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const agentPidPath = path.join(dataDir, "host-agent.pid");
    const pidPath = path.join(dataDir, "daemon.pid");
    fs.writeFileSync(agentPidPath, "7374");
    fs.writeFileSync(pidPath, "7373");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";

    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (pid === 7374) {
        if (signal === 0 || signal === undefined) {
          return true;
        }
        throw new Error(`unexpected signal ${signal}`);
      }
      if (pid === 7373) {
        if (signal === 0 || signal === undefined) {
          return true;
        }
        throw new Error(`unexpected signal ${signal}`);
      }
      throw new Error(`unexpected pid ${pid}`);
    }) as typeof process.kill);
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    ensureHostAgent(0);

    expect(killSpy).toHaveBeenCalledWith(7374, 0);
    expect(killSpy).not.toHaveBeenCalledWith(7373, 0);
    expect(logSpy).toHaveBeenCalledWith(
      "project-host host-agent healthy (pid 7374)",
    );
  });

  it("ensureHostAgent stops duplicate agents while preserving the pid-file owner", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const agentPidPath = path.join(dataDir, "host-agent.pid");
    fs.writeFileSync(agentPidPath, "7374");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";

    const realReadFileSync = fs.readFileSync;
    const realReaddirSync = fs.readdirSync;
    jest.spyOn(fs, "readdirSync").mockImplementation(((
      file: any,
      opts?: any,
    ) => {
      if (file === "/proc") {
        return [
          { name: "7374", isDirectory: () => true },
          { name: "7474", isDirectory: () => true },
        ] as any;
      }
      return (realReaddirSync as any)(file, opts);
    }) as typeof fs.readdirSync);
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/7374/cmdline" || file === "/proc/7474/cmdline") {
        return Buffer.from("project-host:host-agent:0\u0000") as any;
      }
      if (file === "/proc/7374/environ" || file === "/proc/7474/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_AGENT=1\u0000COCALC_PROJECT_HOST_AGENT_INDEX=0\u0000`,
        ) as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);

    const alive = new Set([7374, 7474]);
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0 || signal === undefined) {
        if (alive.has(pid)) return true;
        const err: NodeJS.ErrnoException = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      }
      if (pid === 7474 && signal === "SIGTERM") {
        alive.delete(pid);
        return true;
      }
      throw new Error(`unexpected signal ${signal} for pid ${pid}`);
    }) as typeof process.kill);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    ensureHostAgent(0);

    expect(killSpy).toHaveBeenCalledWith(7474, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(7374, "SIGTERM");
    expect(warnSpy).toHaveBeenCalledWith(
      "Stopped 1 stray project-host host-agent process(es) while preserving pid 7374.",
    );
    expect(fs.readFileSync(agentPidPath, "utf8")).toBe("7374");
  });

  it("ensureHostAgent restarts a running agent when it is on the wrong bundle version", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const bundleRoot = mkTempDir("cocalc-project-host-bundle-");
    const runtimeRoot = path.join(bundleRoot, "1776319000002");
    fs.mkdirSync(path.join(runtimeRoot, "main"), { recursive: true });
    fs.writeFileSync(path.join(runtimeRoot, "main", "index.js"), "");
    const currentLink = path.join(bundleRoot, "current");
    fs.symlinkSync(runtimeRoot, currentLink);
    const agentPidPath = path.join(dataDir, "host-agent.pid");
    fs.writeFileSync(agentPidPath, "7374");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_CURRENT = currentLink;

    const realReadFileSync = fs.readFileSync;
    const realRealpathSync = fs.realpathSync;
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/7374/cmdline") {
        return Buffer.from("project-host:host-agent:0\u0000") as any;
      }
      if (file === "/proc/7374/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_AGENT=1\u0000COCALC_PROJECT_HOST_AGENT_INDEX=0\u0000`,
        ) as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);
    jest.spyOn(fs, "realpathSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === `/proc/7374/cwd`) {
        return "/opt/cocalc/project-host/bundles/1776319000000" as any;
      }
      return (realRealpathSync as any)(file, options);
    }) as typeof fs.realpathSync);
    let alive = true;
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (pid !== 7374) {
        throw new Error(`unexpected pid ${pid}`);
      }
      if (signal === 0 || signal === undefined) {
        if (alive) return true;
        const err: NodeJS.ErrnoException = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      }
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        alive = false;
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 7879,
      unref: () => {},
    } as any);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    expect(() => ensureHostAgent(0)).not.toThrow();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "project-host host-agent pid 7374 is running version 1776319000000 but current is 1776319000002; restarting.",
      ),
    );
    expect(killSpy).toHaveBeenCalledWith(7374, 0);
    expect(spawnSpy).toHaveBeenCalledWith(
      process.execPath,
      [path.join(runtimeRoot, "main", "index.js"), "--index", "0"],
      expect.anything(),
    );
  });

  it("does not treat a host-agent process as a stray project-host", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";

    const realReaddirSync = fs.readdirSync;
    const realReadFileSync = fs.readFileSync;
    jest.spyOn(fs, "readdirSync").mockImplementation(((
      file: any,
      opts?: any,
    ) => {
      if (file === "/proc") {
        return [{ name: "111", isDirectory: () => true }] as any;
      }
      return (realReaddirSync as any)(file, opts);
    }) as typeof fs.readdirSync);
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/111/cmdline") {
        return Buffer.from(
          "node\u0000/opt/cocalc/project-host/bundles/cur/main/index.js\u0000--index\u00000\u0000",
        ) as any;
      }
      if (file === "/proc/111/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_AGENT=1\u0000COCALC_PROJECT_HOST_AGENT_INDEX=0\u0000`,
        ) as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);

    expect(__test__.matchingProjectHostPids(dataDir, 9003)).toEqual([]);
  });

  it("detects titled managed processes via /proc cmdline", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";

    const realReaddirSync = fs.readdirSync;
    const realReadFileSync = fs.readFileSync;
    jest.spyOn(fs, "readdirSync").mockImplementation(((
      file: any,
      opts?: any,
    ) => {
      if (file === "/proc") {
        return [
          { name: "111", isDirectory: () => true },
          { name: "222", isDirectory: () => true },
        ] as any;
      }
      return (realReaddirSync as any)(file, opts);
    }) as typeof fs.readdirSync);
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/111/cmdline") {
        return Buffer.from("project-host:app\u0000") as any;
      }
      if (file === "/proc/111/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000PORT=9003\u0000`,
        ) as any;
      }
      if (file === "/proc/222/cmdline") {
        return Buffer.from("project-host:host-agent:0\u0000") as any;
      }
      if (file === "/proc/222/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_AGENT=1\u0000COCALC_PROJECT_HOST_AGENT_INDEX=0\u0000`,
        ) as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);

    expect(__test__.matchingProjectHostPids(dataDir, 9003)).toEqual([111]);
    expect(__test__.matchingHostAgentPids(dataDir)).toEqual([222]);
  });

  it("infers the running bundle version from the process cwd when cmdline is titled", () => {
    const realReadFileSync = fs.readFileSync;
    const realRealpathSync = fs.realpathSync;
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/111/cmdline") {
        return Buffer.from("project-host:app\u0000") as any;
      }
      if (file === "/proc/111/environ") {
        return Buffer.from("COCALC_DATA=/mnt/cocalc/data\u0000") as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);
    jest.spyOn(fs, "realpathSync").mockImplementation(((file: any) => {
      if (file === "/proc/111/cwd") {
        return "/opt/cocalc/project-host/bundles/1777472008817";
      }
      return (realRealpathSync as any)(file);
    }) as typeof fs.realpathSync);

    expect(__test__.inferProjectHostBundleVersionFromPid(111)).toBe(
      "1777472008817",
    );
  });

  it("treats zombie processes as not running", () => {
    const realReadFileSync = fs.readFileSync;
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      expect(pid).toBe(111);
      expect(signal).toBe(0);
      return true;
    }) as typeof process.kill);
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/111/status") {
        return Buffer.from("Name:\tnode\nState:\tZ (zombie)\n") as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);

    expect(__test__.isRunning(111)).toBe(false);
    expect(killSpy).toHaveBeenCalledWith(111, 0);
  });

  it("preserves managed router and persist while recovering project-host under host-agent supervision", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST;

    fs.writeFileSync(path.join(dataDir, "conat-router.pid"), "1111");
    fs.writeFileSync(path.join(dataDir, "conat-persist.pid"), "2222");

    const realReadFileSync = fs.readFileSync;
    const realReaddirSync = fs.readdirSync;
    jest.spyOn(fs, "readdirSync").mockImplementation(((
      file: any,
      opts?: any,
    ) => {
      if (file === "/proc") {
        return [
          { name: "1111", isDirectory: () => true },
          { name: "2222", isDirectory: () => true },
        ] as any;
      }
      return (realReaddirSync as any)(file, opts);
    }) as typeof fs.readdirSync);
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/1111/cmdline") {
        return Buffer.from(
          "node\u0000/opt/cocalc/project-host/bundles/good/main/index.js\u0000",
        ) as any;
      }
      if (file === "/proc/1111/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON=1\u0000PORT=9102\u0000`,
        ) as any;
      }
      if (file === "/proc/2222/cmdline") {
        return Buffer.from(
          "node\u0000/opt/cocalc/project-host/bundles/good/main/index.js\u0000",
        ) as any;
      }
      if (file === "/proc/2222/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON=1\u0000PORT=9202\u0000`,
        ) as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);

    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (pid === 1111 || pid === 2222) {
        expect(signal).toBe(0);
        return true;
      }
      throw new Error(`unexpected pid ${pid}`);
    }) as typeof process.kill);
    const healthSpy = jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 3333,
      unref: () => {},
    } as any);

    ensureDaemon(0, {
      quietHealthy: true,
      preserveManagedAuxiliaryDaemons: true,
    });

    expect(healthSpy).toHaveBeenCalled();
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).not.toHaveProperty(
      "COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON",
    );
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).not.toHaveProperty(
      "COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON",
    );
    expect(killSpy).toHaveBeenCalledWith(1111, 0);
    expect(killSpy).toHaveBeenCalledWith(2222, 0);
    expect(killSpy).not.toHaveBeenCalledWith(1111, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(2222, "SIGTERM");
    expect(fs.readFileSync(path.join(dataDir, "daemon.pid"), "utf8")).toBe(
      "3333",
    );
  });

  it("restarts only project-host for the restart-project-host daemon action and preserves ACP workers", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9003";
    process.env.COCALC_PROJECT_HOST_PUBLIC_HTTP_PORT = "9002";
    process.env.COCALC_PROJECT_HOST_APP_PORT = "9003";
    process.env.COCALC_PROJECT_HOST_APP_HOST = "127.0.0.1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST;

    fs.writeFileSync(path.join(dataDir, "daemon.pid"), "3333");
    fs.writeFileSync(path.join(dataDir, "conat-router.pid"), "1111");
    fs.writeFileSync(path.join(dataDir, "conat-persist.pid"), "2222");

    const killState = new Map<number, "running" | "stopped">([
      [1111, "running"],
      [2222, "running"],
      [3333, "running"],
      [5555, "running"],
    ]);
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      const state = killState.get(pid);
      if (!state) {
        throw new Error(`unexpected pid ${pid}`);
      }
      if (signal === 0 || signal === undefined) {
        if (state === "running") {
          return true;
        }
        throw new Error("not running");
      }
      if (pid === 3333 && signal === "SIGTERM") {
        killState.set(pid, "stopped");
        return true;
      }
      throw new Error(`unexpected signal ${signal} for pid ${pid}`);
    }) as typeof process.kill);

    const realReadFileSync = fs.readFileSync;
    const realReaddirSync = fs.readdirSync;
    jest.spyOn(fs, "readdirSync").mockImplementation(((
      file: any,
      opts?: any,
    ) => {
      if (file === "/proc") {
        return [
          { name: "1111", isDirectory: () => true },
          { name: "2222", isDirectory: () => true },
          { name: "5555", isDirectory: () => true },
        ] as any;
      }
      return (realReaddirSync as any)(file, opts);
    }) as typeof fs.readdirSync);
    jest.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      options?: any,
    ) => {
      if (file === "/proc/1111/cmdline") {
        return Buffer.from(
          "node\u0000/opt/cocalc/project-host/bundles/good/main/index.js\u0000",
        ) as any;
      }
      if (file === "/proc/1111/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON=1\u0000PORT=9102\u0000`,
        ) as any;
      }
      if (file === "/proc/2222/cmdline") {
        return Buffer.from(
          "node\u0000/opt/cocalc/project-host/bundles/good/main/index.js\u0000",
        ) as any;
      }
      if (file === "/proc/2222/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON=1\u0000PORT=9202\u0000`,
        ) as any;
      }
      if (file === "/proc/5555/cmdline") {
        return Buffer.from("project-host:acp-worker\u0000") as any;
      }
      if (file === "/proc/5555/environ") {
        return Buffer.from(
          `COCALC_DATA=${dataDir}\u0000COCALC_PROJECT_HOST_ACP_WORKER=1\u0000`,
        ) as any;
      }
      return (realReadFileSync as any)(file, options);
    }) as typeof fs.readFileSync);

    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 4444,
      unref: () => {},
    } as any);

    expect(handleDaemonCli(["daemon", "restart-project-host", "0"])).toBe(true);

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).toMatchObject({
      HOST: "127.0.0.1",
      PORT: "9003",
      COCALC_PROJECT_HOST_PUBLIC_HTTP_PORT: "9002",
    });
    expect(killSpy).toHaveBeenCalledWith(3333, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(5555, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(1111, 0);
    expect(killSpy).toHaveBeenCalledWith(2222, 0);
    expect(killSpy).not.toHaveBeenCalledWith(1111, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(2222, "SIGTERM");
    expect(fs.readFileSync(path.join(dataDir, "daemon.pid"), "utf8")).toBe(
      "4444",
    );
  });

  it("treats start as idempotent when the daemon is already healthy", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    const routerPidPath = path.join(dataDir, "conat-router.pid");
    fs.writeFileSync(pidPath, "7474");
    fs.writeFileSync(routerPidPath, "7373");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";

    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      expect([7373, 7474]).toContain(pid);
      if (signal === 0 || signal === undefined) {
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);
    const healthSpy = jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 9494,
      unref: () => {},
    } as any);
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    startDaemon(0);

    expect(healthSpy).toHaveBeenCalled();
    expect(killSpy).toHaveBeenCalledWith(7373, 0);
    expect(killSpy).toHaveBeenCalledWith(7474, 0);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      "project-host already running and healthy (pid 7474); leaving it running.",
    );
    expect(fs.existsSync(pidPath)).toBe(true);
  });

  it.each([
    [{}, "9003", "9302"],
    [{ COCALC_PROJECT_HOST_APP_PORT: "9500" }, "9500", "9302"],
    [{ PORT: "9010" }, "9011", "9310"],
    [{ COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT: "9555" }, "9003", "9555"],
    [{ COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT: "nope" }, "9003", "9302"],
    [{ COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT: "" }, "9003", "9302"],
  ] as Array<[Record<string, string>, string, string]>)(
    "pins the site-funded Codex proxy port from the env files' PORT, not the app port: %j",
    (extraEnv, appPort, proxyPort) => {
      const dataDir = mkTempDir("cocalc-project-host-daemon-");
      process.env.COCALC_DATA = dataDir;
      process.env.PORT = "9002";
      process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
      process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";
      delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
      delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
      delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
      delete process.env.COCALC_PROJECT_HOST_APP_PORT;
      delete process.env.COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT;
      Object.assign(process.env, extraEnv);

      jest
        .spyOn(__test__.processRuntime, "spawnSync")
        .mockReturnValue({ status: 0 } as any);
      const spawnSpy = mockSpawn().mockImplementation(((
        _command: any,
        _args: any,
        opts?: any,
      ) => {
        const env = opts?.env ?? {};
        if (env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1") {
          return { pid: 1111, unref: () => {} } as any;
        }
        return { pid: 2222, unref: () => {} } as any;
      }) as typeof __test__.processRuntime.spawn);

      startDaemon(0);

      // The ACP worker inherits the app's env, so this is the port it binds.
      expect((spawnSpy.mock.calls[1]?.[2] as any)?.argv0).toBe(
        "project-host:app",
      );
      expect((spawnSpy.mock.calls[1]?.[2] as any)?.env).toMatchObject({
        PORT: appPort,
        COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT: proxyPort,
      });
    },
  );

  it("starts a managed conat router before project-host in external router mode", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;

    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockImplementation(((
      _command: any,
      _args: any,
      opts?: any,
    ) => {
      const env = opts?.env ?? {};
      if (env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1") {
        return { pid: 1111, unref: () => {} } as any;
      }
      return { pid: 2222, unref: () => {} } as any;
    }) as typeof __test__.processRuntime.spawn);

    startDaemon(0);

    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON: "1",
      COCALC_PROJECT_HOST_CONAT_ROUTER_PUBLIC_INGRESS: "1",
      COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_HOST: "127.0.0.1",
      COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_PORT: "9002",
      COCALC_PROJECT_HOST_CONAT_ROUTER_UPSTREAM_URL: "http://127.0.0.1:9003",
      HOST: "127.0.0.1",
      PORT: "9102",
    });
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.argv0).toBe(
      "project-host:conat-router",
    );
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.env).toMatchObject({
      HOST: "127.0.0.1",
      PORT: "9003",
      COCALC_PROJECT_HOST_PUBLIC_HTTP_PORT: "9002",
    });
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.argv0).toBe(
      "project-host:app",
    );
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.env).not.toHaveProperty(
      "COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON",
    );
    expect(
      fs.readFileSync(path.join(dataDir, "conat-router.pid"), "utf8"),
    ).toBe("1111");
    expect(fs.readFileSync(path.join(dataDir, "daemon.pid"), "utf8")).toBe(
      "2222",
    );
  });

  it("starts managed conat persist after router and before project-host", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST;

    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockImplementation(((
      _command: any,
      _args: any,
      opts?: any,
    ) => {
      const env = opts?.env ?? {};
      if (env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1") {
        return { pid: 1111, unref: () => {} } as any;
      }
      if (env.COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON === "1") {
        return { pid: 2222, unref: () => {} } as any;
      }
      return { pid: 3333, unref: () => {} } as any;
    }) as typeof __test__.processRuntime.spawn);

    startDaemon(0);

    expect(spawnSpy).toHaveBeenCalledTimes(3);
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON: "1",
      COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_PORT: "9002",
      COCALC_PROJECT_HOST_CONAT_ROUTER_UPSTREAM_URL: "http://127.0.0.1:9003",
      PORT: "9102",
    });
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON: "1",
      PORT: "9202",
    });
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.argv0).toBe(
      "project-host:conat-persist",
    );
    expect((spawnSpy.mock.calls[2]?.[2] as any)?.env).not.toHaveProperty(
      "COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON",
    );
    expect((spawnSpy.mock.calls[2]?.[2] as any)?.env).toMatchObject({
      HOST: "127.0.0.1",
      PORT: "9003",
      COCALC_PROJECT_HOST_PUBLIC_HTTP_PORT: "9002",
    });
    expect((spawnSpy.mock.calls[2]?.[2] as any)?.argv0).toBe(
      "project-host:app",
    );
    expect(
      fs.readFileSync(path.join(dataDir, "conat-router.pid"), "utf8"),
    ).toBe("1111");
    expect(
      fs.readFileSync(path.join(dataDir, "conat-persist.pid"), "utf8"),
    ).toBe("2222");
    expect(fs.readFileSync(path.join(dataDir, "daemon.pid"), "utf8")).toBe(
      "3333",
    );
  });

  it("does not propagate host-agent env markers to managed children", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
    process.env.COCALC_PROJECT_HOST_AGENT = "1";
    process.env.COCALC_PROJECT_HOST_AGENT_INDEX = "0";
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST;

    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockImplementation(((
      _command: any,
      _args: any,
      opts?: any,
    ) => {
      const env = opts?.env ?? {};
      if (env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1") {
        return { pid: 1111, unref: () => {} } as any;
      }
      if (env.COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON === "1") {
        return { pid: 2222, unref: () => {} } as any;
      }
      return { pid: 3333, unref: () => {} } as any;
    }) as typeof __test__.processRuntime.spawn);

    startDaemon(0);

    for (const call of spawnSpy.mock.calls) {
      expect((call[2] as any)?.env).not.toHaveProperty(
        "COCALC_PROJECT_HOST_AGENT",
      );
      expect((call[2] as any)?.env).not.toHaveProperty(
        "COCALC_PROJECT_HOST_AGENT_INDEX",
      );
    }
  });

  it("starts runtime daemons from the selected current bundle rather than the host-agent bundle", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const bundleRoot = mkTempDir("cocalc-project-host-bundle-");
    const runtimeRoot = path.join(bundleRoot, "1776319000000");
    fs.mkdirSync(path.join(runtimeRoot, "main"), { recursive: true });
    fs.mkdirSync(path.join(runtimeRoot, "supervisor"), { recursive: true });
    fs.writeFileSync(path.join(runtimeRoot, "main", "index.js"), "");
    fs.writeFileSync(path.join(runtimeRoot, "supervisor", "index.js"), "");
    const currentLink = path.join(bundleRoot, "current");
    fs.symlinkSync(runtimeRoot, currentLink);

    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_CURRENT = currentLink;
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST;

    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockImplementation(((
      _command: any,
      _args: any,
      opts?: any,
    ) => {
      const env = opts?.env ?? {};
      if (env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1") {
        return { pid: 4441, unref: () => {} } as any;
      }
      if (env.COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON === "1") {
        return { pid: 4442, unref: () => {} } as any;
      }
      return { pid: 4443, unref: () => {} } as any;
    }) as typeof __test__.processRuntime.spawn);

    startDaemon(0);

    expect(spawnSpy).toHaveBeenCalledTimes(3);
    expect(spawnSpy.mock.calls[0]?.[1]).toContain(
      path.join(runtimeRoot, "main", "index.js"),
    );
    expect(spawnSpy.mock.calls[1]?.[1]).toEqual([
      path.join(runtimeRoot, "supervisor", "index.js"),
    ]);
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON: "1",
      COCALC_PROJECT_HOST_SUPERVISED_COMMAND: process.execPath,
      COCALC_PROJECT_HOST_SUPERVISED_ARGS: JSON.stringify([
        path.join(runtimeRoot, "main", "index.js"),
      ]),
      COCALC_PROJECT_HOST_SUPERVISED_COMPONENT: "conat-persist",
      COCALC_PROJECT_HOST_SUPERVISED_PID_PATH: path.join(
        dataDir,
        "conat-persist-app.pid",
      ),
    });
    expect(spawnSpy.mock.calls[2]?.[1]).toEqual([
      path.join(runtimeRoot, "supervisor", "index.js"),
    ]);
  });

  it("defaults project-host bootstrap to the managed local router daemon and persist", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    delete process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER;
    delete process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST;

    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockImplementation(((
      _command: any,
      _args: any,
      opts?: any,
    ) => {
      const env = opts?.env ?? {};
      if (env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1") {
        return { pid: 3333, unref: () => {} } as any;
      }
      if (env.COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON === "1") {
        return { pid: 4444, unref: () => {} } as any;
      }
      return { pid: 5555, unref: () => {} } as any;
    }) as typeof __test__.processRuntime.spawn);

    startDaemon(0);

    expect(spawnSpy).toHaveBeenCalledTimes(3);
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER: "1",
      COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST: "1",
      COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON: "1",
      COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_PORT: "9002",
      COCALC_PROJECT_HOST_CONAT_ROUTER_UPSTREAM_URL: "http://127.0.0.1:9003",
      HOST: "127.0.0.1",
      PORT: "9102",
    });
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER: "1",
      COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST: "1",
      COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON: "1",
      HOST: "127.0.0.1",
      PORT: "9202",
    });
    expect(
      fs.readFileSync(path.join(dataDir, "conat-router.pid"), "utf8"),
    ).toBe("3333");
    expect(
      fs.readFileSync(path.join(dataDir, "conat-persist.pid"), "utf8"),
    ).toBe("4444");
    expect(fs.readFileSync(path.join(dataDir, "daemon.pid"), "utf8")).toBe(
      "5555",
    );
    expect((spawnSpy.mock.calls[2]?.[2] as any)?.env).toMatchObject({
      HOST: "127.0.0.1",
      PORT: "9003",
      COCALC_PROJECT_HOST_PUBLIC_HTTP_PORT: "9002",
    });
  });

  it("treats a derived local router URL as managed when running inside host-agent", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_AGENT = "1";
    process.env.COCALC_PROJECT_HOST_AGENT_INDEX = "0";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
    process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL = "http://127.0.0.1:9102";
    process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST = "127.0.0.1";
    process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT = "9102";

    jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockReturnValue({ status: 0 } as any);
    const spawnSpy = mockSpawn().mockImplementation(((
      _command: any,
      _args: any,
      opts?: any,
    ) => {
      const env = opts?.env ?? {};
      if (env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1") {
        return { pid: 3333, unref: () => {} } as any;
      }
      if (env.COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON === "1") {
        return { pid: 4444, unref: () => {} } as any;
      }
      return { pid: 5555, unref: () => {} } as any;
    }) as typeof __test__.processRuntime.spawn);

    startDaemon(0);

    expect(spawnSpy).toHaveBeenCalledTimes(3);
    expect((spawnSpy.mock.calls[0]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON: "1",
      PORT: "9102",
    });
    expect((spawnSpy.mock.calls[1]?.[2] as any)?.env).toMatchObject({
      COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON: "1",
      PORT: "9202",
    });
  });

  it("stops the managed conat router when stopping project-host", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    fs.writeFileSync(path.join(dataDir, "daemon.pid"), "8181");
    fs.writeFileSync(path.join(dataDir, "conat-router.pid"), "8282");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS = "50";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS = "1";

    const alive = new Set([8181, 8282]);
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0 || signal === undefined) {
        if (alive.has(pid)) {
          return true;
        }
        throw new Error("not running");
      }
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        alive.delete(pid);
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);

    stopDaemon(0);

    expect(killSpy).toHaveBeenCalledWith(8181, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(8282, "SIGTERM");
    expect(fs.existsSync(path.join(dataDir, "daemon.pid"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "conat-router.pid"))).toBe(false);
  });

  it("stops the managed conat persist when stopping project-host", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    fs.writeFileSync(path.join(dataDir, "daemon.pid"), "8181");
    fs.writeFileSync(path.join(dataDir, "conat-router.pid"), "8282");
    fs.writeFileSync(path.join(dataDir, "conat-persist.pid"), "8383");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT;
    delete process.env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST;
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS = "50";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS = "1";

    const alive = new Set([8181, 8282, 8383]);
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0 || signal === undefined) {
        if (alive.has(pid)) {
          return true;
        }
        throw new Error("not running");
      }
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        alive.delete(pid);
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);

    stopDaemon(0);

    expect(killSpy).toHaveBeenCalledWith(8181, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(8282, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(8383, "SIGTERM");
    expect(fs.existsSync(path.join(dataDir, "daemon.pid"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "conat-router.pid"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "conat-persist.pid"))).toBe(false);
  });

  it("rejects an explicit external router url when starting the daemon", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL = "https://router.example";

    expect(() => startDaemon(0)).toThrow(/external conat router/i);
  });

  it("restarts the daemon when the pid is running but health checks fail", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    const routerPidPath = path.join(dataDir, "conat-router.pid");
    fs.writeFileSync(pidPath, "8484");
    fs.writeFileSync(routerPidPath, "8383");
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(pidPath, old, old);
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";
    process.env.COCALC_PROJECT_HOST_DAEMON_HEALTH_FAILS_BEFORE_RESTART = "1";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS = "20";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS = "1";

    const alive = new Set([8383, 8484]);
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0 || signal === undefined) {
        if (alive.has(pid)) {
          return true;
        }
        throw new Error("not running");
      }
      if (signal === "SIGTERM") {
        alive.delete(pid);
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);
    jest.spyOn(__test__.processRuntime, "spawnSync").mockImplementation(((
      command: string,
      args: string[],
    ) => {
      if (command === "podman") {
        return { status: 0, stdout: "", stderr: "" } as any;
      }
      const url = args[2];
      const ok = url === "http://127.0.0.1:9102/healthz";
      return {
        status: ok ? 0 : 1,
        stdout: JSON.stringify({ url, ok }),
        stderr: "",
      } as any;
    }) as typeof __test__.processRuntime.spawnSync);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 9494,
      unref: () => {},
    } as any);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    ensureDaemon(0);

    expect(warnSpy).toHaveBeenCalledWith(
      "project-host pid 8484 failed health checks 1/1; restarting.",
      expect.objectContaining({
        selected_version: undefined,
        running_version: undefined,
        health: expect.objectContaining({
          ok: false,
          url: "http://127.0.0.1:9003/healthz",
        }),
      }),
    );
    expect(killSpy).toHaveBeenCalledWith(8484, "SIGTERM");
    expect(spawnSpy).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      "project-host started (pid 9494); log=" + path.join(dataDir, "log"),
    );
    const events = fs
      .readFileSync(path.join(dataDir, "supervision-events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: "project-host",
          action: "restart_requested",
          pid: 8484,
        }),
        expect.objectContaining({
          component: "project-host",
          action: "started",
          pid: 9494,
        }),
      ]),
    );
  });

  it("restarts only after the configured number of consecutive failed health checks", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    const routerPidPath = path.join(dataDir, "conat-router.pid");
    fs.writeFileSync(pidPath, "8484");
    fs.writeFileSync(routerPidPath, "8383");
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(pidPath, old, old);
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";
    process.env.COCALC_PROJECT_HOST_DAEMON_HEALTH_FAILS_BEFORE_RESTART = "3";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS = "20";
    process.env.COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS = "1";

    const alive = new Set([8383, 8484]);
    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0 || signal === undefined) {
        if (alive.has(pid)) {
          return true;
        }
        throw new Error("not running");
      }
      if (signal === "SIGTERM") {
        alive.delete(pid);
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);
    jest.spyOn(__test__.processRuntime, "spawnSync").mockImplementation(((
      command: string,
      args: string[],
    ) => {
      if (command === "podman") {
        return { status: 0, stdout: "", stderr: "" } as any;
      }
      const url = args[2];
      const ok = url === "http://127.0.0.1:9102/healthz";
      return {
        status: ok ? 0 : 1,
        stdout: JSON.stringify({ url, ok }),
        stderr: "",
      } as any;
    }) as typeof __test__.processRuntime.spawnSync);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 9494,
      unref: () => {},
    } as any);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    ensureDaemon(0);
    ensureDaemon(0);
    expect(killSpy).not.toHaveBeenCalledWith(8484, "SIGTERM");
    expect(spawnSpy).not.toHaveBeenCalled();

    ensureDaemon(0);

    expect(warnSpy).toHaveBeenNthCalledWith(
      1,
      "project-host pid 8484 failed health check 1/3; deferring restart.",
      expect.objectContaining({
        selected_version: undefined,
        running_version: undefined,
        health: expect.objectContaining({
          ok: false,
          url: "http://127.0.0.1:9003/healthz",
        }),
      }),
    );
    expect(warnSpy).toHaveBeenNthCalledWith(
      2,
      "project-host pid 8484 failed health check 2/3; deferring restart.",
      expect.objectContaining({
        selected_version: undefined,
        running_version: undefined,
        health: expect.objectContaining({
          ok: false,
          url: "http://127.0.0.1:9003/healthz",
        }),
      }),
    );
    expect(warnSpy).toHaveBeenNthCalledWith(
      3,
      "project-host pid 8484 failed health checks 3/3; restarting.",
      expect.objectContaining({
        selected_version: undefined,
        running_version: undefined,
        health: expect.objectContaining({
          ok: false,
          url: "http://127.0.0.1:9003/healthz",
        }),
      }),
    );
    expect(killSpy).toHaveBeenCalledWith(8484, "SIGTERM");
    expect(spawnSpy).toHaveBeenCalled();
    const events = fs
      .readFileSync(path.join(dataDir, "supervision-events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      events.filter((event) => event.action === "health_check_failed"),
    ).toHaveLength(3);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: "project-host",
          action: "restart_requested",
          pid: 8484,
          metadata: expect.objectContaining({
            consecutive_failures: 3,
            restart_after_failures: 3,
          }),
        }),
      ]),
    );
  });

  it("captures unhealthy process forensics when enabled", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const forensicsRoot = path.join(dataDir, "forensics");
    process.env.COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS = "1";
    process.env.COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS_SEC = "1";
    process.env.COCALC_PROJECT_HOST_DAEMON_FORENSICS_ROOT = forensicsRoot;
    const spawnSyncSpy = jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockImplementation(((command: string, args: string[]) => {
        if (command === "sudo") {
          const captureDir = path.join(
            forensicsRoot,
            "project-host-pid4242-AbCd1234",
          );
          expect(args).toEqual([
            "-n",
            __test__.rootctlPath(),
            "capture-forensics",
            "project-host",
            "4242",
            "1",
          ]);
          fs.mkdirSync(captureDir, { recursive: true });
          fs.writeFileSync(path.join(captureDir, "ps-threads.txt"), "ps ok\n");
          fs.writeFileSync(path.join(captureDir, "lsof.txt"), "lsof ok\n");
          fs.writeFileSync(
            path.join(captureDir, "strace-run.txt"),
            "strace timed out\n",
          );
          return {
            status: 124,
            stdout: `CAPTURE_DIR=${captureDir}\n`,
            stderr: "",
          } as any;
        }
        throw new Error(`unexpected command ${command}`);
      }) as typeof __test__.processRuntime.spawnSync);

    __test__.captureProcessForensics({
      dataDir,
      component: "project-host",
      pid: 4242,
      health: {
        url: "http://127.0.0.1:9003/healthz",
        ok: false,
        error: "TimeoutError: timed out",
      },
      selectedVersion: "1776387302658",
      runningVersion: "1776387302658",
    });

    const captures = fs.readdirSync(forensicsRoot);
    expect(captures).toHaveLength(1);
    const captureDir = path.join(forensicsRoot, captures[0]);
    expect(
      fs.readFileSync(path.join(captureDir, "context.json"), "utf8"),
    ).toContain('"component": "project-host"');
    expect(
      fs.readFileSync(path.join(captureDir, "ps-threads.txt"), "utf8"),
    ).toContain("ps ok");
    expect(
      fs.readFileSync(path.join(captureDir, "lsof.txt"), "utf8"),
    ).toContain("lsof ok");
    const events = fs
      .readFileSync(path.join(dataDir, "supervision-events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: "project-host",
          action: "forensics_captured",
          pid: 4242,
          metadata: expect.objectContaining({
            capture_dir: expect.stringContaining("/forensics/project-host-"),
            strace_status: 124,
            duration_seconds: 1,
          }),
        }),
      ]),
    );
    expect(spawnSyncSpy).toHaveBeenCalled();
  });

  it("rejects forged rootctl forensics paths", () => {
    const root = mkTempDir("cocalc-project-host-forensics-");
    process.env.COCALC_PROJECT_HOST_DAEMON_FORENSICS_ROOT = root;
    const outside = mkTempDir("cocalc-project-host-forensics-outside-");
    const forged = path.join(outside, "project-host-pid42-AbCd1234");
    expect(
      __test__.captureDirFromRootctlOutput(`CAPTURE_DIR=${forged}\n`),
    ).toBeUndefined();
    const symlink = path.join(root, "project-host-pid42-AbCd1234");
    fs.symlinkSync(outside, symlink);
    expect(
      __test__.captureDirFromRootctlOutput(`CAPTURE_DIR=${symlink}\n`),
    ).toBeUndefined();
  });

  it("does not default project storage to /mnt/cocalc unless it is btrfs", () => {
    jest.spyOn(fs, "readFileSync").mockImplementation(((file, ...args) => {
      if (file === "/proc/mounts") {
        return "dev /mnt/cocalc ext4 rw 0 0\n";
      }
      return (jest.requireActual("node:fs") as typeof fs).readFileSync(
        file as any,
        ...(args as any),
      );
    }) as typeof fs.readFileSync);
    delete process.env.COCALC_FILE_SERVER_MOUNTPOINT;
    delete process.env.COCALC_PROJECT_RUNNER_MOUNTPOINT;
    process.env.COCALC_DATA = mkTempDir("cocalc-project-host-daemon-");

    const resolved = __test__.resolveEnv(0);

    expect(resolved.env.COCALC_FILE_SERVER_MOUNTPOINT).toBeUndefined();
    expect(resolved.env.COCALC_PROJECT_RUNNER_MOUNTPOINT).toBeUndefined();
  });

  it("turns debug log size rotation off on project hosts unless the host env sets it", () => {
    process.env.COCALC_DATA = mkTempDir("cocalc-project-host-daemon-");
    delete process.env.COCALC_DEBUG_FILE_MAX_BYTES;
    expect(__test__.resolveEnv(0).env.COCALC_DEBUG_FILE_MAX_BYTES).toBe("0");
    process.env.COCALC_DEBUG_FILE_MAX_BYTES = "52428800";
    expect(__test__.resolveEnv(0).env.COCALC_DEBUG_FILE_MAX_BYTES).toBe(
      "52428800",
    );
  });

  it("uses /mnt/cocalc for both file-server and runner when it is btrfs", () => {
    jest.spyOn(fs, "readFileSync").mockImplementation(((file, ...args) => {
      if (file === "/proc/mounts") {
        return "dev /mnt/cocalc btrfs rw 0 0\n";
      }
      return (jest.requireActual("node:fs") as typeof fs).readFileSync(
        file as any,
        ...(args as any),
      );
    }) as typeof fs.readFileSync);
    delete process.env.COCALC_FILE_SERVER_MOUNTPOINT;
    delete process.env.COCALC_PROJECT_RUNNER_MOUNTPOINT;
    process.env.COCALC_DATA = mkTempDir("cocalc-project-host-daemon-");

    const resolved = __test__.resolveEnv(0);

    expect(resolved.env.COCALC_FILE_SERVER_MOUNTPOINT).toBe("/mnt/cocalc");
    expect(resolved.env.COCALC_PROJECT_RUNNER_MOUNTPOINT).toBe("/mnt/cocalc");
  });

  it("defaults the runner mountpoint to an explicit file-server mountpoint", () => {
    process.env.COCALC_FILE_SERVER_MOUNTPOINT = "/storage/cocalc";
    delete process.env.COCALC_PROJECT_RUNNER_MOUNTPOINT;
    process.env.COCALC_DATA = mkTempDir("cocalc-project-host-daemon-");

    const resolved = __test__.resolveEnv(0);

    expect(resolved.env.COCALC_FILE_SERVER_MOUNTPOINT).toBe("/storage/cocalc");
    expect(resolved.env.COCALC_PROJECT_RUNNER_MOUNTPOINT).toBe(
      "/storage/cocalc",
    );
  });

  it("loads a local env overlay after the bootstrap env file", () => {
    const tempDir = mkTempDir("cocalc-project-host-daemon-env-");
    const envFile = path.join(tempDir, "project-host.env");
    const localEnvFile = path.join(tempDir, "project-host.local.env");
    fs.writeFileSync(
      envFile,
      ["COCALC_DATA=/tmp/project-host-data", "DEBUG_CONSOLE=no"].join("\n") +
        "\n",
    );
    fs.writeFileSync(
      localEnvFile,
      [
        "DEBUG_CONSOLE=yes",
        "COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS=1",
      ].join("\n") + "\n",
    );
    process.env.COCALC_PROJECT_HOST_DAEMON_ENV_FILE = envFile;
    process.env.COCALC_PROJECT_HOST_DAEMON_LOCAL_ENV_FILE = localEnvFile;

    const resolved = __test__.resolveEnv(0);

    expect(resolved.dataDir).toBe("/tmp/project-host-data");
    expect(resolved.env.DEBUG_CONSOLE).toBe("yes");
    expect(resolved.env.COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS).toBe("1");
  });

  it("reloads env files over stale inherited values for an app-only restart", () => {
    const tempDir = mkTempDir("cocalc-project-host-daemon-env-");
    const envFile = path.join(tempDir, "project-host.env");
    const localEnvFile = path.join(tempDir, "project-host.local.env");
    fs.writeFileSync(
      envFile,
      ["COCALC_DATA=/tmp/project-host-data", "ADMISSION_MODE=observe"].join(
        "\n",
      ) + "\n",
    );
    fs.writeFileSync(localEnvFile, "ADMISSION_MODE=enforce\n");
    process.env.COCALC_PROJECT_HOST_DAEMON_ENV_FILE = envFile;
    process.env.COCALC_PROJECT_HOST_DAEMON_LOCAL_ENV_FILE = localEnvFile;
    process.env.COCALC_PROJECT_HOST_RELOAD_ENV_FILES = "1";
    process.env.ADMISSION_MODE = "stale";
    process.env.COCALC_PROJECT_HOST_STORAGE_ADMISSION_MODE = "enforce";
    process.env.EXTERNAL_CREDENTIAL = "preserved";

    const resolved = __test__.resolveEnv(0);

    expect(resolved.env.ADMISSION_MODE).toBe("enforce");
    expect(
      resolved.env.COCALC_PROJECT_HOST_STORAGE_ADMISSION_MODE,
    ).toBeUndefined();
    expect(resolved.env.EXTERNAL_CREDENTIAL).toBe("preserved");
    expect(resolved.env.COCALC_PROJECT_HOST_DAEMON_ENV_FILE).toBe(envFile);
    expect(resolved.env.COCALC_PROJECT_HOST_DAEMON_LOCAL_ENV_FILE).toBe(
      localEnvFile,
    );
    expect(resolved.env.COCALC_PROJECT_HOST_RELOAD_ENV_FILES).toBeUndefined();
  });

  it("prefers the explicit public http port over PORT when resolving daemon env", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-env-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9003";
    process.env.COCALC_PROJECT_HOST_PUBLIC_HTTP_PORT = "9002";
    process.env.COCALC_PROJECT_HOST_APP_PORT = "9003";
    process.env.COCALC_PROJECT_HOST_APP_HOST = "127.0.0.1";

    const resolved = __test__.resolveEnv(0);

    expect(resolved.httpPort).toBe(9002);
    expect(resolved.projectHostPort).toBe(9003);
    expect(resolved.projectHostHost).toBe("127.0.0.1");
  });

  it("does not restart an unhealthy daemon during the startup grace window", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    const routerPidPath = path.join(dataDir, "conat-router.pid");
    fs.writeFileSync(pidPath, "8585");
    fs.writeFileSync(routerPidPath, "8383");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";
    process.env.COCALC_PROJECT_HOST_DAEMON_STARTUP_GRACE_MS = "60000";

    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      expect([8383, 8585]).toContain(pid);
      if (signal === 0 || signal === undefined) {
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);
    jest.spyOn(__test__.processRuntime, "spawnSync").mockImplementation(((
      _command: string,
      args: string[],
    ) => {
      const url = args[2];
      const ok = url === "http://127.0.0.1:9102/healthz";
      return {
        status: ok ? 0 : 1,
        stdout: JSON.stringify({ url, ok }),
        stderr: "",
      } as any;
    }) as typeof __test__.processRuntime.spawnSync);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 9595,
      unref: () => {},
    } as any);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    ensureDaemon(0);

    expect(killSpy).not.toHaveBeenCalledWith(8585, "SIGTERM");
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("project-host pid 8585 is still warming up"),
      expect.objectContaining({
        ok: false,
        url: "http://127.0.0.1:9003/healthz",
      }),
    );
  });

  it("does not restart an unhealthy daemon during active start or stop work", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    const pidPath = path.join(dataDir, "daemon.pid");
    const routerPidPath = path.join(dataDir, "conat-router.pid");
    fs.writeFileSync(pidPath, "8686");
    fs.writeFileSync(routerPidPath, "8383");
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(pidPath, old, old);
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";
    process.env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "0";
    process.env.COCALC_PROJECT_HOST_DAEMON_HEALTH_FAILS_BEFORE_RESTART = "1";

    fs.writeFileSync(
      projectHostActivityFilePath(dataDir),
      JSON.stringify({
        pid: 8686,
        active_operations: 9,
        active_starts: 9,
        active_stops: 0,
        last_activity_ms: Date.now(),
        updated_at: new Date().toISOString(),
      }),
    );

    const killSpy = jest.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      expect([8383, 8686]).toContain(pid);
      if (signal === 0 || signal === undefined) {
        return true;
      }
      throw new Error(`unexpected signal ${signal}`);
    }) as typeof process.kill);
    jest.spyOn(__test__.processRuntime, "spawnSync").mockImplementation(((
      _command: string,
      args: string[],
    ) => {
      const url = args[2];
      const ok = url === "http://127.0.0.1:9102/healthz";
      return {
        status: ok ? 0 : 1,
        stdout: JSON.stringify({ url, ok }),
        stderr: "",
      } as any;
    }) as typeof __test__.processRuntime.spawnSync);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 9696,
      unref: () => {},
    } as any);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    ensureDaemon(0);

    expect(killSpy).not.toHaveBeenCalledWith(8686, "SIGTERM");
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      "project-host pid 8686 health check failed during active start/stop workload; deferring restart.",
      expect.objectContaining({
        selected_version: undefined,
        running_version: undefined,
        health: expect.objectContaining({
          ok: false,
          url: "http://127.0.0.1:9003/healthz",
        }),
        activity: expect.objectContaining({
          active_operations: 9,
          active_starts: 9,
          active_stops: 0,
        }),
      }),
    );
    const events = fs
      .readFileSync(path.join(dataDir, "supervision-events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: "project-host",
          action: "health_check_failed",
          pid: 8686,
          metadata: expect.objectContaining({
            deferred_for_active_operations: true,
            active_operations: 9,
            active_starts: 9,
            active_stops: 0,
          }),
        }),
      ]),
    );
  });

  it("uses localhost for health checks instead of the public internal url", () => {
    expect(
      __test__.healthCheckUrl(
        {
          HOST: "0.0.0.0",
          PORT: "9002",
          PROJECT_HOST_INTERNAL_URL: "https://host-example-lite2.cocalc.ai",
        },
        9002,
      ),
    ).toBe("http://127.0.0.1:9002/healthz");
  });

  it("honors an explicit daemon health url override", () => {
    expect(
      __test__.healthCheckUrl(
        {
          COCALC_PROJECT_HOST_DAEMON_HEALTH_URL: "http://127.0.0.1:9100/custom",
        },
        9002,
      ),
    ).toBe("http://127.0.0.1:9100/custom/healthz");
    expect(
      __test__.healthCheckUrl(
        {
          COCALC_PROJECT_HOST_DAEMON_HEALTH_URL:
            "http://127.0.0.1:9100/healthz",
        },
        9002,
      ),
    ).toBe("http://127.0.0.1:9100/healthz");
  });

  it("repairs podman pause-process state before starting the daemon", () => {
    const dataDir = mkTempDir("cocalc-project-host-daemon-");
    process.env.COCALC_DATA = dataDir;
    process.env.PORT = "9002";

    const spawnSyncSpy = jest
      .spyOn(__test__.processRuntime, "spawnSync")
      .mockImplementation(((
        command: string,
        args: string[],
        options?: childProcess.SpawnSyncOptions,
      ) => {
        if (command === "python3") {
          return {
            status: 0,
            stdout: JSON.stringify({ url: args[2], ok: true }),
            stderr: "",
          } as any;
        }
        expect(command).toBe("podman");
        if (args.join(" ") === "ps -a") {
          const count = spawnSyncSpy.mock.calls.filter(
            ([callCommand, callArgs]) =>
              callCommand === "podman" &&
              (callArgs as string[]).join(" ") === "ps -a",
          ).length;
          if (count === 1) {
            expect(options?.encoding).toBe("utf8");
            expect(options?.env?.XDG_RUNTIME_DIR).toBe(runtimeDir);
            expect(options?.env?.CONTAINERS_CGROUP_MANAGER).toBe("cgroupfs");
            return {
              status: 125,
              stdout: "",
              stderr:
                'ERRO[0000] invalid internal status, try resetting the pause process with "podman system migrate": could not find any running process: no such process',
            } as any;
          }
          return { status: 0, stdout: "", stderr: "" } as any;
        }
        if (args.join(" ") === "system migrate") {
          return { status: 0, stdout: "stopped abc123\n", stderr: "" } as any;
        }
        throw new Error(`unexpected spawnSync args: ${args.join(" ")}`);
      }) as typeof __test__.processRuntime.spawnSync);
    const spawnSpy = mockSpawn().mockReturnValue({
      pid: 9797,
      unref: () => {},
    } as any);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    startDaemon(0);

    expect(
      spawnSyncSpy.mock.calls
        .filter(([command]) => command === "podman")
        .map(([, args]) => (args as string[]).join(" ")),
    ).toEqual(["ps -a", "system migrate", "ps -a"]);
    expect(warnSpy).toHaveBeenCalledWith(
      "podman reported stale pause-process state after restart; running `podman system migrate`.",
    );
    expect(logSpy).toHaveBeenCalledWith(
      "podman rootless state repaired with `podman system migrate`.",
    );
    expect(spawnSpy).toHaveBeenCalled();
  });

  it("recognizes rootless podman namespace errors as stale runtime state", () => {
    expect(
      __test__.isPodmanStalePauseState(
        "Error: cannot re-exec process to join the existing user namespace",
      ),
    ).toBe(true);
  });

  it("fails closed when the Podman runtime probe times out", () => {
    const runtimeDir = mkTempDir("cocalc-project-host-podman-runtime-");
    jest.spyOn(__test__.processRuntime, "spawnSync").mockReturnValue({
      status: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
    } as any);

    expect(() =>
      __test__.ensurePodmanHealthy({
        COCALC_DATA: mkTempDir("cocalc-project-host-podman-probe-"),
        COCALC_PODMAN_RUNTIME_DIR: runtimeDir,
      }),
    ).toThrow("podman runtime preflight failed: exit unknown signal SIGTERM");
  });
});
