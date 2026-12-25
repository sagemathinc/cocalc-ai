/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The rules that protect a saved /home, on a real database with the real
// schema. Only the hub's reading of R2 is a double, or just its sb-cloud process.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockAccountRehomeFence } from "@cocalc/server/accounts/rehome-fence";
import { after, before, getPool } from "@cocalc/server/test";
import {
  ComputeWorkLeaseLostError,
  runWithComputeWorkLease,
} from "../work-lease";
import { cloudHomeConfigFromSettings } from "./config";
import {
  hubHeadRetryMayHelp,
  readCloudVolumeHeadOnHub,
  type HubHead,
  type HubHeadVolume,
} from "./hub-head";
import type { HubSbCloudResult } from "./hub-run";
import { cloudHomeLimits } from "./limits";
import { beginRestore, grantRestore } from "./restore-grant";
import { sbCloudInitCommand, sbCloudPushCommand } from "./vm-commands";
import { getCloudVolumePassword } from "./volume-keys";
import {
  cloudHomeInstance,
  confirmCloudVolumeSave,
  ensureCloudVolume,
  getVmCloudVolume,
  parseCloudHomeInstance,
  recordCloudVolumeEmptied,
  recordCloudVolumeInitialized,
  recordCloudVolumeRestoreFailure,
  recordCloudVolumeSaveFailure,
  recordCloudVolumeStart,
  releaseCloudVolumeInstance,
  serverMaySaveCloudVolume,
  startCloudVolumeInit,
  startCloudVolumeSave,
  type CloudVolume,
  type CloudVolumeInit,
  type CloudVolumePushStart,
  type RestoreGrant,
} from "./volumes";
import { decideCloudVolumeStart } from "./volume-start";

// a master key of its own, never this machine's
const secrets = mkdtempSync(join(tmpdir(), "cloud-home-secrets-"));
const originalKeyPath = process.env.COCALC_SITE_MASTER_KEY_PATH;

beforeAll(async () => {
  process.env.COCALC_SITE_MASTER_KEY_PATH = join(secrets, "site-master-key");
  await before({ noConat: true });
}, 60_000);
afterAll(async () => {
  if (originalKeyPath == null) delete process.env.COCALC_SITE_MASTER_KEY_PATH;
  else process.env.COCALC_SITE_MASTER_KEY_PATH = originalKeyPath;
  rmSync(secrets, { recursive: true, force: true });
  await after();
});

const A = "aa".repeat(32);
const B = "bb".repeat(32);
const C = "cc".repeat(32);
const NONE: HubHead = { kind: "none" };
const OPENING: HubHead = { kind: "unknown", reason: "opening" };
const AGAIN = { kind: "decide-again" };
const SUPERSEDED = { kind: "superseded" };
const problem = (problem: string) => ({ kind: "problem", problem });
const RECORDED = { kind: "recorded" };
const notRecorded = (reason: string) => ({ kind: "not-recorded", reason });
const at = (generation: number, snapshot: string) => ({ generation, snapshot });
const r2At = (generation: number, snapshot: string): HubHead => ({
  kind: "head",
  generation,
  snapshot,
});

async function makeVm(): Promise<{ id: string; owner: string }> {
  const vm = { id: randomUUID(), owner: randomUUID() };
  await getPool().query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, state, desired_state,
        instance_generation, created_at)
     VALUES ($1, $2, 'bay-0', 'ready', 'running', 1, NOW())`,
    [vm.id, vm.owner],
  );
  await getPool().query(
    "INSERT INTO accounts (account_id, email_address) VALUES ($1, $2)",
    [vm.owner, `${vm.owner}@example.com`],
  );
  return vm;
}
const setVm = (id: string, set: string) =>
  getPool().query(`UPDATE compute_vms SET ${set} WHERE id=$1`, [id]);
const instance = (vm_id: string, instance_generation = 1) =>
  cloudHomeInstance({ id: vm_id, instance_generation });
const ensure = (vm_id: string, opts = {}) =>
  ensureCloudVolume({
    instance: instance(vm_id),
    placement: async () => ({ bucket: "test-bucket", region: "enam" }),
    ...opts,
  });

const hubReads = (r2: HubHead) => async () => r2;
const NOBODY_ASKS = async (): Promise<HubHead> => {
  throw new Error("R2 was asked");
};

async function permittedInit(id: string, i: string, readHead = hubReads(NONE)) {
  const start = await startCloudVolumeInit(id, i, readHead);
  if (start.kind !== "permitted") throw new Error(start.kind);
  return start.init;
}
/** Permitted, and the command built. */
async function init(id: string, i: string): Promise<CloudVolumeInit> {
  const permit = await permittedInit(id, i);
  sbCloudInitCommand(permit);
  return permit;
}
const initialized = (init: CloudVolumeInit, r2: HubHead = NONE) =>
  recordCloudVolumeInitialized(init, hubReads(r2));
/** A try that may put its folder in the place of /home/user. */
async function granted(
  id: string,
  i: string,
  /** null: with an empty folder */
  snapshot: string | null,
): Promise<RestoreGrant> {
  const grant = await beginRestore(id, i, snapshot);
  if (typeof grant === "string") throw new Error(grant);
  expect(await grantRestore(id, grant)).toBe(true);
  return grant;
}
/** The server starts from this save, and says that it has done so. */
const starts = async (
  id: string,
  i: string,
  snapshot: string | null,
  r2: HubHead,
) => recordCloudVolumeStart(id, await granted(id, i, snapshot), hubReads(r2));
const emptyStart = (id: string, i: string, r2: HubHead = NONE) =>
  starts(id, i, null, r2);

/** Recorded as started, and the command built. */
async function push(id: string, i: string): Promise<CloudVolumePushStart> {
  const start = (await startCloudVolumeSave(id, i))!;
  sbCloudPushCommand(start);
  return start;
}

/** The volume of a VM whose first server has created and restored it. */
async function restored(): Promise<{ v: CloudVolume; vm: string; i1: string }> {
  const { id: vm } = await makeVm();
  const { id } = await ensure(vm);
  const i1 = instance(vm);
  expect(await initialized(await init(id, i1))).toEqual(RECORDED);
  expect(await emptyStart(id, i1)).toEqual(RECORDED);
  return { v: await now(vm), vm, i1 };
}
async function now(vm_id: string): Promise<CloudVolume> {
  return (await getVmCloudVolume(vm_id))!;
}
/** a push the VM reports, with what the hub reads in R2 */
const save = (
  start: CloudVolumePushStart,
  reported: { generation?: number; snapshot?: string } | undefined,
  r2: HubHead | (() => Promise<HubHead>),
  bytes_added = 10,
  more: { unchanged?: boolean; home_bytes?: number } = {},
) =>
  confirmCloudVolumeSave(
    start,
    { reported, bytes_added, duration_ms: 1000.4, ...more },
    typeof r2 === "function" ? r2 : hubReads(r2),
  );
const SAVED = { kind: "saved" };
const notSaved = (reason: string) => ({ kind: "not-saved", reason });
/** the same, for a volume with one confirmed save (generation 5, A) */
async function saved() {
  const s = await restored();
  const start = await push(s.v.id, s.i1);
  expect(await save(start, at(5, A), r2At(5, A))).toEqual(SAVED);
  return { ...s, v: await now(s.vm) };
}
/** Until another connection waits for a lock that this one holds. (Asked on this
 * connection: the test pool has only two.) */
async function waitsFor(db: { query: (sql: string) => Promise<any> }) {
  for (let i = 0; i < 250; i++) {
    const { rows } = await db.query(
      `SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
    );
    if (rows.length) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("nothing waits");
}

/** every column, to see that nothing was written */
async function raw(id: string) {
  const { rows } = await getPool().query(
    "SELECT * FROM compute_cloud_volumes WHERE id=$1",
    [id],
  );
  return rows[0];
}

