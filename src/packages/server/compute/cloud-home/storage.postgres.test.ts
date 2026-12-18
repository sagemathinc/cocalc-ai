/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

// Opt-in real PostgreSQL test (COCALC_TEST_MANAGED_POSTGRES_DB): the cloud
// /home storage meter. A daily measurement records each volume's exact size
// and today's maximum; saves raise the maximum between measurements.
const database = managedPostgresTestDatabase("cloud_home_storage_test");
const describePostgres = database ? describe : describe.skip;
const schema = `cloud_storage_test_${randomUUID().replaceAll("-", "")}`;
let pool: Pool;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
}));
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
  measureCloudVolumeStorage,
  recordStorageEstimate,
  type MeasuredVolume,
} from "./storage";

describePostgres("cloud /home storage meter (real PostgreSQL)", () => {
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
    // compute-cloud-volume-storage-days.ts
    await pool.query(`
      CREATE TABLE compute_cloud_volumes(
        id uuid PRIMARY KEY, vm_id uuid, detached_from_vm_id uuid,
        owner_account_id uuid, role varchar(16), bucket text,
        state varchar(16), stored_bytes bigint, stored_bytes_at timestamp,
        pushed_bytes_since_measured bigint);
      CREATE TABLE compute_cloud_volume_storage_days(
        volume_id uuid, day DATE, owner_account_id uuid, vm_id uuid,
        max_bytes BIGINT, measured_bytes BIGINT, updated_at timestamp,
        PRIMARY KEY (volume_id, day));
    `);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  async function volume(over: Record<string, unknown> = {}) {
    const v = {
      id: randomUUID(),
      vm_id: randomUUID(),
      owner_account_id: randomUUID(),
      role: "home",
      bucket: "site-vmhome-weur",
      state: "ready",
      ...over,
    };
    await pool.query(
      `INSERT INTO compute_cloud_volumes
         (id, vm_id, owner_account_id, role, bucket, state,
          stored_bytes, stored_bytes_at, pushed_bytes_since_measured)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        v.id,
        v.vm_id,
        v.owner_account_id,
        v.role,
        v.bucket,
        v.state,
        (over as any).stored_bytes ?? null,
        (over as any).stored_bytes_at ?? null,
        (over as any).pushed_bytes_since_measured ?? null,
      ],
    );
    return v;
  }
  const row = async (id: string) =>
    (
      await pool.query(
        "SELECT stored_bytes, stored_bytes_at, pushed_bytes_since_measured FROM compute_cloud_volumes WHERE id=$1",
        [id],
      )
    ).rows[0];
  const days = async (id: string) =>
    (
      await pool.query(
        `SELECT max_bytes::bigint::text AS max, measured_bytes::bigint::text AS measured,
                owner_account_id
           FROM compute_cloud_volume_storage_days WHERE volume_id=$1`,
        [id],
      )
    ).rows;

  test("a measurement records the exact size and today's maximum; saves meanwhile stay counted", async () => {
    const v = await volume({ pushed_bytes_since_measured: 100 });
    const sizes: Record<string, number> = { [v.id]: 5_000 };
    const sizer = async (m: MeasuredVolume) => {
      // a save lands while the volume is listed
      await pool.query(
        "UPDATE compute_cloud_volumes SET pushed_bytes_since_measured=pushed_bytes_since_measured + 40 WHERE id=$1",
        [m.id],
      );
      return sizes[m.id] ?? 0;
    };
    const measured = await measureCloudVolumeStorage({ sizer });
    expect(measured).toContainEqual({ id: v.id, bytes: 5_000 });
    const r = await row(v.id);
    expect(Number(r.stored_bytes)).toBe(5_000);
    expect(r.stored_bytes_at).not.toBeNull();
    // the 100 before listing are in the measurement; the 40 during it stay
    expect(Number(r.pushed_bytes_since_measured)).toBe(40);
    expect(await days(v.id)).toEqual([
      { max: "5000", measured: "5000", owner_account_id: v.owner_account_id },
    ]);
    // measured again only a day later
    expect(
      (await measureCloudVolumeStorage({ sizer })).map((x) => x.id),
    ).not.toContain(v.id);
  });

  test("saves raise the day's maximum between measurements; it never goes down", async () => {
    const v = await volume({
      stored_bytes: 1_000,
      stored_bytes_at: new Date(),
      pushed_bytes_since_measured: 9_000,
    });
    await recordStorageEstimate(v.id);
    expect((await days(v.id))[0].max).toBe("10000");
    // emptied, then measured smaller: the maximum stays
    await pool.query(
      "UPDATE compute_cloud_volumes SET stored_bytes_at=NOW() - interval '2 days' WHERE id=$1",
      [v.id],
    );
    await measureCloudVolumeStorage({ sizer: async () => 200 });
    expect(await days(v.id)).toEqual([
      expect.objectContaining({ max: "10000", measured: "200" }),
    ]);
  });

  test("a deleting or never-saved volume isn't measured; a failed listing is retried", async () => {
    const deleting = await volume({ state: "deleting" });
    const fresh = await volume({ state: "new" });
    const flaky = await volume();
    const seen: string[] = [];
    const measured = await measureCloudVolumeStorage({
      sizer: async (m) => {
        seen.push(m.id);
        if (m.id === flaky.id) throw new Error("R2 unreachable");
        return 1;
      },
    });
    expect(seen).not.toContain(deleting.id);
    expect(seen).not.toContain(fresh.id);
    expect(measured.map((x) => x.id)).not.toContain(flaky.id);
    expect((await row(flaky.id)).stored_bytes_at).toBeNull();
    // and a deleting volume's estimate isn't recorded either
    await recordStorageEstimate(deleting.id);
    expect(await days(deleting.id)).toEqual([]);
    // the next pass measures it
    expect(
      (await measureCloudVolumeStorage({ sizer: async () => 7 })).map(
        (x) => x.id,
      ),
    ).toContain(flaky.id);
  });
});
