/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The process's shutdown owner (@cocalc/conat/process-shutdown) with a REAL
signal, in child processes that load the built packages (dist), set up as
the hub sets them up: the owner first, then the modules that register into
it.

- An API-only hub: the cloud /home repair refusal audit. A pending batch is
  written before the process ends; with a database that never answers, its
  counts reach stderr (written synchronously), also with the real backend
  logger (DEBUG_FILE set, or DEBUG unset), also for a refusal that arrives
  only once the shutdown has begun.
- A hub with persistence in process: the queued persist writes are
  committed FIRST (at the signal) and again last.
- A hub with forked persist children: a signal to the whole process group
  (as systemd and the dev launcher send it) with a slow child, a child that
  crashed just before, and a database that never answers: no child is
  restarted, the children have exited before the final step, all within
  the hub's 12 s cap and its unit's 15 s.
- A hub that started its own local Postgres stops it as the very last step
  (it is still up for every other step); one that reused a running Postgres
  leaves it running.

Each ends by the signal itself.
*/

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PACKAGES = join(__dirname, "..", "..");
const DIST = {
  server: join(PACKAGES, "server", "dist"),
  conat: join(PACKAGES, "conat", "dist"),
  backend: join(PACKAGES, "backend", "dist"),
  database: join(PACKAGES, "database", "dist"),
};

interface Options {
  /** the backend logger: a stub writing to stdout, or the real one */
  logger: "stub" | "real";
  db: "ok" | "down";
  persist: "none" | "in-process" | "forked";
  /** a refusal only once the shutdown has begun (from the drain) */
  lateRefusal?: boolean;
  /** a child crashes just before the signal */
  crashBefore?: boolean;
  /** the test signals the process group (else the harness signals itself) */
  groupSignal?: boolean;
  localPg?: { dataDir: string; socketDir: string };
}

