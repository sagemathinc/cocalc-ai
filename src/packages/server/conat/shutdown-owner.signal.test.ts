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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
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
  /** ok: the first checkout fails, later ones work; down: never answers;
   * lost-ack: the first COMMIT commits but its answer is lost, a retry
   * finds no receipt past the horizon, and the unknown row fails */
  db: "ok" | "down" | "lost-ack" | "recovering";
  /** the real logger without test flags (its file transport on) */
  productionLogger?: boolean;
  /** a second signal (SIGINT) this long after the first */
  secondSignalAtMs?: number;
  /** refusals at once for one actor, plus one more late in a long drain */
  burst?: number;
  lateAtMs?: number;
  drainMs?: number;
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
if (opts.productionLogger) {
  // (the real logger as in production: no test flags, so its file
  //  transport is on; the test's own directories from setup.js stay)
  delete process.env.COCALC_TEST_MODE;
  delete process.env.SMC_TEST;
  delete process.env.NODE_ENV;
}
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
// committed refusals: each counting transaction sets its hour's count to
// the batch's (the fake hour starts at 0); summed at COMMIT
let pendingCount = 0;
let committed = 0;
const client = {
  async query(sql, params) {
    const text = typeof sql === "string" ? sql : sql.text;
    if (/^\\s*SELECT NOW\\(\\) AS at/.test(text)) return { rows: [{ at: new Date() }] };
    if (/INSERT INTO compute_cloud_volume_repair_refusal_receipts/.test(text))
      // ("lost-ack": a retry finds no receipt, past the horizon)
      return { rows: [{ batch_id: params[0], beyond: opts.db === "lost-ack" && checkouts > 1 }] };
    if (/UPDATE compute_cloud_volume_repair_probe_counters/.test(text)) pendingCount = params[2];
    if (/cloud_home_repair_refused_unknown/.test(text)) {
      // ("lost-ack": the unknown row can't be written)
      if (opts.db === "lost-ack") throw new Error("database refuses the row");
    }
    if (text === "ROLLBACK") pendingCount = 0;
    if (text === "COMMIT") {
      committed += pendingCount;
      pendingCount = 0;
      say("COMMITTED " + committed);
      // ("lost-ack": the first COMMIT committed, its answer is lost)
      if (opts.db === "lost-ack" && checkouts === 1) throw new Error("connection reset after COMMIT");
    }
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
    say("CHECKOUT " + checkouts);
    if (opts.db === "down") return new Promise(() => {});
    if (opts.db === "recovering") {
      // (the first checkout hangs; the database is back for later ones)
      if (checkouts === 1) return new Promise(() => {});
      return new Promise((resolve) => setTimeout(() => resolve(client), 500));
    }
    if (opts.db === "lost-ack") return Promise.resolve(client);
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
  const refuse = (n) => (say("SENT"), refusals.recordRepairRefusal({
      account_id: "00000000-0000-4000-8000-00000000000" + n,
      code: "not-admin",
      target: { bay_id: "bay-0", volume_id: "00000000-0000-4000-8000-000000000009" },
      full: { code: "not-admin" },
    }));
  if (opts.burst) {
    // a few refusals at once for one actor, and one more for the same actor
    // late in a long drain (after the bounded flush already reported)
    for (let i = 0; i < opts.burst; i++) void refuse(1);
    owner.registerShutdownStep({
      name: "test: a long drain with a late refusal",
      phase: "drain",
      run: () => new Promise((resolve) => {
        setTimeout(() => { void refuse(1); }, opts.lateAtMs);
        setTimeout(resolve, opts.drainMs);
      }),
    });
  } else if (opts.drainMs) {
    void refuse(1);
    owner.registerShutdownStep({
      name: "test: a long drain",
      phase: "drain",
      run: () => new Promise((resolve) => setTimeout(resolve, opts.drainMs)),
    });
  } else if (opts.lateRefusal) {
    // the first refusal of this process, once the shutdown has begun
    owner.registerShutdownStep({
      name: "test: a refusal during the drain",
      phase: "drain",
      run: () => { void refuse(2); },
    });
  } else {
    void refuse(1);
  }
  const fire = () => {
    say("READY");
    if (!opts.groupSignal) {
      say("SIGNAL");
      process.kill(process.pid, "SIGTERM");
      if (opts.secondSignalAtMs) {
        setTimeout(() => {
          say("SECOND SIGNAL");
          process.kill(process.pid, "SIGINT");
        }, opts.secondSignalAtMs);
      }
    }
  };
  if (opts.productionLogger) {
    // a sentinel through the real logger must reach its file first
    const sentinel = "SENTINEL-" + process.pid;
    require(resolve("@cocalc/backend/logger")).default("shutdown-test").info(sentinel);
    const poll = setInterval(() => {
      let text = "";
      try { text = fs.readFileSync(process.env.DEBUG_FILE, "utf8"); } catch {}
      if (text.includes(sentinel)) {
        clearInterval(poll);
        say("SENTINEL IN FILE");
        fire();
      }
    }, 50);
  } else {
    setTimeout(fire, opts.crashBefore ? 400 : 200);
  }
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

/** refusals sent; committed to the database; reported on stderr (lost, or
 * outcome unknown: per code, or a marker's per-code list) */
function tally(r: Run) {
  const sent = r.lines.filter((l) => l === "SENT").length;
  const commits = r.lines.filter((l) => l.startsWith("COMMITTED "));
  const committed = commits.length
    ? Number(commits[commits.length - 1].split(" ")[1])
    : 0;
  let reported = 0;
  for (const line of r.stderr.split("\n")) {
    if (!/cloud \/home repair refusals/.test(line)) continue;
    const entry = JSON.parse(line.slice(line.indexOf("{")));
    reported += entry.codes
      ? entry.codes.reduce((n: number, c: any) => n + c.count, 0)
      : entry.count;
  }
  return { sent, committed, reported };
}

/** Rule (a), for fixtures whose outcomes are disjoint: every refusal is
 * either in the database (committed) or in a stderr "lost" line, never
 * both, never neither; and no "outcome unknown" line (that would make it
 * an ambiguous case, rule (b)). */
function expectConserved(r: Run) {
  const { sent, committed, reported } = tally(r);
  expect(sent).toBeGreaterThan(0);
  expect(r.stderr).not.toMatch(/outcome unknown/);
  expect(committed + reported).toBe(sent);
}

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
    // (rule (a): disjoint outcomes)
    expectConserved(r);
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
    // (rule (a): disjoint outcomes)
    expectConserved(r);
    const lost = lostLines(r.stderr);
    expect(lost).toHaveLength(1);
    expect(lost[0]).not.toContain("bay-0");
    expect(r.ms).toBeLessThan(12_000);
  });

  test("API-only hub, the database never answers, the real logger as in production (no test flags) with DEBUG_FILE set: a sentinel reaches the file before the signal, the lost line reaches stderr after it", () => {
    const file = join(dir, "debug.log");
    const r = run(
      { logger: "real", db: "down", persist: "none", productionLogger: true },
      childEnv({ DEBUG: "cocalc:*", DEBUG_FILE: file, NODE_ENV: undefined }),
    );
    expect(r.lines.indexOf("SENTINEL IN FILE")).toBeGreaterThanOrEqual(0);
    expect(r.lines.indexOf("SENTINEL IN FILE")).toBeLessThan(
      r.lines.indexOf("SIGNAL"),
    );
    expect(readFileSync(file, "utf8")).toMatch(/SENTINEL-\d+/);
    expect(r.signal).toBe("SIGTERM");
    // (rule (a): disjoint outcomes)
    expectConserved(r);
    expect(lostLines(r.stderr)).toHaveLength(1);
    expect(r.ms).toBeLessThan(12_000);
  });
  test("a refusal that arrives only once the shutdown began (the module's first): its lost line reaches stderr before the end", () => {
    const r = run(
      { logger: "real", db: "down", persist: "none", lateRefusal: true },
      childEnv(),
    );
    expect(r.signal).toBe("SIGTERM");
    // (rule (a): disjoint outcomes)
    expectConserved(r);
    const lost = lostLines(r.stderr);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatch(/0000000002/);
  });

  test("a long drain: refusals for one actor reported at the bound, then one more for that actor late in the drain: all 3 accounted (the late one in its own line)", () => {
    const r = run(
      {
        logger: "real",
        db: "down",
        persist: "none",
        burst: 2,
        lateAtMs: 5_300,
        drainMs: 5_600,
      },
      childEnv({ DEBUG: undefined, DEBUG_FILE: undefined }),
    );
    expect(r.signal).toBe("SIGTERM");
    // (rule (a): disjoint outcomes)
    expectConserved(r);
    expect(tally(r)).toEqual({ sent: 3, committed: 0, reported: 3 });
    // (one line per batch: the first refusal's batch was being written
    //  when the second came, so each is its own; the late one too)
    expect(
      lostLines(r.stderr).map((l) => JSON.parse(l.slice(l.indexOf("{"))).count),
    ).toEqual([1, 1, 1]);
  });

  test("the database recovers during the drain, after the bound reported the batch lost: it is never written (the lost line is true)", () => {
    const r = run(
      { logger: "real", db: "recovering", persist: "none", drainMs: 6_000 },
      childEnv({ DEBUG: undefined, DEBUG_FILE: undefined }),
    );
    expect(r.signal).toBe("SIGTERM");
    // (a second checkout started, and answered, after the report)
    expect(r.lines).toContain("CHECKOUT 2");
    // (rule (a): disjoint outcomes: lost, and not written)
    expectConserved(r);
    expect(tally(r)).toEqual({ sent: 1, committed: 0, reported: 1 });
    expect(r.lines.filter((l) => l.startsWith("COMMIT"))).toEqual([]);
  });

  test("a committed batch whose answer was lost, retried during the shutdown past the horizon, whose unknown row can't be written: one 'write unconfirmed' line on stderr (DEBUG unset), the audited count unchanged", () => {
    const r = run(
      { logger: "real", db: "lost-ack", persist: "none" },
      childEnv({ DEBUG: undefined, DEBUG_FILE: undefined }),
    );
    expect(r.signal).toBe("SIGTERM");
    // (rule (b): ambiguous, the batch committed AND has an unknown line;
    //  the audited count unchanged and one line, asserted separately, never
    //  summed)
    const { sent, committed } = tally(r);
    expect(sent).toBe(1);
    expect(committed).toBe(1);
    const unknown = r.stderr
      .split("\n")
      .filter((l) => l.includes("outcome unknown (write unconfirmed)"));
    expect(unknown).toHaveLength(1);
    const entry = JSON.parse(unknown[0].slice(unknown[0].indexOf("{")));
    expect(entry).toMatchObject({
      actor_account_id: "00000000-0000-4000-8000-000000000001",
      reason: "receipt horizon passed",
      codes: [expect.objectContaining({ code: "not-admin", count: 1 })],
    });
    expect(unknown[0]).not.toContain("bay-0");
    expect(r.stderr).not.toMatch(/lost \(not audited\)/);
  });

  test("persistence in process: the queued writes are committed first (before the drain), then the refusal batch, then SIGTERM", () => {
    const r = run({ logger: "stub", db: "ok", persist: "in-process" });
    expect(r.signal).toBe("SIGTERM");
    // (rule (a): disjoint outcomes)
    expectConserved(r);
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
    // (rule (a): disjoint outcomes)
    expectConserved(r);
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
      // (rule (a): disjoint outcomes)
      expectConserved(r);
      expect(r.lines.filter((l) => l.startsWith("PERSIST-STEP"))).toEqual([
        "PERSIST-STEP pg-ready=true",
        "PERSIST-STEP pg-ready=true",
      ]);
      expect(r.lines).toEqual(
        expect.arrayContaining(["AUDIT cloud_home_repair_refused", "COMMIT"]),
      );
      expect(ready()).toBe(false);
    }, 60_000);

    test("started by the hub, and a second signal during a long drain: the hub ends at once (SIGINT) and its Postgres gets a stop request", () => {
      const r = run(
        {
          logger: "stub",
          db: "ok",
          persist: "none",
          localPg: pg,
          drainMs: 5_000,
          secondSignalAtMs: 200,
        },
        pgEnv(),
      );
      expect(r.lines).toContain("PG fresh");
      expect(r.lines).toContain("SECOND SIGNAL");
      expect(r.signal).toBe("SIGINT");
      // (rule (a): disjoint outcomes)
      expectConserved(r);
      // (the fast shutdown wasn't waited for: it ends shortly after)
      const until = Date.now() + 15_000;
      while (ready() && Date.now() < until) {
        spawnSync("sleep", ["0.2"]);
      }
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
      // (rule (a): disjoint outcomes)
      expectConserved(r);
      expect(ready()).toBe(true);
    }, 60_000);
  });
});
