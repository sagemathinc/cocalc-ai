/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Cleaning up saved cloud /homes, on a real database with the real schema. sb-cloud's
// process and R2 are doubles: `runs` has what would have been started, and `says` what it
// answers. `removed` is what the hub let it remove.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { getClient } from "@cocalc/database/pool";
import { resetTestMessages, testMessages } from "@cocalc/server/messages/send";
import { getPool } from "@cocalc/server/test";
import {
  cloudHomeCleanup,
  type CloudHomeCleanup,
} from "@cocalc/util/consts/cloud-home-cleanup";
import {
  auditActions,
  FAKE_BUILD,
  useCloudHomeDatabase,
} from "./__tests__/fake-vm";
import { cloudHomeConfigFromSettings } from "./config";
import type { HubSbCloudResult, spawnHubSbCloud } from "./hub-run";
import { HUB_RUN_KINDS } from "./hub-run";
import {
  alertCleanup,
  CLAIM_MS,
  cleanUpCloudHomes,
  CLEANUP_SUBJECT,
  type CleanupDeps,
} from "./retention";
import { newCloudVolumePassword } from "./volume-keys";
import { startCloudVolumeSave } from "./volumes";

useCloudHomeDatabase();

const HEAD = { generation: 7, snapshot: "ab".repeat(32) };
const OTHER_BUILD = "e".repeat(64);
const ADMIN = randomUUID();
const forgetMessages = async () => {
  await query("DELETE FROM messages");
  await query("DELETE FROM admin_alert_state");
  await resetTestMessages();
};
const query = async (sql: string, values: unknown[] = []) =>
  (await getPool().query(sql, values)).rows;

type Run = Parameters<typeof spawnHubSbCloud>[0] & {
  id: string;
  apply: boolean;
  creds: string;
};
let mode: CloudHomeCleanup;
let pinned: string;
let can: boolean;
let runs: Run[];
let removed: string[];
let mints: any[];
let retired: any[];
/** what it answers, if not as usual */
let says: (
  run: Run,
) => Promise<HubSbCloudResult | void> | HubSbCloudResult | void;

const exited = (exit_code: number, json: unknown): HubSbCloudResult => ({
  kind: "exited",
  exit_code,
  stdout: typeof json === "string" ? json : JSON.stringify(json),
  stdout_cut: false,
});
/** as the real one answers, with more than the hub reads */
const report = (applied: boolean, head: object = HEAD) => ({
  policy: "home",
  applied,
  head: { ...head, tree: "t" },
  counts: { snapshots: 9, kept: 3, forget: 6, forgotten_earlier: 1 },
  prune: { used_bytes: 100, unused_bytes: 40 },
  ...(applied ? { prune_result: { pack_bytes_deleted: 30 } } : {}),
  repository_bytes: 140,
});

const deps: Partial<CleanupDeps> = {
  mode: async () => mode,
  config: async () =>
    cloudHomeConfigFromSettings({
      r2_account_id: "acct",
      r2_api_token: "t",
      r2_bucket_prefix: "x",
      managed_vm_home_r2_access_key_id: "parent",
    }),
  pinned: async () => pinned,
  canCleanUp: async () => can,
  mint: (async (opts: any) => {
    mints.push(opts);
    return {
      access_key_id: "AK",
      secret_access_key: "SECRET-KEY",
      session_token: opts.permission,
      expires_at: new Date(Date.now() + opts.ttl_seconds * 1000),
      permission: opts.permission,
    };
  }) as any,
  retire: async (opts: any) => {
    retired.push(opts);
  },
  spawnRun: async (opts) => {
    const run: Run = {
      ...opts,
      id: opts.command[2],
      apply: opts.command.includes("--apply"),
      creds: readFileSync(opts.env.SBCLOUD_CREDS, "utf8"),
    };
    runs.push(run);
    const said = await says(run);
    if (said) return said;
    if (run.apply) removed.push(run.id);
    return exited(0, report(run.apply));
  },
};
const cleanUp = (more: Partial<CleanupDeps> = {}) =>
  cleanUpCloudHomes({ ...deps, ...more });

