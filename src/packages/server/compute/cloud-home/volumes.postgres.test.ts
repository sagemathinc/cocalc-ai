/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

// Opt-in real PostgreSQL test: the push/restore rules are enforced in SQL,
// so they are checked against a real database. The site keyring is a test
// double with real encryption.
// (CI: a throwaway server where the image has PostgreSQL)
const database = managedPostgresTestDatabase("cloud_home_volumes_test");
const describePostgres = database ? describe : describe.skip;
const schema = `cloud_vol_test_${randomUUID().replaceAll("-", "")}`;
let pool: Pool;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
}));
jest.mock("@cocalc/database/settings/secret-settings", () =>
  require("@cocalc/database/settings/secret-settings-test-mock").secretSettingsMock(
    Buffer.alloc(32, 9),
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

import {
  cloudHomeVmsDueForSave,
  flagOverdueCloudHomeSaves,
  SAVE_OVERDUE_MESSAGE,
} from "./lifecycle";
import { cloudHomeStatuses } from "./status";
import { runWithComputeWorkLease } from "../work-lease";
import {
  beginCloudHomeFinalSave,
  blockCloudHomeFinalSave,
  cloudVolumePushAllowed,
  ensureCloudVolume,
  getCloudVolumePassword,
  getVmCloudVolume,
  recordCloudVolumeRepairRequired,
  getVmCloudVolumes,
  recordCloudVolumeInitialized,
  recordCloudVolumePush,
  recordCloudVolumePushFailure,
  recordCloudVolumeRestore,
  recordCloudVolumeUnchangedPush,
  releaseCloudVolumeInstance,
  requestCloudHomeDiscard,
  setCloudVolumeError,
} from "./volumes";

describePostgres("compute_cloud_volumes (real PostgreSQL)", () => {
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
    // as created from util/db-schema/compute-cloud-volumes.ts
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
        push_skipped_since timestamp, repair_required_at timestamp, repair_revision bigint NOT NULL DEFAULT 0, repair_episode_id uuid, stop_blocked_episode_id uuid, restore_failed_episode_id uuid, save_outcomes jsonb, stored_bytes bigint,
        pushed_bytes_since_measured bigint, save_request_seq bigint,
        save_done_seq bigint, save_done_ok boolean);
      CREATE UNIQUE INDEX ON compute_cloud_volumes (vm_id, role);
      CREATE TABLE compute_cloud_volume_repair_alerts(id uuid PRIMARY KEY,
        episode_id uuid, kind text, delivered_at timestamp);
      CREATE TABLE compute_vms(id uuid PRIMARY KEY, state text,
        desired_state text, metadata jsonb,
        instance_generation bigint DEFAULT 1, deleted_at timestamp,
        owner_account_id uuid);
      CREATE TABLE accounts(account_id uuid PRIMARY KEY, deleted boolean);
      CREATE TABLE compute_resource_work(id uuid PRIMARY KEY, state text,
        locked_by text, locked_at timestamp, attempt integer,
        updated_at timestamp, resource_id uuid, action text);
      CREATE TABLE compute_resource_events(id uuid PRIMARY KEY,
        resource_kind text, resource_id uuid, owner_account_id uuid,
        project_id uuid, actor_account_id uuid, actor_kind text,
        action text, idempotency_key text, old_state text, new_state text,
        status text, details jsonb, created_at timestamp);
    `);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  const owner = randomUUID();
  /** the VM's instance ids (the VM row says which generation is current) */
  const i1 = (v: { vm_id: string | null }) => `${v.vm_id}:g1`;
  const i2 = (v: { vm_id: string | null }) => `${v.vm_id}:g2`;
  const setGeneration = (vm_id: string, generation: number) =>
    pool.query("UPDATE compute_vms SET instance_generation=$2 WHERE id=$1", [
      vm_id,
      generation,
    ]);
  async function make(
    vm_id = randomUUID(),
    role: "home" | "ckpt" | "base" = "home",
  ) {
    await pool.query(
      `INSERT INTO compute_vms(id, state, desired_state, metadata)
       VALUES ($1, 'ready', 'running', '{}') ON CONFLICT (id) DO NOTHING`,
      [vm_id],
    );
    return await ensureCloudVolume({
      vm_id,
      owner_account_id: owner,
      owning_bay_id: "bay-0",
      role,
      placement: async () => ({ bucket: "test-bucket", region: "enam" }),
      instance: `${vm_id}:g1`,
    });
  }

  test("one volume per role per VM, even when created concurrently", async () => {
    const vm = randomUUID();
    const [a, b, c] = await Promise.all([make(vm), make(vm), make(vm)]);
    expect(new Set([a.id, b.id, c.id]).size).toBe(1);
    expect(a.state).toBe("new");
    const ckpt = await make(vm, "ckpt");
    expect(ckpt.id).not.toBe(a.id);
    expect((await getVmCloudVolumes(vm)).map((v) => v.role)).toEqual([
      "home",
      "ckpt",
    ]);
  });

  test("the password is encrypted, random, and bound to its row", async () => {
    const v = await make();
    const w = await make();
    const { rows } = await pool.query(
      "SELECT id, password_encrypted FROM compute_cloud_volumes WHERE id = ANY($1)",
      [[v.id, w.id]],
    );
    const pv = await getCloudVolumePassword(v);
    expect(pv).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await getCloudVolumePassword(w)).not.toBe(pv);
    for (const row of rows) expect(row.password_encrypted).not.toContain(pv);
    // a ciphertext copied to another row doesn't decrypt there
    const vEnc = rows.find((r) => r.id === v.id).password_encrypted;
    await pool.query(
      "UPDATE compute_cloud_volumes SET password_encrypted=$2 WHERE id=$1",
      [w.id, vEnc],
    );
    await expect(getCloudVolumePassword(w)).rejects.toThrow();
    // nor under another bay or role
    await expect(
      getCloudVolumePassword({ ...v, owning_bay_id: "bay-1" }),
    ).rejects.toThrow();
  });

  test("a volume is pushed only from the instance whose restore completed", async () => {
    const v = await make();
    // nothing before init and restore
    expect(
      await recordCloudVolumeRestore({
        id: v.id,
        instance: i1(v),
        head_snapshot: null,
        head_generation: null,
      }),
    ).toBe("not-ready");
    await recordCloudVolumeInitialized(v.id);
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: i1(v),
        base_generation: null,
        head_snapshot: "s1",
        head_generation: 1,
        bytes_added: 10,
        duration_ms: 1000,
      }),
    ).toBe("not-restored");
    // an empty repository restored on i1
    expect(
      await recordCloudVolumeRestore({
        id: v.id,
        instance: i1(v),
        head_snapshot: null,
        head_generation: null,
      }),
    ).toBe("recorded");
    let row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(cloudVolumePushAllowed(row, i1(v))).toBe(true);
    expect(cloudVolumePushAllowed(row, i2(v))).toBe(false);
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: i1(v),
        base_generation: null,
        head_snapshot: "s1",
        head_generation: 1,
        bytes_added: 10,
        duration_ms: 1000,
      }),
    ).toBe("recorded");
    // another instance can't record a push
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: i2(v),
        base_generation: 1,
        head_snapshot: "s2",
        head_generation: 2,
        bytes_added: 1,
        duration_ms: 1000,
      }),
    ).toBe("not-restored");
    // after the VM stops, not even i1
    expect(await releaseCloudVolumeInstance(v.vm_id!, i1(v))).toBe(1);
    row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(cloudVolumePushAllowed(row, i1(v))).toBe(false);
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: i1(v),
        base_generation: 1,
        head_snapshot: "s2",
        head_generation: 2,
        bytes_added: 1,
        duration_ms: 1000,
      }),
    ).toBe("not-restored");
    expect(row).toMatchObject({
      head_snapshot: "s1",
      head_generation: 1,
      last_push_bytes: 10,
    });
  });

  test("a push must start from the confirmed HEAD and go forward", async () => {
    const v = await make();
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRestore({
      id: v.id,
      instance: i1(v),
      head_snapshot: null,
      head_generation: null,
    });
    const push = (base: number | null, gen: number) =>
      recordCloudVolumePush({
        id: v.id,
        instance: i1(v),
        base_generation: base,
        head_snapshot: `s${gen}`,
        head_generation: gen,
        bytes_added: 1,
        duration_ms: 1000,
      });
    expect(await push(null, 1)).toBe("recorded");
    expect(await push(1, 2)).toBe("recorded");
    expect(await push(1, 3)).toBe("head-moved"); // stale base
    expect(await push(2, 2)).toBe("head-moved"); // not forward
    expect(await push(2, 1)).toBe("head-moved"); // backwards
    expect((await getVmCloudVolume(v.vm_id!, "home"))!.head_generation).toBe(2);
  });

  test("a restore behind the confirmed HEAD is a rollback: no pushes", async () => {
    const v = await make();
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRestore({
      id: v.id,
      instance: i1(v),
      head_snapshot: null,
      head_generation: null,
    });
    await recordCloudVolumePush({
      id: v.id,
      instance: i1(v),
      base_generation: null,
      head_snapshot: "s5",
      head_generation: 5,
      bytes_added: 1,
      duration_ms: 1000,
    });
    await releaseCloudVolumeInstance(v.vm_id!, i1(v));
    await setGeneration(v.vm_id!, 2);
    for (const [snapshot, gen] of [
      ["s4", 4],
      [null, null],
    ] as const) {
      expect(
        await recordCloudVolumeRestore({
          id: v.id,
          instance: i2(v),
          head_snapshot: snapshot,
          head_generation: gen,
        }),
      ).toBe("head-behind");
    }
    const row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row.restored_instance).toBeNull();
    expect(cloudVolumePushAllowed(row, i2(v))).toBe(false);
    // the same or a newer HEAD is fine
    expect(
      await recordCloudVolumeRestore({
        id: v.id,
        instance: i2(v),
        head_snapshot: "s5",
        head_generation: 5,
      }),
    ).toBe("recorded");
  });

  test("a push records its duration; a failed one its time and a sanitized error", async () => {
    const v = await make();
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRestore({
      id: v.id,
      instance: i1(v),
      head_snapshot: null,
      head_generation: null,
    });
    await recordCloudVolumePush({
      id: v.id,
      instance: i1(v),
      base_generation: null,
      head_snapshot: "s1",
      head_generation: 1,
      bytes_added: 120_000_000,
      duration_ms: 14_321.6,
    });
    let row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row).toMatchObject({
      last_push_bytes: 120_000_000,
      last_push_ms: 14_322,
      last_push_error_at: null,
      error: null,
    });
    const savedAt = row.last_push_at!;
    await recordCloudVolumePushFailure(
      v.id,
      "push to https://user:hunter2@r2.example/vols?X-Amz-Signature=abc failed",
    );
    row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row.last_push_error_at).toBeInstanceOf(Date);
    expect(row.error).toMatch(/failed/);
    expect(row.error).not.toMatch(/hunter2|X-Amz-Signature=abc/);
    // the last successful save is kept
    expect(row.last_push_at).toEqual(savedAt);
    expect(row.last_push_ms).toBe(14_322);
    // nothing new to save: a successful save that added nothing
    expect(
      await recordCloudVolumeUnchangedPush({
        id: v.id,
        instance: i1(v),
        base_generation: 1,
        head_snapshot: "s1",
        duration_ms: 800,
      }),
    ).toBe("recorded");
    row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row).toMatchObject({
      head_generation: 1,
      last_push_bytes: 0,
      last_push_ms: 800,
      error: null,
    });
    // ... but only from the restoring instance, on the confirmed HEAD
    expect(
      await recordCloudVolumeUnchangedPush({
        id: v.id,
        instance: i2(v),
        base_generation: 1,
        head_snapshot: "s1",
        duration_ms: 1,
      }),
    ).toBe("not-restored");
    expect(
      await recordCloudVolumeUnchangedPush({
        id: v.id,
        instance: i1(v),
        base_generation: 0,
        head_snapshot: "s1",
        duration_ms: 1,
      }),
    ).toBe("head-moved");
    // the same generation with another snapshot is not "unchanged"
    expect(
      await recordCloudVolumeUnchangedPush({
        id: v.id,
        instance: i1(v),
        base_generation: 1,
        head_snapshot: "s1-other",
        duration_ms: 1,
      }),
    ).toBe("head-moved");
  });

  test("base volumes are never pushed", async () => {
    const v = await make(randomUUID(), "base");
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRestore({
      id: v.id,
      instance: i1(v),
      head_snapshot: "b1",
      head_generation: 1,
    });
    const row = (await getVmCloudVolume(v.vm_id!, "base"))!;
    expect(cloudVolumePushAllowed(row, i1(v))).toBe(false);
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: i1(v),
        base_generation: 1,
        head_snapshot: "b2",
        head_generation: 2,
        bytes_added: 1,
        duration_ms: 1000,
      }),
    ).toBe("read-only");
  });

  test("a running VM not saved for over two periodic intervals is flagged loudly", async () => {
    const vm = async (opts: {
      lastPushMinAgo: number | null;
      restoreMinAgo?: number;
      state?: string;
      error?: string;
      skippingMinAgo?: number;
    }) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO compute_vms(id, state, desired_state, metadata) VALUES ($1,$2,'running',$3)",
        [id, opts.state ?? "ready", { cloud_home: true }],
      );
      const v = await make(id);
      await recordCloudVolumeInitialized(v.id);
      await recordCloudVolumeRestore({
        id: v.id,
        instance: i1(v),
        head_snapshot: null,
        head_generation: null,
      });
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET last_restore_at = NOW() - ($2::int * interval '1 minute'),
                last_push_at = CASE WHEN $3::int IS NULL THEN NULL ELSE NOW() - ($3::int * interval '1 minute') END,
                error = $4,
                push_skipped_since = CASE WHEN $5::int IS NULL THEN NULL ELSE NOW() - ($5::int * interval '1 minute') END
          WHERE id = $1`,
        [
          v.id,
          opts.restoreMinAgo ?? 120,
          opts.lastPushMinAgo,
          opts.error ?? null,
          opts.skippingMinAgo ?? null,
        ],
      );
      return { id, volume_id: v.id };
    };
    // the pilot's case: restored long ago, every save since failed silently
    const neverSaved = await vm({ lastPushMinAgo: null });
    const failing = await vm({ lastPushMinAgo: 45, error: "sb-cloud: x" });
    const recent = await vm({ lastPushMinAgo: 20 });
    // restored 10 minutes ago: not overdue, though never saved
    const justRestored = await vm({ lastPushMinAgo: null, restoreMinAgo: 10 });
    const stopped = await vm({ lastPushMinAgo: null, state: "stopped" });
    // deferred for a checkpoint for 20 minutes (allowed up to an hour)
    const checkpoint = await vm({ lastPushMinAgo: 40, skippingMinAgo: 20 });
    const flagged = new Set(
      await flagOverdueCloudHomeSaves({ limit: 1000, minIntervalMs: 0 }),
    );
    expect(flagged.has(neverSaved.id)).toBe(true);
    expect(flagged.has(failing.id)).toBe(true);
    for (const x of [recent, justRestored, stopped, checkpoint]) {
      expect(flagged.has(x.id)).toBe(false);
    }
    // the owner sees it: the error (a failing save's own error is kept) and
    // the status flag
    const errorOf = async (id: string) =>
      (
        await pool.query(
          "SELECT error FROM compute_cloud_volumes WHERE id=$1",
          [id],
        )
      ).rows[0].error;
    expect(await errorOf(neverSaved.volume_id)).toBe(SAVE_OVERDUE_MESSAGE);
    expect(await errorOf(failing.volume_id)).toBe("sb-cloud: x");
    expect(await errorOf(recent.volume_id)).toBeNull();
    const statuses = await cloudHomeStatuses([neverSaved.id, recent.id]);
    expect(statuses.get(neverSaved.id)).toMatchObject({
      save_overdue: true,
      error: SAVE_OVERDUE_MESSAGE,
    });
    expect(statuses.get(recent.id)?.save_overdue).toBe(false);
    // a durable audit event, sampled: a second check doesn't repeat it
    await flagOverdueCloudHomeSaves({ limit: 1000, minIntervalMs: 0 });
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM compute_resource_events WHERE resource_id=$1 AND action='cloud_home_save_overdue'",
      [neverSaved.volume_id],
    );
    expect(rows[0].n).toBe(1);
    // a successful save clears it
    await recordCloudVolumePush({
      id: neverSaved.volume_id,
      instance: `${neverSaved.id}:g1`,
      base_generation: null,
      head_snapshot: "s1",
      head_generation: 1,
      bytes_added: 1,
      duration_ms: 1,
    });
    expect(await errorOf(neverSaved.volume_id)).toBeNull();
    expect(
      (await cloudHomeStatuses([neverSaved.id])).get(neverSaved.id)
        ?.save_overdue,
    ).toBe(false);
  });

  test("the periodic save sweep picks only running, restored, due VMs", async () => {
    const vm = async (
      opts: {
        state?: string;
        desired?: string;
        cloud?: boolean;
        restored?: boolean;
        lastPushMinAgo?: number | null;
        error?: string | null;
        errorMinAgo?: number;
      } = {},
    ) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO compute_vms(id, state, desired_state, metadata) VALUES ($1,$2,$3,$4)",
        [
          id,
          opts.state ?? "ready",
          // (a first volume is made only for a VM meant to run)
          "running",
          { cloud_home: opts.cloud ?? true },
        ],
      );
      const v = await make(id);
      await recordCloudVolumeInitialized(v.id);
      if (opts.restored ?? true) {
        await recordCloudVolumeRestore({
          id: v.id,
          instance: i1(v),
          head_snapshot: null,
          head_generation: null,
        });
      }
      await pool.query("UPDATE compute_vms SET desired_state=$2 WHERE id=$1", [
        id,
        opts.desired ?? "running",
      ]);
      const ago = opts.lastPushMinAgo === undefined ? 20 : opts.lastPushMinAgo;
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET last_restore_at = NOW() - interval '60 minutes',
                last_push_at = CASE WHEN $2::int IS NULL THEN NULL ELSE NOW() - ($2::int * interval '1 minute') END,
                error = $3,
                updated_at = NOW() - ($4::int * interval '1 minute')
          WHERE id = $1`,
        [v.id, ago, opts.error ?? null, opts.errorMinAgo ?? 30],
      );
      return id;
    };
    const due = await vm();
    const neverPushed = await vm({ lastPushMinAgo: null });
    const recent = await vm({ lastPushMinAgo: 5 });
    const stopped = await vm({ state: "stopped", desired: "stopped" });
    const stopping = await vm({ desired: "stopped" });
    const notCloud = await vm({ cloud: false });
    const notRestored = await vm({ restored: false });
    const failedLongAgo = await vm({ error: "x", errorMinAgo: 10 });
    const failedJustNow = await vm({ error: "x", errorMinAgo: 1 });
    // HEAD needs the hub's repair: no periodic save until it's cleared
    const repairHeld = await vm();
    const held = (await getVmCloudVolume(repairHeld, "home"))!;
    await recordCloudVolumeRepairRequired(held.id, "HEAD needs repair", {
      push: true,
    });
    const picked = new Set(await cloudHomeVmsDueForSave(1000));
    expect(picked.has(due)).toBe(true);
    expect(picked.has(neverPushed)).toBe(true);
    expect(picked.has(failedLongAgo)).toBe(true);
    for (const id of [
      recent,
      stopped,
      stopping,
      notCloud,
      notRestored,
      failedJustNow,
      repairHeld,
    ]) {
      expect(picked.has(id)).toBe(false);
    }
    // the hub's reviewed repair ends it (here written directly: there is
    // no clear in this module): due again
    await pool.query(
      "UPDATE compute_cloud_volumes SET repair_required_at=NULL, repair_episode_id=NULL, updated_at = NOW() - interval '30 minutes' WHERE id=$1",
      [held.id],
    );
    expect(await cloudHomeVmsDueForSave(1000)).toContain(repairHeld);
  });

  test("the unchanged-push record applies only if its guarded write did", async () => {
    const v = await make();
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRestore({
      id: v.id,
      instance: i1(v),
      head_snapshot: null,
      head_generation: null,
    });
    await recordCloudVolumePush({
      id: v.id,
      instance: i1(v),
      base_generation: null,
      head_snapshot: "s1",
      head_generation: 1,
      bytes_added: 1,
      duration_ms: 1,
    });
    // the instance's hold is released (e.g. a stop) during the save
    await releaseCloudVolumeInstance(v.vm_id!, i1(v));
    expect(
      await recordCloudVolumeUnchangedPush({
        id: v.id,
        instance: i1(v),
        base_generation: 1,
        head_snapshot: "s1",
        duration_ms: 1,
      }),
    ).toBe("not-restored");
    const row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row.last_push_bytes).toBe(1);
  });

  test("a restore is recorded only for the VM's current instance", async () => {
    const v = await make();
    await recordCloudVolumeInitialized(v.id);
    await setGeneration(v.vm_id!, 2);
    // a late restore from the replaced instance g1 can't take the volume
    expect(
      await recordCloudVolumeRestore({
        id: v.id,
        instance: i1(v),
        head_snapshot: null,
        head_generation: null,
      }),
    ).toBe("superseded");
    expect(
      await recordCloudVolumeRestore({
        id: v.id,
        instance: i2(v),
        head_snapshot: null,
        head_generation: null,
      }),
    ).toBe("recorded");
    let row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row).toMatchObject({
      restored_instance: i2(v),
      last_restored_instance: i2(v),
    });
    // releasing g1 (a late stop of the old server) leaves g2's hold alone
    expect(await releaseCloudVolumeInstance(v.vm_id!, i1(v))).toBe(0);
    row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row.restored_instance).toBe(i2(v));
    // an instance id not of this VM's form is refused
    await expect(
      recordCloudVolumeRestore({
        id: v.id,
        instance: "i2",
        head_snapshot: null,
        head_generation: null,
      }),
    ).rejects.toThrow(/invalid cloud \/home VM instance/);
  });

  test("a restore and a release are fenced by the current work lease", async () => {
    const v = await make();
    await recordCloudVolumeInitialized(v.id);
    const lease = { id: randomUUID(), worker_id: "w1", attempt: 1 };
    await pool.query(
      `INSERT INTO compute_resource_work(id, state, locked_by, locked_at, attempt)
       VALUES ($1, 'in_progress', 'w1', NOW(), 1)`,
      [lease.id],
    );
    // attempt 1 holds the lease: its restore is recorded
    expect(
      await runWithComputeWorkLease(lease, () =>
        recordCloudVolumeRestore({
          id: v.id,
          instance: i1(v),
          head_snapshot: null,
          head_generation: null,
        }),
      ),
    ).toBe("recorded");
    // the lease is reclaimed (attempt 2, another worker) ...
    await pool.query(
      "UPDATE compute_resource_work SET locked_by='w2', attempt=2 WHERE id=$1",
      [lease.id],
    );
    const successor = { ...lease, worker_id: "w2", attempt: 2 };
    await releaseCloudVolumeInstance(v.vm_id!, i1(v));
    await setGeneration(v.vm_id!, 2);
    expect(
      await runWithComputeWorkLease(successor, () =>
        recordCloudVolumeRestore({
          id: v.id,
          instance: i2(v),
          head_snapshot: null,
          head_generation: null,
        }),
      ),
    ).toBe("recorded");
    // ... and attempt 1's late writes change nothing: neither a restore
    // (even of the current instance) nor a release of its successor's hold
    for (const write of [
      () =>
        recordCloudVolumeRestore({
          id: v.id,
          instance: i2(v),
          head_snapshot: null,
          head_generation: null,
        }),
      () => releaseCloudVolumeInstance(v.vm_id!, i2(v)),
      // nor a hold on its successor's saves, nor an error on its volume
      () =>
        recordCloudVolumeRepairRequired(v.id, "HEAD needs repair", {
          push: true,
        }),
      () => recordCloudVolumePushFailure(v.id, "save failed"),
      () => setCloudVolumeError(v.id, "error"),
    ]) {
      await expect(runWithComputeWorkLease(lease, write)).rejects.toThrow(
        /lease was lost/,
      );
    }
    const row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row.restored_instance).toBe(i2(v));
    expect(row.repair_required_at).toBeNull();
    expect(row.error).toBeNull();
    expect(row.last_push_error_at).toBeNull();
  });

  test("the final save's time budget is kept across attempts, per instance", async () => {
    const v = await make();
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRestore({
      id: v.id,
      instance: i1(v),
      head_snapshot: null,
      head_generation: null,
    });
    const first = (await beginCloudHomeFinalSave(v.vm_id!, i1(v)))!;
    expect(first.stop_requested_at).toBeInstanceOf(Date);
    await pool.query(
      "UPDATE compute_cloud_volumes SET stop_requested_at = NOW() - interval '20 minutes' WHERE id=$1",
      [v.id],
    );
    const again = (await beginCloudHomeFinalSave(v.vm_id!, i1(v)))!;
    expect(Date.now() - again.stop_requested_at!.valueOf()).toBeGreaterThan(
      19 * 60_000,
    );
    // waiting for the owner: told once per reason
    expect(await blockCloudHomeFinalSave(v.vm_id!, i1(v), "budget", "x")).toBe(
      true,
    );
    expect(await blockCloudHomeFinalSave(v.vm_id!, i1(v), "budget", "x")).toBe(
      false,
    );
    expect(await blockCloudHomeFinalSave(v.vm_id!, i1(v), "stale", "y")).toBe(
      true,
    );
    // the owner's discard applies only to this instance's waiting stop
    expect(
      await requestCloudHomeDiscard({
        vm_id: v.vm_id!,
        instance: i2(v),
        account_id: owner,
      }),
    ).toBe(false);
    expect(
      await requestCloudHomeDiscard({
        vm_id: v.vm_id!,
        instance: i1(v),
        account_id: owner,
      }),
    ).toBe(true);
    // a new restore starts afresh
    await releaseCloudVolumeInstance(v.vm_id!, i1(v));
    await setGeneration(v.vm_id!, 2);
    await recordCloudVolumeRestore({
      id: v.id,
      instance: i2(v),
      head_snapshot: null,
      head_generation: null,
    });
    const row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row).toMatchObject({
      stop_instance: null,
      stop_requested_at: null,
      stop_blocked: null,
      discard_requested_at: null,
      released_instance: null,
    });
  });

  test("errors set on a volume are sanitized", async () => {
    const v = await make();
    await setCloudVolumeError(
      v.id,
      "could not put creds: https://u:hunter2@r2.example/x?X-Amz-Signature=abc",
    );
    const row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row.error).toMatch(/could not put creds/);
    expect(row.error).not.toMatch(/hunter2|X-Amz-Signature=abc/);
  });
});