// argv: dists (JSON), options (JSON), dir. Events: one line each on stdout.
const HARNESS = `
const [distsJson, optionsJson, dir] = process.argv.slice(2);
const dist = JSON.parse(distsJson);
const opts = JSON.parse(optionsJson);
const fs = require("fs");
const path = require("path");
const cp = require("child_process");
const say = (line) => fs.writeSync(1, line + "\\n");
// (a test process's own persist records, data and sync directories)
require(dist.backend + "/../test/setup.js");
const resolve = (id) => require.resolve(id, { paths: [dist.server] });
const stub = (id, exports) => {
  const file = resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

if (opts.logger === "stub") {
  const logger = () => ({
    info() {}, debug() {}, silly() {}, warn() {},
    error(message, data) { say("ERROR " + message + " " + JSON.stringify(data ?? {})); },
  });
  stub("@cocalc/backend/logger", { __esModule: true, default: logger, getLogger: logger });
}

// the database: "down" never answers; otherwise the first checkout fails
// (the batch stays pending) and later ones succeed
let checkouts = 0;
const client = {
  async query(sql, params) {
    const text = typeof sql === "string" ? sql : sql.text;
    if (/^\\s*SELECT NOW\\(\\) AS at/.test(text)) return { rows: [{ at: new Date() }] };
    if (/INSERT INTO compute_cloud_volume_repair_refusal_receipts/.test(text))
      return { rows: [{ batch_id: params[0], beyond: false }] };
    if (/INSERT INTO compute_cloud_volume_repair_refusal_counters/.test(text))
      return { rows: [{ actor_key: params[0], code: params[1], window_start: new Date(0),
        suppressed_count: 0, samples: [], overflow: false, flush_retried: false, closed: false }] };
    if (/INSERT INTO compute_cloud_volume_repair_probe_counters/.test(text))
      return { rows: [{ hour_start: new Date(), refusals: 0, samples: [], overflow: false, day: "2026-12-19" }] };
    if (/INSERT INTO central_log/.test(text)) say("AUDIT " + params[0]);
    if (text === "COMMIT") say("COMMIT");
    return { rows: [], rowCount: 0 };
  },
  release() {},
};
const pool = {
  connect() {
    checkouts += 1;
    if (opts.db === "down") return new Promise(() => {});
    if (checkouts === 1) return Promise.reject(new Error("database restarting"));
    return Promise.resolve(client);
  },
  async query() { return { rows: [], rowCount: 0 }; },
};
stub("@cocalc/database/pool", { __esModule: true, default: () => pool, getClient: () => client });
stub("@cocalc/server/accounts/is-admin", { __esModule: true, default: async () => false });
stub("@cocalc/server/messages/admin-alert", { __esModule: true, default: async () => undefined });
stub("@cocalc/server/messages/send", { __esModule: true, afterMessageCommitted: async () => {} });

// as the hub: the owner first
const owner = require(dist.conat + "/process-shutdown.js");
owner.installShutdownOwner();

(async () => {
  if (opts.localPg) {
    const dev = require(dist.database + "/postgres/dev.js");
    const info = await dev.ensureLocalPostgres({ enabled: true });
    say("PG " + (info.child ? "fresh" : "reuse"));
    const pgReady = () =>
      cp.spawnSync(path.join(path.dirname(info.pgCtl), "pg_isready"),
        ["-h", info.socketDir, "-q"]).status === 0;
    owner.registerShutdownStep({
      name: "test: postgres during persist",
      phase: "persist",
      run: () => say("PERSIST-STEP pg-ready=" + pgReady()),
    });
  }

  const streamPath = path.join(dir, "stream");
  const rows = () => {
    if (!fs.existsSync(streamPath + ".db")) return 0;
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(streamPath + ".db", { readOnly: true });
    try { return Number(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n); }
    finally { db.close(); }
  };
  if (opts.persist !== "none") {
    const persist = require(dist.backend + "/conat/persist.js");
    require(dist.backend + "/../test/persist-nofile-hook.js").installTestPersistStartupCheck({
      persist,
      durability: require(dist.backend + "/conat/persist-durability.js"),
      context: require(require.resolve("@cocalc/conat/persist/context", { paths: [dist.backend] })),
    });
    require(require.resolve("@cocalc/conat/persist/context", { paths: [dist.backend] }))
      .setUnregisteredStreamOwnerForTests(() => "host");
    const storage = require(dist.conat + "/persist/storage.js");
    persist.installPersistExitGuard();
    persist.installPersistSignalFlush();
    storage.setWriteBatchWindowMs(60000);
    const stream = persist.pstream({ path: streamPath, noCache: true });
    for (let i = 0; i < 5; i++) {
      stream.setQueued({ encoding: 1, raw: Buffer.from("q" + i) }).catch(() => {});
    }
    // (persist runs first: the writes are there while flush and drain run)
    owner.registerShutdownStep({
      name: "test: persist before drain",
      phase: "drain",
      run: () => say("DRAIN-STEP rows=" + rows()),
    });
  }

  const marker = path.join(dir, "child-exited");
  if (opts.persist === "forked") {
    // persist children: the first takes 300 ms to stop; the second, with
    // crashBefore, exits by itself just before the signal
    const childScript = path.join(dir, "child.js");
    fs.writeFileSync(childScript, \`
      const [marker, kind, crashAfter] = process.argv.slice(2);
      process.on("SIGTERM", () => setTimeout(() => {
        if (kind === "slow") require("fs").writeFileSync(marker, "done");
        process.exit(0);
      }, kind === "slow" ? 300 : 0));
      if (kind === "crash") setTimeout(() => process.exit(1), Number(crashAfter));
      setInterval(() => {}, 1000);
    \`);
    const realFork = cp.fork;
    let forks = 0;
    cp.fork = (_file, _args, options) => {
      forks += 1;
      const kind = forks === 1 ? "slow" : opts.crashBefore && forks === 2 ? "crash" : "plain";
      say("FORK " + kind);
      return realFork(childScript, [marker, kind, "150"], { ...options, stdio: "ignore" });
    };
    const start = require(dist.server + "/conat/persist/start-server.js");
    start.createForkedPersistServer("persist-1");
    start.createForkedPersistServer("persist-2");
    owner.registerShutdownStep({
      name: "test: drain order",
      phase: "final",
      run: () => say("FINAL-STEP child-exited=" + fs.existsSync(marker)),
    });
  }

  const refusals = require(dist.server + "/compute/cloud-home/repair-refusals.js");
  const refuse = (n) =>
    refusals.recordRepairRefusal({
      account_id: "00000000-0000-4000-8000-00000000000" + n,
      code: "not-admin",
      target: { bay_id: "bay-0", volume_id: "00000000-0000-4000-8000-000000000009" },
      full: { code: "not-admin" },
    });
  if (opts.lateRefusal) {
    // the first refusal of this process, once the shutdown has begun
    owner.registerShutdownStep({
      name: "test: a refusal during the drain",
      phase: "drain",
      run: () => { void refuse(2); },
    });
  } else {
    void refuse(1);
  }
  setTimeout(() => {
    say("READY");
    if (!opts.groupSignal) {
      say("SIGNAL");
      process.kill(process.pid, "SIGTERM");
    }
  }, opts.crashBefore ? 400 : 200);
  setTimeout(() => say("STILL ALIVE"), 30000);
})().catch((err) => { say("HARNESS ERROR " + err); process.exit(3); });
`;

