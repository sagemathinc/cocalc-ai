/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { Pool } from "pg";

// Opt-in real PostgreSQL test (COCALC_TEST_MANAGED_POSTGRES_DB): deleting a
// cloud /home volume crypto-shreds it in the decision's own transaction,
// and the durable cleanup removes its R2 objects (a fake store here),
// retrying refused (locked) deletes until none is left.
const database = process.env.COCALC_TEST_MANAGED_POSTGRES_DB;
const describePostgres = database ? describe : describe.skip;
const schema = `cloud_del_test_${randomUUID().replaceAll("-", "")}`;
let pool: Pool;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
}));
jest.mock("@cocalc/database/settings/secret-settings", () =>
  require("@cocalc/database/settings/secret-settings-test-mock").secretSettingsMock(
    Buffer.alloc(32, 7),
  ),
);
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({ info: () => {}, warn: () => {}, debug: () => {} }),
}));

import {
  cleanupDeletedCloudVolumes,
  deleteKeptCloudVolume,
  detachCloudVolumesOfDeletedVm,
  listOwnerCloudVolumes,
  recordVmDeletion,
  shredAccountCloudVolumes,
  shredCloudVolumes,
  type CloudVolumeObjectStoreFactory,
} from "./deletion";
import { ensureCloudVolume, getCloudVolumePassword } from "./volumes";

/** An in-memory bucket. Keys in `locked` refuse deletion (409), as R2's
 * Object Lock does for 7 days after each object was written. */
class FakeBucket {
  objects = new Set<string>();
  locked = new Set<string>();
  listCalls = 0;
  closed = 0;
  failNext?: Error;
  factory: CloudVolumeObjectStoreFactory = async () => {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
    return {
      list: async (prefix) => {
        this.listCalls += 1;
        return [...this.objects].filter((k) => k.startsWith(prefix)).sort();
      },
      remove: async (key) => {
        if (this.locked.has(key)) {
          throw Object.assign(
            new Error("R2 request failed (409): ObjectLockedByBucketPolicy"),
            { statusCode: 409 },
          );
        }
        this.objects.delete(key);
      },
      close: () => {
        this.closed += 1;
      },
    };
  };
  add(id: string, lockedToo = true) {
    for (const key of [`vols/${id}/HEAD`, `vols/${id}/bases/x`]) {
      this.objects.add(key);
    }
    for (const key of [`lock/vols/${id}/repo/keys/k1`]) {
      this.objects.add(key);
      if (lockedToo) this.locked.add(key);
    }
  }
}

