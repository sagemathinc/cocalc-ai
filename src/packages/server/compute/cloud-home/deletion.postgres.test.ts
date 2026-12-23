/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting a cloud /home, on a real database with the real schema. R2 is a
// double, and the alert isn't sent.

const adminAlert = jest.fn(
  async (_opts: { subject: string; body: string }) => {},
);
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: (opts: any) => adminAlert(opts),
}));
const r2 = { list: jest.fn(), remove: jest.fn() };
jest.mock("@cocalc/backend/r2", () => ({
  ...jest.requireActual("@cocalc/backend/r2"),
  listR2ObjectKeys: (opts: any) => r2.list(opts),
  deleteR2Object: (opts: any) => r2.remove(opts),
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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PoolClient } from "@cocalc/database/pool";
import { markAccountDeleted } from "@cocalc/server/accounts/delete";
import {
  closeDedicatedHostPurchaseSessionLocal,
  reconcileDedicatedHostPurchaseSessionLocal,
} from "@cocalc/server/project-host/spend";
import { after, before, getPool } from "@cocalc/server/test";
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
import {
  cloudHomeInstance,
  ensureCloudVolume,
  recordCloudVolumeInitialized,
  recordCloudVolumeRestore,
  startCloudVolumeSave,
} from "./volumes";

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
beforeEach(async () => {
  await getPool().query("DELETE FROM compute_cloud_volumes");
  storage.clear();
  adminAlert.mockClear();
});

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
  await recordCloudVolumeInitialized(id, instance, { kind: "none" });
  const r2 = { kind: "none" } as const;
  await recordCloudVolumeRestore({ id, instance, r2, restored: null });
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
  await deleteWithVm(home);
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

  test("the /home a deleted VM left: only its owner, and not while the VM exists", async () => {
    const home = await makeHome();
    expect(await deleteLater(home)).toBe("in-use");
    await deleteWithVm(home, { delete_home: false });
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

  postgresTest(
    "a volume that is being created meanwhile is refused",
    async () => {
      const account = await makeAccount();
      const { vm, instance } = await makeVm(account);
      const deletion = await getPool().connect();
      try {
        await deletion.query("BEGIN");
        expect(await deleteAccountVolumes(account, deletion)).toEqual([]);
        const creating = ensure(instance).catch((err) => err);
        await someoneWaitsFor(deletion);
        await deletion.query(
          "UPDATE accounts SET deleted=TRUE WHERE account_id=$1",
          [account],
        );
        await deletion.query("COMMIT");
        expect(`${await creating}`).toContain("account is deleted");
      } finally {
        await deletion.query("ROLLBACK");
        deletion.release();
      }
      expect(
        await query("SELECT 1 FROM compute_cloud_volumes WHERE vm_id=$1", [vm]),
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
      await creation.query("SELECT 1 FROM compute_vms WHERE id=$1 FOR UPDATE", [
        vm,
      ]);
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
      { owner_account_id: home.owner, details: { removed: 4 } },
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
    r2.list.mockResolvedValue(["x"]);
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
    expect(await objects.list("p/")).toEqual(["x"]);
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
    for (const details of [
      { permission, reason: "refresh", expires_at: minutes(60) },
      { permission, reason: "stop", expires_at: minutes(-1) },
      { reason: "start", expires_at: minutes(60) },
      { permission, reason: "start" },
    ]) {
      await credential(details);
      await nothing();
    }
    // not due yet
    await credential({ permission, reason: "stop", expires_at: minutes(-10) });
    await setVolume(home.id, "cleanup_next_at=NOW() + interval '1 minute'");
    await nothing();
    await makeDue(home.id);
    // one that only reads, and the hub's own for deleting, don't matter
    await credential({
      permission: "object-read-only",
      reason: "verify",
      expires_at: minutes(60),
    });
    const fail = async () => {
      throw new Error("no");
    };
    expect(await cleanUp({ list: fail })).toMatchObject([
      { outcome: "failed" },
    ]);
    await credential({ permission, reason: "delete", expires_at: minutes(60) });
    await makeDue(home.id);
    expect(await cleanUp()).toMatchObject([{ outcome: "purged" }]);
  });

  test("the first try waits, for what the hub was still doing", async () => {
    const home = await makeHome();
    await deleteWithVm(home);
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
      expect(adminAlert).not.toHaveBeenCalled();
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
    adminAlert.mockClear();
    expect(await cleanUp({}, { open })).toEqual([]);
    expect(open).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(adminAlert).toHaveBeenCalledTimes(1);
    expect(adminAlert.mock.calls[0][0].body).toContain(home.id);
    expect((await row(home.id)).cleanup_error).toBe("R2 is down");
    // a person has it tried again
    adminAlert.mockClear();
    await setVolume(home.id, "cleanup_attempts=0");
    expect(await cleanUp()).toMatchObject([{ outcome: "purged" }]);
    expect(adminAlert).not.toHaveBeenCalled();
    const [state] = await query(
      "SELECT active FROM admin_alert_state WHERE subject LIKE 'Cloud /home%'",
    );
    expect(state.active).toBe(false);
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

  test("a try that was taken for dead doesn't undo the next one's", async () => {
    const home = await deletedHome();
    const list = async () => {
      // meanwhile another hub made a try, and it failed
      await setVolume(home.id, "cleanup_attempts=2, cleanup_error='second'");
      throw new Error("first");
    };
    expect(await cleanUp({ list })).toMatchObject([{ error: "first" }]);
    expect(await row(home.id)).toMatchObject({
      cleanup_attempts: 2,
      cleanup_error: "second",
    });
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
    await query(
      "INSERT INTO accounts (account_id, created) VALUES ($1, NOW())",
      [home.owner],
    );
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
