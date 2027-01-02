/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting a cloud /home, on a real database with the real schema. R2 is a
// double, except where its answers are read; alerts are sent as they really are.

const r2 = { list: jest.fn(), remove: jest.fn() };
jest.mock("@cocalc/backend/r2", () => ({
  ...jest.requireActual("@cocalc/backend/r2"),
  deleteR2Object: (opts: any) => r2.remove(opts),
}));
jest.mock("./volume-list", () => ({
  listVolumeObjects: (opts: any) => r2.list(opts),
}));
const mint = jest.fn();
const retire = jest.fn(async (_opts: any) => {});
jest.mock("./credentials", () => ({
  ...jest.requireActual("./credentials"),
  mintCloudVolumeCredentials: (opts: any) => mint(opts),
  retireCloudVolumeCredentials: (opts: any) => retire(opts),
}));
jest.mock("./config", () => ({
  getCloudHomeConfig: async () => ({
    r2: { account_id: "acct", api_token: "t", parent_access_key_id: "parent" },
  }),
}));

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PoolClient } from "@cocalc/database/pool";
import { markAccountDeleted } from "@cocalc/server/accounts/delete";
import { lockAccountRehomeFence } from "@cocalc/server/accounts/rehome-fence";
import { resetTestMessages, testMessages } from "@cocalc/server/messages/send";
import {
  closeDedicatedHostPurchaseSessionLocal,
  reconcileDedicatedHostPurchaseSessionLocal,
} from "@cocalc/server/project-host/spend";
import { after, before, getPool } from "@cocalc/server/test";
import { SCHEMA } from "@cocalc/util/schema";
import {
  schemaNeedsSync,
  syncSchema,
} from "@cocalc/database/postgres/schema/sync";
import { chargeCloudHomes } from "./charge";
import {
  alertStuckCloudVolumeDeletions,
  cleanUpDeletedCloudVolumes,
  cleanupPauseMs,
  MAX_ATTEMPTS,
  openCloudVolumeObjects,
  requireOwnObject,
  type CloudVolumeObjects,
} from "./deletion";
import {
  decideCloudHomeOfDeletedVm,
  deleteCloudVolumeOfDeletedVm,
  deleteCloudVolumesOfAccount,
} from "./deletion-request";
import { beginRestore, grantRestore } from "./restore-grant";
import {
  cloudHomeInstance,
  ensureCloudVolume,
  recordCloudVolumeInitialized,
  recordCloudVolumeStart,
  startCloudVolumeInit,
  startCloudVolumeSave,
  type RestoreGrant,
} from "./volumes";
import { sbCloudInitCommand } from "./vm-commands";

// a master key of its own, never this machine's
const secrets = mkdtempSync(join(tmpdir(), "cloud-home-secrets-"));
const originalKeyPath = process.env.COCALC_SITE_MASTER_KEY_PATH;
beforeAll(async () => {
  process.env.COCALC_SITE_MASTER_KEY_PATH = join(secrets, "site-master-key");
  await before({ noConat: true });
  // the only admin, whatever other tests left
  await query("UPDATE accounts SET groups=NULL WHERE 'admin'=ANY(groups)");
  await query(
    `INSERT INTO accounts (account_id, email_address, groups, created)
     VALUES ($1, $2, '{admin}', NOW())`,
    [ADMIN, `${ADMIN}@example.com`],
  );
}, 60_000);
afterAll(async () => {
  if (originalKeyPath == null) delete process.env.COCALC_SITE_MASTER_KEY_PATH;
  else process.env.COCALC_SITE_MASTER_KEY_PATH = originalKeyPath;
  rmSync(secrets, { recursive: true, force: true });
  await after();
});
beforeEach(async () => {
  await getPool().query("DELETE FROM compute_cloud_volumes");
  await query("DELETE FROM messages");
  await query("DELETE FROM admin_alert_state");
  await resetTestMessages();
  storage.clear();
});

const ADMIN = randomUUID();
const alerts = () =>
  testMessages.filter(({ subject }) =>
    subject.includes("Cloud /home deletion is stuck"),
  );

// (PGlite has only one session)
const postgresTest = process.env.COCALC_TEST_USE_PGLITE ? test.skip : test;
const query = async (sql: string, values: unknown[] = []) =>
  (await getPool().query(sql, values)).rows;
async function inTransaction<T>(fn: (db: PoolClient) => Promise<T>) {
  const db = await getPool().connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  } finally {
    db.release();
  }
}