beforeAll(async () => {
  await query("UPDATE accounts SET groups=NULL WHERE 'admin'=ANY(groups)");
  await query(
    `INSERT INTO accounts (account_id, email_address, groups, created)
     VALUES ($1, $2, '{admin}', NOW())`,
    [ADMIN, `${ADMIN}@example.com`],
  );
}, 60_000);
beforeEach(async () => {
  process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1";
  await query("DELETE FROM compute_cloud_volumes");
  await forgetMessages();
  mode = "yes";
  pinned = FAKE_BUILD;
  can = true;
  runs = [];
  removed = [];
  mints = [];
  retired = [];
  says = () => {};
});
afterEach(() => {
  delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
});

const setVolume = (id: string, set: string) =>
  query(`UPDATE compute_cloud_volumes SET ${set} WHERE id=$1`, [id]);
const setVm = (id: string, set: string) =>
  query(`UPDATE compute_vms SET ${set} WHERE id=$1`, [id]);
const row = async (id: string) =>
  (await query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [id]))[0];
const due = (id: string) => setVolume(id, "retention_next_at=NOW()");
/** in how many hours it is its turn, about */
const hours = async (id: string) =>
  Math.round(
    ((await row(id)).retention_next_at.valueOf() - Date.now()) / 3600_000,
  );

/** as the request of a deletion leaves it */
const DELETING = `state='deleting', password_encrypted=NULL,
  delete_requested_at=NOW(), delete_reason='account-delete'`;
/** The volume of a VM that runs and has saved. */
async function saved(set?: string) {
  const [id, vm, owner] = [randomUUID(), randomUUID(), randomUUID()];
  await query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, state, desired_state,
        instance_generation, created_at)
     VALUES ($1, $2, 'bay-0', 'ready', 'running', 4, NOW())`,
    [vm, owner],
  );
  const instance = `${vm}:g4`;
  await query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, state,
        password_encrypted, head_generation, head_snapshot, first_saved_at,
        restored_instance, sb_cloud_build, created_at, updated_at)
     VALUES ($1, $2, $3, 'bay-0', 'home', 'b', 'ready', $4, $5, $6, NOW(), $7, $8,
             NOW(), NOW())`,
    [
      id,
      vm,
      owner,
      await newCloudVolumePassword({
        id,
        role: "home",
        owning_bay_id: "bay-0",
      }),
      HEAD.generation,
      HEAD.snapshot,
      instance,
      { instance, sha256: FAKE_BUILD, cleans_up: true },
    ],
  );
  if (set) await setVolume(id, set);
  return { id, vm, owner, instance };
}
const events = async (id: string, action: string) =>
  (
    await query(
      "SELECT details FROM compute_resource_events WHERE resource_id=$1 AND action=$2",
      [id, action],
    )
  ).map(({ details }) => details);

const LOOK = (id: string) => [
  "forget",
  id,
  "--policy",
  "home",
  "--no-lock-age",
  "--prune",
  "--json",
];
const APPLY = (id: string) => [...LOOK(id).slice(0, -1), "--apply", "--json"];

