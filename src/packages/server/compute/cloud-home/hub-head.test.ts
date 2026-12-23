/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's own sb-cloud runs, with a double for the process: which
// credential, secrets only in private files that are gone afterwards, the key
// file passed and learned, and what each answer means. A volume's pause is on a real
// database.

import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, getPool } from "@cocalc/server/test";
import { cloudHomeConfigFromSettings } from "./config";
import {
  hubHeadRetryMayHelp,
  readCloudVolumeHeadOnHub,
  resetHubHeads,
} from "./hub-head";
import type { HubHeadDeps } from "./hub-head";
import { spawnHubSbCloud, type HubSbCloudResult } from "./hub-run";

const mockLearned: any[] = [];
jest.mock("./volume-keys", () => ({
  getCloudVolumePassword: async () => "volume-password",
  learnCloudVolumeKeyFile: async (volume: any, result: any) => {
    mockLearned.push([volume.id, result.stdout]);
    return volume.key_file;
  },
}));

jest.mock("./sb-cloud-binary", () => ({
  pinnedSbCloudBinary: async () => {},
  sbCloudBinaryPath: () => "/opt/sb-cloud",
}));

const SNAPSHOT = "ab".repeat(32);
const KEY_FILE = "0123456789abcdef".repeat(4);
const volume = {
  id: "0f8a2c1e-1111-4111-8111-111111111111",
  owner_account_id: "0f8a2c1e-4444-4444-8444-444444444444",
  vm_id: "0f8a2c1e-2222-4222-8222-222222222222",
  role: "home" as const,
  bucket: "vm-home",
  owning_bay_id: "bay-0",
  key_file: null as string | null,
};
const exited = (exit_code: number, json: unknown): HubSbCloudResult => ({
  kind: "exited",
  exit_code,
  stdout: typeof json === "string" ? json : JSON.stringify(json),
  stdout_cut: false,
});
const NONE = exited(0, { head: null });
const other = { ...volume, id: "0f8a2c1e-3333-4333-8333-333333333333" };

beforeAll(async () => {
  await before({ noConat: true });
  for (const { id, owner_account_id } of [volume, other]) {
    await getPool().query(
      `INSERT INTO compute_cloud_volumes
         (id, owner_account_id, owning_bay_id, role, state)
       VALUES ($1, $2, 'bay-0', 'home', 'ready')`,
      [id, owner_account_id],
    );
  }
}, 60_000);
afterAll(after);

const setRow = (set: string) =>
  getPool().query(`UPDATE compute_cloud_volumes SET ${set} WHERE id=$1`, [
    volume.id,
  ]);
/** nothing is known of earlier reads, neither here nor on the row */
async function forget() {
  resetHubHeads();
  await setRow("head_pauses=NULL, head_paused_until=NULL");
}
/** only the time of day: the database needs the timers */
const fakeDate = () =>
  jest.useFakeTimers({
    doNotFake: [
      "nextTick",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "queueMicrotask",
      "performance",
      "hrtime",
    ],
  });

let seen: any;
let parent: string;
let ttlMs: number;
beforeEach(async () => {
  process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1";
  await forget();
  mockLearned.length = 0;
  seen = { runs: [], mints: [], retired: [] };
  parent = "parent-1";
  ttlMs = 30 * 60_000;
});
afterEach(() => {
  jest.useRealTimers();
  delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
});