describe("creating a VM's volume", () => {
  test("only one, even when created by several at once", async () => {
    const { id: vm, owner } = await makeVm();
    const made = await Promise.all([1, 2, 3].map(() => ensure(vm)));
    expect(new Set(made.map((v) => v.id)).size).toBe(1);
    expect(made[0]).toMatchObject({
      vm_id: vm,
      owner_account_id: owner,
      owning_bay_id: "bay-0",
      role: "home",
      state: "new",
      bucket: "test-bucket",
      region: "enam",
      key_file: null,
      head_generation: null,
      restore_failures: 0,
    });
    expect(made[0]).not.toHaveProperty("password_encrypted");
    const { rows } = await getPool().query(
      "SELECT id FROM compute_cloud_volumes WHERE vm_id=$1",
      [vm],
    );
    expect(rows).toEqual([{ id: made[0].id }]);
    // it has a password of its own, which opens from its row
    const password = await getCloudVolumePassword(made[0]);
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const other = await ensure((await makeVm()).id);
    expect(await getCloudVolumePassword(other)).not.toBe(password);
  });

  test("a row that isn't of a whole /home is refused, not used", async () => {
    const { id: vm } = await makeVm();
    await ensure(vm);
    await getPool().query(
      "UPDATE compute_cloud_volumes SET role='ckpt' WHERE vm_id=$1",
      [vm],
    );
    await expect(getVmCloudVolume(vm)).rejects.toThrow("unsupported");
    await expect(ensure(vm)).rejects.toThrow("unsupported");
  });

  test("an existing one keeps its bucket, whatever is configured now", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    const placement = jest.fn(async () => ({
      bucket: "other",
      region: "weur",
    }));
    expect(await ensure(vm, { placement })).toMatchObject({
      id,
      bucket: "test-bucket",
      region: "enam",
    });
    expect(placement).not.toHaveBeenCalled();
  });

  test("refused for a VM that is gone, stopping, replaced, or of a deleted account", async () => {
    const cases: [string, RegExp][] = [
      ["deleted_at=NOW()", /VM is deleted/],
      ["desired_state='deleted'", /VM is deleted/],
      ["desired_state='stopped'", /no longer meant to run/],
      ["instance_generation=2", /no longer meant to run/],
    ];
    for (const [set, reason] of cases) {
      const { id: vm } = await makeVm();
      await setVm(vm, set);
      await expect(ensure(vm)).rejects.toThrow(reason);
      expect(await getVmCloudVolume(vm)).toBeUndefined();
    }
    const { id: vm, owner } = await makeVm();
    const db = getPool();
    await db.query("UPDATE accounts SET deleted=TRUE WHERE account_id=$1", [
      owner,
    ]);
    await expect(ensure(vm)).rejects.toThrow(/account is deleted/);
    // one that isn't known isn't taken for one that exists
    await db.query("DELETE FROM accounts WHERE account_id=$1", [owner]);
    await expect(ensure(vm)).rejects.toThrow(/account isn't known/);
    expect(await getVmCloudVolume(vm)).toBeUndefined();
    await expect(ensure(randomUUID())).rejects.toThrow(/VM is deleted/);
    // also while it asked where to put it
    const other = await makeVm();
    await expect(
      ensure(other.id, {
        placement: async () => {
          await setVm(other.id, "desired_state='deleted'");
          return { bucket: "b", region: "enam" };
        },
      }),
    ).rejects.toThrow(/VM is deleted/);
    expect(await getVmCloudVolume(other.id)).toBeUndefined();
  });

  test("refused if the account's home is on another bay: this one can't tell if it is deleted", async () => {
    const { id: vm, owner } = await makeVm();
    await getPool().query(
      "UPDATE accounts SET home_bay_id='bay-9' WHERE account_id=$1",
      [owner],
    );
    await expect(ensure(vm)).rejects.toThrow(/homed on bay-9/);
    expect(await getVmCloudVolume(vm)).toBeUndefined();
  });

  describe("how many an account may have", () => {
    const limits = (max_volumes: number) => ({
      limits: async () => ({ max_volumes, max_bytes: 1e9 }),
    });
    const vmOf = async (owner: string) => {
      const { id } = await makeVm();
      await setVm(id, `owner_account_id='${owner}'`);
      return id;
    };

    test("no more than its membership allows, those of stopped VMs too", async () => {
      const { id: first, owner } = await makeVm();
      await ensure(first, limits(2));
      await setVm(first, "desired_state='stopped'");
      await ensure(await vmOf(owner), limits(2));
      // (of another account)
      await ensure((await makeVm()).id, limits(1));
      const third = await vmOf(owner);
      await expect(ensure(third, limits(2))).rejects.toThrow(
        /allows 2 cloud drives, and they have 2/,
      );
      expect(await getVmCloudVolume(third)).toBeUndefined();
      // one that exists is used, whatever is allowed now
      await setVm(first, "desired_state='running'");
      expect((await ensure(first, limits(0))).vm_id).toBe(first);
      // one that is being deleted doesn't count
      await getPool().query(
        `UPDATE compute_cloud_volumes
            SET state='deleting', password_encrypted=NULL, delete_requested_at=NOW(),
                delete_reason='volume-delete', delete_requested_by=$2
          WHERE vm_id=$1`,
        [first, owner],
      );
      expect((await ensure(third, limits(2))).vm_id).toBe(third);
    });

    test("none is created if nobody can tell", async () => {
      const { id: vm } = await makeVm();
      await expect(
        ensure(vm, {
          limits: async () => {
            throw new Error("no answer");
          },
        }),
      ).rejects.toThrow("no answer");
      expect(await getVmCloudVolume(vm)).toBeUndefined();
    });

    (process.env.COCALC_TEST_USE_PGLITE ? test.skip : test)(
      "VMs that start at the same time are counted one after the other",
      async () => {
        const { id, owner } = await makeVm();
        const vms = [id, await vmOf(owner), await vmOf(owner)];
        const made = await Promise.allSettled(
          vms.map((vm) => ensure(vm, limits(1))),
        );
        expect(made.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      },
    );

    test("the limits are those of the membership, or the defaults", async () => {
      const { owner } = await makeVm();
      expect(await cloudHomeLimits(owner)).toEqual({
        max_volumes: 10,
        max_bytes: 200e9,
      });
      await getPool().query(
        `INSERT INTO account_entitlement_overrides (account_id, usage_limits, enabled, updated_by, updated_at)
         VALUES ($1, $2, TRUE, $1, NOW())`,
        [
          owner,
          {
            cloud_home_max_gb: { mode: "set", value: 900 },
            cloud_home_max_volumes: { mode: "set", value: 0 },
          },
        ],
      );
      expect(await cloudHomeLimits(owner)).toEqual({
        max_volumes: 0,
        max_bytes: 900e9,
      });
    });
  });

  // (PGlite has only one session)
  (process.env.COCALC_TEST_USE_PGLITE ? test.skip : test).each([
    [
      "is being deleted",
      "UPDATE accounts SET deleted=TRUE WHERE account_id=$1",
      /account is deleted/,
    ],
    [
      "loses the VM",
      "UPDATE compute_vms SET owner_account_id=gen_random_uuid() WHERE owner_account_id=$1",
      /another owner/,
    ],
  ])(
    "waits for a change of its account, and is refused if the account %s",
    async (_, change, reason) => {
      const { id: vm, owner } = await makeVm();
      const other = await getPool().connect();
      try {
        await other.query("BEGIN");
        // as every such change begins, an account's deletion too
        await lockAccountRehomeFence({ db: other, account_id: owner });
        const creating = ensure(vm).then(
          () => "created",
          (err) => `${err}`,
        );
        await waitsFor(other);
        // it holds no lock on the VM meanwhile: one order of locks everywhere
        await other.query(
          "SELECT id FROM compute_vms WHERE id=$1 FOR UPDATE NOWAIT",
          [vm],
        );
        await other.query(change, [owner]);
        await other.query("COMMIT");
        expect(await creating).toMatch(reason);
        expect(await getVmCloudVolume(vm)).toBeUndefined();
      } finally {
        await other.query("ROLLBACK");
        other.release();
      }
    },
  );

  (process.env.COCALC_TEST_USE_PGLITE ? test.skip : test)(
    "it doesn't wait for the account's own row",
    async () => {
      const { id: vm, owner } = await makeVm();
      const other = await getPool().connect();
      try {
        await other.query("BEGIN");
        await other.query(
          "SELECT 1 FROM accounts WHERE account_id=$1 FOR UPDATE",
          [owner],
        );
        expect((await ensure(vm)).state).toBe("new");
      } finally {
        await other.query("ROLLBACK");
        other.release();
      }
    },
  );

  test("one that is being deleted is neither used nor replaced", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    await getPool().query(
      `UPDATE compute_cloud_volumes
          SET state='deleting', password_encrypted=NULL,
              delete_requested_at=NOW(), delete_reason='account-delete'
        WHERE id=$1`,
      [id],
    );
    await expect(ensure(vm)).rejects.toThrow(/being deleted/);
    expect((await now(vm)).id).toBe(id);
  });

  test("without a place for it, none is created", async () => {
    const { id: vm } = await makeVm();
    const placement = async () => ({ bucket: "", region: "enam" });
    await expect(ensure(vm, { placement })).rejects.toThrow(/needs a bucket/);
    expect(await getVmCloudVolume(vm)).toBeUndefined();
  });
});

