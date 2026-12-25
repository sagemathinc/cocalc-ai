/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The clean-up of the retired automations' jobs and sessions, on a database
// file that several processes open: each loads its own copy of the modules.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

type Modules = {
  database: typeof import("../acp-database");
  jobs: typeof import("../acp-jobs");
  sessions: typeof import("../acp-sessions");
};

let dir: string;
let filename: string;
let direct: DatabaseSync;
const opened: Modules[] = [];

/** A process that opens the database. */
function open(): Modules {
  let modules!: Modules;
  jest.isolateModules(() => {
    modules = {
      database: require("../acp-database"),
      jobs: require("../acp-jobs"),
      sessions: require("../acp-sessions"),
    };
  });
  modules.database.initAcpDatabase({ filename });
  opened.push(modules);
  return modules;
}

/** What the start of a worker does with the two tables. */
function start(modules = open()): Modules {
  modules.sessions.publishActiveAcpSessions();
  modules.jobs.hasQueuedOrRunningAcpJobs();
  return modules;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "acp-retired-"));
  filename = path.join(dir, "acp.sqlite");
  start();
  direct = new DatabaseSync(filename);
  direct.exec("PRAGMA busy_timeout=5000");
  direct.exec("CREATE TABLE acp_automations (automation_id TEXT)");
});
afterEach(() => {
  jest.restoreAllMocks();
  direct.close();
  for (const { database } of opened.splice(0)) database.closeAcpDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function addJob(op_id: string, retired: boolean, state = "completed") {
  direct
    .prepare(
      `INSERT INTO acp_jobs (op_id, project_id, account_id, path, thread_id,
         user_message_id, assistant_message_id, assistant_message_date,
         state, request_json, created_at, updated_at)
       VALUES (?, 'p', 'a', 'x.chat', 't', ?, ?, '2026-01-01', ?, ?, 0, 0)`,
    )
    .run(
      op_id,
      `u-${op_id}`,
      op_id,
      state,
      JSON.stringify(retired ? { request_kind: "command" } : { prompt: "hi" }),
    );
}
const jobs = () =>
  direct
    .prepare("SELECT op_id FROM acp_jobs ORDER BY rowid")
    .all()
    .map((row: any) => row.op_id);
const isPending = () =>
  direct
    .prepare("SELECT 1 FROM sqlite_master WHERE name='acp_automations'")
    .get() != null;
// one job per step
const steps = { stepMs: 0, pauseMs: 0 };

it("removes nothing, once, if there is no such job", async () => {
  for (let i = 0; i < 5; i += 1) addJob(`${i}`, false);
  expect(await start().jobs.sweepRetiredAutomationJobs(steps)).toBe(0);
  expect(jobs()).toEqual(["0", "1", "2", "3", "4"]);
  expect(isPending()).toBe(false);
});

it("finds a job in the last step", async () => {
  for (let i = 0; i < 5; i += 1) addJob(`${i}`, i === 4);
  expect(await start().jobs.sweepRetiredAutomationJobs(steps)).toBe(1);
  expect(jobs()).toEqual(["0", "1", "2", "3"]);
  expect(isPending()).toBe(false);
});

it("begins again after a process that ended between two steps", async () => {
  for (let i = 0; i < 6; i += 1) addJob(`${i}`, i % 2 === 0);
  const first = start();
  const sweep = first.jobs.sweepRetiredAutomationJobs({
    stepMs: 0,
    pauseMs: 50,
  });
  expect(jobs()).toEqual(["1", "2", "3", "4", "5"]);
  first.database.closeAcpDatabase();
  await expect(sweep).rejects.toThrow();
  expect(isPending()).toBe(true);
  expect(await start().jobs.sweepRetiredAutomationJobs(steps)).toBe(2);
  expect(jobs()).toEqual(["1", "3", "5"]);
  expect(isPending()).toBe(false);
});

it("can run in two processes at once", async () => {
  for (let i = 0; i < 6; i += 1) addJob(`${i}`, i % 2 === 0);
  const removed = await Promise.all(
    [start(), start()].map(({ jobs }) =>
      jobs.sweepRetiredAutomationJobs(steps),
    ),
  );
  expect(removed[0] + removed[1]).toBe(3);
  expect(jobs()).toEqual(["1", "3", "5"]);
  expect(isPending()).toBe(false);
});

it("removes unfinished jobs at the start, before anything can claim them", () => {
  addJob("queued", true, "queued");
  addJob("running", true, "running");
  addJob("human", false, "queued");
  const { jobs: worker } = start();
  expect(jobs()).toEqual(["human"]);
  expect(worker.listQueuedAcpJobs().map(({ op_id }) => op_id)).toEqual([
    "human",
  ]);
});

it("reads neither table whole at the start or for the recovery polls", () => {
  const statements = new Set<string>();
  for (const method of ["prepare", "exec"] as const) {
    const actual = DatabaseSync.prototype[method] as any;
    jest.spyOn(DatabaseSync.prototype, method).mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      statements.add(sql);
      return actual.call(this, sql);
    } as any);
  }
  const { jobs: worker } = start();
  const before = new Set(statements);
  worker.listAcpJobsWithFenceIntent({ pendingMaxAgeMs: 0, resumingStaleMs: 0 });
  const fence = [...statements].filter((sql) => !before.has(sql));
  worker.listAcpJobsWithRecoveryIntent();
  worker.listAcpJobsWithIntent("canceled", "x");
  jest.restoreAllMocks();
  // also with statistics, which can change SQLite's choice of an index
  for (let i = 0; i < 200; i += 1) {
    addJob(`${i}`, false);
    direct
      .prepare(
        `INSERT INTO acp_sessions (session_key, project_id, state, terminal,
           updated_at) VALUES (?, 'p', 'completed', 1, 0)`,
      )
      .run(`s-${i}`);
  }
  direct.exec("ANALYZE");
  const planOf = (sql: string) =>
    direct
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row: any) => row.detail)
      .join("; ");
  const plans = [...statements]
    .filter((sql) => /^\s*(SELECT|UPDATE|DELETE)/.test(sql))
    .filter((sql) => /acp_(jobs|sessions)\b/.test(sql))
    .map(planOf);
  // (the two clean-ups, the active sessions, whether there is work, and the
  // three polls)
  expect(plans.length).toBeGreaterThanOrEqual(7);
  for (const plan of plans) {
    expect(plan).toMatch(/SEARCH acp_(jobs|sessions) USING/);
    expect(plan).not.toMatch(/SCAN/);
    // by state: every row is in the other indexes too, so searching one of
    // those can still read them all
    expect(plan).toMatch(
      /INDEX acp_(jobs|sessions)_state_updated_idx \(state=/,
    );
  }
  expect(fence).toHaveLength(1);
  expect(planOf(fence[0])).toMatch(
    /SEARCH acp_jobs USING INDEX acp_jobs_state_updated_idx \(state=\?/,
  );
});
