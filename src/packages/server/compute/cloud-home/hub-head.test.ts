/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's own sb-cloud runs, with a double for the process: which
// credential, secrets only in private files that are gone afterwards, the key
// file passed and learned, and what each answer means.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  hubHeadRetryMayHelp,
  readCloudVolumeHeadOnHub,
  resetHubHeadCredentials,
} from "./hub-head";
import type { HubHeadDeps } from "./hub-head";
import type { HubSbCloudResult } from "./hub-run";

const mockLearned: any[] = [];
jest.mock("./volume-keys", () => ({
  getCloudVolumePassword: async () => "volume-password",
  learnCloudVolumeKeyFile: async (volume: any, result: any) => {
    mockLearned.push([volume.id, result.stdout]);
    return volume.key_file;
  },
}));

const SNAPSHOT = "ab".repeat(32);
const KEY_FILE = "0123456789abcdef".repeat(4);
const volume = {
  id: "0f8a2c1e-1111-4111-8111-111111111111",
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

let seen: any;
let parent: string;
let ttlMs: number;
beforeEach(() => {
  resetHubHeadCredentials();
  mockLearned.length = 0;
  seen = { runs: [], mints: [], retired: [] };
  parent = "parent-1";
  ttlMs = 30 * 60_000;
});
afterEach(() => jest.useRealTimers());

function deps(answer: HubSbCloudResult | Error): Partial<HubHeadDeps> {
  return {
    config: async () => ({
      r2: {
        account_id: "acct",
        api_token: "t",
        parent_access_key_id: parent,
      },
      bucketPrefix: "x",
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
  // room for hundreds of key files at over a second each
  await read(NONE);
  expect(seen.runs[0].timeoutMs).toBeGreaterThanOrEqual(10 * 60_000);
  expect(await read({ kind: "timeout" })).toEqual({
    kind: "unknown",
    reason: "opening",
  });
  expect(
    await read(exited(1, { head: null, key_problem: "not-all-tried" })),
  ).toEqual({
    kind: "unknown",
    reason: "opening",
    problem: "not-all-tried",
  });
  // the credential isn't to blame, and kept for the next try
  expect(seen.mints).toHaveLength(1);
  expect(seen.retired).toEqual([]);
});

test("only an explicit null is 'none'; anything else is unknown, with the reason", async () => {
  expect(await read(NONE)).toEqual({ kind: "none" });
  const cases: [HubSbCloudResult, object][] = [
    [exited(1, { head: null }), { reason: "failed" }],
    [exited(0, { head: { generation: 1 } }), { reason: "failed" }],
    [exited(0, {}), { reason: "failed" }],
    [exited(0, "not json"), { reason: "no-result" }],
    [exited(-1, ""), { reason: "failed" }],
    // against itself, or cut
    [exited(0, { head: null, skipped_total: 1 }), { reason: "failed" }],
    [exited(0, { head: null, emptied: true }), { reason: "failed" }],
    [
      { ...exited(0, { head: null }), stdout_cut: true } as HubSbCloudResult,
      { reason: "no-result" },
    ],
    [
      { ...exited(1, { error: "x" }), stdout_cut: true } as HubSbCloudResult,
      { reason: "no-result" },
    ],
    [{ kind: "aborted" }, { reason: "failed" }],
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

test("a broken HEAD is a reason of its own, whatever else is printed", async () => {
  const broken = { kind: "unknown", reason: "head-problem" };
  const head = { generation: 7, snapshot: SNAPSHOT };
  for (const json of [{ head }, { head: null }, { error: "x" }, ""]) {
    expect(await read(exited(5, json))).toEqual(broken);
  }
  // not the credential's fault
  expect(seen.mints).toHaveLength(1);
  expect(seen.retired).toEqual([]);
});

test("every retry of a read has a limit; what would only fail again is never retried", () => {
  const allowed = (reason: Parameters<typeof hubHeadRetryMayHelp>[0]) =>
    [1, 2, 3, 4, 5, 6, 100].filter((n) => hubHeadRetryMayHelp(reason, n));
  expect(allowed("opening")).toEqual([1, 2]);
  expect(allowed("busy")).toEqual([1, 2, 3, 4]);
  expect(allowed("failed")).toEqual([1, 2, 3, 4]);
  expect(allowed("key-problem")).toEqual([]);
  expect(allowed("head-problem")).toEqual([]);
  expect(allowed("no-result")).toEqual([]);
});

test("a credential is reused while it outlasts a run, and retired when replaced", async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
  for (let i = 0; i < 3; i++) await read(NONE);
  expect(seen.mints).toHaveLength(1);
  // 15 minutes left: too little for a run that waits 5 and takes 10
  jest.setSystemTime(Date.now() + 15 * 60_000);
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
  await read(NONE, { ...volume, id: "0f8a2c1e-3333-4333-8333-333333333333" });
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