describe("the site setting", () => {
  test("no: nothing is run, and no credential made", async () => {
    mode = "no";
    await saved();
    expect(await cleanUp()).toEqual([]);
    expect([runs, mints]).toEqual([[], []]);
    // (and that is what everything else means)
    for (const value of [undefined, null, "", "YES", "true", true]) {
      expect(cloudHomeCleanup(value)).toBe("no");
    }
  });

  test("look: only finds out what would be removed", async () => {
    mode = "look";
    const { id, vm } = await saved();
    const numbers = {
      kept: 3,
      forgotten: 6,
      unused_bytes: 40,
      stored_bytes: 140,
    };
    expect(await cleanUp()).toEqual([{ id, kind: "looked", numbers }]);
    expect(runs.map(({ command }) => command.slice(1))).toEqual([LOOK(id)]);
    expect(mints).toMatchObject([
      { volume_id: id, permission: "object-read-only", reason: "retention" },
    ]);
    expect(removed).toEqual([]);
    expect(await events(id, "cloud_home_retention_run")).toEqual([
      { vm_id: vm, removed: false, ...numbers },
    ]);
    expect(await hours(id)).toBe(24);
    // (not again before that)
    expect(await cleanUp()).toEqual([]);
  });

  test("yes: looks first, and then removes", async () => {
    const { id, vm, owner } = await saved();
    const numbers = {
      kept: 3,
      forgotten: 6,
      unused_bytes: 40,
      deleted_bytes: 30,
      stored_bytes: 140,
    };
    expect(await cleanUp()).toEqual([{ id, kind: "cleaned", numbers }]);
    expect(runs.map(({ command }) => command.slice(1))).toEqual([
      LOOK(id),
      APPLY(id),
    ]);
    expect(mints.map(({ permission }) => permission)).toEqual([
      "object-read-only",
      "object-read-write",
    ]);
    expect(runs.map(({ creds }) => /object-read-\w+/.exec(creds)![0])).toEqual([
      "object-read-only",
      "object-read-write",
    ]);
    // (each ended by the hub, and nothing secret in the arguments or the environment)
    expect(retired).toHaveLength(2);
    for (const run of runs) {
      expect(run).toMatchObject({ kind: "retention", owner });
      expect(JSON.stringify([run.command, run.env])).not.toContain("SECRET");
      expect(run.env).toMatchObject({ SBCLOUD_NAME: id, SBCLOUD_BUCKET: "b" });
    }
    expect(await events(id, "cloud_home_retention_run")).toEqual([
      { vm_id: vm, removed: true, ...numbers },
    ]);
    expect(await row(id)).toMatchObject({
      retention_run_id: null,
      retention_error: null,
      retention_blocked: null,
      // (the save that is recorded is the same)
      head_generation: `${HEAD.generation}`,
      head_snapshot: HEAD.snapshot,
    });
    expect((await row(id)).retention_last_at).toBeTruthy();
    expect(await hours(id)).toBe(24);
  });

  test("changed to no or look in between: nothing is removed", async () => {
    for (const to of ["no", "look"] as const) {
      const { id } = await saved();
      mode = "yes";
      says = () => {
        mode = to;
      };
      expect(await cleanUp()).toMatchObject([
        { id, kind: to === "no" ? "not-now" : "looked" },
      ]);
      expect(removed).toEqual([]);
    }
  });

  test("a site without a bucket, or with a build that may not: nothing is run", async () => {
    await saved();
    can = false;
    expect(await cleanUp()).toEqual([]);
    can = true;
    expect(await cleanUp({ config: async () => undefined })).toEqual([]);
    expect(runs).toEqual([]);
    // (the pin is changed while it looks)
    says = () => {
      pinned = OTHER_BUILD;
    };
    expect(await cleanUp()).toMatchObject([{ kind: "not-now" }]);
    expect(removed).toEqual([]);
  });
});

test("a credential lives longer than its run, and the claim longer than both", async () => {
  await saved();
  await cleanUp();
  let all = 0;
  for (const [n, { timeoutMs }] of runs.entries()) {
    const longest = HUB_RUN_KINDS.retention.maxWaitMs + timeoutMs;
    expect(mints[n].ttl_seconds * 1000).toBeGreaterThanOrEqual(
      longest + 5 * 60_000,
    );
    all += mints[n].ttl_seconds * 1000;
  }
  expect(runs).toHaveLength(2);
  expect(CLAIM_MS).toBeGreaterThan(all + 60 * 60_000);
});