test("a server's name is parsed exactly", () => {
  const id = randomUUID();
  expect(parseCloudHomeInstance(instance(id, 12))).toEqual({
    vm_id: id,
    generation: 12,
  });
  for (const bad of ["", id, `${id}:g`, `${id}:g1x`, `x${id}:g1`, `${id}:1`]) {
    expect(() => parseCloudHomeInstance(bad)).toThrow("invalid");
  }
});

describe("creating the repository", () => {
  test("only if the hub reads no HEAD, and the row as it is now was never saved", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    const i1 = instance(vm);
    const start = (r2: HubHead, i = i1) =>
      startCloudVolumeInit(id, i, hubReads(r2));
    expect(await start(r2At(1, A))).toEqual(problem("unexpected-head"));
    // another VM's volume
    const other = instance((await makeVm()).id);
    expect(await startCloudVolumeInit(id, other, NOBODY_ASKS)).toEqual(
      SUPERSEDED,
    );
    const { id: vm2 } = await makeVm();
    await ensure(vm2);
    expect(await startCloudVolumeInit(id, instance(vm2), NOBODY_ASKS)).toEqual(
      SUPERSEDED,
    );
    // any trace of an earlier save, also one that comes while R2 is read
    const db = getPool();
    const noHead = problem("no-head");
    for (const [trace, none, result] of [
      [`key_file='${C}'`, "key_file=NULL", noHead],
      ["push_started_at=NOW()", "push_started_at=NULL", noHead],
      ["head_generation=0", "head_generation=NULL", noHead],
      ["state='ready'", "state='new'", AGAIN],
      // (what R2 had before the first save was no contradiction)
      [
        "state='ready', push_started_at=NOW()",
        "state='new', push_started_at=NULL",
        AGAIN,
      ],
    ] as [string, string, object][]) {
      const set = (what: string) =>
        db.query(`UPDATE compute_cloud_volumes SET ${what} WHERE id=$1`, [id]);
      expect(
        await startCloudVolumeInit(id, i1, async () => {
          await set(trace);
          return NONE;
        }),
      ).toEqual(result);
      expect(await start(NONE)).toEqual(result);
      await set(none);
    }
    expect(await now(vm)).toMatchObject({ state: "new", init_attempt: 0 });
    expect(await start(NONE)).toMatchObject({ kind: "permitted" });
    expect(await now(vm)).toMatchObject({ state: "new", init_attempt: 1 });
  });

  test("its command names the volume as it is in the database, whatever the caller has", async () => {
    const { id: vm } = await makeVm();
    const v = await ensure(vm);
    const start = await startCloudVolumeInit(
      v.id,
      instance(vm),
      async (row) => {
        // (nor what the reader of HEAD was given)
        row.bucket = "elsewhere";
        return NONE;
      },
    );
    if (start.kind !== "permitted") throw new Error(start.kind);
    const permit = start.init;
    v.bucket = "elsewhere";
    const command = sbCloudInitCommand(permit);
    expect(command).toContain("SBCLOUD_BUCKET='test-bucket'");
    expect(command).toContain(`SBCLOUD_NAME='${v.id}'`);
  });

  test("is recorded only for a command that was built, and as the volume is then", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    const i1 = instance(vm);
    const permit = await permittedInit(id, i1);
    for (const other of [
      permit,
      { ...permit },
      { id, vm_id: vm, instance: i1 },
      undefined,
    ] as any[]) {
      await expect(
        recordCloudVolumeInitialized(other, NOBODY_ASKS),
      ).rejects.toThrow("no command was built");
    }
    sbCloudInitCommand(permit);
    const set = (what: string) =>
      getPool().query(`UPDATE compute_cloud_volumes SET ${what} WHERE id=$1`, [
        id,
      ]);
    await set("push_started_at=NOW()");
    expect(await initialized(permit)).toEqual(problem("no-head"));
    await set("push_started_at=NULL");
    // the hub looks in R2 itself, now
    expect(await initialized(permit, r2At(1, A))).toEqual(
      problem("unexpected-head"),
    );
    expect(await initialized(permit, OPENING)).toEqual(OPENING);
    expect((await now(vm)).state).toBe("new");
    // (it can be repeated until R2 answers)
    expect(await initialized(permit)).toEqual(RECORDED);
    expect((await now(vm)).state).toBe("ready");
    expect(await recordCloudVolumeInitialized(permit, NOBODY_ASKS)).toEqual(
      AGAIN,
    );
  });

  test("may be repeated after a crash before it was recorded, not after", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    // the hub that ran it is gone, with its permit
    await init(id, instance(vm));
    // on this server, or on the next one
    const again = await init(id, instance(vm));
    await setVm(vm, "instance_generation=2");
    const next = await init(id, instance(vm, 2));
    expect(await recordCloudVolumeInitialized(again, NOBODY_ASKS)).toEqual(
      SUPERSEDED,
    );
    expect(await initialized(next)).toEqual(RECORDED);
    // the volume isn't new any more: R2 isn't even asked
    expect(
      await startCloudVolumeInit(id, instance(vm, 2), NOBODY_ASKS),
    ).toEqual(AGAIN);
  });

  test("a permit is of one init: a later one replaces it, also on the same server and while R2 is read", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    const i1 = instance(vm);
    const first = await init(id, i1);
    const second = await init(id, i1);
    expect(await now(vm)).toMatchObject({ state: "new", init_attempt: 2 });
    expect(await recordCloudVolumeInitialized(first, NOBODY_ASKS)).toEqual(
      AGAIN,
    );
    let third: CloudVolumeInit;
    for (const r2 of [NONE, OPENING]) {
      const latest = r2 === NONE ? second : third!;
      expect(
        await recordCloudVolumeInitialized(latest, async () => {
          third = await init(id, i1);
          return r2;
        }),
      ).toEqual(AGAIN);
    }
    expect((await now(vm)).state).toBe("new");
    expect(await initialized(third!)).toEqual(RECORDED);
    expect(await now(vm)).toMatchObject({ state: "ready", init_attempt: 4 });
  });

  /** changes after which the server is not to get a repository any more */
  const superseding: [string, (vm: string) => Promise<unknown>][] = [
    ["was replaced", (vm) => setVm(vm, "instance_generation=2")],
    ["is to be deleted", (vm) => setVm(vm, "desired_state='deleted'")],
    ["is deleted", (vm) => setVm(vm, "deleted_at=NOW()")],
    [
      "has no such volume",
      (vm) =>
        getPool().query("DELETE FROM compute_cloud_volumes WHERE vm_id=$1", [
          vm,
        ]),
    ],
  ];

  test.each(superseding)(
    "isn't permitted or recorded for a server that %s, whatever R2 has",
    async (_name, change) => {
      const answers = [NONE, OPENING, r2At(1, A)];
      // before R2 is read: it isn't asked
      const { id: vm } = await makeVm();
      const { id } = await ensure(vm);
      const permit = await init(id, instance(vm));
      await change(vm);
      expect(await startCloudVolumeInit(id, instance(vm), NOBODY_ASKS)).toEqual(
        SUPERSEDED,
      );
      expect(await recordCloudVolumeInitialized(permit, NOBODY_ASKS)).toEqual(
        SUPERSEDED,
      );
      // or meanwhile
      for (const r2 of answers) {
        const { id: vm } = await makeVm();
        const { id } = await ensure(vm);
        const start = await startCloudVolumeInit(id, instance(vm), async () => {
          await change(vm);
          return r2;
        });
        expect(start).toEqual(SUPERSEDED);
        const { id: vm2 } = await makeVm();
        const permit = await init((await ensure(vm2)).id, instance(vm2));
        const done = await recordCloudVolumeInitialized(permit, async () => {
          await change(vm2);
          return r2;
        });
        expect(done).toEqual(SUPERSEDED);
        for (const v of [await now(vm), await now(vm2)]) {
          expect(v?.state ?? "new").toBe("new");
        }
      }
    },
  );

  /** A caller that decides again whenever it is told to. `r2` answers its reads of
   * HEAD, one after the other, the last one for good. */
  async function callerOf(
    vm: string,
    r2: (HubHead | (() => Promise<unknown>))[],
  ) {
    const v = await now(vm);
    const i = instance(vm);
    let reads = 0;
    const readHead = async (): Promise<HubHead> => {
      let next = r2[Math.min(reads, r2.length - 1)];
      reads += 1;
      if (typeof next !== "function") return next;
      await next();
      return NONE;
    };
    for (let round = 1; round <= 5; round++) {
      // (it may have the row from before)
      const record = (await now(vm)) ?? v;
      const start = decideCloudVolumeStart(record, await readHead());
      if (start.kind !== "init") return { round, reads, end: start };
      const init = await startCloudVolumeInit(v.id, i, readHead);
      if (init.kind === "decide-again") continue;
      if (init.kind !== "permitted") return { round, reads, end: init };
      sbCloudInitCommand(init.init);
      const done = await recordCloudVolumeInitialized(init.init, readHead);
      if (done.kind === "decide-again" || done.kind === "recorded") continue;
      return { round, reads, end: done };
    }
    throw new Error("the caller never stops");
  }

  test("a caller that decides again when told to always comes to an end", async () => {
    const make = async () => {
      const { id: vm } = await makeVm();
      await ensure(vm);
      return vm;
    };
    // (control) it creates the repository, then the server starts empty
    expect(await callerOf(await make(), [NONE])).toEqual({
      round: 2,
      reads: 4,
      end: { kind: "empty" },
    });
    for (const [, change] of superseding) {
      const vm = await make();
      await change(vm);
      if (await now(vm)) {
        // the decision alone doesn't know the server
        expect(await callerOf(vm, [NONE])).toEqual({
          round: 1,
          reads: 1,
          end: SUPERSEDED,
        });
      }
      // while HEAD is read the 1st, 2nd or 3rd time
      for (const before of [[], [NONE], [NONE, NONE]]) {
        const vm = await make();
        const r2 = [...before, () => change(vm), NONE];
        expect(await callerOf(vm, r2)).toEqual({
          round: 1,
          reads: Math.max(1, r2.length - 1),
          end: SUPERSEDED,
        });
      }
    }
    // a HEAD that nobody may have made, also if it is there only once
    for (const before of [[], [NONE], [NONE, NONE]]) {
      const r2 = [...before, r2At(1, A), NONE];
      expect(await callerOf(await make(), r2)).toEqual({
        round: 1,
        reads: before.length + 1,
        end: problem("unexpected-head"),
      });
    }
    // a real change: another hub created it meanwhile, for the same server
    const vm = await make();
    const other = async () =>
      expect(
        await initialized(await init((await now(vm)).id, instance(vm))),
      ).toEqual(RECORDED);
    expect(await callerOf(vm, [NONE, NONE, other, NONE])).toEqual({
      round: 2,
      reads: 4,
      end: { kind: "empty" },
    });
  });
});