interface Home {
  id: string;
  vm: string;
  owner: string;
  instance: string;
}
async function makeVm(owner = randomUUID() as string) {
  const vm = randomUUID();
  await query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, state, desired_state,
        instance_generation, created_at)
     VALUES ($1, $2, 'bay-0', 'ready', 'running', 1, NOW())`,
    [vm, owner],
  );
  await query(
    `INSERT INTO accounts (account_id, created) VALUES ($1, NOW())
     ON CONFLICT (account_id) DO NOTHING`,
    [owner],
  );
  const instance = cloudHomeInstance({ id: vm, instance_generation: 1 });
  return { vm, owner, instance };
}
const ensure = (instance: string) =>
  ensureCloudVolume({
    instance,
    placement: async () => ({ bucket: "b", region: "enam" }),
  });
/** a VM whose server restored its volume and may save it */
async function makeHome(owner?: string): Promise<Home> {
  const vm = await makeVm(owner);
  const { id } = await ensure(vm.instance);
  const { instance } = vm;
  const empty = async () => ({ kind: "none" }) as const;
  const start = await startCloudVolumeInit(id, instance, empty);
  if (start.kind !== "permitted") throw new Error(start.kind);
  sbCloudInitCommand(start.init);
  const recorded = { kind: "recorded" };
  expect(await recordCloudVolumeInitialized(start.init, empty)).toEqual(
    recorded,
  );
  const grant = (await beginRestore(id, instance, null)) as RestoreGrant;
  expect(await grantRestore(id, grant)).toBe(true);
  expect(await recordCloudVolumeStart(id, grant, empty)).toEqual(recorded);
  return { ...vm, id };
}
const setVm = (vm: string, set: string) =>
  query(`UPDATE compute_vms SET ${set} WHERE id=$1`, [vm]);
const setVolume = (id: string, set: string) =>
  query(`UPDATE compute_cloud_volumes SET ${set} WHERE id=$1`, [id]);
const row = async (id: string) =>
  (await query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [id]))[0];
const events = (id: string, action: string) =>
  query(
    "SELECT * FROM compute_resource_events WHERE resource_id=$1 AND action=$2",
    [id, action],
  );

type Decision = Partial<Parameters<typeof decideCloudHomeOfDeletedVm>[1]>;
const decide = (db: PoolClient, { vm, owner }: Home, opts: Decision = {}) =>
  decideCloudHomeOfDeletedVm(db, {
    vm_id: vm,
    delete_home: true,
    actor_account_id: owner,
    actor_kind: "human",
    idempotency_key: "key-1",
    ...opts,
  });
const markVmDeleted =
  "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1";
const deleteWithVm = (home: Home, opts?: Decision) =>
  inTransaction(async (db) => {
    await db.query(markVmDeleted, [home.vm]);
    return await decide(db, home, opts);
  });
const deleteAccountVolumes = (account_id: string, db?: PoolClient) => {
  const opts = { account_id, actor_account_id: null, initiator: "system" };
  return db
    ? deleteCloudVolumesOfAccount(db, opts)
    : inTransaction((db) => deleteCloudVolumesOfAccount(db, opts));
};
const deleteLater = ({ id, owner }: Home, owner_account_id = owner) =>
  deleteCloudVolumeOfDeletedVm({
    id,
    owner_account_id,
    actor_kind: "human",
    idempotency_key: "key-2",
  });

// ---- the storage

const storage = new Set<string>();
const memory: CloudVolumeObjects = {
  list: async (prefix) => [...storage].filter((key) => key.startsWith(prefix)),
  remove: async (key) => {
    storage.delete(key);
  },
  close: async () => {},
};
const objectsOf = (id: string) => [
  `vols/${id}/HEAD`,
  `vols/${id}/bases/1`,
  `lock/vols/${id}/data/ab/cd`,
  `lock/vols/${id}/keys/k1`,
];
const cleanUp = (objects: Partial<CloudVolumeObjects> = {}, opts = {}) =>
  cleanUpDeletedCloudVolumes({
    open: async () => ({ ...memory, ...objects }),
    ...opts,
  });
const makeDue = (id: string) =>
  setVolume(id, "cleanup_next_at=NOW() - interval '1 second'");
/** deleted with its VM, which is gone; its first try is due */
async function deletedHome(owner?: string): Promise<Home> {
  const home = await makeHome(owner);
  await setVolume(home.id, "charge_from=NOW()");
  await deleteWithVm(home);
  // (and all its storage is charged)
  expect((await row(home.id)).billing_state).toBe("open");
  await setVolume(home.id, "billing_state='closed'");
  await setVm(home.vm, "deleted_at=NOW()");
  await makeDue(home.id);
  for (const key of objectsOf(home.id)) storage.add(key);
  return home;
}

describe("the request", () => {
  test("who, why and when are recorded with the VM's deletion, or nothing is", async () => {
    const home = await makeHome();
    const before = await row(home.id);
    expect(before.password_encrypted).toBeTruthy();
    await expect(
      inTransaction(async (db) => {
        await db.query(markVmDeleted, [home.vm]);
        await decide(db, home);
        throw new Error("the VM's deletion failed");
      }),
    ).rejects.toThrow("the VM's deletion failed");
    expect(await row(home.id)).toEqual(before);

    expect(await deleteWithVm(home)).toBe(true);
    expect(await row(home.id)).toMatchObject({
      state: "deleting",
      password_encrypted: null,
      delete_requested_at: expect.any(Date),
      delete_requested_by: home.owner,
      delete_reason: "vm-delete",
      cleanup_attempts: 0,
    });
    expect(
      await events(home.id, "cloud_home_volume_deletion_requested"),
    ).toMatchObject([
      {
        owner_account_id: home.owner,
        actor_account_id: home.owner,
        actor_kind: "human",
        idempotency_key: "key-1",
        old_state: "ready",
        details: { vm_id: home.vm, reason: "vm-delete" },
      },
    ]);
  });

  test("/home stays if the caller says so; only the owner can decide otherwise", async () => {
    const home = await makeHome();
    const before = await row(home.id);
    expect(await deleteWithVm(home, { delete_home: false })).toBe(false);
    for (const opts of [
      { delete_home: undefined as any },
      { delete_home: "false" as any },
      { delete_home: false, actor_account_id: null, actor_kind: "system" },
    ] as const) {
      expect(await deleteWithVm(home, opts)).toBe(false);
    }
    // expiry, missing funding, someone else
    for (const opts of [
      { actor_account_id: null, actor_kind: "system" },
      { actor_account_id: null },
      { actor_kind: "system" },
      { actor_account_id: randomUUID() },
    ] as const) {
      await expect(deleteWithVm(home, opts)).rejects.toThrow("only the owner");
    }
    await setVm(home.vm, "desired_state='running'");
    await expect(inTransaction((db) => decide(db, home))).rejects.toThrow(
      "isn't being deleted",
    );
    expect(await row(home.id)).toEqual(before);
  });

  test("funding is no reason, and none can be left out: the table refuses it", async () => {
    const { id, owner } = await makeHome();
    const mark = (reason: string | null, by: string | null, at = "NOW()") =>
      query(
        `UPDATE compute_cloud_volumes
            SET state='deleting', password_encrypted=NULL, delete_reason=$2,
                delete_requested_by=$3, delete_requested_at=${at}
          WHERE id=$1`,
        [id, reason, by],
      );
    for (const [reason, by, at] of [
      ["funding-ended", owner],
      ["unfunded", owner],
      ["course-ended", owner],
      ["expired", owner],
      [null, owner],
      ["vm-delete", null],
      ["volume-delete", null],
      ["vm-delete", owner, "NULL"],
    ] as [string | null, string | null, string?][]) {
      await expect(mark(reason, by, at)).rejects.toThrow(
        "compute_cloud_volumes_deletion_request",
      );
    }
    await expect(setVolume(id, "state='deleting'")).rejects.toThrow("request");
    expect((await row(id)).state).toBe("ready");
    await mark("vm-delete", owner);
  });

  test("the table's check of an earlier version, which knows fewer reasons, is replaced", async () => {
    const old = "compute_cloud_volumes_deletion_request";
    const { compute_cloud_volumes } = SCHEMA;
    const tables = { compute_cloud_volumes };
    expect(await schemaNeedsSync(tables)).toBe(false);
    const checks = async () =>
      (
        await query(
          `SELECT conname FROM pg_constraint
            WHERE conrelid='compute_cloud_volumes'::regclass AND conname LIKE $1`,
          [`${old}%`],
        )
      ).map(({ conname }) => conname);
    expect(await checks()).toEqual([`${old}ed`]);
    // as that version left it
    await query(
      `ALTER TABLE compute_cloud_volumes DROP CONSTRAINT ${old}ed,
         ADD CONSTRAINT ${old} CHECK (state <> 'deleting' OR
           delete_reason IN ('vm-delete', 'volume-delete', 'account-delete'))`,
    );
    const { id } = await makeHome();
    const mark = () =>
      setVolume(
        id,
        `state='deleting', password_encrypted=NULL, delete_reason='no-funding',
         delete_requested_at=NOW()`,
      );
    await expect(mark()).rejects.toThrow(old);
    expect(await schemaNeedsSync(tables)).toBe(true);
    await syncSchema(tables);
    expect(await checks()).toEqual([`${old}ed`]);
    expect(await schemaNeedsSync(tables)).toBe(false);
    await mark();
  });

  test("the /home a deleted VM left: only its owner, and only once the VM is confirmed to be gone", async () => {
    const home = await makeHome();
    expect(await deleteLater(home)).toBe("in-use");
    // its deletion was asked for, but the provider didn't confirm it yet
    await deleteWithVm(home, { delete_home: false });
    for (const state of ["ready", "deleting", "failed"]) {
      await setVm(home.vm, `state='${state}'`);
      expect(await deleteLater(home)).toBe("in-use");
    }
    expect(await row(home.id)).toMatchObject({ state: "ready" });
    await setVm(home.vm, "deleted_at=NOW()");
    expect(await deleteLater(home, randomUUID())).toBe("not-found");
    expect((await row(home.id)).password_encrypted).toBeTruthy();
    expect(await deleteLater(home)).toBe("requested");
    const requested = await row(home.id);
    expect(requested).toMatchObject({
      state: "deleting",
      password_encrypted: null,
      delete_reason: "volume-delete",
      delete_requested_by: home.owner,
    });
    // again, or for another reason: the first request stands
    expect(await deleteLater(home)).toBe("already-requested");
    expect(await deleteAccountVolumes(home.owner)).toEqual([]);
    expect(await row(home.id)).toEqual(requested);
    // (detached from its VM)
    const other = await makeHome();
    await setVolume(other.id, "vm_id=NULL");
    expect(await deleteLater(other)).toBe("requested");
  });

  test("then no server can use the volume", async () => {
    const home = await makeHome();
    expect(await startCloudVolumeSave(home.id, home.instance)).toBeDefined();
    await deleteAccountVolumes(home.owner);
    expect(await startCloudVolumeSave(home.id, home.instance)).toBeUndefined();
    await expect(ensure(home.instance)).rejects.toThrow("being deleted");
  });
});

describe("an account's deletion", () => {
  const makeAccount = async () => {
    const id = randomUUID();
    await query(
      "INSERT INTO accounts (account_id, created) VALUES ($1, NOW())",
      [id],
    );
    return id;
  };
  const isDeleted = async (id: string) =>
    (await query("SELECT deleted FROM accounts WHERE account_id=$1", [id]))[0]
      .deleted === true;

  test("marks all its volumes in the same transaction, or neither", async () => {
    const account = await makeAccount();
    const admin = randomUUID();
    const homes = [await makeHome(account), await makeHome(account)];
    const other = await makeHome();
    const context = { initiator: "admin", actor_account_id: admin } as const;
    // the account itself can't be marked: its volumes aren't either
    await query(
      `ALTER TABLE accounts ADD CONSTRAINT not_now
         CHECK (account_id <> '${account}' OR deleted IS NOT TRUE)`,
    );
    try {
      await expect(markAccountDeleted(account, context)).rejects.toThrow(
        "not_now",
      );
    } finally {
      await query("ALTER TABLE accounts DROP CONSTRAINT not_now");
    }
    for (const { id } of homes) expect((await row(id)).state).toBe("ready");

    await markAccountDeleted(account, context);
    expect(await isDeleted(account)).toBe(true);
    for (const { id } of homes) {
      expect(await row(id)).toMatchObject({
        state: "deleting",
        password_encrypted: null,
        delete_reason: "account-delete",
        delete_requested_by: admin,
      });
      expect(
        (await events(id, "cloud_home_volume_deletion_requested"))[0].details,
      ).toMatchObject({ initiator: "admin" });
    }
    expect((await row(other.id)).state).toBe("ready");
  });

  test("works before the database has the table of the volumes", async () => {
    const account = await makeAccount();
    await query("ALTER TABLE compute_cloud_volumes RENAME TO not_there_yet");
    try {
      await markAccountDeleted(account);
    } finally {
      await query("ALTER TABLE not_there_yet RENAME TO compute_cloud_volumes");
    }
    expect(await isDeleted(account)).toBe(true);
  });

  postgresTest.each([0, 1])(
    "waits for no VM, with %i volumes",
    async (volumes) => {
      const account = await makeAccount();
      await makeVm(account);
      const homes = volumes ? [await makeHome(account)] : [];
      const busy = await getPool().connect();
      try {
        await busy.query("BEGIN");
        await busy.query(
          "SELECT 1 FROM compute_vms WHERE owner_account_id=$1 FOR UPDATE",
          [account],
        );
        const deletion = markAccountDeleted(account);
        const waited = someoneWaitsFor(busy).then(
          () => "waited",
          () => "timeout",
        );
        expect(await Promise.race([deletion, waited])).toBeUndefined();
      } finally {
        await busy.query("ROLLBACK");
        busy.release();
      }
      expect(await isDeleted(account)).toBe(true);
      for (const { id } of homes) {
        expect((await row(id)).state).toBe("deleting");
      }
    },
  );

  postgresTest.each([
    ["for a VM it had already", false],
    ["for a VM that was made after the account's volumes were read", true],
  ])(
    "a volume that is being created meanwhile is refused, %s",
    async (_, late) => {
      const account = await makeAccount();
      let made = late ? undefined : await makeVm(account);
      const deletion = await getPool().connect();
      try {
        await deletion.query("BEGIN");
        expect(await deleteAccountVolumes(account, deletion)).toEqual([]);
        made ??= await makeVm(account);
        const creating = ensure(made.instance).then(
          () => "created",
          (err) => `${err}`,
        );
        await someoneWaitsFor(deletion);
        await deletion.query(
          "UPDATE accounts SET deleted=TRUE WHERE account_id=$1",
          [account],
        );
        await deletion.query("COMMIT");
        expect(await creating).toContain("account is deleted");
      } finally {
        await deletion.query("ROLLBACK");
        deletion.release();
      }
      expect(
        await query("SELECT 1 FROM compute_cloud_volumes WHERE vm_id=$1", [
          made.vm,
        ]),
      ).toEqual([]);
    },
  );

  postgresTest("or, if it was first, is marked too", async () => {
    const account = await makeAccount();
    const { vm } = await makeVm(account);
    const id = randomUUID();
    const creation = await getPool().connect();
    try {
      // what ensureCloudVolume does
      await creation.query("BEGIN");
      await lockAccountRehomeFence({ db: creation, account_id: account });
      const marking = deleteAccountVolumes(account);
      await someoneWaitsFor(creation);
      await creation.query(
        `INSERT INTO compute_cloud_volumes
           (id, vm_id, owner_account_id, owning_bay_id, role, bucket, state)
         VALUES ($1, $2, $3, 'bay-0', 'home', 'b', 'new')`,
        [id, vm, account],
      );
      await creation.query("COMMIT");
      expect(await marking).toEqual([id]);
    } finally {
      await creation.query("ROLLBACK");
      creation.release();
    }
  });

  postgresTest(
    "the owner's own deletion waits for the fence before it locks the VM",
    async () => {
      const home = await makeHome();
      await setVm(home.vm, "desired_state='deleted', deleted_at=NOW()");
      const other = await getPool().connect();
      try {
        await other.query("BEGIN");
        await lockAccountRehomeFence({ db: other, account_id: home.owner });
        const deleting = deleteLater(home);
        await someoneWaitsFor(other);
        await other.query(
          "SELECT 1 FROM compute_vms WHERE id=$1 FOR UPDATE NOWAIT",
          [home.vm],
        );
        await other.query(
          "SELECT 1 FROM compute_cloud_volumes WHERE id=$1 FOR UPDATE NOWAIT",
          [home.id],
        );
        await other.query("COMMIT");
        expect(await deleting).toBe("requested");
      } finally {
        await other.query("ROLLBACK");
        other.release();
      }
    },
  );

  async function someoneWaitsFor(db: PoolClient) {
    for (let i = 0; i < 100; i++) {
      const { rows } = await db.query(
        `SELECT 1 FROM pg_locks WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
      );
      if (rows.length) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("nobody waited");
  }
});