describe("which volumes", () => {
  const LEFT_ALONE: [why: string, volume: string, vm?: string][] = [
    ["it was never saved", "head_generation=NULL, head_snapshot=NULL"],
    ["it is new", "state='new'"],
    ["it is being deleted", DELETING],
    ["its owner began with an empty folder", "emptied_at=NOW()"],
    ["a person has to look first", "retention_blocked='history-orphaned'"],
    ["an operator has to look at its saves", "save_waits_for='operator'"],
    ["a save is under way", "push_started_at=NOW()"],
    [
      "nobody knows how the last save ended",
      "push_started_at=NOW() - interval '65 minutes', last_push_at=NOW() - interval '80 minutes'",
    ],
    ["its server is held", `server_hold='{"instance": "x"}'`],
    ["its server may be restoring", `restore_grant='{"instance": "x"}'`],
    ["its server didn't answer", `no_answer='{"instance": "x"}'`],
    ["the last step failed", `not_exchanged='{"instance": "x"}'`],
    ["another server restored it", "restored_instance='x:g3'"],
    ["no server restored it", "restored_instance=NULL"],
    ["its server is being stopped", "stop_instance=restored_instance"],
    ["no build is known", "sb_cloud_build=NULL"],
    [
      "it is another server's build",
      `sb_cloud_build=sb_cloud_build || '{"instance": "x"}'`,
    ],
    [
      "its server's build may not",
      `sb_cloud_build=sb_cloud_build || '{"sha256": "${OTHER_BUILD}", "cleans_up": false}'`,
    ],
    ["another bay has it", "owning_bay_id='bay-1'"],
    ["it isn't its turn", "retention_next_at=NOW() + interval '1 minute'"],
    ["its VM starts", "state='ready'", "state='starting'"],
    ["its VM is about to stop", "state='ready'", "desired_state='stopped'"],
    [
      "its VM stops",
      "state='ready'",
      "state='stopping', desired_state='stopped'",
    ],
    [
      "its VM is being deleted",
      "state='ready'",
      "state='deleting', desired_state='deleted'",
    ],
    [
      "its VM is stopped, and its server still has /home",
      "state='ready'",
      "state='stopped', desired_state='stopped'",
    ],
    [
      "its VM is stopped, and is to start",
      "restored_instance=NULL",
      "state='stopped', desired_state='running'",
    ],
  ];
  test.each(LEFT_ALONE)("left alone: %s", async (...[, set, vm]) => {
    const volume = await saved(set);
    if (vm) await setVm(volume.vm, vm);
    expect(await cleanUp()).toEqual([]);
    expect([runs, mints]).toEqual([[], []]);
  });
  // (each of them, if it becomes so while the hub looks)
  test.each(LEFT_ALONE.filter(([why]) => why !== "it isn't its turn"))(
    "nothing is removed if meanwhile %s",
    async (...[, set, vm]) => {
      const volume = await saved();
      says = async () => {
        await setVolume(volume.id, set);
        if (vm) await setVm(volume.vm, vm);
      };
      const [{ kind }] = await cleanUp();
      // (whose volume it is doesn't change, and is asked only at the claim)
      if (set.startsWith("owning_bay_id")) return;
      expect(kind).toBe("not-now");
      expect(removed).toEqual([]);
      expect(await hours(volume.id)).toBe(3);
    },
  );

  test.each([
    ["its VM runs", "state='ready'", "state='ready'"],
    [
      "its last save ended, and its owner has to repair something",
      "push_started_at=NOW() - interval '2 minutes', last_push_error_at=NOW() - interval '1 minute', save_waits_for='owner'",
      "state='ready'",
    ],
    [
      "the last save can't go on any more",
      "push_started_at=NOW() - interval '71 minutes'",
      "state='ready'",
    ],
    [
      "its server has an earlier build that also may",
      `sb_cloud_build=sb_cloud_build || '{"sha256": "${OTHER_BUILD}"}'`,
      "state='ready'",
    ],
    [
      "its server has the hub's build, which wasn't known to be able then",
      `sb_cloud_build=sb_cloud_build || '{"cleans_up": false}'`,
      "state='ready'",
    ],
    [
      "its VM is stopped",
      "restored_instance=NULL, sb_cloud_build=NULL",
      "state='stopped', desired_state='stopped'",
    ],
    [
      "its VM is deleted, and it was kept",
      "sb_cloud_build=NULL",
      "state='deleted', desired_state='deleted', deleted_at=NOW()",
    ],
    [
      "it belongs to no VM any more",
      "detached_from_vm_id=vm_id, vm_id=NULL, sb_cloud_build=NULL",
      "state='deleted', deleted_at=NOW()",
    ],
  ])("cleaned up: %s", async (_, set, vm) => {
    const volume = await saved(set);
    await setVm(volume.vm, vm);
    expect(await cleanUp()).toMatchObject([{ id: volume.id, kind: "cleaned" }]);
  });

  test("those that wait longest come first", async () => {
    const a = await saved("retention_next_at=NOW() - interval '1 hour'");
    const b = await saved("retention_next_at=NOW() - interval '9 hours'");
    const c = await saved();
    await cleanUp();
    const order = runs.filter(({ apply }) => !apply).map(({ id }) => id);
    expect(order).toHaveLength(3);
    expect(order[2]).toBe(a.id);
    expect(order.slice(0, 2).sort()).toEqual([b.id, c.id].sort());
  });
});