describe("the first save, when the hub dies on the way", () => {
  const decide = async (vm: string, r2: HubHead) => {
    const start = decideCloudVolumeStart(await now(vm), r2);
    return start.kind === "problem" ? start.problem : start.kind;
  };

  test("before init is recorded: init again. After it: an empty folder", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    // (R2 looks the same whether init ran or not)
    const permit = await init(id, instance(vm));
    expect(await decide(vm, NONE)).toBe("init");
    expect(await initialized(permit)).toEqual(RECORDED);
    expect(await decide(vm, NONE)).toBe("empty");
    // no push without the server's start having been recorded
    expect(await startCloudVolumeSave(id, instance(vm))).toBeUndefined();
    expect((await now(vm)).push_started_at).toBeNull();
    expect(await emptyStart(id, instance(vm))).toEqual(RECORDED);
    // the server is lost before any push: the next one also starts empty
    await setVm(vm, "instance_generation=2");
    expect(await decide(vm, NONE)).toBe("empty");
  });

  test("no push command exists before 'push started' is committed, for the first save too", async () => {
    const { v, vm, i1 } = await restored();
    expect(v.push_started_at).toBeNull();
    // nor from a server that may not save: nothing written, no command
    expect(await startCloudVolumeSave(v.id, instance(vm, 2))).toBeUndefined();
    expect((await now(vm)).push_started_at).toBeNull();
    // another connection, open since before: it sees only what is committed
    const other = await getPool().connect();
    try {
      const start = (await startCloudVolumeSave(v.id, i1))!;
      const { rows } = await other.query(
        `SELECT push_started_at, push_attempt, push_instance, last_push_at,
                head_generation
           FROM compute_cloud_volumes WHERE id=$1`,
        [v.id],
      );
      expect(rows).toEqual([
        {
          push_started_at: expect.any(Date),
          push_attempt: "1",
          push_instance: i1,
          last_push_at: null,
          head_generation: null,
        },
      ]);
      expect(sbCloudPushCommand(start)).toContain(" push --json ");
    } finally {
      other.release();
    }
  });

  test("a server that was replaced, or whose VM is gone, can't start a push", async () => {
    const { v, vm, i1 } = await restored();
    // (it still holds the volume: only the VM's row says otherwise)
    for (const [change, back] of [
      ["instance_generation=2", "instance_generation=1"],
      ["deleted_at=NOW()", "deleted_at=NULL"],
    ]) {
      await setVm(vm, change);
      expect(await startCloudVolumeSave(v.id, i1)).toBeUndefined();
      expect(await now(vm)).toMatchObject({
        restored_instance: i1,
        push_started_at: null,
      });
      await setVm(vm, back);
    }
    expect(await startCloudVolumeSave(v.id, i1)).toBeDefined();
  });

  // (PGlite has only one session)
  (process.env.COCALC_TEST_USE_PGLITE ? test.skip : test)(
    "nor one that is being replaced at that moment",
    async () => {
      const { v, vm, i1 } = await restored();
      const other = await getPool().connect();
      try {
        await other.query("BEGIN");
        await other.query(
          "UPDATE compute_vms SET instance_generation=2 WHERE id=$1",
          [vm],
        );
        const starting = startCloudVolumeSave(v.id, i1);
        // it waits for the replacement, instead of deciding on the old row
        await waitsFor(other);
        await other.query("COMMIT");
        expect(await starting).toBeUndefined();
        expect((await now(vm)).push_started_at).toBeNull();
      } finally {
        await other.query("ROLLBACK");
        other.release();
      }
    },
  );

  test("after the push started: whatever R2 has decides, but never an empty folder", async () => {
    const { v, vm, i1 } = await restored();
    await push(v.id, i1);
    expect(await now(vm)).toMatchObject({
      id: v.id,
      push_started_at: expect.any(Date),
      head_generation: null,
      last_push_at: null,
    });
    await setVm(vm, "instance_generation=2");
    const i2 = instance(vm, 2);
    // R2 has none: it may have been there, so a person must look
    expect(await decide(vm, NONE)).toBe("no-head");
    const empty = await granted(v.id, i2, null);
    const record = (r2: HubHead) =>
      recordCloudVolumeStart(v.id, empty, hubReads(r2));
    expect(await record(NONE)).toEqual(notRecorded("no-head"));
    expect(await startCloudVolumeInit(v.id, i2, NOBODY_ASKS)).toEqual(AGAIN);
    expect(await record(OPENING)).toEqual(OPENING);
    // R2 has it: restored like any save, and only then may it be pushed
    expect(await decide(vm, r2At(1, A))).toBe("restore");
    expect(await record(r2At(1, A))).toEqual(notRecorded("head-mismatch"));
    expect(await startCloudVolumeSave(v.id, i2)).toBeUndefined();
    await setVm(vm, "instance_generation=3");
    expect(await starts(v.id, instance(vm, 3), A, r2At(1, A))).toEqual(
      RECORDED,
    );
    expect(await now(vm)).toMatchObject({
      head_generation: 1,
      head_snapshot: A,
      restored_instance: instance(vm, 3),
      restore_grant: null,
    });
    // from now on that HEAD is required
    expect(await decide(vm, NONE)).toBe("no-head");
  });

  test("on the same server the next push goes on, and is confirmed", async () => {
    const { v, vm, i1 } = await restored();
    // the hub is restarted while the first one runs: it made generation 1
    await push(v.id, i1);
    // the next one saves what changed since
    const next = await push(v.id, i1);
    expect(await save(next, at(2, B), r2At(2, B))).toEqual(SAVED);
    expect(await now(vm)).toMatchObject({
      head_generation: 2,
      head_snapshot: B,
      push_attempt: 2,
    });
  });
});