function deps(answer: HubSbCloudResult | Error): Partial<HubHeadDeps> {
  return {
    config: async () =>
      cloudHomeConfigFromSettings({
        r2_account_id: "acct",
        r2_api_token: "t",
        r2_bucket_prefix: "x",
        managed_vm_home_r2_access_key_id: parent,
      }),
    binary: async () => "/opt/sb-cloud",
    mint: (async (opts: any) => {
      seen.mints.push(opts);
      return {
        access_key_id: `AK${seen.mints.length}`,
        secret_access_key: "SECRET-KEY",
        session_token: "SESSION",
        expires_at: new Date(Date.now() + ttlMs),
        permission: "object-read-only",
      };
    }) as any,
    retire: (async (opts: any) => {
      seen.retired.push(opts);
    }) as any,
    spawnRun: async (opts) => {
      const { env } = opts;
      const mode = (path: string) => statSync(path).mode & 0o777;
      seen.runs.push({
        ...opts,
        creds: readFileSync(env.SBCLOUD_CREDS, "utf8"),
        password: readFileSync(env.SBCLOUD_PASSWORD_FILE, "utf8"),
        modes: [env.SBCLOUD_CREDS, env.SBCLOUD_PASSWORD_FILE].map(mode),
        dirMode: mode(dirname(env.SBCLOUD_CREDS)),
      });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const read = (answer: HubSbCloudResult | Error, v = volume) =>
  readCloudVolumeHeadOnHub(v, deps(answer));

test("reads HEAD with a read-only credential, and secrets only in private files", async () => {
  const head = { generation: 7, snapshot: SNAPSHOT };
  expect(await read(exited(0, { head, key_file: KEY_FILE }))).toEqual({
    kind: "head",
    ...head,
  });
  expect(seen.mints).toEqual([
    expect.objectContaining({
      bucket: "vm-home",
      volume_id: volume.id,
      vm_id: volume.vm_id,
      reason: "verify",
      ttl_seconds: 1800,
    }),
  ]);
  const [run] = seen.runs;
  expect(run.kind).toBe("head");
  expect(run.owner).toBe(volume.owner_account_id);
  expect(run.command).toEqual(["/opt/sb-cloud", "status", "--json"]);
  // everything it gets, and nothing of the hub's own environment
  const dir = dirname(run.env.SBCLOUD_CREDS);
  expect(run.env).toEqual({
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: `${dir}/home`,
    SBCLOUD_HOST: "cocalc-hub",
    SBCLOUD_CREDS: `${dir}/creds`,
    SBCLOUD_PASSWORD_FILE: `${dir}/password`,
    SBCLOUD_BUCKET: "vm-home",
    SBCLOUD_NAME: volume.id,
    SBCLOUD_NO_KEY_CACHE: "1",
  });
  expect(run.creds).toContain("secret_access_key=SECRET-KEY\n");
  expect(run.password).toBe("volume-password");
  expect(run.modes).toEqual([0o600, 0o600]);
  expect(run.dirMode).toBe(0o700);
  expect(existsSync(dir)).toBe(false);
  expect(mockLearned).toEqual([[volume.id, expect.stringContaining(KEY_FILE)]]);
});

test("passes the known key file; removes the secrets also when the run fails", async () => {
  await read(NONE, { ...volume, key_file: KEY_FILE });
  expect(seen.runs[0].env.SBCLOUD_KEY_FILE).toBe(KEY_FILE);
  expect(await read(new Error("no process"))).toEqual({
    kind: "unknown",
    reason: "failed",
  });
  expect(seen.runs).toHaveLength(2);
  for (const { env } of seen.runs) {
    expect(existsSync(dirname(env.SBCLOUD_CREDS))).toBe(false);
  }
});

test("a slow open is 'still opening', never an empty volume or a failure", async () => {
  // (time for all the CPU time a run has)
  await read(NONE);
  expect(seen.runs[0].timeoutMs).toBeGreaterThan(2 * 60_000);
  const opening = { kind: "unknown", reason: "opening" };
  for (const [answer, problem] of [
    [{ kind: "timeout", stdout_cut: false }],
    // killed by a limit; what a sandbox makes of that
    [exited(-1, "")],
    [exited(137, "")],
    [exited(1, { head: null, key_problem: "not-all-tried" }), "not-all-tried"],
  ] as [HubSbCloudResult, string?][]) {
    await forget();
    expect(await read(answer)).toEqual(
      problem ? { ...opening, problem } : opening,
    );
  }
  // the credential isn't to blame
  expect(seen.retired).toEqual([]);
});

test("only an explicit null is 'none'; anything else is unknown, with the reason", async () => {
  expect(await read(NONE)).toEqual({ kind: "none" });
  const cases: [HubSbCloudResult, object][] = [
    [exited(1, { head: null }), { reason: "failed" }],
    [exited(0, { head: null, error: "x" }), { reason: "failed" }],
    // not what sb-cloud prints for this
    [exited(0, { head: { generation: 1 } }), { reason: "no-result" }],
    [exited(0, {}), { reason: "no-result" }],
    [exited(0, "not json"), { reason: "no-result" }],
    [exited(0, { head: null, skipped_total: 1 }), { reason: "no-result" }],
    [exited(0, { head: null, emptied: true }), { reason: "no-result" }],
    [exited(2, ""), { reason: "no-result" }],
    [exited(3, { head: null }), { reason: "no-result" }],
    [{ kind: "aborted", stdout_cut: false }, { reason: "failed" }],
    [{ kind: "busy" }, { reason: "busy" }],
    ...(["wrong-password", "none-opens"] as const).map(
      (problem): [HubSbCloudResult, object] => [
        exited(1, { head: null, key_problem: problem }),
        { reason: "key-problem", problem },
      ],
    ),
  ];
  for (const [answer, expected] of cases) {
    expect(await read(answer)).toEqual({ kind: "unknown", ...expected });
  }
});

/** what a read of this answer says, and whether it is ever tried again */
async function readAndRetry(answer: HubSbCloudResult) {
  await forget();
  const head = await read(answer);
  if (head.kind !== "unknown") throw new Error(head.kind);
  return [head.reason, hubHeadRetryMayHelp(head.reason, 1)];
}

test("a broken HEAD is a reason of its own, whatever else is printed, or cut", async () => {
  const head = { generation: 7, snapshot: SNAPSHOT };
  for (const json of [
    { head },
    { head: null },
    { error: "x" },
    { head, key_problem: "not-all-tried" },
    { head: null, refused: "empty-folder" },
    "",
  ]) {
    for (const stdout_cut of [false, true]) {
      const answer = { ...exited(5, json), stdout_cut } as HubSbCloudResult;
      expect(await readAndRetry(answer)).toEqual(["head-problem", false]);
    }
  }
  // also if only the output says so
  expect(
    await readAndRetry(
      exited(1, { head_problem: "x", key_problem: "not-all-tried" }),
    ),
  ).toEqual(["head-problem", false]);
  // not the credential's fault
  expect(seen.retired).toEqual([]);
});

test("output that was cut is never asked for again, however the run ended", async () => {
  for (const exit_code of [0, 1, 2, 3, 4, 99, -1, 137]) {
    for (const json of [
      { head: null },
      { head: { generation: 7, snapshot: SNAPSHOT } },
      { error: "x", key_problem: "not-all-tried" },
    ]) {
      const answer = { ...exited(exit_code, json), stdout_cut: true };
      expect([
        exit_code,
        ...(await readAndRetry(answer as HubSbCloudResult)),
      ]).toEqual([exit_code, "no-result", false]);
    }
  }
  for (const kind of ["timeout", "aborted"] as const) {
    expect(await readAndRetry({ kind, stdout_cut: true })).toEqual([
      "no-result",
      false,
    ]);
  }
  // (nor is a run that sb-cloud's arguments don't fit)
  expect(await readAndRetry(exited(2, ""))).toEqual(["no-result", false]);
});

test("(real processes) too much output, then no end: not retried", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-head-test-"));
  try {
    const binary = join(dir, "sb-cloud");
    const head = async (script: string, timeoutMs: number) => {
      writeFileSync(binary, `#!/bin/sh\n${script}\n`);
      chmodSync(binary, 0o755);
      await forget();
      return await readCloudVolumeHeadOnHub(volume, {
        ...deps(NONE),
        binary: async () => binary,
        spawnRun: (opts) => spawnHubSbCloud({ ...opts, timeoutMs }),
      });
    };
    const flood = "head -c 17000000 /dev/zero";
    expect(await head(`${flood}; exec sleep 60`, 3000)).toEqual({
      kind: "unknown",
      reason: "no-result",
    });
    expect(await head(`${flood}; exit 3`, 20_000)).toEqual({
      kind: "unknown",
      reason: "no-result",
    });
    expect(await head(`${flood}; exit 5`, 20_000)).toEqual({
      kind: "unknown",
      reason: "head-problem",
    });
    // (control)
    expect(await head("exec sleep 60", 1000)).toEqual({
      kind: "unknown",
      reason: "opening",
    });
    expect(await head(`echo '{"head": null}'`, 20_000)).toEqual({
      kind: "none",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);

test("a volume that uses up its runs is left alone for a while, longer each time, also after a restart", async () => {
  const kill = exited(-1, "");
  const row = async () =>
    (
      await getPool().query(
        `SELECT head_pauses, head_paused_until,
                EXTRACT(EPOCH FROM head_paused_until - NOW()) / 60 AS minutes
           FROM compute_cloud_volumes WHERE id=$1`,
        [volume.id],
      )
    ).rows[0];
  const over = () => setRow("head_paused_until=NOW()");
  for (const minutes of [10, 20, 40, 80, 160, 320, 360, 360]) {
    expect(await read(kill)).toEqual({ kind: "unknown", reason: "opening" });
    const runs = seen.runs.length;
    const { minutes: left, head_paused_until } = await row();
    expect(Number(left)).toBeGreaterThan(minutes - 1);
    expect(Number(left)).toBeLessThanOrEqual(minutes);
    // what this process remembers makes no difference
    resetHubHeads();
    expect(await read(NONE)).toEqual({
      kind: "unknown",
      reason: "paused",
      paused_until: head_paused_until,
    });
    expect(seen.runs).toHaveLength(runs);
    // the others aren't held up
    expect(await read(NONE, other)).toEqual({ kind: "none" });
    await over();
  }
  // also if sb-cloud itself says that it ran out of time
  await read(exited(1, { key_problem: "not-all-tried" }));
  expect(await read(NONE)).toMatchObject({ reason: "paused" });
  await over();
  // once it opens, it starts again from the shortest
  expect(await read(NONE)).toEqual({ kind: "none" });
  expect(await row()).toMatchObject({
    head_pauses: 0,
    head_paused_until: null,
  });
  await read(kill);
  expect(Number((await row()).minutes)).toBeLessThanOrEqual(10);
});

test("what a run said counts, whatever fails after it", async () => {
  const cut: HubSbCloudResult = { kind: "timeout", stdout_cut: true };
  // the pause can't be stored
  await getPool().query(
    "ALTER TABLE compute_cloud_volumes RENAME COLUMN head_pauses TO x",
  );
  try {
    expect(await read(cut)).toEqual({ kind: "unknown", reason: "no-result" });
    expect(await read(NONE)).toEqual({ kind: "none" });
  } finally {
    await getPool().query(
      "ALTER TABLE compute_cloud_volumes RENAME COLUMN x TO head_pauses",
    );
  }
  // its directory can't be removed
  const rm = jest.spyOn(jest.requireActual("node:fs/promises"), "rm");
  try {
    for (const [answer, expected] of [
      [NONE, { kind: "none" }],
      [exited(5, ""), { kind: "unknown", reason: "head-problem" }],
      [exited(2, ""), { kind: "unknown", reason: "no-result" }],
    ] as const) {
      rm.mockRejectedValueOnce(new Error("EMFILE"));
      expect(await read(answer)).toEqual(expected);
      const dir = dirname(seen.runs.at(-1).env.SBCLOUD_CREDS);
      expect(existsSync(dir)).toBe(true);
      rmSync(dir, { recursive: true });
    }
  } finally {
    rm.mockRestore();
  }
});

test("a volume has only one run at a time, so it can't take every turn", async () => {
  let finish = () => {};
  const running = readCloudVolumeHeadOnHub(volume, {
    ...deps(NONE),
    spawnRun: () =>
      new Promise((resolve) => {
        finish = () => resolve(NONE);
      }),
  });
  expect(await read(NONE)).toEqual({ kind: "unknown", reason: "busy" });
  expect(seen.runs).toEqual([]);
  while (true) {
    finish();
    const done = await Promise.race([
      running,
      new Promise((resolve) => setTimeout(resolve, 20)),
    ]);
    if (done) break;
  }
  expect(await running).toEqual({ kind: "none" });
  expect(await read(NONE)).toEqual({ kind: "none" });
});

test("without a sandbox no credential is made and no secret written", async () => {
  delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
  const { binary: _, ...rest } = deps(NONE);
  expect(await readCloudVolumeHeadOnHub(volume, rest)).toEqual({
    kind: "unknown",
    reason: "failed",
  });
  expect(seen.mints).toEqual([]);
  expect(await read(NONE)).toEqual({ kind: "unknown", reason: "failed" });
  expect(seen.runs).toEqual([]);
});

test("every retry of a read has a limit; what would only fail again is never retried", () => {
  const allowed = (reason: Parameters<typeof hubHeadRetryMayHelp>[0]) =>
    [1, 2, 3, 4, 5, 6, 100].filter((n) => hubHeadRetryMayHelp(reason, n));
  expect(allowed("opening")).toEqual([1, 2]);
  expect(allowed("busy")).toEqual([1, 2, 3, 4]);
  // (no attempt: nothing was run)
  expect(allowed("paused")).toEqual([1, 2, 3, 4, 5, 6, 100]);
  expect(allowed("failed")).toEqual([1, 2, 3, 4]);
  expect(allowed("key-problem")).toEqual([]);
  expect(allowed("head-problem")).toEqual([]);
  expect(allowed("no-result")).toEqual([]);
});

test("a credential is reused while it outlasts a run, and retired when replaced", async () => {
  fakeDate();
  for (let i = 0; i < 3; i++) await read(NONE);
  expect(seen.mints).toHaveLength(1);
  // 8 minutes left: too little for a run that waits 5 and takes 3
  jest.setSystemTime(Date.now() + 22 * 60_000);
  await read(NONE);
  expect(seen.mints).toHaveLength(2);
  expect(seen.retired).toEqual([
    expect.objectContaining({
      credentials: expect.objectContaining({ access_key_id: "AK1" }),
      parent_access_key_id: "parent-1",
      reason: "verify",
    }),
  ]);
  // another parent key on the site
  parent = "parent-2";
  await read(NONE);
  expect(seen.mints).toHaveLength(3);
  // a failed run: it may be the credential's fault
  await read(exited(1, ""));
  expect(seen.retired).toHaveLength(3);
  await read(NONE);
  expect(seen.mints).toHaveLength(4);
  // each volume has its own
  await read(NONE, other);
  expect(seen.mints).toHaveLength(5);
});

test("without a configuration, a verified binary or a credential: unknown, and no run", async () => {
  const no = async () => {
    throw new Error("refused");
  };
  for (const broken of [
    { config: async () => undefined },
    { binary: no },
    { mint: no },
  ]) {
    expect(
      await readCloudVolumeHeadOnHub(volume, { ...deps(NONE), ...broken }),
    ).toEqual({ kind: "unknown", reason: "failed" });
  }
  expect(seen.runs).toEqual([]);
});