describe("a save", () => {
  test("since the last recorded one: nothing is removed, and it is no failure", async () => {
    const { id } = await saved();
    for (const head of [
      { ...HEAD, generation: 8 },
      { ...HEAD, snapshot: "cd".repeat(32) },
    ]) {
      says = () => exited(0, report(false, head));
      await due(id);
      const why = "other-version";
      expect(await cleanUp()).toEqual([{ id, kind: "not-now", why }]);
      expect(await hours(id)).toBe(3);
      expect((await row(id)).retention_error).toBe(why);
    }
    expect(removed).toEqual([]);
    expect(await auditActions(id)).toEqual([]);
  });

  test("that is recorded while the hub looks: nothing is removed", async () => {
    const { id } = await saved();
    says = async () => {
      await setVolume(id, "head_generation=8");
    };
    expect(await cleanUp()).toEqual([
      { id, kind: "not-now", why: "other-version" },
    ]);
    expect(removed).toEqual([]);
  });

  test("that begins while the hub looks: it isn't disturbed", async () => {
    const { id } = await saved();
    says = async () => {
      await setVolume(id, "push_started_at=NOW()");
    };
    expect(await cleanUp()).toEqual([
      { id, kind: "not-now", why: "save-under-way" },
    ]);
    expect(removed).toEqual([]);
    expect((await row(id)).retention_removal_began).toBeNull();
  });

  test("that comes before the removal: sb-cloud refuses, and it is no failure", async () => {
    const { id } = await saved();
    says = ({ apply }) =>
      apply ? exited(3, { error: "stale", head: HEAD }) : undefined;
    expect(await cleanUp()).toEqual([
      { id, kind: "not-now", why: "save-came-first" },
    ]);
    expect(await auditActions(id)).toEqual([]);
    expect(await hours(id)).toBe(3);
  });

  test("that comes in the middle of it: what was removed is recorded", async () => {
    const { id, vm } = await saved();
    says = ({ apply }) =>
      apply ? exited(3, { ...report(true), error: "stale" }) : undefined;
    const why = "save-came-first";
    const numbers = { kept: 3, forgotten: 6, unused_bytes: 40 };
    expect(await cleanUp()).toMatchObject([
      { id, kind: "failed", why, numbers },
    ]);
    expect(await events(id, "cloud_home_retention_failed")).toEqual([
      expect.objectContaining({
        vm_id: vm,
        why,
        removed: "in part",
        ...numbers,
      }),
    ]);
    expect((await row(id)).retention_last_at).toBeNull();
  });
});