describe("beginning a restore", () => {
  test("a server starts from one save only, whatever comes after", async () => {
    const { v, vm } = await saved();
    await setVm(vm, "instance_generation=2");
    const i2 = instance(vm, 2);
    const begin = async (snapshot: string | null, i = i2) => {
      const grant = await beginRestore(v.id, i, snapshot);
      return typeof grant === "string" ? grant : "started";
    };
    expect(await begin(A)).toBe("started");
    expect(await begin(A)).toBe("started");
    expect(await begin(B)).toBe("other-version");
    expect(await begin(null)).toBe("other-version");
    expect(await now(vm)).toMatchObject({
      restore_started_instance: i2,
      restore_started_snapshot: A,
    });
    // a new server has nothing yet
    await setVm(vm, "instance_generation=3");
    const i3 = instance(vm, 3);
    expect(await begin(A)).toBe("superseded");
    expect(await begin(null, i3)).toBe("started");
    expect(await begin(null, i3)).toBe("started");
    expect(await begin(B, i3)).toBe("other-version");
    await setVm(vm, "desired_state='deleted'");
    expect(await begin(null, i3)).toBe("superseded");
    expect(await now(vm)).toMatchObject({
      restore_started_instance: i3,
      restore_started_snapshot: null,
    });
  });
});

describe("recording a restore", () => {
  /** the VM's server of this generation starts from what `restored` says */
  const restore = (
    vm: string,
    id: string,
    r2: HubHead,
    restored: { snapshot: string } | null,
    generation = 1,
  ) => starts(id, instance(vm, generation), restored?.snapshot ?? null, r2);

  test("needs a repository, and of a VM's own volume", async () => {
    const { id: vm } = await makeVm();
    const { id } = await ensure(vm);
    expect(await restore(vm, id, NONE, null)).toEqual(notRecorded("not-ready"));
    const other = await restored();
    const mine = await granted(id, instance(vm, 1), null).catch((err) => err);
    expect(`${mine}`).toContain("open");
    expect(
      await recordCloudVolumeStart(
        other.v.id,
        (await now(vm)).restore_grant!,
        NOBODY_ASKS,
      ),
    ).toEqual(notRecorded("not-ready"));
    // a server that says it restored something, though nothing was ever saved
    await setVm(other.vm, "instance_generation=2");
    expect(await restore(other.vm, other.v.id, NONE, at(1, A), 2)).toEqual(
      notRecorded("head-mismatch"),
    );
  });

  test("needs the grant that is in the row, once", async () => {
    const { v, vm } = await saved();
    await setVm(vm, "instance_generation=2");
    const i2 = instance(vm, 2);
    const record = (grant: RestoreGrant) =>
      recordCloudVolumeStart(v.id, grant, hubReads(r2At(5, A)));
    const superseded = notRecorded("superseded");
    const begun = (await beginRestore(v.id, i2, A)) as RestoreGrant;
    const before = await raw(v.id);
    // begun, but nobody has permitted its last step
    expect(await record(begun)).toEqual(superseded);
    expect(await raw(v.id)).toEqual(before);
    expect(await grantRestore(v.id, begun)).toBe(true);
    const open = await raw(v.id);
    expect(await record({ ...begun, number: begun.number - 1 })).toEqual(
      superseded,
    );
    expect(await record({ ...begun, snapshot: B })).toEqual(
      notRecorded("head-mismatch"),
    );
    // the VM was stopped since
    await setVm(vm, "stop_generation=COALESCE(stop_generation, 0) + 1");
    expect(await record(begun)).toEqual(superseded);
    await setVm(vm, "stop_generation=stop_generation - 1");
    expect(await raw(v.id)).toEqual(open);
    expect(await record(begun)).toEqual(RECORDED);
    expect((await now(vm)).restore_grant).toBeNull();
    expect(await record(begun)).toEqual(superseded);
  });

  test("the next server may save only after restoring what R2 has", async () => {
    const { v, vm, i1 } = await saved();
    let generation = 1;
    const wrong: [HubHead, any, string][] = [
      // R2 lost the save, or has less than it
      [NONE, null, "no-head"],
      [r2At(4, B), at(4, B), "head-behind"],
      [r2At(5, B), at(5, B), "head-behind"],
      // the VM restored something else than R2 has, or nothing
      [r2At(5, A), at(4, B), "head-mismatch"],
      [r2At(5, A), at(5, B), "head-mismatch"],
      [r2At(5, A), null, "head-mismatch"],
      // nothing known yet
      [OPENING, at(5, A), "opening"],
      [OPENING, null, "opening"],
    ];
    for (const [r2, restored, reason] of wrong) {
      // (each server starts from one save only)
      generation += 1;
      await setVm(vm, `instance_generation=${generation}`);
      const grant = await granted(
        v.id,
        instance(vm, generation),
        restored?.snapshot ?? null,
      );
      const before = await raw(v.id);
      expect(await recordCloudVolumeStart(v.id, grant, hubReads(r2))).toEqual(
        reason === "opening" ? OPENING : notRecorded(reason),
      );
      expect(await raw(v.id)).toEqual(before);
    }
    // the server it had before
    const old = await granted(v.id, instance(vm, generation), null).catch(
      () => undefined,
    );
    expect(old).toBeUndefined();
    const grant = (await now(vm)).restore_grant!;
    const last = generation + 1;
    await setVm(vm, `instance_generation=${last}`);
    // (also when what it read is old by now: no reason for an alert)
    for (const r2 of [r2At(5, A), r2At(4, B), OPENING]) {
      expect(await recordCloudVolumeStart(v.id, grant, hubReads(r2))).toEqual(
        notRecorded("superseded"),
      );
    }
    expect(serverMaySaveCloudVolume(v, i1)).toBe(true);

    expect(await restore(vm, v.id, r2At(5, A), at(5, A), last)).toEqual(
      RECORDED,
    );
    const i2 = instance(vm, last);
    const after = await now(vm);
    expect(after).toMatchObject({
      restored_instance: i2,
      last_restored_instance: i2,
      head_generation: 5,
      head_snapshot: A,
    });
    expect(serverMaySaveCloudVolume(after, i2)).toBe(true);
    expect(serverMaySaveCloudVolume(after, i1)).toBe(false);
  });

  test("a save that was pushed but never confirmed is restored, and counts then", async () => {
    const { v, vm } = await saved();
    await setVm(vm, "instance_generation=2");
    expect(await restore(vm, v.id, r2At(6, B), at(6, B), 2)).toEqual(RECORDED);
    expect(await now(vm)).toMatchObject({
      head_generation: 6,
      head_snapshot: B,
    });
  });

  test("the time of the first save: from its confirmation, or the restore of one that wasn't confirmed; it stays", async () => {
    // an empty start isn't a save
    const { v, vm, i1 } = await restored();
    expect(v.first_saved_at).toBeNull();
    await push(v.id, i1);
    await setVm(vm, "instance_generation=2");
    expect(await restore(vm, v.id, r2At(1, A), at(1, A), 2)).toEqual(RECORDED);
    expect((await now(vm)).first_saved_at).toEqual(expect.any(Date));

    const other = await saved();
    expect(other.v.first_saved_at).toEqual(expect.any(Date));
    await getPool().query(
      "UPDATE compute_cloud_volumes SET first_saved_at='2026-01-01' WHERE id=$1",
      [other.v.id],
    );
    const { first_saved_at } = await now(other.vm);
    const start = await push(other.v.id, other.i1);
    expect(await save(start, at(6, B), r2At(6, B))).toEqual(SAVED);
    await setVm(other.vm, "instance_generation=2");
    expect(
      await restore(other.vm, other.v.id, r2At(6, B), at(6, B), 2),
    ).toEqual(RECORDED);
    expect((await now(other.vm)).first_saved_at).toEqual(first_saved_at);
  });

  test("an empty folder pushed over the last save is not restored as if it were the newer one", async () => {
    const { v, vm, i1 } = await saved();
    expect(await recordCloudVolumeEmptied(v.id, i1)).toBe(true);
    expect(await now(vm)).toMatchObject({
      head_generation: 5,
      head_snapshot: A,
      emptied_at: expect.any(Date),
      error: expect.stringContaining("empty"),
    });
    await setVm(vm, "instance_generation=2");
    expect(await restore(vm, v.id, r2At(6, B), at(6, B), 2)).toEqual(
      notRecorded("emptied"),
    );
    expect((await now(vm)).restored_instance).toBe(i1);
    // R2 put back to the last good save
    await setVm(vm, "instance_generation=3");
    expect(await restore(vm, v.id, r2At(5, A), at(5, A), 3)).toEqual(RECORDED);
  });

  test("failures are counted until a restore works, and their text has no secrets", async () => {
    const { v, vm } = await saved();
    await setVm(vm, "instance_generation=2");
    const i2 = instance(vm, 2);
    const fail = (i: string, text: string) =>
      recordCloudVolumeRestoreFailure(v.id, i, text);
    expect(await fail(i2, "session_token=abcd1234 refused")).toBe(1);
    expect(await fail(i2, "")).toBe(2);
    expect(await fail(instance(vm, 1), "old server")).toBeUndefined();
    expect(await now(vm)).toMatchObject({
      restore_failures: 2,
      restore_failed_instance: i2,
      error: "restoring /home failed",
    });
    await fail(i2, "session_token=abcd1234 refused");
    expect((await now(vm)).error).toBe("session_token=[redacted] refused");
    await restore(vm, v.id, r2At(5, A), at(5, A), 2);
    expect(await now(vm)).toMatchObject({
      restore_failures: 0,
      restore_failed_instance: null,
      restore_failed_at: null,
      error: null,
    });
  });
});