function rows(path: string): number {
  if (!existsSync(`${path}.db`)) return 0;
  const db = new DatabaseSync(`${path}.db`, { readOnly: false });
  try {
    return Number(
      (db.prepare("SELECT COUNT(*) AS n FROM messages").get() as any).n,
    );
  } finally {
    db.close();
  }
}

interface Run {
  signal: NodeJS.Signals | null;
  status: number | null;
  lines: string[];
  stderr: string;
  ms: number;
  caseDir: string;
}

let dir: string;
let harness: string;
let cases = 0;

function childEnv(extra: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  // (the refusal module skips its shutdown hooks under jest)
  delete env.JEST_WORKER_ID;
  delete env.DEBUG;
  delete env.DEBUG_FILE;
  for (const [k, v] of Object.entries(extra)) {
    if (v == null) delete env[k];
    else env[k] = v;
  }
  return env as NodeJS.ProcessEnv;
}

function run(options: Options, env = childEnv()): Run {
  const caseDir = join(dir, `case-${++cases}`);
  mkdirSync(caseDir);
  const started = Date.now();
  const r = spawnSync(
    process.execPath,
    [harness, JSON.stringify(DIST), JSON.stringify(options), caseDir],
    { env, encoding: "utf8", timeout: 25_000 },
  );
  return {
    signal: r.signal,
    status: r.status,
    lines: `${r.stdout}`.split("\n").filter(Boolean),
    stderr: `${r.stderr}`,
    ms: Date.now() - started,
    caseDir,
  };
}

/** the harness in its own process group; the test signals the group */
function runGroup(options: Options, env = childEnv()): Promise<Run> {
  const caseDir = join(dir, `case-${++cases}`);
  mkdirSync(caseDir);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [harness, JSON.stringify(DIST), JSON.stringify(options), caseDir],
      { env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let signalled = false;
    const watchdog = setTimeout(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
      reject(new Error(`watchdog: ${stdout}`));
    }, 25_000);
    child.stdout!.on("data", (data) => {
      stdout += data;
      if (!signalled && stdout.includes("READY")) {
        signalled = true;
        process.kill(-child.pid!, "SIGTERM");
      }
    });
    child.stderr!.on("data", (data) => (stderr += data));
    child.on("exit", (status, signal) => {
      clearTimeout(watchdog);
      resolve({
        signal,
        status,
        lines: stdout.split("\n").filter(Boolean),
        stderr,
        ms: Date.now() - started,
        caseDir,
      });
    });
  });
}