describe("before something is removed", () => {
  test("the hub records that it begins, and then that it has ended", async () => {
    const { id } = await saved("retention_removal_excused=TRUE");
    const seen: any[] = [];
    says = async () => {
      seen.push(await row(id));
    };
    await cleanUp();
    expect(seen.map((v) => v.retention_removal_began != null)).toEqual([
      false,
      true,
    ]);
    expect(seen[1]).toMatchObject({
      retention_removal_ended: null,
      retention_removal_excused: false,
    });
    const v = await row(id);
    expect(v.retention_removal_began).toEqual(seen[1].retention_removal_began);
    expect(v.retention_removal_ended.valueOf()).toBeGreaterThanOrEqual(
      v.retention_removal_began.valueOf(),
    );
  });

  test.each([
    ["the volume is being deleted", DELETING, "changed-meanwhile"],
    ["a save has begun", "push_started_at=NOW()", "save-under-way"],
    ["another save is recorded", "head_generation=8", "other-version"],
  ])(
    "all is asked again, once the credential is there: %s",
    async (_, set, why) => {
      const { id } = await saved();
      expect(
        await cleanUp({
          mint: (async (opts: any) => {
            if (opts.permission === "object-read-write") {
              await setVolume(id, set);
            }
            return await deps.mint!(opts);
          }) as any,
        }),
      ).toEqual([{ id, kind: "not-now", why }]);
      expect(runs).toHaveLength(1);
      expect(removed).toEqual([]);
      // (that credential is ended, too)
      expect(retired).toHaveLength(2);
      expect((await row(id)).retention_removal_began).toBeNull();
    },
  );

  test("while it goes on, no timed save begins; while the hub only looks, one can", async () => {
    const { id, instance } = await saved();
    const began: boolean[] = [];
    says = async ({ apply }) => {
      began.push(!!(await startCloudVolumeSave(id, instance, true)));
      // (it ends at once)
      await setVolume(id, "push_started_at=NULL");
      if (apply) {
        // the others don't ask
        expect(await startCloudVolumeSave(id, instance)).toBeDefined();
        await setVolume(id, "push_started_at=NULL");
      }
    };
    expect(await cleanUp()).toMatchObject([{ id, kind: "cleaned" }]);
    expect(began).toEqual([true, false]);
    expect(await startCloudVolumeSave(id, instance, true)).toBeDefined();
  });

  // (PGlite has only one session)
  (process.env.COCALC_TEST_USE_PGLITE ? test.skip : test).each([
    ["the removal", "the save"],
    ["the save", "the removal"],
  ])("%s and %s at the same moment: only the first begins", async (first) => {
    const { id, instance } = await saved();
    const waiting = async (n: number) => {
      for (let i = 0; i < 250; i++) {
        const { rows } = await other.query(
          "SELECT 1 FROM pg_locks WHERE NOT granted",
        );
        if (rows.length >= n) return;
        await new Promise((done) => setTimeout(done, 20));
      }
      throw new Error("nothing waits");
    };
    // (the pool has only two)
    const other = getClient();
    await other.connect();
    let save: Promise<unknown> | undefined;
    let hold: Promise<void> | undefined;
    try {
      // both reach the locked row before either of them goes on, in this order
      const done = cleanUp({
        mint: (async (opts: any) => {
          if (opts.permission === "object-read-write") {
            await other.query("BEGIN");
            await other.query(
              "SELECT 1 FROM compute_cloud_volumes WHERE id=$1 FOR UPDATE",
              [id],
            );
            const begin = () => startCloudVolumeSave(id, instance, true);
            if (first === "the save") {
              save = begin();
              await waiting(1);
            }
            hold = (async () => {
              await waiting(first === "the save" ? 2 : 1);
              if (first === "the removal") {
                save = begin();
                await waiting(2);
              }
              await other.query("COMMIT");
            })();
          }
          return await deps.mint!(opts);
        }) as any,
      });
      const [outcome] = await done;
      await hold;
      const saves = !!(await save);
      expect({ saves, removes: outcome.kind === "cleaned" }).toEqual(
        first === "the save"
          ? { saves: true, removes: false }
          : { saves: false, removes: true },
      );
    } finally {
      await other.end();
    }
  });

  test("the removal of a hub that died has an end", async () => {
    const { id } = await saved(
      "retention_removal_began=NOW() - interval '5 hours'",
    );
    mode = "look";
    await cleanUp();
    const v = await row(id);
    expect(
      v.retention_removal_ended.valueOf() - v.retention_removal_began.valueOf(),
    ).toBe(2 * 3600_000);
  });
});