describe("confirming a save", () => {
  test("only what the hub itself reads in R2 counts", async () => {
    const { v, vm, i1 } = await saved();
    const start = await push(v.id, i1);
    const before = await raw(v.id);
    for (const [reported, r2, reason] of [
      [at(6, B), NONE, "head-mismatch"],
      [at(6, B), r2At(5, A), "head-mismatch"],
      [at(6, B), r2At(6, C), "head-mismatch"],
      [at(6, B), r2At(7, B), "head-mismatch"],
      [undefined, r2At(6, B), "no-head"],
      [{ generation: 6 }, r2At(6, B), "no-head"],
    ] as const) {
      expect(await save(start, reported, r2)).toEqual(notSaved(reason));
    }
    expect(await raw(v.id)).toEqual(before);
    expect(await save(start, at(6, B), r2At(6, B))).toEqual(SAVED);
    const after = await now(vm);
    expect(after).toMatchObject({
      head_generation: 6,
      head_snapshot: B,
      last_push_at: expect.any(Date),
      last_push_bytes: 10,
      last_push_ms: 1000,
      pushed_bytes_since_measured: 20,
    });
    // confirmed again (the caller didn't get the answer): recorded once
    const recorded = await raw(v.id);
    expect(await save(start, at(6, B), r2At(6, B))).toEqual(SAVED);
    expect(await raw(v.id)).toEqual(recorded);
  });

  test("only of a push that was recorded and built, never from a row or a copy", async () => {
    const { v, vm, i1 } = await restored();
    const issued = (await startCloudVolumeSave(v.id, i1))!;
    const row = await now(vm);
    for (const other of [
      undefined,
      row,
      { ...row, volume_id: v.id, instance: i1, attempt: row.push_attempt },
      { ...issued },
      // no command was built from it, so nothing can have been pushed
      issued,
    ] as any[]) {
      expect(await save(other, at(1, A), NOBODY_ASKS)).toEqual(
        notSaved("not-started"),
      );
    }
    sbCloudPushCommand(issued);
    expect(await save(issued, at(1, A), r2At(1, A))).toEqual(SAVED);
  });

  test("a new server that reads the row finds the old push there, and can't use it", async () => {
    const { v, vm, i1 } = await saved();
    const old = await push(v.id, i1);
    await setVm(vm, "instance_generation=2");
    const i2 = instance(vm, 2);
    expect(await starts(v.id, i2, A, r2At(5, A))).toEqual(RECORDED);
    // all that the row says: g2 may save, and a push was started
    const row = await now(vm);
    expect(row).toMatchObject({
      restored_instance: i2,
      push_started_at: expect.any(Date),
      push_attempt: 2,
      push_instance: i1,
    });
    // that is no push of g2, in no form
    for (const made of [
      row,
      { id: v.id, instance: i2, attempt: 2, push_started_at: new Date() },
      Object.assign(Object.create(old), { instance: i2 }),
    ] as any[]) {
      expect(() => sbCloudPushCommand(made)).toThrow("no push was recorded");
      expect(await save(made, at(6, B), NOBODY_ASKS)).toEqual(
        notSaved("not-started"),
      );
    }
    // nor can g1's be turned into one, or be confirmed any more
    expect(() => Object.assign(old, { instance: i2 })).toThrow(TypeError);
    expect(await save(old, at(6, B), NOBODY_ASKS)).toEqual(
      notSaved("not-restored"),
    );
    expect((await now(vm)).head_generation).toBe(5);
    // its own
    const start = await push(v.id, i2);
    expect(await save(start, at(6, B), r2At(6, B))).toEqual(SAVED);
    expect(await now(vm)).toMatchObject({
      head_generation: 6,
      push_attempt: 3,
      push_instance: i2,
    });
  });

  test("a start is of one push: another one replaces it, also while R2 is read", async () => {
    const { v, vm, i1 } = await saved();
    const first = await push(v.id, i1);
    expect(() => sbCloudPushCommand(first)).toThrow("used already");
    const second = await push(v.id, i1);
    expect(await save(first, at(6, B), NOBODY_ASKS)).toEqual(
      notSaved("not-started"),
    );
    let third: CloudVolumePushStart;
    expect(
      await save(second, at(6, B), async () => {
        third = await push(v.id, i1);
        return r2At(6, B);
      }),
    ).toEqual(notSaved("not-started"));
    expect((await now(vm)).head_generation).toBe(5);
    expect(await save(third!, at(7, C), r2At(7, C))).toEqual(SAVED);
  });

  test("the row must still name this push and this server", async () => {
    const { v, i1 } = await saved();
    const start = await push(v.id, i1);
    const set = (what: string) =>
      getPool().query(`UPDATE compute_cloud_volumes SET ${what} WHERE id=$1`, [
        v.id,
      ]);
    for (const [change, back] of [
      ["push_attempt=3", "push_attempt=2"],
      ["push_instance='x'", `push_instance='${i1}'`],
    ]) {
      const change_later = async () => {
        await set(change);
        return r2At(6, B);
      };
      expect(await save(start, at(6, B), change_later)).toEqual(
        notSaved("not-started"),
      );
      expect(await save(start, at(6, B), NOBODY_ASKS)).toEqual(
        notSaved("not-started"),
      );
      await set(back);
    }
    expect(await save(start, at(6, B), r2At(6, B))).toEqual(SAVED);
  });

  test("a HEAD that can't be read yet is neither a save nor a failed one", async () => {
    const { v, vm, i1 } = await saved();
    const start = await push(v.id, i1);
    const before = await raw(v.id);
    for (const reason of [
      "opening",
      "paused",
      "busy",
      "key-problem",
      "head-problem",
      "no-result",
      "failed",
    ] as const) {
      const unknown = { kind: "unknown", reason } as const;
      expect(await save(start, at(6, B), unknown)).toEqual(unknown);
    }
    // no error, no failure time, no new save time: nothing at all
    expect(await raw(v.id)).toEqual(before);
    // confirmed later, with the same start
    expect(await save(start, at(6, B), r2At(6, B))).toEqual(SAVED);
    expect((await now(vm)).head_generation).toBe(6);
  });

  test("a push must be newer than the save the hub had confirmed, and on top of it", async () => {
    const { v, vm, i1 } = await saved();
    const start = await push(v.id, i1);
    const moved = notSaved("head-moved");
    // backwards, or another one in its place
    expect(await save(start, at(4, C), r2At(4, C))).toEqual(moved);
    expect(await save(start, at(5, C), r2At(5, C))).toEqual(moved);
    // a "success" that names the last save, without saying that nothing changed
    const before = await raw(v.id);
    expect(await save(start, at(5, A), r2At(5, A))).toEqual(moved);
    expect(await raw(v.id)).toEqual(before);
    // the hub's last save is another one by now
    for (const change of ["head_generation=7", `head_snapshot='${C}'`]) {
      const next = await push(v.id, i1);
      expect(
        await save(next, at(8, B), async () => {
          await getPool().query(
            `UPDATE compute_cloud_volumes SET ${change} WHERE id=$1`,
            [v.id],
          );
          return r2At(8, B);
        }),
      ).toEqual(moved);
    }
    expect(await now(vm)).toMatchObject({
      head_generation: 7,
      head_snapshot: C,
    });
  });

  test("a push that found nothing new to save confirms the last save", async () => {
    const { v, vm, i1 } = await saved();
    await getPool().query(
      `UPDATE compute_cloud_volumes
          SET last_push_at=NOW() - interval '1 hour', home_bytes=300 WHERE id=$1`,
      [v.id],
    );
    const before = await now(vm);
    expect(await recordCloudVolumeSaveFailure(v.id, i1, "no network")).toBe(
      true,
    );
    const unchanged = (start, head, r2) =>
      save(start, head, r2, 10, { unchanged: true, home_bytes: 0 });
    // only of exactly that one, in the hub's own reading too
    const moved = notSaved("head-moved");
    for (const other of [at(4, A), at(5, B), at(4, B)]) {
      const start = await push(v.id, i1);
      expect(
        await unchanged(start, other, r2At(other.generation, other.snapshot)),
      ).toEqual(moved);
    }
    for (const r2 of [r2At(5, B), r2At(6, A), NONE]) {
      expect(await unchanged(await push(v.id, i1), at(5, A), r2)).toEqual(
        notSaved("head-mismatch"),
      );
    }
    expect((await now(vm)).error).toBe("no network");
    // only the latest push says so
    const old = await push(v.id, i1);
    const start = await push(v.id, i1);
    expect(await unchanged(old, at(5, A), NOBODY_ASKS)).toEqual(
      notSaved("not-started"),
    );
    expect(await unchanged(start, at(5, A), r2At(5, A))).toEqual(SAVED);
    const after = await now(vm);
    expect(after).toMatchObject({
      head_generation: 5,
      head_snapshot: A,
      first_saved_at: before.first_saved_at,
      last_push_bytes: 0,
      pushed_bytes_since_measured: before.pushed_bytes_since_measured,
      home_bytes: 300,
      attempts: 0,
      save_failing_since: null,
      error: null,
    });
    expect(after.last_push_at!.valueOf()).toBeGreaterThan(
      before.last_push_at!.valueOf(),
    );
    // and the next change is saved on top of it
    expect(await save(await push(v.id, i1), at(6, B), r2At(6, B))).toEqual(
      SAVED,
    );
  });

  test("one push is recorded once, however often it is confirmed", async () => {
    const { v, vm, i1 } = await saved();
    const nothing = async (start: CloudVolumePushStart) =>
      await save(start, at(5, A), r2At(5, A), 0, { unchanged: true });
    const start = await push(v.id, i1);
    expect(await nothing(start)).toEqual(SAVED);
    // (a failure since then isn't cleared by it, and the time stays)
    expect(await recordCloudVolumeSaveFailure(v.id, i1, "no network")).toBe(
      true,
    );
    const before = await now(vm);
    expect(await nothing(start)).toEqual(SAVED);
    expect(await now(vm)).toEqual(before);
    // the next one counts
    expect(await nothing(await push(v.id, i1))).toEqual(SAVED);
    expect(await now(vm)).toMatchObject({ error: null, attempts: 0 });
  });

  test("it also confirms a newer save whose push the hub couldn't confirm", async () => {
    const { v, vm, i1 } = await saved();
    // (generation 6 was made, and the hub couldn't look)
    await push(v.id, i1);
    expect(
      await save(await push(v.id, i1), at(6, B), r2At(6, B), 10, {
        unchanged: true,
        home_bytes: 700,
      }),
    ).toEqual(SAVED);
    expect(await now(vm)).toMatchObject({
      head_generation: 6,
      head_snapshot: B,
      home_bytes: 700,
      last_push_bytes: 0,
    });
  });

  test("the same for the very first save", async () => {
    const { v, vm, i1 } = await restored();
    await push(v.id, i1);
    expect(
      await save(await push(v.id, i1), at(1, A), r2At(1, A), 0, {
        unchanged: true,
      }),
    ).toEqual(SAVED);
    expect(await now(vm)).toMatchObject({
      head_generation: 1,
      first_saved_at: expect.any(Date),
    });
  });

  test("after an empty folder was saved, 'nothing changed' is no good save", async () => {
    const { v, vm, i1 } = await saved();
    expect(await recordCloudVolumeEmptied(v.id, i1)).toBe(true);
    for (const head of [at(5, A), at(6, B)]) {
      expect(
        await save(
          await push(v.id, i1),
          head,
          r2At(head.generation, head.snapshot),
          0,
          { unchanged: true },
        ),
      ).toEqual(notSaved("head-moved"));
    }
    expect(await now(vm)).toMatchObject({
      head_generation: 5,
      emptied_at: expect.any(Date),
    });
  });

  test("a save clears the last error, and ends 'emptied'", async () => {
    const { v, vm, i1 } = await saved();
    expect(await recordCloudVolumeSaveFailure(v.id, i1, "no space")).toBe(true);
    expect(await now(vm)).toMatchObject({
      error: "no space",
      last_push_error_at: expect.any(Date),
      head_generation: 5,
    });
    await recordCloudVolumeEmptied(v.id, i1);
    const start = await push(v.id, i1);
    expect(await save(start, at(7, B), r2At(7, B), 0)).toEqual(SAVED);
    expect(await now(vm)).toMatchObject({
      error: null,
      emptied_at: null,
      last_push_bytes: 0,
      pushed_bytes_since_measured: 10,
    });
  });

  test("only for the server that restored it, still at the moment of the write", async () => {
    const { v, vm, i1 } = await saved();
    // while the hub reads HEAD, the server is replaced, or lets go
    for (const change of [
      () => setVm(vm, "instance_generation=2"),
      () => releaseCloudVolumeInstance(i1),
    ]) {
      const start = await push(v.id, i1);
      const before = await now(vm);
      expect(
        await save(start, at(6, B), async () => {
          await change();
          return r2At(6, B);
        }),
      ).toEqual(notSaved("not-restored"));
      expect(await now(vm)).toMatchObject({
        head_generation: 5,
        last_push_at: before.last_push_at,
      });
      expect(await recordCloudVolumeSaveFailure(v.id, i1, "x")).toBe(false);
      expect(await recordCloudVolumeEmptied(v.id, i1)).toBe(false);
      await setVm(vm, "instance_generation=1");
    }
    expect((await now(vm)).error).toBeNull();
  });
});

