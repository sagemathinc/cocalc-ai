/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { Pool } from "pg";

// Opt-in real PostgreSQL test: the push/restore rules are enforced in SQL,
// so they are checked against a real database. The site keyring is a test
// double with real encryption.
const database = process.env.COCALC_TEST_MANAGED_POSTGRES_DB;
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
  default: () => ({ info: () => {}, warn: () => {}, debug: () => {} }),
}));

import { cloudHomeVmsDueForSave } from "./lifecycle";
import {
  clearCloudVolumeInstances,
  cloudVolumePushAllowed,
  ensureCloudVolume,
  getCloudVolumePassword,
  getVmCloudVolume,
  getVmCloudVolumes,
  recordCloudVolumeInitialized,
  recordCloudVolumePush,
  recordCloudVolumePushFailure,
  recordCloudVolumeRestore,
  recordCloudVolumeUnchangedPush,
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
        owning_bay_id varchar(64), role varchar(16), bucket text,
        password_encrypted text, state varchar(16), head_snapshot text,
        head_generation bigint, restored_instance text,
        last_restore_at timestamp, last_push_at timestamp,
        last_push_bytes bigint, last_push_ms bigint,
        last_push_error_at timestamp, error text, created_at timestamp,
        updated_at timestamp);
      CREATE UNIQUE INDEX ON compute_cloud_volumes (vm_id, role);
      CREATE TABLE compute_vms(id uuid PRIMARY KEY, state text,
        desired_state text, metadata jsonb);
    `);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  const owner = randomUUID();
  function make(vm_id = randomUUID(), role: "home" | "ckpt" | "base" = "home") {
    return ensureCloudVolume({
      vm_id,
      owner_account_id: owner,
      owning_bay_id: "bay-0",
      role,
      bucket: "test-bucket",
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
        instance: "i1",
        head_snapshot: null,
        head_generation: null,
      }),
    ).toBe("not-ready");
    await recordCloudVolumeInitialized(v.id);
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: "i1",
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
        instance: "i1",
        head_snapshot: null,
        head_generation: null,
      }),
    ).toBe("recorded");
    let row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(cloudVolumePushAllowed(row, "i1")).toBe(true);
    expect(cloudVolumePushAllowed(row, "i2")).toBe(false);
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: "i1",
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
        instance: "i2",
        base_generation: 1,
        head_snapshot: "s2",
        head_generation: 2,
        bytes_added: 1,
        duration_ms: 1000,
      }),
    ).toBe("not-restored");
    // after the VM stops, not even i1
    await clearCloudVolumeInstances(v.vm_id!);
    row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(cloudVolumePushAllowed(row, "i1")).toBe(false);
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: "i1",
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
      instance: "i1",
      head_snapshot: null,
      head_generation: null,
    });
    const push = (base: number | null, gen: number) =>
      recordCloudVolumePush({
        id: v.id,
        instance: "i1",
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
      instance: "i1",
      head_snapshot: null,
      head_generation: null,
    });
    await recordCloudVolumePush({
      id: v.id,
      instance: "i1",
      base_generation: null,
      head_snapshot: "s5",
      head_generation: 5,
      bytes_added: 1,
      duration_ms: 1000,
    });
    await clearCloudVolumeInstances(v.vm_id!);
    for (const [snapshot, gen] of [
      ["s4", 4],
      [null, null],
    ] as const) {
      expect(
        await recordCloudVolumeRestore({
          id: v.id,
          instance: "i2",
          head_snapshot: snapshot,
          head_generation: gen,
        }),
      ).toBe("head-behind");
    }
    const row = (await getVmCloudVolume(v.vm_id!, "home"))!;
    expect(row.restored_instance).toBeNull();
    expect(cloudVolumePushAllowed(row, "i2")).toBe(false);
    // the same or a newer HEAD is fine
    expect(
      await recordCloudVolumeRestore({
        id: v.id,
        instance: "i2",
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
      instance: "i1",
      head_snapshot: null,
      head_generation: null,
    });
    await recordCloudVolumePush({
      id: v.id,
      instance: "i1",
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
        instance: "i1",
        base_generation: 1,
        duration_ms: 800,
      }),
    ).toBe(true);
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
        instance: "i2",
        base_generation: 1,
        duration_ms: 1,
      }),
    ).toBe(false);
    expect(
      await recordCloudVolumeUnchangedPush({
        id: v.id,
        instance: "i1",
        base_generation: 0,
        duration_ms: 1,
      }),
    ).toBe(false);
  });

  test("base volumes are never pushed", async () => {
    const v = await make(randomUUID(), "base");
    await recordCloudVolumeInitialized(v.id);
    await recordCloudVolumeRestore({
      id: v.id,
      instance: "i1",
      head_snapshot: "b1",
      head_generation: 1,
    });
    const row = (await getVmCloudVolume(v.vm_id!, "base"))!;
    expect(cloudVolumePushAllowed(row, "i1")).toBe(false);
    expect(
      await recordCloudVolumePush({
        id: v.id,
        instance: "i1",
        base_generation: 1,
        head_snapshot: "b2",
        head_generation: 2,
        bytes_added: 1,
        duration_ms: 1000,
      }),
    ).toBe("read-only");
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
          opts.desired ?? "running",
          { cloud_home: opts.cloud ?? true },
        ],
      );
      const v = await make(id);
      await recordCloudVolumeInitialized(v.id);
      if (opts.restored ?? true) {
        await recordCloudVolumeRestore({
          id: v.id,
          instance: "i1",
          head_snapshot: null,
          head_generation: null,
        });
      }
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
    ]) {
      expect(picked.has(id)).toBe(false);
    }
  });
});