describe("removing the objects", () => {
  test("only the volume's own, then its row", async () => {
    const home = await deletedHome();
    const neighbour = await makeHome();
    const others = [
      ...objectsOf(neighbour.id),
      `vols/${home.id}0/HEAD`,
      `vols/${home.id}`,
      `backup/vols/${home.id}/HEAD`,
    ];
    for (const key of others) storage.add(key);
    const removed: string[] = [];
    const close = jest.fn(async () => {});
    const remove = async (key: string) => {
      removed.push(key);
      await memory.remove(key);
    };
    expect(await cleanUp({ remove, close })).toEqual([
      { id: home.id, removed: 4, outcome: "purged" },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    // (HEAD's prefix first)
    expect(removed.map((key) => key.startsWith("vols/"))).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect([...storage].sort()).toEqual(others.sort());
    expect(await row(home.id)).toBeUndefined();
    expect((await row(neighbour.id)).state).toBe("ready");
    expect(await events(home.id, "cloud_home_volume_purged")).toMatchObject([
      {
        owner_account_id: home.owner,
        details: { removed: 4, stored_bytes: 0 },
      },
    ]);
    expect(await cleanUp()).toEqual([]);
  });

  test("an object that isn't the volume's stops everything before the first one", async () => {
    const home = await deletedHome();
    const remove = jest.fn(async () => {});
    const neighbour = `vols/${randomUUID()}/HEAD`;
    const list = async (prefix: string) => [
      ...(await memory.list(prefix)),
      neighbour,
    ];
    expect(await cleanUp({ list, remove })).toMatchObject([
      { outcome: "failed", error: expect.stringContaining("isn't the volume") },
    ]);
    expect(remove).not.toHaveBeenCalled();
    expect((await row(home.id)).cleanup_attempts).toBe(1);
  });

  test("a wrong second list stops it before the first object of the first", async () => {
    const home = await deletedHome();
    const remove = jest.fn(async () => {});
    for (const second of [
      async () => [`vols/${randomUUID()}/HEAD`],
      async () => {
        throw new Error("R2 sent an unusable list of objects");
      },
    ]) {
      await makeDue(home.id);
      const list = async (prefix: string) =>
        prefix.startsWith("lock/") ? await second() : await memory.list(prefix);
      expect(await cleanUp({ list, remove })).toMatchObject([
        { outcome: "failed" },
      ]);
    }
    expect(remove).not.toHaveBeenCalled();
    expect(storage.size).toBe(4);
  });

  test("an answer of R2 that isn't a whole list is never taken for an empty one", async () => {
    // the real code from the credential to the request, and R2's text
    mint.mockResolvedValue({
      access_key_id: "ak",
      secret_access_key: "sk",
      session_token: "st",
    });
    r2.list.mockImplementation(
      jest.requireActual("./volume-list").listVolumeObjects,
    );
    const home = await deletedHome();
    const objects = (keys: string[]) =>
      keys
        .map((key) => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`)
        .join("");
    const xml = (
      prefix: string,
      token: string,
      keys: string[],
      rest: string,
      maxKeys = "1000",
    ) =>
      `<ListBucketResult><Name>b</Name><Prefix>${encodeURIComponent(prefix)}</Prefix><EncodingType>url</EncodingType><MaxKeys>${maxKeys}</MaxKeys><ContinuationToken>${token}</ContinuationToken>${objects(keys)}${rest}</ListBucketResult>`;
    const end = "<IsTruncated>false</IsTruncated>";
    const keys = [
      `vols/${home.id}/HEAD`,
      `lock/vols/${home.id}/data/ab/cd`,
      `lock/vols/${home.id}/keys/k1`,
    ];
    let left: Set<string>;
    r2.remove
      .mockReset()
      .mockImplementation(async ({ key }: any) => left.delete(key));
    // each prefix has two pages, before the removal and after it
    let requests = 0;
    type Answer = (prefix: string, token: string) => string;
    let wrong: { at: number; answer: Answer } | undefined;
    const answer = (q: URLSearchParams) => {
      const prefix = q.get("prefix")!;
      const token = q.get("continuation-token") ?? "";
      if (requests++ === wrong?.at) return wrong.answer(prefix, token);
      const found = [...left].filter((key) => key.startsWith(prefix));
      return token
        ? xml(prefix, token, found.slice(1), end)
        : xml(
            prefix,
            token,
            found.slice(0, 1),
            "<IsTruncated>true</IsTruncated><NextContinuationToken>t1</NextContinuationToken>",
          );
    };
    const request = jest
      .spyOn(https, "request")
      .mockImplementation((opts: any, done: any) => {
        const req: any = new EventEmitter();
        req.destroy = () => {};
        req.write = () => {};
        req.end = () => {
          const { searchParams } = new URL(`https://x${opts.path}`);
          const res: any = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          setImmediate(() => {
            done(res);
            res.emit("data", Buffer.from(answer(searchParams)));
            res.emit("end");
          });
        };
        return req;
      });
    const run = async () => {
      left = new Set(keys);
      requests = 0;
      r2.remove.mockClear();
      await setVolume(home.id, "cleanup_attempts=0");
      await makeDue(home.id);
      return await cleanUpDeletedCloudVolumes();
    };
    try {
      for (let at = 0; at < 8; at++) {
        for (const [reason, answer] of [
          ["well-formed", () => ""],
          ["it is no list", () => "<html>busy</html>"],
          ["it is no list", () => "<Error><Code>InternalError</Code></Error>"],
          [": IsTruncated", (prefix, token) => xml(prefix, token, [], "")],
          [
            "well-formed",
            (prefix, token) => xml(prefix, token, [], end).slice(0, -5),
          ],
          [
            ": NextContinuationToken",
            (prefix, token) =>
              xml(prefix, token, [], "<IsTruncated>true</IsTruncated>"),
          ],
          // the list of a volume that has nothing
          [
            ": Prefix",
            (_, token) => xml(`vols/${randomUUID()}/`, token, [], end),
          ],
          // no keys were asked for, or the only one is where nothing looks for it
          [": MaxKeys", (prefix, token) => xml(prefix, token, [], end, "0")],
          [
            "MaxKeys isn't only text",
            (prefix, token) =>
              xml(prefix, token, [], end, `1000${objects([`${prefix}a`])}`),
          ],
        ] as [string, Answer][]) {
          wrong = { at, answer };
          const [result] = await run();
          expect(result).toMatchObject({
            outcome: "failed",
            error: expect.stringContaining("unusable list"),
          });
          expect(result).toMatchObject({
            error: expect.stringContaining(reason),
          });
          expect(requests).toBe(at + 1);
          expect(r2.remove).toHaveBeenCalledTimes(at < 4 ? 0 : 3);
          expect(await row(home.id)).toBeDefined();
        }
      }
      wrong = undefined;
      expect(await run()).toMatchObject([{ outcome: "purged", removed: 3 }]);
      expect(requests).toBe(8);
    } finally {
      request.mockRestore();
    }
    // (72 cleanups)
  }, 60_000);

  const actualMint = (id: string, opts = {}) =>
    jest.requireActual("./credentials").mintCloudVolumeCredentials({
      r2: { account_id: "a", api_token: "t", parent_access_key_id: "p" },
      bucket: "b",
      volume_id: id,
      role: "home",
      vm_id: "",
      reason: "start",
      fetch_impl: async () => {
        // (not recorded before it exists)
        expect(await events(id, "cloud_home_credential_minted")).toEqual([]);
        return Response.json({
          success: true,
          result: {
            accessKeyId: "ak",
            secretAccessKey: "sk",
            sessionToken: "st",
          },
        });
      },
      ...opts,
    });

  test("a credential is recorded before anyone gets it, however long that takes", async () => {
    const { id } = await makeHome();
    const { credential_id, expires_at } = await actualMint(id);
    expect(await events(id, "cloud_home_credential_minted")).toMatchObject([
      {
        details: {
          credential_id,
          expires_at: expires_at.toISOString(),
          ended_by: expect.any(String),
        },
      },
    ]);
    let recorded = () => {};
    let got = false;
    let minting: Promise<unknown> | undefined;
    await new Promise<void>((asked, reject) => {
      const audit = () => {
        asked();
        return new Promise<void>((resolve) => (recorded = resolve));
      };
      minting = actualMint(randomUUID(), { audit }).then(() => (got = true));
      minting!.catch(reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(got).toBe(false);
    recorded();
    expect(await minting).toBe(true);
  });

  // The check before anything is removed sees it from another connection.
  // (PGlite has only one session)
  postgresTest(
    "for every session, also if its caller's transaction is rolled back",
    async () => {
      const { id } = await makeHome();
      await expect(
        inTransaction(async () => {
          const { credential_id } = await actualMint(id);
          expect(
            await events(id, "cloud_home_credential_minted"),
          ).toMatchObject([{ details: { credential_id } }]);
          throw new Error("the caller failed");
        }),
      ).rejects.toThrow("the caller failed");
      expect(await events(id, "cloud_home_credential_minted")).toHaveLength(1);
    },
  );

  test("what counts as the volume's own", () => {
    const id = randomUUID();
    for (const key of objectsOf(id)) requireOwnObject(id, key);
    for (const key of [
      "",
      "/",
      "vols/",
      "lock/vols/",
      `vols/${id}`,
      `vols/${id}/`,
      `lock/vols/${id}/`,
      `/vols/${id}/HEAD`,
      `vols/${id}0/HEAD`,
      `vols/${randomUUID()}/HEAD`,
      `other/vols/${id}/HEAD`,
      `vols/${id}/../${randomUUID()}/HEAD`,
      `vols/${id}/./HEAD`,
      `vols/${id}//HEAD`,
    ]) {
      expect(() => requireOwnObject(id, key)).toThrow("isn't the volume's");
    }
    // an id that could name a shared prefix, or none
    for (const bad of ["", "a", "vols", "../x", `${id}/..`]) {
      expect(() => requireOwnObject(bad, `vols/${bad}/HEAD`)).toThrow(
        "invalid cloud volume id",
      );
    }
  });

  test("the credential is for this volume only, and is retired", async () => {
    mint.mockResolvedValue({
      access_key_id: "ak",
      secret_access_key: "sk",
      session_token: "st",
    });
    r2.list.mockResolvedValue([{ key: "p/x", size: 1 }]);
    const id = randomUUID();
    const objects = await openCloudVolumeObjects({
      id,
      vm_id: null,
      role: "home",
      bucket: "b",
    });
    const about = { volume_id: id, bucket: "b", reason: "delete" };
    expect(mint).toHaveBeenCalledWith(expect.objectContaining(about));
    const auth = {
      endpoint: "https://acct.r2.cloudflarestorage.com",
      accessKey: "ak",
      secretKey: "sk",
      sessionToken: "st",
      bucket: "b",
    };
    expect(await objects.list("p/")).toEqual(["p/x"]);
    expect(r2.list).toHaveBeenCalledWith({ auth, prefix: "p/" });
    await objects.remove("p/x");
    expect(r2.remove).toHaveBeenCalledWith({ auth, key: "p/x" });
    await objects.close();
    expect(retire).toHaveBeenCalledWith(expect.objectContaining(about));
  });

  test("nothing is removed while something could still write to it", async () => {
    const home = await deletedHome();
    const all = [...storage];
    const nothing = async () => {
      expect(await cleanUp()).toEqual([]);
      expect([...storage]).toEqual(all);
      expect((await row(home.id)).cleanup_attempts).toBe(0);
    };
    // its server isn't confirmed to be gone
    for (const state of ["deleting", "stopped", "ready"]) {
      await setVm(home.vm, `deleted_at=NULL, state='${state}'`);
      await nothing();
    }
    await setVm(home.vm, "deleted_at=NOW()");
    await setVolume(home.id, "vm_id=gen_random_uuid()");
    await nothing();
    await setVolume(home.id, "vm_id=NULL"); // (detached)
    // a credential that can write is still valid, or may be
    const credential = async (details: object) => {
      await query(
        "DELETE FROM compute_resource_events WHERE action='cloud_home_credential_minted'",
      );
      await query(
        `INSERT INTO compute_resource_events
           (id, resource_kind, resource_id, action, details, created_at)
         VALUES ($1, 'cloud_volume', $2, 'cloud_home_credential_minted', $3,
                 NOW())`,
        [randomUUID(), home.id, details],
      );
    };
    const minutes = (n: number) =>
      new Date(Date.now() + n * 60_000).toISOString();
    const permission = "object-read-write";
    const past = minutes(-60);
    for (const details of [
      { permission, reason: "refresh", ended_by: minutes(60) },
      { reason: "start", ended_by: minutes(60) },
      // (when it was to be replaced says nothing about its end)
      { permission, reason: "stop", expires_at: past, ended_by: minutes(1) },
      { permission, reason: "start", expires_at: past },
    ]) {
      await credential(details);
      await nothing();
    }
    // not due yet
    await credential({ permission, reason: "stop", ended_by: minutes(-1) });
    await setVolume(home.id, "cleanup_next_at=NOW() + interval '1 minute'");
    await nothing();
    await makeDue(home.id);
    // one that only reads, and the hub's own for deleting, don't matter
    await credential({
      permission: "object-read-only",
      reason: "verify",
      ended_by: minutes(60),
    });
    const fail = async () => {
      throw new Error("no");
    };
    expect(await cleanUp({ list: fail })).toMatchObject([
      { outcome: "failed" },
    ]);
    await credential({ permission, reason: "delete", ended_by: minutes(60) });
    await makeDue(home.id);
    expect(await cleanUp()).toMatchObject([{ outcome: "purged" }]);
  });

  test("the first try waits, for what the hub was still doing", async () => {
    const home = await makeHome();
    await deleteWithVm(home);
    await setVolume(home.id, "billing_state='closed'");
    await setVm(home.vm, "deleted_at=NOW()");
    const wait = (minutes: number) =>
      setVolume(
        home.id,
        `cleanup_next_at=cleanup_next_at - interval '${minutes} minutes'`,
      );
    await wait(14);
    expect(await cleanUp()).toEqual([]);
    await wait(2);
    expect(await cleanUp()).toMatchObject([{ outcome: "purged", removed: 0 }]);
  });
});

describe("a hub that dies, and failures", () => {
  test("wherever it dies, the next one finishes", async () => {
    // every call to R2, before and after it took effect
    let died = 0;
    for (let at = 0; ; at++) {
      const home = await deletedHome();
      let calls = 0;
      let dead: () => void;
      const death = new Promise<void>((resolve) => (dead = resolve));
      const mayDie = async <T>(fn: () => Promise<T>): Promise<T> => {
        const call = calls;
        calls += 2;
        if (call > at + 1) return await new Promise(() => {});
        if (call === at) (dead(), await new Promise(() => {}));
        const result = await fn();
        if (call + 1 === at) (dead(), await new Promise(() => {}));
        return result;
      };
      const run = cleanUp({
        list: (prefix) => mayDie(() => memory.list(prefix)),
        remove: (key) => mayDie(() => memory.remove(key)),
      });
      const finished = await Promise.race([run, death]);
      if (finished) {
        expect(finished).toMatchObject([{ outcome: "purged" }]);
        break;
      }
      died += 1;
      // nobody else works on it until the first is taken for dead
      expect(await cleanUp()).toEqual([]);
      expect(await row(home.id)).toMatchObject({
        state: "deleting",
        cleanup_attempts: 1,
      });
      await makeDue(home.id);
      expect(await cleanUp()).toMatchObject([{ outcome: "purged" }]);
      expect(storage.size).toBe(0);
      expect(await row(home.id)).toBeUndefined();
    }
    // 4 lists and 4 objects
    expect(died).toBe(16);
  });

  test("a credential that can't be retired changes nothing about the result", async () => {
    const close = async () => {
      throw new Error("database down");
    };
    const homes = [await deletedHome(), await deletedHome()];
    const results = await cleanUp({ close });
    expect(results).toHaveLength(2);
    for (const { id } of homes) {
      expect(results).toContainEqual({ id, removed: 4, outcome: "purged" });
      expect(await row(id)).toBeUndefined();
    }
    const { id } = await deletedHome();
    const list = async () => {
      throw new Error("no list");
    };
    expect(await cleanUp({ list, close })).toEqual([
      { id, removed: 0, outcome: "failed", error: "no list" },
    ]);
  });

  test("time runs out: the next try goes on, and it isn't a failure", async () => {
    const home = await deletedHome();
    let elapsed = 0;
    const now = Date.now;
    const clock = jest
      .spyOn(Date, "now")
      .mockImplementation(() => now() + elapsed);
    try {
      const remove = async (key: string) => {
        await memory.remove(key);
        elapsed += 60 * 60_000;
      };
      expect(await cleanUp({ remove }, { limit: 1 })).toMatchObject([
        { outcome: "unfinished", removed: 2 },
      ]);
      expect((await row(home.id)).cleanup_attempts).toBe(0);
      // but no progress at all is one
      expect(await cleanUp({}, { limit: 1, try_ms: 0 })).toMatchObject([
        { outcome: "failed" },
      ]);
      expect((await row(home.id)).cleanup_attempts).toBe(1);
    } finally {
      clock.mockRestore();
    }
    await makeDue(home.id);
    expect(await cleanUp()).toMatchObject([{ outcome: "purged", removed: 2 }]);
  });

  test("one object that can't be deleted doesn't keep the others", async () => {
    const home = await deletedHome();
    const [stuck] = objectsOf(home.id);
    // (more than are deleted at a time)
    for (let i = 0; i < 40; i++) storage.add(`vols/${home.id}/bases/x${i}`);
    const remove = async (key: string) => {
      if (key === stuck) throw new Error("R2 request failed (403)");
      await memory.remove(key);
    };
    expect(await cleanUp({ remove })).toMatchObject([
      { outcome: "failed", error: "R2 request failed (403)" },
    ]);
    expect(await memory.list(`vols/${home.id}/`)).toEqual([stuck]);
    // said to be deleted, but still there
    await makeDue(home.id);
    expect(await cleanUp({ remove: async () => {} })).toMatchObject([
      { outcome: "failed", error: "there are still objects in storage" },
    ]);
    expect(await row(home.id)).toBeDefined();
  });

  test("a failure is repeated with growing pauses, not forever, and then alerts", async () => {
    const home = await deletedHome();
    const open = jest.fn(async () => {
      throw new Error("R2 is down");
    });
    const pauses: number[] = [];
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      expect(await alertStuckCloudVolumeDeletions()).toBe(0);
      expect(await cleanUp({}, { open })).toMatchObject([
        { outcome: "failed", error: "R2 is down" },
      ]);
      const [{ minutes }] = await query(
        `SELECT ROUND(EXTRACT(EPOCH FROM cleanup_next_at - NOW()) / 60)::int
                  AS minutes
           FROM compute_cloud_volumes WHERE id=$1`,
        [home.id],
      );
      pauses.push(minutes);
      await makeDue(home.id);
    }
    expect(pauses).toEqual([5, 10, 20, 40, 80, 160, 320, 640, 1280, 0]);
    expect(cleanupPauseMs(MAX_ATTEMPTS)).toBe(24 * 60 * 60_000);
    // no more tries; the alert stays, also for a hub that has just started
    expect(await cleanUp({}, { open })).toEqual([]);
    expect(open).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(alerts()).toEqual([]);
    expect(await alertStuckCloudVolumeDeletions()).toBe(1);
    expect(alerts()).toMatchObject([
      { to_ids: [ADMIN], body: expect.stringContaining(home.id) },
    ]);
    expect((await row(home.id)).cleanup_error).toBe("R2 is down");
    // once a day
    expect(await alertStuckCloudVolumeDeletions()).toBe(1);
    expect(alerts()).toHaveLength(1);
    await query("UPDATE messages SET sent=sent - interval '25 hours'");
    expect(await alertStuckCloudVolumeDeletions()).toBe(1);
    expect(alerts()).toHaveLength(2);
    // a person has it tried again
    await setVolume(home.id, "cleanup_attempts=0");
    expect(await cleanUp()).toMatchObject([{ outcome: "purged" }]);
    expect(await alertStuckCloudVolumeDeletions()).toBe(0);
    expect(alerts()).toHaveLength(2);
    const [state] = await query(
      "SELECT active FROM admin_alert_state WHERE subject LIKE 'Cloud /home%'",
    );
    expect(state.active).toBe(false);
  });

  test("an alert that reaches nobody is an error, and is sent as soon as it can be", async () => {
    const home = await makeHome();
    await deleteAccountVolumes(home.owner);
    await setVolume(home.id, "delete_requested_at=NOW() - interval '73 hours'");
    await query("UPDATE accounts SET groups='{}' WHERE account_id=$1", [ADMIN]);
    await expect(alertStuckCloudVolumeDeletions()).rejects.toThrow("no admin");
    await query("UPDATE accounts SET groups='{admin}' WHERE account_id=$1", [
      ADMIN,
    ]);
    await query("ALTER TABLE messages RENAME TO messages_gone");
    try {
      await expect(alertStuckCloudVolumeDeletions()).rejects.toThrow(
        "messages",
      );
    } finally {
      await query("ALTER TABLE messages_gone RENAME TO messages");
    }
    expect(alerts()).toEqual([]);
    expect(await alertStuckCloudVolumeDeletions()).toBe(1);
    expect(alerts()).toHaveLength(1);
  });

  test("the cleanup itself doesn't alert, so it can't hold an alert up", async () => {
    const stuck = await makeHome();
    await deleteAccountVolumes(stuck.owner);
    await setVolume(
      stuck.id,
      "delete_requested_at=NOW() - interval '73 hours'",
    );
    await deletedHome();
    let finish = () => {};
    let started = () => {};
    const listing = new Promise<void>((resolve) => (started = resolve));
    const hangs = new Promise<void>((resolve) => (finish = resolve));
    const list = async (prefix: string) => {
      started();
      await hangs;
      return await memory.list(prefix);
    };
    const cleaning = cleanUp({ list });
    await listing;
    expect(await alertStuckCloudVolumeDeletions()).toBe(1);
    expect(alerts()).toHaveLength(1);
    finish();
    expect(await cleaning).toMatchObject([{ outcome: "purged" }]);
    expect(alerts()).toHaveLength(1);
  });

  test("the last try alerts too if its hub dies, but not while it runs", async () => {
    const home = await deletedHome();
    await setVolume(
      home.id,
      `cleanup_attempts=${MAX_ATTEMPTS}, cleanup_next_at=NOW() + interval '9 minutes'`,
    );
    expect(await alertStuckCloudVolumeDeletions()).toBe(0);
    await makeDue(home.id);
    expect(await alertStuckCloudVolumeDeletions()).toBe(1);
  });

  test("one that only waits alerts after three days", async () => {
    const home = await makeHome();
    await deleteAccountVolumes(home.owner);
    await setVolume(home.id, "delete_requested_at=NOW() - interval '71 hours'");
    expect(await alertStuckCloudVolumeDeletions()).toBe(0);
    await setVolume(home.id, "delete_requested_at=NOW() - interval '73 hours'");
    expect(await alertStuckCloudVolumeDeletions()).toBe(1);
  });

  test("a try that was taken for dead can't end the next one, or remove the row", async () => {
    // the next one has the same number: the first one's progress reset the count
    const other = { claim: "" };
    const takeOver = async (id: string) => {
      other.claim = randomUUID();
      await setVolume(id, `cleanup_attempts=1, cleanup_claim='${other.claim}'`);
    };
    const home = await deletedHome();
    const untouched = async () =>
      expect(await row(home.id)).toMatchObject({
        cleanup_attempts: 1,
        cleanup_claim: other.claim,
        cleanup_error: null,
      });
    // it fails
    const fails = async () => {
      await takeOver(home.id);
      throw new Error("first");
    };
    expect(await cleanUp({ list: fails })).toMatchObject([{ error: "first" }]);
    await untouched();
    // it finds nothing left
    await makeDue(home.id);
    await setVolume(home.id, "cleanup_attempts=0");
    let taken: Promise<void> | undefined;
    const remove = async (key: string) => {
      await memory.remove(key);
      await (taken ??= takeOver(home.id));
    };
    expect(await cleanUp({ remove })).toMatchObject([
      { outcome: "failed", error: "it may not be removed any more" },
    ]);
    await untouched();
    expect(storage.size).toBe(0);
    // the next one has its own, not that of the one before
    await makeDue(home.id);
    const list = async (prefix: string) => {
      const { cleanup_claim } = await row(home.id);
      expect(cleanup_claim).toBeTruthy();
      expect(cleanup_claim).not.toBe(other.claim);
      return await memory.list(prefix);
    };
    expect(await cleanUp({ list })).toMatchObject([{ outcome: "purged" }]);
  });

  test("no claim is left when a try ends", async () => {
    const home = await deletedHome();
    const list = async () => {
      expect((await row(home.id)).cleanup_claim).toBeTruthy();
      throw new Error("no");
    };
    await cleanUp({ list });
    expect((await row(home.id)).cleanup_claim).toBeNull();
  });

  test("two hubs share the work", async () => {
    const homes = [await deletedHome(), await deletedHome()];
    const done = await Promise.all([cleanUp(), cleanUp()]);
    expect(
      done
        .flat()
        .map(({ id }) => id)
        .sort(),
    ).toEqual(homes.map(({ id }) => id).sort());
  });
});

describe("the row stays while the volume is being paid for", () => {
  /** the objects go all the same */
  const refused = async (home: Home) => {
    await setVolume(home.id, "cleanup_attempts=0");
    await makeDue(home.id);
    expect(await cleanUp()).toMatchObject([
      { outcome: "failed", error: "its billing is still open" },
    ]);
    expect(storage.size).toBe(0);
    expect(await row(home.id)).toBeDefined();
  };
  const purged = async (home: Home) => {
    await makeDue(home.id);
    expect(await cleanUp()).toMatchObject([{ outcome: "purged" }]);
  };

  test("a purchase, opened and closed as for a disk", async () => {
    const home = await deletedHome();
    const other = await deletedHome(home.owner);
    await reconcileDedicatedHostPurchaseSessionLocal({
      account_id: home.owner,
      host_id: home.id,
      resource_kind: "compute-volume",
      host_name: "/home",
      provider: "nebius",
      region: "r",
      billing_state: "stopped",
      funding_lane: "prepaid",
      hourly_cost_usd: "0.001",
      pricing_snapshot: {} as any,
      started_at: new Date(Date.now() - 60_000),
    } as any);
    // (that of another volume of the same owner is no reason)
    await setVolume(home.id, "cleanup_next_at=NOW() + interval '1 hour'");
    expect(await cleanUp()).toMatchObject([
      { id: other.id, outcome: "purged" },
    ]);
    await refused(home);
    await closeDedicatedHostPurchaseSessionLocal({
      account_id: home.owner,
      host_id: home.id,
    });
    await purged(home);
  });

  test("of a closed account: charged up to that moment, then all of it is removed", async () => {
    const [owner] = await query(
      `INSERT INTO accounts (account_id, email_address, created)
       VALUES (gen_random_uuid(), gen_random_uuid() || '@example.com', NOW()) RETURNING account_id`,
    );
    const home = await makeHome(owner.account_id);
    await query(
      "UPDATE compute_vms SET funding_mode='account-prepaid' WHERE id=$1",
      [home.vm],
    );
    await setVolume(home.id, "charge_from=NOW() - interval '1 day'");
    await query(
      `INSERT INTO compute_cloud_volume_storage_days
         (volume_id, day, owner_account_id, measured_bytes, measured_at, billed_bytes, usd_per_gb_month)
       SELECT $1, (NOW() AT TIME ZONE 'UTC')::date - i, $2, 1e10, NOW(), 1e10, '0.05'
         FROM generate_series(0, 1) i`,
      [home.id, home.owner],
    );
    const purchases = () =>
      query(
        "SELECT period_end FROM purchases WHERE account_id=$1 ORDER BY period_start",
        [home.owner],
      );
    expect(await chargeCloudHomes()).toEqual([]);
    expect((await purchases()).at(-1).period_end).toBeNull();

    await markAccountDeleted(home.owner, { initiator: "self" });
    await setVm(home.vm, "desired_state='deleted', deleted_at=NOW()");
    // (not before its last hours are charged)
    storage.add(`vols/${home.id}/HEAD`);
    await refused(home);
    expect(await chargeCloudHomes()).toEqual([]);
    const { delete_requested_at } = await row(home.id);
    const ends = (await purchases()).map(({ period_end }) => period_end);
    expect(Math.max(...ends.map(Number))).toBe(Number(delete_requested_at));
    expect(ends).not.toContain(null);
    await purged(home);
    expect(await row(home.id)).toBeUndefined();
    expect(await chargeCloudHomes()).toEqual([]);
    expect(await purchases()).toHaveLength(ends.length);
  });

  test("a course's hold that isn't settled", async () => {
    const home = await deletedHome();
    const id = randomUUID();
    // (without the pool and grant it refers to)
    await inTransaction(async (db) => {
      await db.query("SET LOCAL session_replication_role=replica");
      await db.query(
        `INSERT INTO compute_funding_reservations
           (id, payer_account_id, pool_id, grant_id, resource_id,
            resource_generation, resource_kind, funding_epoch, operation_id,
            request_hash, pricing_snapshot, authorized_usd, spent_usd,
            released_usd, protected_usd, authorized_until, state)
         VALUES ($1, $1, $1, $1, $2, 1, 'compute-volume', $1, $1, 'h', '{}',
                 1, 0, 0, 0, NOW(), 'settling')`,
        [id, home.id],
      );
    });
    await refused(home);
    await query(
      `UPDATE compute_funding_reservations
          SET state='settled', released_usd=1 WHERE id=$1`,
      [id],
    );
    await purged(home);
  });

  test("the volume's own billing state, for a purchase on another bay", async () => {
    const home = await deletedHome();
    for (const state of ["open", "transitioning"]) {
      await setVolume(home.id, `billing_state='${state}'`);
      await refused(home);
    }
    await setVolume(home.id, "billing_state='closed'");
    await purged(home);
  });

  test("nor is it removed if something can write to it again", async () => {
    const home = await deletedHome();
    const remove = async (key: string) => {
      await memory.remove(key);
      await setVm(home.vm, "deleted_at=NULL");
    };
    expect(await cleanUp({ remove })).toMatchObject([
      { outcome: "failed", error: "it may not be removed any more" },
    ]);
    expect(await row(home.id)).toBeDefined();
  });
});