describe("a HEAD that the hub itself can't read", () => {
  /** the real reading, with a double only for the sb-cloud process */
  const hubRuns = (result: HubSbCloudResult) => (volume: HubHeadVolume) =>
    readCloudVolumeHeadOnHub(volume, {
      config: async () =>
        cloudHomeConfigFromSettings({
          r2_account_id: "acct",
          r2_api_token: "t",
          r2_bucket_prefix: "x",
          managed_vm_home_r2_access_key_id: "parent",
        }),
      binary: async () => "/opt/sb-cloud",
      mint: (async () => ({
        access_key_id: "AK",
        secret_access_key: "SK",
        session_token: "ST",
        expires_at: new Date(Date.now() + 30 * 60_000),
        permission: "object-read-only",
      })) as any,
      retire: async () => {},
      spawnRun: async () => result,
    });
  const exited = (exit_code: number, json?: unknown): HubSbCloudResult => ({
    kind: "exited",
    exit_code,
    stdout: json ? JSON.stringify(json) : "",
    stdout_cut: false,
  });
  beforeAll(() => {
    process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1";
  });
  afterAll(() => {
    delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
  });

  /** each of them reads HEAD, and must say why it couldn't */
  const reads: [
    string,
    () => Promise<{
      vm: string;
      record: (r: ReturnType<typeof hubRuns>) => Promise<any>;
      done: string;
    }>,
  ][] = [
    [
      "startCloudVolumeInit",
      async () => {
        const { id: vm } = await makeVm();
        const { id } = await ensure(vm);
        const record = (r) => startCloudVolumeInit(id, instance(vm), r);
        return { vm, record, done: "permitted" };
      },
    ],
    [
      "recordCloudVolumeInitialized",
      async () => {
        const { id: vm } = await makeVm();
        const permit = await init((await ensure(vm)).id, instance(vm));
        const record = (r) => recordCloudVolumeInitialized(permit, r);
        return { vm, record, done: "recorded" };
      },
    ],
    [
      "recordCloudVolumeStart",
      async () => {
        const { v, vm } = await saved();
        await setVm(vm, "instance_generation=2");
        const grant = await granted(v.id, instance(vm, 2), A);
        const record = (r) => recordCloudVolumeStart(v.id, grant, r);
        return { vm, record, done: "recorded" };
      },
    ],
    [
      "confirmCloudVolumeSave",
      async () => {
        const { v, vm, i1 } = await saved();
        const start = await push(v.id, i1);
        const record = (r) => save(start, at(6, B), r);
        return { vm, record, done: "saved" };
      },
    ],
  ];

  test.each(reads)(
    "%s says why, so that its caller asks again or alerts",
    async (name, make) => {
      const { vm, record, done } = await make();
      const { id } = await now(vm);
      const before = await raw(id);
      const ask = async (result: HubSbCloudResult) => {
        const r = await record(hubRuns(result));
        expect(r.kind).toBe("unknown");
        const { reason, problem } = r;
        return [reason, problem, hubHeadRetryMayHelp(reason, 1)];
      };
      const endPause = () =>
        getPool().query(
          `UPDATE compute_cloud_volumes
            SET head_paused_until=NULL, head_pauses=NULL WHERE id=$1`,
          [id],
        );
      // a person must look
      for (const [result, reason, problem] of [
        [{ kind: "timeout", stdout_cut: true }, "no-result"],
        [{ ...exited(-1), stdout_cut: true }, "no-result"],
        [exited(2), "no-result"],
        [exited(5), "head-problem"],
        [exited(1, { key_problem: "none-opens" }), "key-problem", "none-opens"],
      ] as [HubSbCloudResult, string, string?][]) {
        expect(await ask(result)).toEqual([reason, problem, false]);
        await endPause();
      }
      // it may pass
      expect(await ask({ kind: "busy" })).toEqual(["busy", undefined, true]);
      expect(await ask(exited(1))).toEqual(["failed", undefined, true]);
      expect(await ask({ kind: "timeout", stdout_cut: false })).toEqual([
        "opening",
        undefined,
        true,
      ]);
      // the next one says until when to wait; nothing is run before
      const paused = await record(hubRuns(exited(0, { head: null })));
      expect(paused).toEqual({
        kind: "unknown",
        reason: "paused",
        paused_until: (await raw(id)).head_paused_until,
      });
      expect(paused.paused_until.valueOf()).toBeGreaterThan(Date.now());
      expect(hubHeadRetryMayHelp(paused.reason, 100)).toBe(true);
      await endPause();
      // nothing of all this was recorded
      expect(await raw(id)).toEqual({
        ...before,
        head_paused_until: null,
        head_pauses: null,
      });
      // (control) the same call, once HEAD can be read
      const head =
        {
          recordCloudVolumeStart: at(5, A),
          confirmCloudVolumeSave: at(6, B),
        }[name] ?? null;
      expect((await record(hubRuns(exited(0, { head })))).kind).toBe(done);
    },
  );
});