describe("a run that fails", () => {
  const FAILS: [string, HubSbCloudResult][] = [
    ["lease-held", exited(1, { error: "lease-held" })],
    ["prune-failed", exited(1, { error: "prune-failed", head: HEAD })],
    // (its text isn't kept, only that there was some)
    ["exit-1", exited(1, { error: "s3://b/vols: Access Denied" })],
    ["exit-101", exited(101, "thread 'main' panicked")],
    ["timeout", { kind: "timeout", stdout_cut: false }],
    ["busy", { kind: "busy" }],
    ["no-result", exited(0, "nothing")],
  ];
  test.each(FAILS)("%s: tried again after 3 hours", async (why, result) => {
    const { id, vm } = await saved();
    says = () => result;
    expect(await cleanUp()).toEqual([{ id, kind: "failed", why }]);
    // (it never came to the removal)
    expect(runs).toHaveLength(1);
    expect(await row(id)).toMatchObject({
      retention_error: why,
      retention_run_id: null,
      retention_blocked: null,
      retention_last_at: null,
    });
    expect(await events(id, "cloud_home_retention_failed")).toEqual([
      { vm_id: vm, why },
    ]);
    expect(await hours(id)).toBe(3);
    // the next one works, and says no more of it
    says = () => {};
    await due(id);
    expect(await cleanUp()).toMatchObject([{ id, kind: "cleaned" }]);
    expect((await row(id)).retention_error).toBeNull();
    expect(retired).toHaveLength(3);
  });

  test("while it removes: also", async () => {
    for (const [why, result] of [
      ...FAILS.filter(([why]) => why !== "no-result"),
      // (it says that it removed nothing)
      ["no-result", exited(0, report(false))] as const,
    ]) {
      const { id } = await saved();
      says = ({ apply }) => (apply ? result : undefined);
      expect(await cleanUp()).toEqual([{ id, kind: "failed", why }]);
      expect(await hours(id)).toBe(3);
    }
  });

  test("in the hub itself: also, and the others have their turn", async () => {
    const [a, b] = [await saved(), await saved()];
    says = ({ id }) => {
      if (id === a.id) throw new Error("no such file");
    };
    const all = await cleanUp();
    expect(all).toHaveLength(2);
    expect(all).toContainEqual({ id: a.id, kind: "failed", why: "hub" });
    expect(removed).toEqual([b.id]);
    // (the credential is ended all the same)
    expect(retired.filter(({ volume_id }) => volume_id === a.id)).toHaveLength(
      1,
    );
  });

  test("an unexpected history: not again until a person has looked", async () => {
    const { id } = await saved();
    says = () => exited(1, { error: "history-orphaned" });
    expect(await cleanUp()).toEqual([
      { id, kind: "failed", why: "history-orphaned" },
    ]);
    says = () => {};
    await due(id);
    expect(await cleanUp()).toEqual([]);
    await setVolume(id, "retention_blocked=NULL");
    expect(await cleanUp()).toMatchObject([{ id, kind: "cleaned" }]);
  });
});

