/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

// Opt-in real PostgreSQL test (COCALC_TEST_MANAGED_POSTGRES_DB): deleting a
// cloud /home volume crypto-shreds it in the decision's own transaction,
// and the durable cleanup removes its R2 objects (a fake store here),
// retrying a pass R2 refused (an error, recorded) until none is left.
// (CI: a throwaway server where the image has PostgreSQL)
const database = managedPostgresTestDatabase("cloud_home_deletion_test");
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
  default: () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  }),
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));
jest.mock("../funding/resource-notices", () => ({
  sendComputeResourceNotice: async () => {
    throw new Error("pass notify in tests");
  },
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
import { renewKeptCloudVolume } from "./deletion";
import { maintainKeptCloudVolumes } from "./expiry";
import { rollMeterDays } from "./meter";
import { ensureCloudVolume, getCloudVolumePassword } from "./volumes";
import { updateComputeVm, updateComputeVmIf } from "../db";
import { METER_TEST_DDL } from "./test/meter-schema";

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
      // as every bay's pool: sessions in UTC (database/pool)
      options: `-c search_path=${schema} -c statement_timeout=15000 -c timezone=UTC`,
    });
    // as created from util/db-schema/compute-cloud-volumes.ts and
    // compute-resource-events.ts
    await pool.query(`
      CREATE TABLE compute_cloud_volumes(
        id uuid PRIMARY KEY, vm_id uuid, owner_account_id uuid,
        owning_bay_id varchar(64), role varchar(16), bucket text, region varchar(16),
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
        push_skipped_since timestamp, stored_bytes bigint,
        pushed_bytes_since_measured bigint, save_request_seq bigint,
        save_done_seq bigint, save_done_ok boolean, detached_from_vm_id uuid,
        detached_at timestamp, delete_requested_at timestamp,
        delete_requested_by uuid, delete_reason varchar(32),
        cleanup_attempts integer, cleanup_next_at timestamp,
        cleanup_error text, expires_at timestamp, kept_by varchar(16),
        expiry_notified_days integer, kept_reminded_at timestamp);
      CREATE UNIQUE INDEX ON compute_cloud_volumes (vm_id, role);
      CREATE TABLE compute_vms(id uuid PRIMARY KEY, name text, state text,
        desired_state text, metadata jsonb,
        instance_generation bigint DEFAULT 1, deleted_at timestamp,
        updated_at timestamp, owner_account_id uuid, error text,
        ready_at timestamp, stopped_at timestamp);
      CREATE TABLE accounts(account_id uuid PRIMARY KEY, deleted boolean);
      CREATE TABLE compute_resource_events(id uuid PRIMARY KEY,
        resource_kind text, resource_id uuid, owner_account_id uuid,
        project_id uuid, actor_account_id uuid, actor_kind text,
        action text, idempotency_key text, old_state text, new_state text,
        status text, details jsonb, created_at timestamp);
    `);
    await pool.query(METER_TEST_DDL);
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
          placement: async () => ({ bucket: "vm-home", region: "enam" }),
          instance: `${vm_id}:g1`,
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

  test("the owner's keep, decided while a start restores, survives the worker's writes from its older copy", async () => {
    const owner = randomUUID();
    const { vm_id, volumes } = await vmWithVolumes(owner, {
      state: "starting",
    });
    const [home] = volumes;
    // the worker read the VM before restoring /home
    const copy = (
      await pool.query("SELECT * FROM compute_vms WHERE id=$1", [vm_id])
    ).rows[0];
    // meanwhile the owner deletes the VM, keeping its /home
    await recordVmDeletion({
      vm_id,
      cloud_home: "keep",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "keep",
    });
    // the start's ready transition is fenced: not applied
    const marked = await updateComputeVmIf(
      vm_id,
      {
        state: "ready",
        metadata: { ...copy.metadata, runtime: { instance: "x" } },
      },
      (latest) => latest.desired_state === "running",
    );
    expect(marked).toMatchObject({ skipped: true });
    expect(marked.vm?.state).toBe("deleting");
    // and any write of the older copy's metadata (e.g. a failed start
    // stopping the VM) keeps the decision and the deletion
    await updateComputeVm(vm_id, {
      metadata: { ...copy.metadata, runtime: { instance: "x" } },
      desired_state: "stopped",
      state: "stopped",
      error: "start failed",
    });
    const vm = (
      await pool.query("SELECT * FROM compute_vms WHERE id=$1", [vm_id])
    ).rows[0];
    expect(vm.metadata).toMatchObject({
      cloud_home: true,
      cloud_home_on_delete: "keep",
      runtime: { instance: "x" },
    });
    expect(vm.desired_state).toBe("deleted");
    // so a conflicting delete is still refused, and the kept copy stays
    await expect(
      recordVmDeletion({
        vm_id,
        cloud_home: "delete",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "delete",
      }),
    ).rejects.toThrow(/already being deleted with its \/home kept/);
    expect((await row(home.id)).password_encrypted).not.toBeNull();
    // (a VM still meant to run is marked ready as before)
    const other = await vmWithVolumes(owner, { state: "starting" });
    expect(
      await updateComputeVmIf(
        other.vm_id,
        { state: "ready" },
        (latest) => latest.desired_state === "running",
      ),
    ).toMatchObject({ vm: { state: "ready" } });
  });

  test("a VM's /home disposition is decided once: the same request is a no-op, a different one is refused", async () => {
    const owner = randomUUID();
    const { vm_id, volumes } = await vmWithVolumes(owner);
    const [home] = volumes;
    const keep = (key: string) =>
      recordVmDeletion({
        vm_id,
        cloud_home: "keep",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: key,
      });
    const first = await keep("k1");
    expect(first.replay).toBe(false);
    expect(first.vm.metadata.cloud_home_on_delete).toBe("keep");
    const replay = await keep("k1");
    expect(replay.replay).toBe(true);
    // a retry with the same key but the other choice, and another request
    for (const key of ["k1", "k2"]) {
      await expect(
        recordVmDeletion({
          vm_id,
          cloud_home: "delete",
          actor_account_id: owner,
          actor_kind: "account",
          idempotency_key: key,
        }),
      ).rejects.toThrow(/already being deleted with its \/home kept/);
    }
    // still kept, readable, with one kept event and no deleted one
    expect((await row(home.id)).state).toBe("new");
    expect(await getCloudVolumePassword(home)).toBeTruthy();
    expect((await events(home.id)).map((e) => e.action)).toEqual([
      "cloud_home_volume_kept",
    ]);
    // the other way round
    const other = await vmWithVolumes(owner);
    await recordVmDeletion({
      vm_id: other.vm_id,
      cloud_home: "delete",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "d1",
    });
    await expect(
      recordVmDeletion({
        vm_id: other.vm_id,
        cloud_home: "keep",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "d1",
      }),
    ).rejects.toThrow(/already being deleted together with its \/home/);
  });

  test("two different decisions racing: exactly one is recorded", async () => {
    const owner = randomUUID();
    const { vm_id, volumes } = await vmWithVolumes(owner);
    const results = await Promise.allSettled(
      (["keep", "delete"] as const).map((cloud_home) =>
        recordVmDeletion({
          vm_id,
          cloud_home,
          actor_account_id: owner,
          actor_kind: "account",
          idempotency_key: "same-key",
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const actions = (await events(volumes[0].id)).map((e) => e.action);
    expect(actions).toHaveLength(1);
    expect(["cloud_home_volume_kept", "cloud_home_volume_deleted"]).toContain(
      actions[0],
    );
  });

  describe("a first volume and the VM's deletion are serialized", () => {
    async function startingVm(owner: string) {
      const vm_id = randomUUID();
      await pool.query(
        `INSERT INTO compute_vms(id, name, state, desired_state, metadata, owner_account_id)
         VALUES ($1, 'v', 'starting', 'running', '{"cloud_home": true}', $2)`,
        [vm_id, owner],
      );
      return vm_id;
    }
    const firstVolume = (vm_id: string, owner: string) =>
      ensureCloudVolume({
        vm_id,
        owner_account_id: owner,
        owning_bay_id: "bay-0",
        role: "home",
        placement: async () => ({ bucket: "vm-home", region: "enam" }),
        instance: `${vm_id}:g1`,
      });
    const deleteHome = (vm_id: string, owner: string) =>
      recordVmDeletion({
        vm_id,
        cloud_home: "delete",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "del",
      });
    const volumesOf = async (vm_id: string) =>
      (
        await pool.query(
          "SELECT state, password_encrypted FROM compute_cloud_volumes WHERE vm_id=$1",
          [vm_id],
        )
      ).rows;

    test("deleted first: a restore still in flight creates no volume", async () => {
      const owner = randomUUID();
      const vm_id = await startingVm(owner);
      await deleteHome(vm_id, owner);
      await expect(firstVolume(vm_id, owner)).rejects.toThrow(
        /not creating its cloud \/home: the VM is being deleted/,
      );
      expect(await volumesOf(vm_id)).toEqual([]);
      // after the server is gone: nothing kept for the owner
      await vmDeleted(vm_id);
      expect(await listOwnerCloudVolumes(owner)).toEqual([]);
    });

    test("created first: the deletion then shreds it", async () => {
      const owner = randomUUID();
      const vm_id = await startingVm(owner);
      await firstVolume(vm_id, owner);
      await deleteHome(vm_id, owner);
      expect(await volumesOf(vm_id)).toEqual([
        { state: "deleting", password_encrypted: null },
      ]);
    });

    test("racing on the VM's lock: never a readable volume of a VM whose /home was deleted", async () => {
      for (let i = 0; i < 4; i++) {
        const owner = randomUUID();
        const vm_id = await startingVm(owner);
        const ops =
          i % 2
            ? [firstVolume(vm_id, owner), deleteHome(vm_id, owner)]
            : [deleteHome(vm_id, owner), firstVolume(vm_id, owner)];
        await Promise.allSettled(ops);
        for (const v of await volumesOf(vm_id)) {
          expect(v).toEqual({ state: "deleting", password_encrypted: null });
        }
      }
    });

    test("not for a VM no longer meant to run this server, or of a deleted account", async () => {
      const owner = randomUUID();
      const vm_id = await startingVm(owner);
      // a later instance runs now
      await pool.query(
        "UPDATE compute_vms SET instance_generation=2 WHERE id=$1",
        [vm_id],
      );
      await expect(firstVolume(vm_id, owner)).rejects.toThrow(
        /no longer meant to run this server/,
      );
      await pool.query(
        "UPDATE compute_vms SET instance_generation=1 WHERE id=$1",
        [vm_id],
      );
      await pool.query(
        "INSERT INTO accounts(account_id, deleted) VALUES ($1, true)",
        [owner],
      );
      await expect(firstVolume(vm_id, owner)).rejects.toThrow(
        /account is deleted/,
      );
      expect(await volumesOf(vm_id)).toEqual([]);
    });
  });

  test("deleting a volume retires its credentials that haven't expired (they stay valid until their expiry)", async () => {
    const owner = randomUUID();
    const { vm_id, volumes } = await vmWithVolumes(owner);
    const [home] = volumes;
    const minted = (credential_id: string, expires_at: Date) =>
      pool.query(
        `INSERT INTO compute_resource_events (id, resource_kind, resource_id,
           owner_account_id, actor_kind, action, idempotency_key, status,
           details, created_at)
         VALUES ($1, 'cloud_volume', $2, $3, 'system',
                 'cloud_home_credential_minted', $4, 'success', $5, NOW())`,
        [
          randomUUID(),
          home.id,
          owner,
          `cloud-home-credential:mint:${credential_id}`,
          {
            vm_id,
            role: "home",
            reason: "refresh",
            permission: "object-read-write",
            credential_id,
            expires_at: expires_at.toISOString(),
          },
        ],
      );
    await minted("live1", new Date(Date.now() + 3600_000));
    await minted("expired1", new Date(Date.now() - 60_000));
    await recordVmDeletion({
      vm_id,
      cloud_home: "delete",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "del",
    });
    const retired = (await events(home.id)).filter(
      (e) => e.action === "cloud_home_credential_retired",
    );
    expect(retired).toHaveLength(1);
    expect(retired[0].details).toMatchObject({
      credential_id: "live1",
      reason: "shred",
    });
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

  test("cleanup waits for the server, retries a delete R2 refused as an error (hourly, recorded), then removes the row", async () => {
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
    // (no Object Lock on cloud /home: a refusal is an error, not a wait)
    expect(first).toEqual([
      {
        id: home.id,
        outcome: "error",
        deleted: 2,
        error:
          "1 object(s) still in storage: 1 delete(s) refused by R2 (409); retried",
      },
    ]);
    expect([...bucket.objects].sort()).toEqual(
      [`lock/vols/${home.id}/repo/keys/k1`, unrelated].sort(),
    );
    expect(bucket.closed).toBe(1);
    let r = await row(home.id);
    expect(r.state).toBe("deleting");
    expect(r.cleanup_attempts).toBe(1);
    expect(r.cleanup_error).toMatch(/refused by R2 \(409\); retried/);
    expect(r.cleanup_error).not.toMatch(/7 days|lock/i);
    const { rows } = await pool.query(
      "SELECT cleanup_next_at - NOW() BETWEEN interval '50 minutes' AND interval '61 minutes' AS later FROM compute_cloud_volumes WHERE id=$1",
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

    // an hour later R2 accepts it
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

  test("an empty volume's row stays until its last credential expired, then storage is checked again", async () => {
    const owner = randomUUID();
    const bucket = new FakeBucket();
    const { vm_id, volumes } = await vmWithVolumes(owner);
    const [home] = volumes;
    bucket.add(home.id, false);
    const minted = (reason: string, expires_at: Date) =>
      pool.query(
        `INSERT INTO compute_resource_events (id, resource_kind, resource_id,
           owner_account_id, actor_kind, action, idempotency_key, status,
           details, created_at)
         VALUES ($1, 'cloud_volume', $2, $3, 'system',
                 'cloud_home_credential_minted', $5, 'success', $4, NOW())`,
        [
          randomUUID(),
          home.id,
          owner,
          { vm_id, role: "home", reason, expires_at: expires_at.toISOString() },
          `mint:${randomUUID()}`,
        ],
      );
    // the hub's HEAD check minted a credential just before the shred; the
    // cleanup's own credential doesn't count
    await minted("verify", new Date(Date.now() + 10 * 60_000));
    await minted("delete", new Date(Date.now() + 60 * 60_000));
    await recordVmDeletion({
      vm_id,
      cloud_home: "delete",
      actor_account_id: owner,
      actor_kind: "account",
      idempotency_key: "del",
    });
    await vmDeleted(vm_id);
    const [first] = await cleanupDeletedCloudVolumes({ store: bucket.factory });
    expect(first).toMatchObject({
      id: home.id,
      outcome: "waiting",
      deleted: 3,
    });
    expect(await row(home.id)).toMatchObject({ state: "deleting" });
    const { rows } = await pool.query(
      `SELECT cleanup_next_at - NOW() BETWEEN interval '11 minutes'
              AND interval '13 minutes' AS soon FROM compute_cloud_volumes
        WHERE id=$1`,
      [home.id],
    );
    expect(rows[0].soon).toBe(true);
    // the raced run wrote an object meanwhile; then its credential expired
    bucket.objects.add(`vols/${home.id}/snapshots/late`);
    await pool.query(
      `UPDATE compute_resource_events
          SET details = jsonb_set(details, '{expires_at}', to_jsonb((NOW() - interval '1 minute')::text))
        WHERE resource_id=$1 AND details->>'reason'='verify'`,
      [home.id],
    );
    await pool.query(
      "UPDATE compute_cloud_volumes SET cleanup_next_at=NOW() - interval '1 second' WHERE id=$1",
      [home.id],
    );
    expect(await cleanupDeletedCloudVolumes({ store: bucket.factory })).toEqual(
      [{ id: home.id, outcome: "purged", deleted: 1 }],
    );
    expect(await row(home.id)).toBeUndefined();
    expect([...bucket.objects]).toEqual([]);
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

  describe("the storage meter's ledger at Keep and at the purge", () => {
    /** the volume's day rows, days relative to today (UTC) */
    const meterDays = async (id: string) =>
      (
        await pool.query(
          `SELECT (day - (NOW() AT TIME ZONE 'UTC')::date) AS d,
                  max_bytes::int AS max, closing_bytes::int AS closing, kept
             FROM compute_cloud_volume_storage_days WHERE volume_id=$1
            ORDER BY day`,
          [id],
        )
      ).rows.map((r) => ({ ...r, d: Number(r.d) }));
    const dayRow = (id: string, daysAgo: number, bytes: number) =>
      pool.query(
        `INSERT INTO compute_cloud_volume_storage_days
           (volume_id, day, max_bytes, closing_bytes, kept, updated_at)
         VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date - $2::int, $3, $3,
                 false, NOW())`,
        [id, daysAgo, bytes],
      );
    async function deleted(choice: "keep" | "delete", existingRow: boolean) {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      const [home] = volumes;
      await pool.query(
        "UPDATE compute_cloud_volumes SET stored_bytes=500 WHERE id=$1",
        [home.id],
      );
      if (existingRow) await dayRow(home.id, 0, 400);
      await recordVmDeletion({
        vm_id,
        cloud_home: choice,
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: `del-${choice}`,
      });
      await vmDeleted(vm_id);
      return home;
    }

    test.each([false, true])(
      "Keep is recorded on its day: today's row is kept, billed to the owner (an existing row: %s)",
      async (existingRow) => {
        const home = await deleted("keep", existingRow);
        expect((await row(home.id)).kept_at).not.toBeNull();
        expect(await meterDays(home.id)).toEqual([
          { d: 0, max: 500, closing: 500, kept: true },
        ]);
      },
    );

    test.each([false, true])(
      "a volume deleted with its VM is never kept (an existing row: %s)",
      async (existingRow) => {
        const home = await deleted("delete", existingRow);
        const r = await row(home.id);
        expect(r.kept_at).toBeNull();
        // the shred kept the deletion day's size on the volume, without
        // touching the day table...
        expect(Object.values(r.meter_pending)).toEqual([
          { max: 500, closing: 500, measured: null },
        ]);
        expect(await meterDays(home.id)).toEqual(
          existingRow ? [{ d: 0, max: 400, closing: 400, kept: false }] : [],
        );
        // ...written after it committed (also when nothing was metered
        // before), not kept
        await rollMeterDays();
        expect(await meterDays(home.id)).toEqual([
          { d: 0, max: 500, closing: 500, kept: false },
        ]);
        expect((await row(home.id)).meter_pending).toBeNull();
      },
    );

    test("the shred never waits for the day table: its locks held, the key is destroyed at once; the day is written after", async () => {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      const [home] = volumes;
      await recordVmDeletion({
        vm_id,
        cloud_home: "keep",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "keep-locked",
      });
      await vmDeleted(vm_id);
      // today's row, and a higher peak (with a measurement) still pending
      await dayRow(home.id, 0, 250);
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET stored_bytes=300,
                meter_pending=jsonb_build_object(
                  ((NOW() AT TIME ZONE 'UTC')::date)::text,
                  jsonb_build_object('max', 900, 'closing', 350,
                                     'measured', 270))
          WHERE id=$1`,
        [home.id],
      );
      // another session holds every day row of the volume
      const locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        const locked = await locker.query(
          `SELECT 1 FROM compute_cloud_volume_storage_days
            WHERE volume_id=$1 FOR UPDATE`,
          [home.id],
        );
        // the day row really is locked
        expect(locked.rowCount).toBe(1);
        const deleter = await pool.connect();
        const started = Date.now();
        try {
          await deleter.query("BEGIN");
          // anything touching the locked row would wait this long (the
          // earlier version did: ~3 s, failing the bound below)
          await deleter.query("SET LOCAL lock_timeout = '3s'");
          await shredAccountCloudVolumes(deleter, {
            account_id: owner,
            actor_account_id: null,
          });
          await deleter.query("COMMIT");
        } finally {
          deleter.release();
        }
        expect(Date.now() - started).toBeLessThan(1_000);
        // committed while the day rows are still locked
        const r = await row(home.id);
        expect(r.state).toBe("deleting");
        expect(r.password_encrypted).toBeNull();
        // the pending peak and measurement are kept; the closing is the
        // size at deletion
        expect(Object.values(r.meter_pending)).toEqual([
          { max: 900, closing: 300, measured: 270 },
        ]);
        // the locked day row is untouched
        expect(await meterDays(home.id)).toEqual([
          { d: 0, max: 250, closing: 250, kept: false },
        ]);
      } finally {
        await locker.query("COMMIT");
        locker.release();
      }
      // released: written once, through the deletion day
      await rollMeterDays();
      await rollMeterDays();
      expect(await meterDays(home.id)).toEqual([
        { d: 0, max: 900, closing: 300, kept: true },
      ]);
      const { rows: measured } = await pool.query(
        `SELECT measured_bytes::int AS m FROM compute_cloud_volume_storage_days
          WHERE volume_id=$1`,
        [home.id],
      );
      expect(measured).toEqual([{ m: 270 }]);
      expect((await row(home.id)).meter_pending).toBeNull();
    });

    test("a volume kept before kept_at existed, deleted later: its kept days stay kept through the purge", async () => {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      const [home] = volumes;
      await recordVmDeletion({
        vm_id,
        cloud_home: "keep",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "keep-legacy",
      });
      await vmDeleted(vm_id);
      // as before kept_at: kept 3 days ago, a kept row 2 days ago
      await pool.query(
        "DELETE FROM compute_cloud_volume_storage_days WHERE volume_id=$1",
        [home.id],
      );
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET kept_at=NULL, detached_at=NOW() - interval '3 days',
                stored_bytes=200
          WHERE id=$1`,
        [home.id],
      );
      await pool.query(
        `INSERT INTO compute_cloud_volume_storage_days
           (volume_id, day, max_bytes, closing_bytes, kept, updated_at)
         VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date - 2, 200, 200, true,
                 NOW())`,
        [home.id],
      );
      expect(
        await deleteKeptCloudVolume({
          id: home.id,
          owner_account_id: owner,
          idempotency_key: "del-legacy",
        }),
      ).toEqual({ found: true, shredded: true });
      const bucket = new FakeBucket();
      await cleanupDeletedCloudVolumes({ store: bucket.factory });
      expect(await row(home.id)).toBeUndefined();
      expect(await meterDays(home.id)).toEqual([
        { d: -2, max: 200, closing: 200, kept: true },
        { d: -1, max: 200, closing: 200, kept: true },
        { d: 0, max: 200, closing: 200, kept: true },
      ]);
    });

    test("Keep at size 0 still marks the day kept (no empty days are made)", async () => {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      const [home] = volumes;
      // the day's peak was 110; it is empty now
      await dayRow(home.id, 0, 110);
      await pool.query(
        "UPDATE compute_cloud_volumes SET stored_bytes=0 WHERE id=$1",
        [home.id],
      );
      await recordVmDeletion({
        vm_id,
        cloud_home: "keep",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "keep-zero",
      });
      await vmDeleted(vm_id);
      expect(await meterDays(home.id)).toEqual([
        { d: 0, max: 110, closing: 0, kept: true },
      ]);
    });

    test("a volume never metered, deleted with its VM and purged before any rollover: its deletion day is metered", async () => {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      const [home] = volumes;
      await pool.query(
        "UPDATE compute_cloud_volumes SET stored_bytes=110 WHERE id=$1",
        [home.id],
      );
      await recordVmDeletion({
        vm_id,
        cloud_home: "delete",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "del-legacy-estimate",
      });
      await vmDeleted(vm_id);
      const bucket = new FakeBucket();
      await cleanupDeletedCloudVolumes({ store: bucket.factory });
      expect(await row(home.id)).toBeUndefined();
      // no history is invented: only the deletion day
      expect(await meterDays(home.id)).toEqual([
        { d: 0, max: 110, closing: 110, kept: false },
      ]);
    });

    test("the purge completes the ledger first: quiet days and pending events through the deletion day", async () => {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      const [home] = volumes;
      await recordVmDeletion({
        vm_id,
        cloud_home: "delete",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "del-purge",
      });
      await vmDeleted(vm_id);
      // deletion requested 2 days ago; the last row 4 days ago; an event
      // 3 days ago that wasn't written
      await dayRow(home.id, 4, 300);
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET delete_requested_at=NOW() - interval '2 days',
                meter_pending=jsonb_build_object(
                  ((NOW() AT TIME ZONE 'UTC')::date - 3)::text,
                  jsonb_build_object('max', 350, 'closing', 320,
                                     'measured', NULL))
          WHERE id=$1`,
        [home.id],
      );
      const bucket = new FakeBucket();
      expect(
        await cleanupDeletedCloudVolumes({ store: bucket.factory }),
      ).toEqual([{ id: home.id, outcome: "purged", deleted: 0 }]);
      expect(await row(home.id)).toBeUndefined();
      expect(await meterDays(home.id)).toEqual([
        { d: -4, max: 300, closing: 300, kept: false },
        { d: -3, max: 350, closing: 320, kept: false },
        { d: -2, max: 320, closing: 320, kept: false },
      ]);
    });
  });

  describe("kept volumes never expire; their owners are reminded", () => {
    const DAY = 24 * 3600_000;
    const notices: any[] = [];
    const notify = async (n: any) => {
      notices.push(n);
    };
    beforeEach(() => {
      notices.length = 0;
    });
    /** seconds since a timestamp column (in SQL: the test's own time zone
     * doesn't matter) */
    const secondsAgo = async (id: string, column: string) =>
      Number(
        (
          await pool.query(
            `SELECT EXTRACT(EPOCH FROM (NOW() AT TIME ZONE 'UTC') - ${column}) AS s
               FROM compute_cloud_volumes WHERE id=$1`,
            [id],
          )
        ).rows[0].s,
      );
    /** time passing since the volume was kept (or last reminded) */
    const keptDaysAgo = (id: string, days: number) =>
      pool.query(
        `UPDATE compute_cloud_volumes
            SET detached_at=NOW() - ($2::float * interval '1 day'),
                kept_reminded_at=CASE WHEN kept_reminded_at IS NULL THEN NULL
                  ELSE NOW() - ($2::float * interval '1 day') END
          WHERE id=$1`,
        [id, days],
      );

    test("no expiry, whether the owner kept it or the system deleted the VM", async () => {
      const owner = randomUUID();
      const mine = await vmWithVolumes(owner);
      await recordVmDeletion({
        vm_id: mine.vm_id,
        cloud_home: "keep",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "keep",
      });
      let r = await row(mine.volumes[0].id);
      expect(r.kept_by).toBe("owner");
      expect(r.expires_at).toBeNull();
      expect((await events(mine.volumes[0].id))[0].details).toMatchObject({
        kept_by: "owner",
      });
      await vmDeleted(mine.vm_id);
      expect((await row(mine.volumes[0].id)).expires_at).toBeNull();

      // the system deleted this VM (lease, billing): nobody chose Keep
      const system = await vmWithVolumes(owner);
      await pool.query(
        "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
        [system.vm_id],
      );
      await vmDeleted(system.vm_id);
      r = await row(system.volumes[0].id);
      expect(r.kept_by).toBe("system");
      expect(r.expires_at).toBeNull();
      const listed = await listOwnerCloudVolumes(owner);
      expect(listed.map((v) => v.id).sort()).toEqual(
        [mine.volumes[0].id, system.volumes[0].id].sort(),
      );
      expect(
        listed.every((v) => v.expires_at === null && v.renew_days === null),
      ).toBe(true);
    });

    test("detaching clears a legacy expiry and its notice mark", async () => {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET expires_at=NOW() + interval '3 days', expiry_notified_days=7
          WHERE id=$1`,
        [volumes[0].id],
      );
      await pool.query(
        "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
        [vm_id],
      );
      await vmDeleted(vm_id);
      const r = await row(volumes[0].id);
      expect(r.expires_at).toBeNull();
      expect(r.expiry_notified_days).toBeNull();
    });

    test("the owner's list is paged by cursor, newest first, and a volume can be looked up by id", async () => {
      const owner = randomUUID();
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const { vm_id, volumes } = await vmWithVolumes(owner);
        await pool.query(
          "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
          [vm_id],
        );
        await vmDeleted(vm_id);
        // distinct times, and two with the same time (ordered by id)
        await pool.query(
          `UPDATE compute_cloud_volumes
              SET detached_at=TIMESTAMP '2026-12-01 00:00:00.123456'
                             + ($2::int * interval '1 hour')
            WHERE id=$1`,
          [volumes[0].id, i < 2 ? 0 : i],
        );
        ids.push(volumes[0].id);
      }
      const everything = await listOwnerCloudVolumes(owner);
      expect(everything).toHaveLength(5);
      const pages: string[] = [];
      let after: string | undefined;
      for (;;) {
        const page = await listOwnerCloudVolumes(owner, { after, limit: 2 });
        pages.push(...page.map((v) => v.id));
        if (page.length < 2) break;
        after = page[page.length - 1].cursor;
      }
      // every volume once, in the same order as one big page
      expect(pages).toEqual(everything.map((v) => v.id));
      expect(new Set(pages).size).toBe(5);
      // newest first; the two at the same time by id
      expect(pages.slice(0, 3)).toEqual([ids[4], ids[3], ids[2]]);
      expect(pages.slice(3)).toEqual([ids[0], ids[1]].sort());
      // by id: just that one; another owner's: nothing
      expect(
        (await listOwnerCloudVolumes(owner, { id: ids[1] })).map((v) => v.id),
      ).toEqual([ids[1]]);
      expect(await listOwnerCloudVolumes(randomUUID(), { id: ids[1] })).toEqual(
        [],
      );
      await expect(
        listOwnerCloudVolumes(owner, { after: "not a cursor" }),
      ).rejects.toThrow(/invalid cloud volume list cursor/);
      // the cursor's time is UTC, to the microsecond
      expect(everything[0].cursor).toBe(`2026-12-01T04:00:00.123456|${ids[4]}`);
      // a session in another time zone reads the stored times as its local
      // time: the cursor is still in UTC, and paging still works
      const utcPool = pool;
      const database = (pool as any).options.database;
      const schemaPath = `${(pool as any).options.options}`.match(
        /search_path=(\S+)/,
      )![1];
      const eastern = new Pool({
        database,
        max: 1,
        options: `-c search_path=${schemaPath} -c timezone=America/New_York`,
      });
      try {
        pool = eastern;
        const first = await listOwnerCloudVolumes(owner, { limit: 1 });
        expect(first[0].cursor).toBe(`2026-12-01T09:00:00.123456|${ids[4]}`);
        const next = await listOwnerCloudVolumes(owner, {
          after: first[0].cursor,
          limit: 1,
        });
        expect(next.map((v) => v.id)).toEqual([ids[3]]);
      } finally {
        pool = utcPool;
        await eastern.end();
      }
    });

    test("a legacy expiry is cleared and nothing is deleted, even long past it", async () => {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      const [home] = volumes;
      await pool.query(
        "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
        [vm_id],
      );
      await vmDeleted(vm_id);
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET expires_at=NOW() - interval '10 days', expiry_notified_days=1
          WHERE id=$1`,
        [home.id],
      );
      const { expired } = await maintainKeptCloudVolumes({ notify });
      expect(expired).toEqual([]);
      const r = await row(home.id);
      expect(r.state).not.toBe("deleting");
      expect(r.password_encrypted).toBeTruthy();
      expect(r.expires_at).toBeNull();
      expect(r.expiry_notified_days).toBeNull();
      expect(
        notices.some((n) => n.reason === "cloud_home_volume_expiring"),
      ).toBe(false);
    });

    test("reminders: at once when the system kept it, then every 30 days; once per period; retried on failure", async () => {
      const owner = randomUUID();
      // the owner chose Keep: no reminder until 30 days later
      const mine = await vmWithVolumes(owner);
      await recordVmDeletion({
        vm_id: mine.vm_id,
        cloud_home: "keep",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "keep",
      });
      await vmDeleted(mine.vm_id);
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET stored_bytes=2000000000, pushed_bytes_since_measured=500000000
          WHERE id=$1`,
        [mine.volumes[0].id],
      );
      // the system kept this one: the owner is told at once
      const system = await vmWithVolumes(owner);
      await pool.query(
        "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
        [system.vm_id],
      );
      await vmDeleted(system.vm_id);
      // a live VM's volume: never
      const live = await vmWithVolumes(owner);

      await maintainKeptCloudVolumes({ notify });
      await maintainKeptCloudVolumes({ notify });
      expect(notices.map((n) => n.resource_id)).toEqual([system.volumes[0].id]);
      expect(notices[0]).toMatchObject({
        account_id: owner,
        resource_kind: "cloud_volume",
        action: "delete",
        phase: "completed",
        reason: "cloud_home_volume_kept",
      });

      // 30 days after the owner kept it: reminded, with its size
      notices.length = 0;
      await keptDaysAgo(mine.volumes[0].id, 31);
      await maintainKeptCloudVolumes({ notify });
      await maintainKeptCloudVolumes({ notify });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        resource_id: mine.volumes[0].id,
        stored_bytes: 2500000000,
      });
      expect((await row(mine.volumes[0].id)).kept_reminded_at).not.toBeNull();
      expect(
        (await events(mine.volumes[0].id)).filter(
          (e) => e.action === "cloud_home_volume_kept_reminded",
        ),
      ).toHaveLength(1);

      const firstId = notices[0].id;

      // day 61 (kept 61 days ago, reminded 30 days ago): the second period.
      // Its delivery fails: not marked sent, retried only after a backoff,
      // and the other volumes due are still reached meanwhile.
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET detached_at=NOW() - interval '61 days',
                kept_reminded_at=NOW() - interval '30 days 1 hour'
          WHERE id=$1`,
        [mine.volumes[0].id],
      );
      const other = await vmWithVolumes(owner);
      await recordVmDeletion({
        vm_id: other.vm_id,
        cloud_home: "keep",
        actor_account_id: owner,
        actor_kind: "account",
        idempotency_key: "keep-other",
      });
      await vmDeleted(other.vm_id);
      await keptDaysAgo(other.volumes[0].id, 31);
      notices.length = 0;
      const failed: any[] = [];
      await maintainKeptCloudVolumes({
        notify: async (n: any) => {
          if (n.resource_id === mine.volumes[0].id) {
            failed.push(n);
            throw new Error("account bay unreachable");
          }
          notices.push(n);
        },
      });
      expect(failed).toHaveLength(1);
      expect(notices.map((n) => n.resource_id)).toEqual([other.volumes[0].id]);
      let r = await row(mine.volumes[0].id);
      expect(
        await secondsAgo(mine.volumes[0].id, "kept_reminded_at"),
      ).toBeGreaterThan((29 * DAY) / 1000);
      expect(r.kept_remind_failures).toBe(1);
      expect(
        await secondsAgo(mine.volumes[0].id, "kept_remind_next_at"),
      ).toBeLessThan(0);
      // before the retry time: not tried again
      notices.length = 0;
      await maintainKeptCloudVolumes({ notify });
      expect(notices).toEqual([]);
      // after it: delivered once, with the second period's id (the same id
      // the failed attempt used, so a delivery that did arrive isn't doubled)
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET kept_remind_next_at=NOW() - interval '1 minute' WHERE id=$1`,
        [mine.volumes[0].id],
      );
      await maintainKeptCloudVolumes({ notify });
      await maintainKeptCloudVolumes({ notify });
      expect(notices.map((n) => n.resource_id)).toEqual([mine.volumes[0].id]);
      expect(notices[0].id).toBe(failed[0].id);
      expect(notices[0].id).not.toBe(firstId);
      expect(notices.every((n) => n.resource_id !== live.volumes[0].id)).toBe(
        true,
      );
      r = await row(mine.volumes[0].id);
      expect(
        await secondsAgo(mine.volumes[0].id, "kept_reminded_at"),
      ).toBeLessThan(DAY / 1000);
      expect(r.kept_remind_failures).toBe(0);
      expect(r.kept_remind_next_at).toBeNull();
      expect(
        (await events(mine.volumes[0].id)).filter(
          (e) => e.action === "cloud_home_volume_kept_reminded",
        ),
      ).toHaveLength(2);
    });

    test("renewing (legacy) clears an expiry; a deleted volume can't be", async () => {
      const owner = randomUUID();
      const { vm_id, volumes } = await vmWithVolumes(owner);
      const [home] = volumes;
      await pool.query(
        "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
        [vm_id],
      );
      await vmDeleted(vm_id);
      await pool.query(
        "UPDATE compute_cloud_volumes SET expires_at=NOW() + interval '3 days' WHERE id=$1",
        [home.id],
      );
      expect(
        await renewKeptCloudVolume({
          id: home.id,
          owner_account_id: randomUUID(),
          idempotency_key: "not-mine",
        }),
      ).toEqual({ found: false });
      const renewed = await renewKeptCloudVolume({
        id: home.id,
        owner_account_id: owner,
        idempotency_key: "renew",
      });
      expect(renewed).toEqual({ found: true, expires_at: undefined });
      expect((await row(home.id)).expires_at).toBeNull();
      const renewEvent = (await events(home.id)).find(
        (e) => e.action === "cloud_home_volume_renewed",
      );
      expect(renewEvent?.details?.expires_at).toBeNull();
      expect(
        Date.parse(renewEvent?.details?.previous_expires_at),
      ).toBeGreaterThan(Date.now());
      // once deleted, it can't be renewed
      expect(
        await deleteKeptCloudVolume({
          id: home.id,
          owner_account_id: owner,
          idempotency_key: "delete",
        }),
      ).toMatchObject({ found: true, shredded: true });
      await expect(
        renewKeptCloudVolume({
          id: home.id,
          owner_account_id: owner,
          idempotency_key: "late",
        }),
      ).rejects.toThrow(/already deleted/);
    });

    test("a renewal of a live VM's volume is refused", async () => {
      const owner = randomUUID();
      const { volumes } = await vmWithVolumes(owner);
      await expect(
        renewKeptCloudVolume({
          id: volumes[0].id,
          owner_account_id: owner,
          idempotency_key: "live",
        }),
      ).rejects.toThrow(/doesn't expire/);
    });
  });
});
