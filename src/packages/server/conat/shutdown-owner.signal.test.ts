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
  counts are logged as lost, within the bound.
- A hub with persistence in process (--conat-server, one persist server):
  also the queued persist writes, committed last.
- A hub with forked persist children (conatPersistCount > 1): the children
  stop and exit before the persist step runs, then the process ends.

Each ends by SIGTERM (the owner re-raises it: no handler is left), once,
within a watchdog.
*/

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PACKAGES = join(__dirname, "..", "..");
const DIST = {
  server: join(PACKAGES, "server", "dist"),
  conat: join(PACKAGES, "conat", "dist"),
  backend: join(PACKAGES, "backend", "dist"),
};

// argv: dists (JSON), mode, dir. Output: one line per event on stdout.
const HARNESS = `
const [distsJson, mode, dir] = process.argv.slice(2);
const dist = JSON.parse(distsJson);
const fs = require("fs");
const path = require("path");
const say = (line) => fs.writeSync(1, line + "\\n");
// (a test process's own persist records, data and sync directories)
require(dist.backend + "/../test/setup.js");
const resolve = (id) => require.resolve(id, { paths: [dist.server] });
const stub = (id, exports) => {
  const file = resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

// logging: errors to stdout
const logger = () => ({
  info() {}, debug() {}, silly() {}, warn() {},
  error(message, data) { say("ERROR " + message + " " + JSON.stringify(data ?? {})); },
});
stub("@cocalc/backend/logger", { __esModule: true, default: logger, getLogger: logger });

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
    if (mode.endsWith("-down")) return new Promise(() => {});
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

let stream;
if (mode.startsWith("persist") || mode.startsWith("forked")) {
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
  stream = persist.pstream({ path: path.join(dir, "stream"), noCache: true });
  for (let i = 0; i < 5; i++) {
    stream.setQueued({ encoding: 1, raw: Buffer.from("q" + i) }).catch(() => {});
  }
}

const marker = path.join(dir, "child-exited");
if (mode.startsWith("forked")) {
  // a persist child that takes 300 ms to stop
  const childScript = path.join(dir, "child.js");
  fs.writeFileSync(childScript, \`
    process.on("SIGTERM", () => setTimeout(() => {
      require("fs").writeFileSync(\${JSON.stringify(marker)}, "done");
      process.exit(0);
    }, 300));
    setInterval(() => {}, 1000);
  \`);
  const cp = require("child_process");
  const realFork = cp.fork;
  cp.fork = (_file, _args, options) => realFork(childScript, [], { ...options, stdio: "ignore" });
  require(dist.server + "/conat/persist/start-server.js").createForkedPersistServer("persist-1");
  // (the persist phase runs after the drain: it sees the child's marker)
  owner.registerShutdownStep({
    name: "test: drain order",
    phase: "persist",
    run: () => say("PERSIST-STEP child-exited=" + fs.existsSync(marker)),
  });
}

const refusals = require(dist.server + "/compute/cloud-home/repair-refusals.js");
void refusals.recordRepairRefusal({
  account_id: "00000000-0000-4000-8000-000000000001",
  code: "not-admin",
  target: { bay_id: "bay-0", volume_id: "00000000-0000-4000-8000-000000000002" },
  full: { code: "not-admin" },
});
setTimeout(() => {
  say("SIGNAL");
  process.kill(process.pid, "SIGTERM");
}, 200);
setTimeout(() => say("STILL ALIVE"), 30000);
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

describe("the shutdown owner, with a real SIGTERM, in each hub configuration", () => {
  let dir: string;
  let harness: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "shutdown-owner-"));
    harness = join(dir, "harness.js");
    writeFileSync(harness, HARNESS);
    for (const file of [
      join(DIST.conat, "process-shutdown.js"),
      join(DIST.server, "compute", "cloud-home", "repair-refusals.js"),
      join(DIST.backend, "conat", "persist.js"),
    ]) {
      if (!existsSync(file))
        throw Error(`build the packages first: no ${file}`);
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (mode: string) => {
    const caseDir = join(dir, mode);
    require("node:fs").mkdirSync(caseDir);
    const env = { ...process.env };
    // (the module skips its shutdown hooks under jest)
    delete env.JEST_WORKER_ID;
    const started = Date.now();
    const r = spawnSync(
      process.execPath,
      [harness, JSON.stringify(DIST), mode, caseDir],
      { env, encoding: "utf8", timeout: 20_000 },
    );
    const lines = `${r.stdout}`.split("\n").filter(Boolean);
    return { r, lines, ms: Date.now() - started, caseDir };
  };

  const afterSignal = (lines: string[]) =>
    lines.slice(lines.indexOf("SIGNAL") + 1);

  test("API-only hub: the pending refusal batch is written, then the process dies by SIGTERM", () => {
    const { r, lines } = run("api");
    expect(r.signal).toBe("SIGTERM");
    expect(lines).toContain("SIGNAL");
    expect(afterSignal(lines)).toEqual(
      expect.arrayContaining(["AUDIT cloud_home_repair_refused", "COMMIT"]),
    );
    expect(lines.join("\n")).not.toMatch(/lost|STILL ALIVE/);
  });

  test("API-only hub, the database never answers: the lost counts are logged within the bound, then SIGTERM", () => {
    const { r, lines, ms } = run("api-down");
    expect(r.signal).toBe("SIGTERM");
    const lost = afterSignal(lines).filter((l) =>
      l.includes("refusals lost (not audited)"),
    );
    expect(lost).toHaveLength(1);
    expect(lost[0]).toContain(
      '"actor_key":"00000000-0000-4000-8000-000000000001"',
    );
    expect(lost[0]).toContain('"count":1');
    expect(lost[0]).not.toContain("bay-0");
    expect(ms).toBeLessThan(15_000);
    expect(lines).not.toContain("STILL ALIVE");
  });

  test("--conat-server with persistence in process: the refusal batch and the queued persist writes are committed, then SIGTERM", () => {
    const { r, lines, caseDir } = run("persist");
    expect(r.signal).toBe("SIGTERM");
    expect(afterSignal(lines)).toEqual(
      expect.arrayContaining(["AUDIT cloud_home_repair_refused", "COMMIT"]),
    );
    expect(rows(join(caseDir, "stream"))).toBe(5);
  });

  test("--conat-server with persistence in process, the database never answers: lost counts logged, persist writes committed, then SIGTERM", () => {
    const { r, lines, caseDir } = run("persist-down");
    expect(r.signal).toBe("SIGTERM");
    expect(
      afterSignal(lines).filter((l) => l.includes("refusals lost")),
    ).toHaveLength(1);
    expect(rows(join(caseDir, "stream"))).toBe(5);
  });

  test("forked persist children: they exit before the persist step, the refusal batch is written, then SIGTERM", () => {
    const { r, lines, caseDir } = run("forked");
    expect(r.signal).toBe("SIGTERM");
    expect(afterSignal(lines)).toEqual(
      expect.arrayContaining([
        "AUDIT cloud_home_repair_refused",
        "COMMIT",
        "PERSIST-STEP child-exited=true",
      ]),
    );
    expect(rows(join(caseDir, "stream"))).toBe(5);
    expect(lines).not.toContain("STILL ALIVE");
  });
});