describe("one run at a time", () => {
  test("several hubs: each volume once", async () => {
    const all = await Promise.all([
      saved(),
      saved(),
      saved(),
      saved(),
      saved(),
    ]);
    says = async () => {
      await new Promise((done) => setTimeout(done, 20));
    };
    const done = (await Promise.all([cleanUp(), cleanUp(), cleanUp()])).flat();
    expect(done.map(({ id }) => id).sort()).toEqual(
      all.map(({ id }) => id).sort(),
    );
    expect(runs).toHaveLength(10);
  });

  test("a hub dies: the volume is free only once nothing of that run can go on", async () => {
    const { id } = await saved();
    let finish!: () => void;
    says = () =>
      new Promise((resolve) => {
        finish = () => resolve();
      });
    const first = cleanUp();
    while (!runs.length) await new Promise((done) => setTimeout(done, 5));
    expect(await hours(id)).toBe(CLAIM_MS / 3600_000);
    says = () => {};
    expect(await cleanUp()).toEqual([]);
    await due(id); // (that time has passed)
    expect(await cleanUp()).toMatchObject([{ id, kind: "cleaned" }]);
    const after = await row(id);
    // the first one was only slow: it removes nothing, and changes nothing of the row
    finish();
    expect(await first).toEqual([
      { id, kind: "not-now", why: "changed-meanwhile" },
    ]);
    expect(removed).toEqual([id]);
    expect(await row(id)).toEqual(after);
  });

  test("a pass has an end", async () => {
    await saved();
    expect(await cleanUpCloudHomes({ ...deps, budget_ms: 0 })).toEqual([]);
    expect(runs).toEqual([]);
  });
});

describe("the daily message to admins", () => {
  const OLD = "first_saved_at=NOW() - interval '4 days'";
  const messages = () =>
    testMessages.filter(({ subject }) => subject.includes(CLEANUP_SUBJECT));
  const alert = (more: Partial<CleanupDeps> = {}) =>
    alertCleanup({ ...deps, ...more });

  test("names those that weren't cleaned up for 3 days, and why", async () => {
    const [hold, none, fails, build, waits, orphaned] = [
      await saved(`${OLD}, server_hold='{"instance": "x"}'`),
      await saved(`${OLD}, no_answer='{"instance": "x"}'`),
      await saved(
        `${OLD}, retention_last_at=NOW() - interval '73 hours', retention_error='prune-failed'`,
      ),
      await saved(`${OLD}, sb_cloud_build=NULL`),
      await saved(OLD),
      // (at once)
      await saved("retention_blocked='history-orphaned'"),
    ];
    const starts = await saved(OLD);
    const other = await saved(`${OLD}, retention_error='other-version'`);
    const early = await saved(`${OLD}, retention_error='save-came-first'`);
    await setVm(starts.vm, "state='starting'");
    // these are fine, or not this bay's
    await saved();
    await saved(`${OLD}, retention_last_at=NOW() - interval '71 hours'`);
    await saved(`${OLD}, owning_bay_id='bay-1'`);
    await saved(`${OLD}, ${DELETING}`);
    expect(await alert()).toBe(9);
    const [{ body }] = messages();
    const lines = body.split("\n").filter((line) => line.startsWith("- "));
    expect(lines[0]).toBe(
      `- ${orphaned.id}: a person has to look at it: history-orphaned`,
    );
    expect(lines.slice(1).sort()).toEqual(
      [
        `- ${hold.id}: its server is held`,
        `- ${none.id}: the state of its last start, stop or save isn't clear`,
        `- ${fails.id}: the last run failed: prune-failed`,
        `- ${build.id}: its server has another build of sb-cloud: it changes at the next start`,
        `- ${waits.id}: its turn has not come`,
        `- ${starts.id}: its VM is starting or stopping`,
        `- ${other.id}: when it was tried last, its newest version isn't the last save that is recorded`,
        `- ${early.id}: when it was tried last, a save came first`,
      ].sort(),
    );
    // once a day, though the list changes
    await saved(OLD);
    await alert();
    expect(messages()).toHaveLength(1);
  });

  test("says so if this hub can't clean up any", async () => {
    await saved(OLD);
    can = false;
    expect(await alert()).toBe(1);
    expect(messages()[0].body).toContain("This hub can't clean up any: ");
    await forgetMessages();
    await alert({
      pinned: async () => {
        throw new Error("no build is named");
      },
    });
    expect(messages()[0].body).toContain("no build is named");
  });

  test("none if all is well, or if the site doesn't clean up", async () => {
    await saved();
    expect(await alert()).toBe(0);
    await saved(OLD);
    mode = "no";
    expect(await alert()).toBe(0);
    expect(messages()).toEqual([]);
  });
});