describePostgres("deleting cloud /home volumes (real PostgreSQL)", () => {
  beforeAll(async () => {
    const admin = new Pool({ database });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await admin.end();
    }
    pool = new Pool({
      database,
      max: 4,
      options: `-c search_path=${schema} -c statement_timeout=15000`,
    });
    // as created from util/db-schema/compute-cloud-volumes.ts and
    // compute-resource-events.ts
    await pool.query(`
      CREATE TABLE compute_cloud_volumes(
        id uuid PRIMARY KEY, vm_id uuid, owner_account_id uuid,
        owning_bay_id varchar(64), role varchar(16), bucket text,
        password_encrypted text, state varchar(16), head_snapshot text,
        head_generation bigint, restored_instance text,
        last_restore_at timestamp, last_push_at timestamp,
        last_push_bytes bigint, last_push_ms bigint,
        last_push_error_at timestamp, error text, created_at timestamp,
        updated_at timestamp, last_restored_instance text,
        released_instance text, restore_failed_instance text,
        restore_failed_at timestamp, restore_failures integer,
        stop_instance text, stop_requested_at timestamp,
        stop_attempt_at timestamp, stop_blocked varchar(16),
        discard_requested_at timestamp, discard_requested_by uuid,
        push_skipped_since timestamp, detached_from_vm_id uuid,
        detached_at timestamp, delete_requested_at timestamp,
        delete_requested_by uuid, delete_reason varchar(32),
        cleanup_attempts integer, cleanup_next_at timestamp,
        cleanup_error text);
      CREATE UNIQUE INDEX ON compute_cloud_volumes (vm_id, role);
      CREATE TABLE compute_vms(id uuid PRIMARY KEY, name text, state text,
        desired_state text, metadata jsonb,
        instance_generation bigint DEFAULT 1, deleted_at timestamp,
        updated_at timestamp);
      CREATE TABLE compute_resource_events(id uuid PRIMARY KEY,
        resource_kind text, resource_id uuid, owner_account_id uuid,
        project_id uuid, actor_account_id uuid, actor_kind text,
        action text, idempotency_key text, old_state text, new_state text,
        status text, details jsonb, created_at timestamp);
    `);
  });

  // each test sees only its own volumes in the cleanup queue
  afterEach(async () => {
    await pool.query("DELETE FROM compute_cloud_volumes");
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  async function vmWithVolumes(
    owner: string,
    opts: { state?: string; roles?: ("home" | "ckpt")[] } = {},
  ) {
    const vm_id = randomUUID();
    await pool.query(
      `INSERT INTO compute_vms(id, name, state, desired_state, metadata)
       VALUES ($1, $2, $3, 'running', '{"cloud_home": true}')`,
      [vm_id, `vm-${vm_id.slice(0, 4)}`, opts.state ?? "ready"],
    );
    const volumes = [];
    for (const role of opts.roles ?? ["home"]) {
      volumes.push(
        await ensureCloudVolume({
          vm_id,
          owner_account_id: owner,
          owning_bay_id: "bay-0",
          role,
          bucket: "vm-home",
        }),
      );
    }
    return { vm_id, volumes };
  }

  const row = async (id: string) =>
    (await pool.query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [id]))
      .rows[0];
  const events = async (id: string) =>
    (
      await pool.query(
        `SELECT action, actor_kind, details FROM compute_resource_events
          WHERE resource_id=$1 ORDER BY created_at, action`,
        [id],
      )
    ).rows;
  /** the VM's server is gone: what the worker records after the provider
   * confirmed the deletion */
  async function vmDeleted(vm_id: string) {
    await detachCloudVolumesOfDeletedVm(vm_id);
    await pool.query(
      "UPDATE compute_vms SET state='deleted', deleted_at=NOW() WHERE id=$1",
      [vm_id],
    );
  }

  test("deleting a VM shreds its volumes in the deletion's own transaction", async () => {
    const owner = randomUUID();
    const { vm_id, volumes } = await vmWithVolumes(owner, {
      roles: ["home", "ckpt"],
    });
    const [home] = volumes;
    expect(await getCloudVolumePassword(home)).toBeTruthy();

    const { vm, shredded } = await recordVmDeletion({
      vm_id,
      cloud_home: "delete",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "k1",
    });
    expect(vm.desired_state).toBe("deleted");
    expect(vm.state).toBe("deleting");
    expect(shredded.map((v) => v.role).sort()).toEqual(["ckpt", "home"]);
    for (const v of volumes) {
      const r = await row(v.id);
      expect(r.password_encrypted).toBeNull();
      expect(r.state).toBe("deleting");
      expect(r.delete_reason).toBe("vm-delete");
      expect(r.delete_requested_by).toBe(owner);
      // ids only
      expect(await events(v.id)).toEqual([
        {
          action: "cloud_home_volume_deleted",
          actor_kind: "account",
          details: { vm_id, role: v.role, reason: "vm-delete" },
        },
      ]);
    }
    await expect(getCloudVolumePassword(home)).rejects.toThrow(
      /no encrypted password/,
    );
    // a second request changes nothing and records nothing more
    const again = await recordVmDeletion({
      vm_id,
      cloud_home: "delete",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "k2",
    });
    expect(again.shredded).toEqual([]);
    expect(await events(home.id)).toHaveLength(1);
  });

  test("a shred whose transaction rolls back leaves the volume readable, with no event", async () => {
    const owner = randomUUID();
    const { volumes } = await vmWithVolumes(owner);
    const [home] = volumes;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const shredded = await shredCloudVolumes(client, {
        selector: { id: home.id, owner_account_id: owner },
        reason: "volume-delete",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "rollback",
      });
      expect(shredded).toHaveLength(1);
      // e.g. recording the decision failed after the shred
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect((await row(home.id)).state).toBe("new");
    expect(await getCloudVolumePassword(home)).toBeTruthy();
    expect(await events(home.id)).toEqual([]);
    // and a deletion of a missing VM shreds nothing
    await expect(
      recordVmDeletion({
        vm_id: randomUUID(),
        cloud_home: "delete",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "missing",
      }),
    ).rejects.toThrow(/not found/);
  });

  test("kept: listed for the owner, then deleted by the owner only", async () => {
    const owner = randomUUID();
    const other = randomUUID();
    const { vm_id, volumes } = await vmWithVolumes(owner);
    const [home] = volumes;
    // a live VM's volume isn't listed, nor can it be deleted this way
    expect(await listOwnerCloudVolumes(owner)).toEqual([]);
    await expect(
      deleteKeptCloudVolume({
        id: home.id,
        owner_account_id: owner,
        idempotency_key: "too-early",
      }),
    ).rejects.toThrow(/delete the VM instead/);

    const { shredded } = await recordVmDeletion({
      vm_id,
      cloud_home: "keep",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "keep",
    });
    expect(shredded).toEqual([]);
    expect(await getCloudVolumePassword(home)).toBeTruthy();
    expect((await events(home.id)).map((e) => e.action)).toEqual([
      "cloud_home_volume_kept",
    ]);
    // listed as soon as its VM is being deleted, and after it is gone
    expect(
      (await listOwnerCloudVolumes(owner)).map((v) => [v.id, v.state]),
    ).toEqual([[home.id, "kept"]]);
    await vmDeleted(vm_id);
    const [kept] = await listOwnerCloudVolumes(owner);
    expect(kept).toMatchObject({
      id: home.id,
      state: "kept",
      role: "home",
      vm_id,
      vm_name: `vm-${vm_id.slice(0, 4)}`,
    });
    expect(kept.detached_at).toBeTruthy();
    expect((await row(home.id)).vm_id).toBeNull();
    expect(await listOwnerCloudVolumes(other)).toEqual([]);

    // someone else can't delete it
    expect(
      await deleteKeptCloudVolume({
        id: home.id,
        owner_account_id: other,
        idempotency_key: "other",
      }),
    ).toEqual({ found: false, shredded: false });
    expect(await getCloudVolumePassword(home)).toBeTruthy();

    expect(
      await deleteKeptCloudVolume({
        id: home.id,
        owner_account_id: owner,
        idempotency_key: "mine",
      }),
    ).toEqual({ found: true, shredded: true });
    expect((await row(home.id)).password_encrypted).toBeNull();
    expect((await row(home.id)).delete_reason).toBe("volume-delete");
    expect(
      (await listOwnerCloudVolumes(owner)).map((v) => [v.id, v.state]),
    ).toEqual([[home.id, "deleting"]]);
    // again: a no-op
    expect(
      await deleteKeptCloudVolume({
        id: home.id,
        owner_account_id: owner,
        idempotency_key: "mine-again",
      }),
    ).toEqual({ found: true, shredded: false });
  });

  test("cleanup waits for the server, retries locked objects daily, then removes the row", async () => {
    const owner = randomUUID();
    const bucket = new FakeBucket();
    const { vm_id, volumes } = await vmWithVolumes(owner);
    const [home] = volumes;
    bucket.add(home.id);
    const unrelated = `vols/${randomUUID()}/HEAD`;
    bucket.objects.add(unrelated);
    await recordVmDeletion({
      vm_id,
      cloud_home: "delete",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "del",
    });
    // the VM's server may still write: nothing is claimed
    expect(await cleanupDeletedCloudVolumes({ store: bucket.factory })).toEqual(
      [],
    );
    await vmDeleted(vm_id);

    const first = await cleanupDeletedCloudVolumes({ store: bucket.factory });
    expect(first).toEqual([
      { id: home.id, outcome: "locked", deleted: 2, locked: 1 },
    ]);
    expect([...bucket.objects].sort()).toEqual(
      [`lock/vols/${home.id}/repo/keys/k1`, unrelated].sort(),
    );
    expect(bucket.closed).toBe(1);
    let r = await row(home.id);
    expect(r.state).toBe("deleting");
    expect(r.cleanup_attempts).toBe(1);
    expect(r.cleanup_error).toMatch(/locked.*7 days.*retried daily/);
    const { rows } = await pool.query(
      "SELECT cleanup_next_at - NOW() > interval '23 hours' AS later FROM compute_cloud_volumes WHERE id=$1",
      [home.id],
    );
    expect(rows[0].later).toBe(true);
    // not before then
    expect(await cleanupDeletedCloudVolumes({ store: bucket.factory })).toEqual(
      [],
    );
    expect(
      (await listOwnerCloudVolumes(owner)).find((v) => v.id === home.id),
    ).toMatchObject({ state: "deleting", cleanup_error: expect.any(String) });

    // a day later the lock has expired
    await pool.query(
      "UPDATE compute_cloud_volumes SET cleanup_next_at=NOW() - interval '1 second' WHERE id=$1",
      [home.id],
    );
    bucket.locked.clear();
    expect(await cleanupDeletedCloudVolumes({ store: bucket.factory })).toEqual(
      [{ id: home.id, outcome: "purged", deleted: 1 }],
    );
    expect(await row(home.id)).toBeUndefined();
    expect([...bucket.objects]).toEqual([unrelated]);
    expect((await events(home.id)).map((e) => e.action)).toEqual([
      "cloud_home_volume_deleted",
      "cloud_home_volume_purged",
    ]);
    expect(await listOwnerCloudVolumes(owner)).toEqual([]);
  });

  test("a failed cleanup pass (e.g. no credential) is retried after an hour", async () => {
    const owner = randomUUID();
    const bucket = new FakeBucket();
    const { vm_id, volumes } = await vmWithVolumes(owner);
    const [home] = volumes;
    bucket.add(home.id, false);
    await recordVmDeletion({
      vm_id,
      cloud_home: "delete",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "del",
    });
    await vmDeleted(vm_id);
    bucket.failNext = new Error(
      "mint failed: https://AKID:hunter2@acct.r2.cloudflarestorage.com/x",
    );
    const [failed] = await cleanupDeletedCloudVolumes({
      store: bucket.factory,
    });
    expect(failed).toMatchObject({ id: home.id, outcome: "error" });
    const r = await row(home.id);
    expect(r.cleanup_error).not.toContain("hunter2");
    const { rows } = await pool.query(
      `SELECT cleanup_next_at - NOW() BETWEEN interval '50 minutes'
              AND interval '61 minutes' AS hour FROM compute_cloud_volumes
        WHERE id=$1`,
      [home.id],
    );
    expect(rows[0].hour).toBe(true);
    await pool.query(
      "UPDATE compute_cloud_volumes SET cleanup_next_at=NOW() - interval '1 second' WHERE id=$1",
      [home.id],
    );
    expect(await cleanupDeletedCloudVolumes({ store: bucket.factory })).toEqual(
      [{ id: home.id, outcome: "purged", deleted: 3 }],
    );
  });

  test("account deletion shreds every volume the account owns, attached, kept or stopped", async () => {
    const owner = randomUUID();
    const other = randomUUID();
    const running = await vmWithVolumes(owner, { roles: ["home", "ckpt"] });
    const stopped = await vmWithVolumes(owner, { state: "stopped" });
    await pool.query(
      "UPDATE compute_vms SET desired_state='stopped' WHERE id=$1",
      [stopped.vm_id],
    );
    const kept = await vmWithVolumes(owner);
    await recordVmDeletion({
      vm_id: kept.vm_id,
      cloud_home: "keep",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "keep",
    });
    await vmDeleted(kept.vm_id);
    const someoneElse = await vmWithVolumes(other);
    const admin = randomUUID();

    const client = await pool.connect();
    let shredded;
    try {
      await client.query("BEGIN");
      shredded = await shredAccountCloudVolumes(client, {
        account_id: owner,
        actor_account_id: admin,
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const mine = [...running.volumes, ...stopped.volumes, ...kept.volumes].map(
      (v) => v.id,
    );
    expect(shredded.map((v) => v.id).sort()).toEqual([...mine].sort());
    for (const id of mine) {
      const r = await row(id);
      expect(r.password_encrypted).toBeNull();
      expect(r.delete_reason).toBe("account-delete");
      expect(r.delete_requested_by).toBe(admin);
    }
    expect(await getCloudVolumePassword(someoneElse.volumes[0])).toBeTruthy();

    // cleaned up where no server can write: the stopped VM's and the kept
    // one now; the running VM's once it is gone
    const bucket = new FakeBucket();
    for (const id of mine) bucket.add(id, false);
    const outcomes = await cleanupDeletedCloudVolumes({
      store: bucket.factory,
    });
    expect(outcomes.map((o) => o.id).sort()).toEqual(
      [stopped.volumes[0].id, kept.volumes[0].id].sort(),
    );
    expect(outcomes.every((o) => o.outcome === "purged")).toBe(true);
    await vmDeleted(running.vm_id);
    expect(
      (await cleanupDeletedCloudVolumes({ store: bucket.factory }))
        .map((o) => o.id)
        .sort(),
    ).toEqual(running.volumes.map((v) => v.id).sort());
    expect(bucket.objects.size).toBe(0);
  });
});