const LOST =
  /cloud \/home repair refusals lost \(not audited\) \{[^\n]*"actor_key":"00000000-0000-4000-8000-00000000000(\d)"[^\n]*"count":1/;
const lostLines = (stderr: string) =>
  stderr.split("\n").filter((l) => LOST.test(l));

describe("the shutdown owner, with a real signal, in each hub configuration", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "shutdown-owner-"));
    harness = join(dir, "harness.js");
    writeFileSync(harness, HARNESS);
    for (const file of [
      join(DIST.conat, "process-shutdown.js"),
      join(DIST.server, "compute", "cloud-home", "repair-refusals.js"),
      join(DIST.backend, "conat", "persist.js"),
      join(DIST.database, "postgres", "dev.js"),
    ]) {
      if (!existsSync(file))
        throw Error(`build the packages first: no ${file}`);
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("API-only hub: the pending refusal batch is written, then the process dies by SIGTERM", () => {
    const r = run({ logger: "stub", db: "ok", persist: "none" });
    expect(r.signal).toBe("SIGTERM");
    const after = r.lines.slice(r.lines.indexOf("SIGNAL") + 1);
    expect(after).toEqual(
      expect.arrayContaining(["AUDIT cloud_home_repair_refused", "COMMIT"]),
    );
    expect(r.stderr).not.toMatch(/lost|unknown/);
    expect(r.lines).not.toContain("STILL ALIVE");
  });

  test("API-only hub, the database never answers, the real logger with DEBUG unset: the lost line reaches stderr within the bound, then SIGTERM", () => {
    const r = run(
      { logger: "real", db: "down", persist: "none" },
      childEnv({ DEBUG: undefined, DEBUG_FILE: undefined }),
    );
    expect(r.signal).toBe("SIGTERM");
    const lost = lostLines(r.stderr);
    expect(lost).toHaveLength(1);
    expect(lost[0]).not.toContain("bay-0");
    expect(r.ms).toBeLessThan(12_000);
  });

  test("API-only hub, the database never answers, the real logger with DEBUG_FILE set: the lost line reaches stderr within the bound, then SIGTERM", () => {
    const r = run(
      { logger: "real", db: "down", persist: "none" },
      childEnv({ DEBUG: "cocalc:*", DEBUG_FILE: join(dir, "debug.log") }),
    );
    expect(r.signal).toBe("SIGTERM");
    expect(lostLines(r.stderr)).toHaveLength(1);
    expect(r.ms).toBeLessThan(12_000);
  });

  test("a refusal that arrives only once the shutdown began (the module's first): its lost line reaches stderr before the end", () => {
    const r = run(
      { logger: "real", db: "down", persist: "none", lateRefusal: true },
      childEnv(),
    );
    expect(r.signal).toBe("SIGTERM");
    const lost = lostLines(r.stderr);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatch(/0000000002/);
  });

  test("persistence in process: the queued writes are committed first (before the drain), then the refusal batch, then SIGTERM", () => {
    const r = run({ logger: "stub", db: "ok", persist: "in-process" });
    expect(r.signal).toBe("SIGTERM");
    expect(r.lines).toContain("DRAIN-STEP rows=5");
    expect(r.lines).toEqual(
      expect.arrayContaining(["AUDIT cloud_home_repair_refused", "COMMIT"]),
    );
    expect(rows(join(r.caseDir, "stream"))).toBe(5);
  });

  test("forked children, a signal to the process group, a slow child, a child that crashed just before, the database never answers: no restart, writes first, children gone before the end, within 15 s", async () => {
    const r = await runGroup({
      logger: "real",
      db: "down",
      persist: "forked",
      crashBefore: true,
      groupSignal: true,
    });
    expect(r.signal).toBe("SIGTERM");
    // (two children; the crashed one is not restarted)
    expect(r.lines.filter((l) => l.startsWith("FORK"))).toEqual([
      "FORK slow",
      "FORK crash",
    ]);
    expect(r.lines).toContain("DRAIN-STEP rows=5");
    expect(r.lines).toContain("FINAL-STEP child-exited=true");
    expect(rows(join(r.caseDir, "stream"))).toBe(5);
    expect(lostLines(r.stderr)).toHaveLength(1);
    expect(r.ms).toBeLessThan(15_000);
  }, 30_000);

  const pgBin = (() => {
    const r = spawnSync("pg_config", ["--bindir"], { encoding: "utf8" });
    const bindir = r.status === 0 ? r.stdout.trim() : "";
    return bindir && existsSync(join(bindir, "postgres")) ? bindir : "";
  })();
  const describePg = pgBin ? describe : describe.skip;

  describePg("a local Postgres", () => {
    let data: string;
    let pg: { dataDir: string; socketDir: string };
    beforeAll(() => {
      data = mkdtempSync(join(tmpdir(), "owner-pg-"));
      // (a short socket path)
      pg = {
        dataDir: join(data, "postgres"),
        socketDir: mkdtempSync("/tmp/opg-"),
      };
    });
    afterAll(async () => {
      spawnSync(
        join(pgBin, "pg_ctl"),
        ["-D", pg.dataDir, "-m", "fast", "stop"],
        { stdio: "ignore" },
      );
      await rm(data, { recursive: true, force: true });
      await rm(pg.socketDir, { recursive: true, force: true });
    });
    const ready = () =>
      spawnSync(join(pgBin, "pg_isready"), ["-h", pg.socketDir, "-q"])
        .status === 0;
    const pgEnv = () =>
      childEnv({ DATA: data, COCALC_LOCAL_PG_SOCKET_DIR: pg.socketDir });

    test("started by the hub: up during every other step, stopped as the last one, and the process dies by SIGTERM", () => {
      const r = run(
        { logger: "stub", db: "ok", persist: "none", localPg: pg },
        pgEnv(),
      );
      expect(r.lines).toContain("PG fresh");
      expect(r.signal).toBe("SIGTERM");
      expect(r.lines.filter((l) => l.startsWith("PERSIST-STEP"))).toEqual([
        "PERSIST-STEP pg-ready=true",
        "PERSIST-STEP pg-ready=true",
      ]);
      expect(r.lines).toEqual(
        expect.arrayContaining(["AUDIT cloud_home_repair_refused", "COMMIT"]),
      );
      expect(ready()).toBe(false);
    }, 60_000);

    test("reused (already running): left running, and the process dies by SIGTERM", () => {
      const start = spawnSync(
        join(pgBin, "pg_ctl"),
        ["-D", pg.dataDir, "-o", `-k ${pg.socketDir}`, "-w", "start"],
        { stdio: "ignore" },
      );
      expect(start.status).toBe(0);
      expect(ready()).toBe(true);
      const r = run(
        { logger: "stub", db: "ok", persist: "none", localPg: pg },
        pgEnv(),
      );
      expect(r.lines).toContain("PG reuse");
      expect(r.signal).toBe("SIGTERM");
      expect(ready()).toBe(true);
    }, 60_000);
  });
});