test("a server lets go only of its own hold, also once it was replaced", async () => {
  const { vm, i1 } = await saved();
  await setVm(vm, "instance_generation=2");
  expect(await releaseCloudVolumeInstance(instance(vm, 2))).toBe(false);
  expect((await now(vm)).restored_instance).toBe(i1);
  expect(await releaseCloudVolumeInstance(i1)).toBe(true);
  const after = await now(vm);
  expect(after).toMatchObject({
    restored_instance: null,
    released_instance: i1,
    last_restored_instance: i1,
  });
  expect(serverMaySaveCloudVolume(after, i1)).toBe(false);
  expect(serverMaySaveCloudVolume(after, "")).toBe(false);
  expect(await releaseCloudVolumeInstance(i1)).toBe(false);
  expect((await now(vm)).head_generation).toBe(5);
});

test("a worker that lost its lease writes nothing, whatever it records", async () => {
  const { v, vm, i1 } = await saved();
  const fresh = await makeVm();
  const created = await ensure(fresh.id);
  const permit = await init(created.id, instance(fresh.id));
  const another = await makeVm();
  const uncreated = await ensure(another.id);
  // three new servers: one begins, one has begun, one has its grant
  const [begins, begun, isGranted] = await Promise.all([1, 2, 3].map(restored));
  const try2 = (await beginRestore(begun.v.id, begun.i1, null)) as RestoreGrant;
  const try3 = await granted(isGranted.v.id, isGranted.i1, null);
  const start = await push(v.id, i1);
  const none = await makeVm();
  const lease = async (locked_by: string) => {
    const id = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work
         (id, resource_kind, resource_id, action, state, locked_by, locked_at,
          attempt, idempotency_key, created_at)
       VALUES ($1, 'vm', $2, 'save', 'in_progress', $3, NOW(), 1, $4,
               NOW())`,
      [id, vm, locked_by, id],
    );
    return { id, worker_id: "me", attempt: 1 };
  };
  const writes: [string, () => Promise<unknown>][] = [
    ["ensure", () => ensure(none.id)],
    [
      "init starts",
      () =>
        startCloudVolumeInit(
          uncreated.id,
          instance(another.id),
          hubReads(NONE),
        ),
    ],
    ["initialized", () => initialized(permit)],
    ["begins", () => beginRestore(begins.v.id, begins.i1, null)],
    ["grant", () => grantRestore(begun.v.id, try2)],
    [
      "start",
      () => recordCloudVolumeStart(isGranted.v.id, try3, hubReads(NONE)),
    ],
    ["restore failed", () => recordCloudVolumeRestoreFailure(v.id, i1, "x")],
    ["save", () => save(start, at(6, B), r2At(6, B))],
    ["save starts", () => startCloudVolumeSave(v.id, i1)],
    ["save failed", () => recordCloudVolumeSaveFailure(v.id, i1, "x")],
    ["emptied", () => recordCloudVolumeEmptied(v.id, i1)],
    ["release", () => releaseCloudVolumeInstance(i1)],
  ];
  const before = [await raw(v.id), await raw(created.id)];
  for (const [name, write] of writes) {
    const lost = runWithComputeWorkLease(await lease("another"), write);
    await expect(lost.then(() => name)).rejects.toThrow(
      ComputeWorkLeaseLostError,
    );
  }
  expect([await raw(v.id), await raw(created.id)]).toEqual(before);
  expect(await getVmCloudVolume(none.id)).toBeUndefined();
  // (control) with the lease, each of them writes
  for (const [, write] of writes) {
    await runWithComputeWorkLease(await lease("me"), write);
  }
  expect(await getVmCloudVolume(none.id)).toBeDefined();
  expect((await now(fresh.id)).state).toBe("ready");
  expect(await now(vm)).toMatchObject({
    head_generation: 6,
    restored_instance: null,
  });
});
