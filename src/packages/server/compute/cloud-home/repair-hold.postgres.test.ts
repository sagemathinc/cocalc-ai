/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The repair hold of a cloud /home volume (its saved copy, HEAD, needs a
// repair): episodes and revisions, the stop block's tag, per-request save
// outcomes, the owner's status, and the admins' alerts. Real PostgreSQL.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

const database = managedPostgresTestDatabase("cloud_home_repair_hold_test");
const describePostgres = database ? describe : describe.skip;
const schema = `cloud_hold_test_${randomUUID().replaceAll("-", "")}`;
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

// adminAlert as the real one behaves: messages/send.ts's dedup is a SELECT
// of a recent message with the same subject AND recipients, then an INSERT
// (not atomic; recipient-dependent and time-limited), both on the caller's
// client when given. Here into a messages table, with hooks between the
// steps to make races and crashes.
let admins: string[] = ["admin-1"];
let adminMode: "ok" | "no-admins" | "fail" = "ok";
let calls = 0;
let beforeInsert: ((db: any) => Promise<void>) | undefined;
let afterInsert: (() => Promise<void>) | undefined;
jest.mock("@cocalc/server/messages/send", () => ({
  __esModule: true,
  afterMessageCommitted: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async (opts: any) => {
    calls += 1;
    if (adminMode === "fail") throw new Error("database unavailable");
    if (adminMode === "no-admins") return undefined;
    expect(opts.errorOnFail).toBe(true);
    const subject = `Admin Alert - ${opts.subject}`;
    const db = opts.client ?? pool;
    const { rows } = await db.query(
      `SELECT id FROM messages WHERE subject=$1 AND to_ids=$2
          AND sent >= NOW() - interval '4 hours' LIMIT 1`,
      [subject, admins],
    );
    if (rows[0]) return rows[0].id;
    await beforeInsert?.(db);
    const inserted = await db.query(
      `INSERT INTO messages(subject, body, to_ids, system_notice, sent)
       VALUES ($1, $2, $3, true, NOW()) RETURNING id`,
      [subject, `${opts.body}`, admins],
    );
    await afterInsert?.();
    return inserted.rows[0].id;
  }),
}));

import { cloudHomeStatuses } from "./status";
import { afterMessageCommitted } from "@cocalc/server/messages/send";
const afterCommitted = afterMessageCommitted as jest.Mock;
import { runWithComputeWorkLease } from "../work-lease";
import {
  REPAIR_ALERT_AGE_MS,
  sweepCloudVolumeRepairAlerts,
} from "./repair-alerts";
import {
  beginCloudHomeFinalSave,
  blockCloudHomeFinalSave,
  cancelCloudHomeFinalSave,
  recordCloudVolumePushSkipped,
  ensureCloudVolume,
  finishCloudHomeSaveRequests,
  getVmCloudVolume,
  recordCloudVolumeInitialized,
  recordCloudVolumeRepairRequired,
  recordCloudVolumeRestore,
  recordCloudVolumeRestoreFailure,
  recordCloudVolumePush,
  recordCloudVolumeUnchangedPush,
  requestCloudHomeSave,
  seedCloudVolumeRepairEpisodes,
} from "./volumes";
import {
  cloudHomeRepairHoldText,
  cloudHomeSaveRequestOutcome,
} from "@cocalc/util/compute/cloud-home-save";

describePostgres("cloud /home repair hold (real PostgreSQL)", () => {
  beforeAll(async () => {
    const admin = new Pool({ database });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await admin.end();
    }
    pool = new Pool({
      database,
      max: 6,
      options: `-c search_path=${schema} -c statement_timeout=15000`,
    });
    // (a test terminates a sender's connection)
    pool.on("error", () => {});
    // as created from util/db-schema/compute-cloud-volumes.ts and
    // compute-cloud-volume-repair-alerts.ts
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
        push_skipped_since timestamp, repair_required_at timestamp,
        repair_revision bigint NOT NULL DEFAULT 0, repair_episode_id uuid,
        stop_blocked_episode_id uuid, restore_failed_episode_id uuid,
        save_outcomes jsonb, stored_bytes bigint,
        pushed_bytes_since_measured bigint, save_request_seq bigint,
        save_done_seq bigint, save_done_ok boolean);
      CREATE UNIQUE INDEX ON compute_cloud_volumes (vm_id, role);
      CREATE TABLE compute_cloud_volume_repair_alerts(
        id uuid PRIMARY KEY, episode_id uuid NOT NULL, volume_id uuid NOT NULL,
        vm_id uuid, kind varchar(16) NOT NULL
          CHECK (kind IN ('initial','age24h','cleared')),
        created timestamp NOT NULL DEFAULT NOW(),
        next_attempt_at timestamp, attempts integer NOT NULL DEFAULT 0,
        delivered_at timestamp, message_id integer, superseded_at timestamp,
        last_error text, UNIQUE (episode_id, kind));
      CREATE TABLE messages(id serial PRIMARY KEY, subject text, body text,
        to_ids text[], system_notice boolean, sent timestamp);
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

  beforeEach(async () => {
    admins = ["admin-1"];
    afterCommitted.mockClear();
    adminMode = "ok";
    calls = 0;
    beforeInsert = undefined;
    afterInsert = undefined;
    // (each test's alerts and messages only)
    await pool.query("DELETE FROM compute_cloud_volume_repair_alerts");
    await pool.query("DELETE FROM messages");
    await pool.query(
      "UPDATE compute_cloud_volumes SET repair_required_at=NULL, repair_episode_id=NULL",
    );
  });

  const owner = randomUUID();
  const i1 = (vm_id: string) => `${vm_id}:g1`;

  /** a running VM whose /home is restored on instance g1 */
  async function restored() {
    const vm_id = randomUUID();
    await pool.query(
      `INSERT INTO compute_vms(id, state, desired_state, metadata)
       VALUES ($1, 'ready', 'running', '{"cloud_home": true}')`,
      [vm_id],
    );
    const v = await ensureCloudVolume({
      vm_id,
      owner_account_id: owner,
      owning_bay_id: "bay-0",
      role: "home",
      placement: async () => ({ bucket: "test-bucket", region: "enam" }),
      instance: i1(vm_id),
    });
    await recordCloudVolumeInitialized(v.id);
    expect(
      await recordCloudVolumeRestore({
        id: v.id,
        instance: i1(vm_id),
        head_snapshot: null,
        head_generation: null,
      }),
    ).toBe("recorded");
    return (await getVmCloudVolume(vm_id, "home"))!;
  }

  const row = async (vm_id: string) => (await getVmCloudVolume(vm_id, "home"))!;
  const messages = async () =>
    (await pool.query("SELECT id, subject, body FROM messages ORDER BY id"))
      .rows;
  /** failed deliveries are due again now (skip the backoff) */
  const dueNow = () =>
    pool.query(
      "UPDATE compute_cloud_volume_repair_alerts SET next_attempt_at=NULL",
    );
  const mark = (id: string) =>
    recordCloudVolumeRepairRequired(id, "HEAD needs repair", { push: true });
  /** the hub's reviewed repair, written directly (not in this PR) */
  const endHold = (id: string) =>
    pool.query(
      "UPDATE compute_cloud_volumes SET repair_required_at=NULL, repair_episode_id=NULL, error=NULL WHERE id=$1",
      [id],
    );

  test("every mark advances the revision; a hold keeps its episode and start; a new hold is a new episode", async () => {
    const v = await restored();
    expect(v.repair_revision).toBe(0);
    expect(v.repair_episode_id).toBeNull();
    await mark(v.id);
    const first = await row(v.vm_id!);
    expect(first.repair_revision).toBe(1);
    expect(first.repair_episode_id).toMatch(/^[0-9a-f-]{36}$/);
    await mark(v.id);
    const again = await row(v.vm_id!);
    expect(again.repair_revision).toBe(2);
    expect(again.repair_episode_id).toBe(first.repair_episode_id);
    expect(again.repair_required_at).toEqual(first.repair_required_at);
    await endHold(v.id);
    await mark(v.id);
    const next = await row(v.vm_id!);
    expect(next.repair_revision).toBe(3);
    expect(next.repair_episode_id).not.toBe(first.repair_episode_id);
  });

  test("holds marked before episodes get one (keeping their start), and their repair stop block is tagged", async () => {
    const v = await restored();
    const since = new Date("2026-12-01T10:00:00Z");
    // (as a hub before this change left it)
    await pool.query(
      `UPDATE compute_cloud_volumes
          SET repair_required_at=$2, repair_revision=0, repair_episode_id=NULL,
              stop_instance=$3, stop_blocked='repair', stop_blocked_episode_id=NULL
        WHERE id=$1`,
      [v.id, since, i1(v.vm_id!)],
    );
    expect(await seedCloudVolumeRepairEpisodes()).toBe(1);
    const seeded = await row(v.vm_id!);
    expect(seeded.repair_episode_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(seeded.repair_revision).toBe(1);
    expect(seeded.repair_required_at).toEqual(since);
    expect(seeded.stop_blocked_episode_id).toBe(seeded.repair_episode_id);
    // idempotent
    expect(await seedCloudVolumeRepairEpisodes()).toBe(0);
    expect((await row(v.vm_id!)).repair_episode_id).toBe(
      seeded.repair_episode_id,
    );
  });

  test("a repair stop block is tagged with the hold episode; another block or a new stop isn't", async () => {
    const v = await restored();
    const vm_id = v.vm_id!;
    await mark(v.id);
    const episode = (await row(vm_id)).repair_episode_id;
    await beginCloudHomeFinalSave(vm_id, i1(vm_id));
    expect(
      await blockCloudHomeFinalSave(vm_id, i1(vm_id), "repair", "needs repair"),
    ).toBe(true);
    expect(await row(vm_id)).toMatchObject({
      stop_blocked: "repair",
      stop_blocked_episode_id: episode,
    });
    // the same block again is not new
    expect(
      await blockCloudHomeFinalSave(vm_id, i1(vm_id), "repair", "needs repair"),
    ).toBe(false);
    // another block of the stop: untagged
    await blockCloudHomeFinalSave(vm_id, i1(vm_id), "budget", "slow");
    expect(await row(vm_id)).toMatchObject({
      stop_blocked: "budget",
      stop_blocked_episode_id: null,
    });
    await blockCloudHomeFinalSave(vm_id, i1(vm_id), "repair", "needs repair");
    // a stop of the next generation starts unblocked and untagged
    await pool.query(
      "UPDATE compute_vms SET instance_generation=2 WHERE id=$1",
      [vm_id],
    );
    await beginCloudHomeFinalSave(vm_id, `${vm_id}:g2`);
    expect(await row(vm_id)).toMatchObject({
      stop_blocked: null,
      stop_blocked_episode_id: null,
    });
  });

  test("a stale attempt can't block, tag or write save outcomes for its successor", async () => {
    const v = await restored();
    const vm_id = v.vm_id!;
    const lease = { id: randomUUID(), worker_id: "w1", attempt: 1 };
    await pool.query(
      `INSERT INTO compute_resource_work(id, state, locked_by, locked_at, attempt)
       VALUES ($1, 'in_progress', 'w2', NOW(), 2)`,
      [lease.id],
    );
    await beginCloudHomeFinalSave(vm_id, i1(vm_id));
    const seq = (await requestCloudHomeSave(vm_id, i1(vm_id)))!;
    for (const write of [
      () => blockCloudHomeFinalSave(vm_id, i1(vm_id), "repair", "x"),
      () => beginCloudHomeFinalSave(vm_id, i1(vm_id)),
      () => finishCloudHomeSaveRequests(vm_id, seq, false),
      () =>
        recordCloudVolumePush({
          id: v.id,
          instance: i1(vm_id),
          base_generation: null,
          head_snapshot: "s1",
          head_generation: 1,
          bytes_added: 10,
          duration_ms: 5,
        }),
      () =>
        recordCloudVolumeUnchangedPush({
          id: v.id,
          instance: i1(vm_id),
          base_generation: null,
          head_snapshot: null,
          duration_ms: 5,
        }),
      () =>
        recordCloudVolumeRestoreFailure({
          id: v.id,
          instance: i1(vm_id),
          error: "x",
          repair: true,
        }),
    ]) {
      await expect(runWithComputeWorkLease(lease, write)).rejects.toThrow(
        /lease was lost/,
      );
    }
    expect(await row(vm_id)).toMatchObject({
      stop_blocked: null,
      save_done_seq: 0,
      last_push_at: null,
      restore_failed_instance: null,
    });
  });

  test("each save request keeps the outcome of the save that first covered it", async () => {
    const v = await restored();
    const vm_id = v.vm_id!;
    // request N while held: its save fails
    await mark(v.id);
    const n = (await requestCloudHomeSave(vm_id, i1(vm_id)))!;
    await finishCloudHomeSaveRequests(vm_id, n, false);
    // the hold ends; request N+1 is saved
    await endHold(v.id);
    const n1 = (await requestCloudHomeSave(vm_id, i1(vm_id)))!;
    await finishCloudHomeSaveRequests(vm_id, n1, true);
    const status = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(status.save_done_seq).toBe(n1);
    expect(status.save_done_ok).toBe(true);
    // the first poll for N (after N+1 succeeded) still fails
    expect(cloudHomeSaveRequestOutcome(status, n)).toEqual({ ok: false });
    expect(cloudHomeSaveRequestOutcome(status, n1)).toEqual({ ok: true });
    expect(cloudHomeSaveRequestOutcome(status, n1 + 1)).toBeUndefined();
    // two requests covered by one save share its outcome
    const a = (await requestCloudHomeSave(vm_id, i1(vm_id)))!;
    const b = (await requestCloudHomeSave(vm_id, i1(vm_id)))!;
    await finishCloudHomeSaveRequests(vm_id, b, false);
    const later = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(cloudHomeSaveRequestOutcome(later, a)).toEqual({ ok: false });
    expect(cloudHomeSaveRequestOutcome(later, b)).toEqual({ ok: false });
    expect(cloudHomeSaveRequestOutcome(later, n1)).toEqual({ ok: true });
    // at most the last 20 are kept
    for (let i = 0; i < 25; i++) {
      await finishCloudHomeSaveRequests(
        vm_id,
        (await requestCloudHomeSave(vm_id, i1(vm_id)))!,
        true,
      );
    }
    const kept = (await row(vm_id)) as any;
    const { rows } = await pool.query(
      "SELECT jsonb_array_length(save_outcomes) AS n FROM compute_cloud_volumes WHERE id=$1",
      [kept.id],
    );
    expect(rows[0].n).toBe(20);
    const last = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(cloudHomeSaveRequestOutcome(last, n)).toEqual({ ok: null });
  });

  test("the owner's status: running, a failed start in this hold, or neutral; alerted only once delivered", async () => {
    const v = await restored();
    const vm_id = v.vm_id!;
    let status = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(status.save_held).toBeNull();
    await mark(v.id);
    status = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(status.save_held).toEqual({
      case: "running",
      last_save_at: null,
      alerted: false,
      volume_id: v.id,
    });
    await sweepCloudVolumeRepairAlerts();
    status = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(status.save_held?.alerted).toBe(true);
    // the next generation's start failed, but not because of the hold:
    // neutral
    await pool.query(
      "UPDATE compute_vms SET instance_generation=2 WHERE id=$1",
      [vm_id],
    );
    await recordCloudVolumeRestoreFailure({
      id: v.id,
      instance: `${vm_id}:g2`,
      error: "network",
    });
    status = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(status.save_held?.case).toBe("neutral");
    // it failed in this hold: case (b)
    await recordCloudVolumeRestoreFailure({
      id: v.id,
      instance: `${vm_id}:g2`,
      error: "HEAD needs repair",
      repair: true,
    });
    status = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(status.save_held?.case).toBe("start");
    // a failed start tied to an earlier hold is not this hold's
    await endHold(v.id);
    await mark(v.id);
    status = (await cloudHomeStatuses([vm_id])).get(vm_id)!;
    expect(status.save_held).toMatchObject({
      case: "neutral",
      alerted: false,
    });
  });

  test("'saving is paused' only while /home is live on a running VM; otherwise neutral", async () => {
    const v = await restored();
    const vm_id = v.vm_id!;
    await mark(v.id);
    const held = async () =>
      (await cloudHomeStatuses([vm_id])).get(vm_id)!.save_held?.case;
    expect(await held()).toBe("running");
    // same generation (restored), but the VM isn't ready and running
    for (const [state, desired] of [
      ["ready", "stopped"],
      ["stopping", "stopped"],
      ["off", "stopped"],
      ["starting", "running"],
    ]) {
      await pool.query(
        "UPDATE compute_vms SET state=$2, desired_state=$3 WHERE id=$1",
        [vm_id, state, desired],
      );
      expect([state, desired, await held()]).toEqual([
        state,
        desired,
        "neutral",
      ]);
    }
    // deleted
    await pool.query(
      "UPDATE compute_vms SET state='ready', desired_state='running', deleted_at=NOW() WHERE id=$1",
      [vm_id],
    );
    expect(await held()).toBe("neutral");
    // ready and running, but another generation than the one restored
    await pool.query(
      "UPDATE compute_vms SET deleted_at=NULL, instance_generation=2 WHERE id=$1",
      [vm_id],
    );
    expect(await held()).toBe("neutral");
  });

  test("a stale attempt can't cancel a stop, record skipped saves or an initialized volume", async () => {
    const v = await restored();
    const vm_id = v.vm_id!;
    await mark(v.id);
    await beginCloudHomeFinalSave(vm_id, i1(vm_id));
    await blockCloudHomeFinalSave(vm_id, i1(vm_id), "repair", "needs repair");
    const episode = (await row(vm_id)).repair_episode_id;
    // attempt 2 (worker w2) owns the work now
    const stale = { id: randomUUID(), worker_id: "w1", attempt: 1 };
    await pool.query(
      `INSERT INTO compute_resource_work(id, state, locked_by, locked_at, attempt)
       VALUES ($1, 'in_progress', 'w2', NOW(), 2)`,
      [stale.id],
    );
    const fresh = randomUUID();
    await pool.query(
      `INSERT INTO compute_cloud_volumes(id, vm_id, role, state, repair_revision)
       VALUES ($1, $2, 'ckpt', 'new', 0)`,
      [fresh, vm_id],
    );
    for (const write of [
      () => cancelCloudHomeFinalSave(vm_id, i1(vm_id)),
      () => recordCloudVolumePushSkipped(v.id),
      () => recordCloudVolumeInitialized(fresh),
    ]) {
      await expect(runWithComputeWorkLease(stale, write)).rejects.toThrow(
        /lease was lost/,
      );
    }
    expect(await row(vm_id)).toMatchObject({
      stop_blocked: "repair",
      stop_blocked_episode_id: episode,
      push_skipped_since: null,
    });
    const { rows } = await pool.query(
      "SELECT state FROM compute_cloud_volumes WHERE id=$1",
      [fresh],
    );
    expect(rows).toEqual([{ state: "new" }]);
    // the current attempt's cancellation clears the block and its tag
    const current = { ...stale, worker_id: "w2", attempt: 2 };
    expect(
      await runWithComputeWorkLease(current, () =>
        cancelCloudHomeFinalSave(vm_id, i1(vm_id)),
      ),
    ).toBe(true);
    expect(await row(vm_id)).toMatchObject({
      stop_blocked: null,
      stop_blocked_episode_id: null,
    });
    expect(
      await runWithComputeWorkLease(current, () =>
        recordCloudVolumePushSkipped(v.id),
      ),
    ).toBeInstanceOf(Date);
  });

  test("a successful restore clears the stop block's and the failed start's tags", async () => {
    const v = await restored();
    const vm_id = v.vm_id!;
    await mark(v.id);
    await beginCloudHomeFinalSave(vm_id, i1(vm_id));
    await blockCloudHomeFinalSave(vm_id, i1(vm_id), "repair", "needs repair");
    await recordCloudVolumeRestoreFailure({
      id: v.id,
      instance: i1(vm_id),
      error: "HEAD needs repair",
      repair: true,
    });
    expect(await row(vm_id)).toMatchObject({
      stop_blocked_episode_id: expect.any(String),
    });
    await pool.query(
      "UPDATE compute_vms SET instance_generation=2 WHERE id=$1",
      [vm_id],
    );
    expect(
      await recordCloudVolumeRestore({
        id: v.id,
        instance: `${vm_id}:g2`,
        head_snapshot: null,
        head_generation: null,
      }),
    ).toBe("recorded");
    const { rows } = await pool.query(
      "SELECT stop_blocked, stop_blocked_episode_id, restore_failed_episode_id FROM compute_cloud_volumes WHERE id=$1",
      [v.id],
    );
    expect(rows).toEqual([
      {
        stop_blocked: null,
        stop_blocked_episode_id: null,
        restore_failed_episode_id: null,
      },
    ]);
  });

  test("admins are alerted once per hold episode and kind, with ids only", async () => {
    const v = await restored();
    await mark(v.id);
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    let sent = await messages();
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain(v.id);
    expect(sent[0].body).toContain(v.id);
    expect(sent[0].body).toContain(v.vm_id!);
    expect(sent[0].body).toContain(`bay ${v.owning_bay_id}`);
    // a repeat mark in the same episode: nothing new
    await mark(v.id);
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
    expect(await messages()).toHaveLength(1);
    // a day into the hold: the age alert, once
    await pool.query(
      "UPDATE compute_cloud_volumes SET repair_required_at = NOW() - ($2::bigint * interval '1 millisecond') - interval '1 minute' WHERE id=$1",
      [v.id, REPAIR_ALERT_AGE_MS],
    );
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
    sent = await messages();
    expect(sent.map((m) => m.subject)).toEqual([
      expect.stringContaining("initial"),
      expect.stringContaining("age24h"),
    ]);
  });

  test("a new hold within hours of the last is alerted again (never taken for the earlier alert)", async () => {
    const v = await restored();
    await mark(v.id);
    await sweepCloudVolumeRepairAlerts();
    await endHold(v.id);
    await mark(v.id);
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    const sent = await messages();
    expect(sent).toHaveLength(2);
    expect(sent[0].subject).not.toBe(sent[1].subject);
    const { rows } = await pool.query(
      "SELECT message_id FROM compute_cloud_volume_repair_alerts WHERE delivered_at IS NOT NULL ORDER BY created",
    );
    expect(rows.map((r) => r.message_id)).toEqual(sent.map((m) => m.id));
  });

  test("competing sweepers send each alert once, and each counts only its own deliveries", async () => {
    const vs = await Promise.all([restored(), restored(), restored()]);
    for (const v of vs) await mark(v.id);
    // (a slow sender, so the sweeps overlap)
    beforeInsert = () => new Promise((resolve) => setTimeout(resolve, 50));
    const results = await Promise.all([
      sweepCloudVolumeRepairAlerts(),
      sweepCloudVolumeRepairAlerts(),
      sweepCloudVolumeRepairAlerts(),
    ]);
    expect(results.reduce((n, r) => n + r.delivered, 0)).toBe(3);
    expect(await messages()).toHaveLength(3);
    expect(calls).toBe(3);
  });

  test("while one sweeper is sending an alert, another doesn't take it over", async () => {
    const v = await restored();
    await mark(v.id);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let sending!: () => void;
    const started = new Promise<void>((resolve) => (sending = resolve));
    beforeInsert = async () => {
      beforeInsert = undefined;
      sending();
      await gate;
    };
    const first = sweepCloudVolumeRepairAlerts();
    await started;
    // (however long the first send takes: no claim expires)
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
    release();
    expect(await first).toEqual({ delivered: 1 });
    expect(calls).toBe(1);
    expect(await messages()).toHaveLength(1);
  });

  test("a send whose delivery record fails commits no message: the retry sends it once", async () => {
    const v = await restored();
    await mark(v.id);
    const connect = pool.connect.bind(pool);
    let crashed = false;
    // (only the sweep's own transaction: pool.query connects with a
    //  callback, and is left alone)
    const spy = jest.spyOn(pool, "connect").mockImplementation(((
      ...args: any[]
    ) => {
      if (args.length) return (connect as any)(...args);
      return wrapped();
    }) as any);
    const wrapped = async () => {
      const client: any = await connect();
      const query = client.query.bind(client);
      client.query = async (...args: any[]) => {
        if (!crashed && `${args[0]}`.includes("SET delivered_at=NOW()")) {
          crashed = true;
          throw new Error("crashed");
        }
        return await query(...args);
      };
      return client;
    };
    try {
      await expect(sweepCloudVolumeRepairAlerts()).rejects.toThrow("crashed");
    } finally {
      spy.mockRestore();
    }
    // (the message was in the same transaction)
    expect(await messages()).toHaveLength(0);
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    const sent = await messages();
    expect(sent).toHaveLength(1);
    const { rows } = await pool.query(
      "SELECT message_id FROM compute_cloud_volume_repair_alerts",
    );
    expect(rows).toEqual([{ message_id: sent[0].id }]);
    // once, for the committed message only (never the rolled-back attempt)
    expect(afterCommitted).toHaveBeenCalledTimes(1);
    expect(afterCommitted).toHaveBeenCalledWith(sent[0].id);
  });

  test("a sender stalled after the dedup check loses its connection: a new sweeper sends, and the stalled one stores nothing", async () => {
    const v = await restored();
    await mark(v.id);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    let stalled!: (pid: number) => void;
    const pid = new Promise<number>((resolve) => (stalled = resolve));
    beforeInsert = async (db) => {
      beforeInsert = undefined;
      const { rows } = await db.query("SELECT pg_backend_pid() AS pid");
      stalled(rows[0].pid);
      await gate;
    };
    const old = sweepCloudVolumeRepairAlerts();
    // its connection is lost (its lock and transaction with it); waits
    // until that backend is gone, so its row lock is released (else the
    // next sweep skips the still-locked alert: SKIP LOCKED)
    const { rows: terminated } = await pool.query(
      "SELECT pg_terminate_backend($1, 10000) AS gone",
      [await pid],
    );
    expect(terminated).toEqual([{ gone: true }]);
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    resume();
    await expect(old).rejects.toThrow();
    expect(await messages()).toHaveLength(1);
    expect(calls).toBe(2);
    const sent = await messages();
    expect(afterCommitted).toHaveBeenCalledTimes(1);
    expect(afterCommitted).toHaveBeenCalledWith(sent[0].id);
  });

  test("no admin to send to, or a failed send: not delivered, retried after a backoff", async () => {
    const v = await restored();
    await mark(v.id);
    for (const mode of ["no-admins", "fail"] as const) {
      adminMode = mode;
      await dueNow();
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
      const status = (await cloudHomeStatuses([v.vm_id!])).get(v.vm_id!)!;
      expect(status.save_held?.alerted).toBe(false);
    }
    const { rows } = await pool.query(
      "SELECT last_error, attempts, next_attempt_at > NOW() AS backing_off FROM compute_cloud_volume_repair_alerts",
    );
    expect(rows).toEqual([
      { last_error: "send failed", attempts: 2, backing_off: true },
    ]);
    adminMode = "ok";
    // (backing off: not yet)
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
    await dueNow();
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
  });

  test("alerts that keep failing don't starve the others", async () => {
    const failing = [];
    for (let i = 0; i < 20; i++) failing.push(await restored());
    for (const v of failing) await mark(v.id);
    const ok = await restored();
    await mark(ok.id);
    // (the alert rows, made by a pass whose sends all fail; then the 20
    //  failing ones are the oldest, and nothing has been tried yet)
    adminMode = "fail";
    await sweepCloudVolumeRepairAlerts();
    adminMode = "ok";
    await pool.query(
      `UPDATE compute_cloud_volume_repair_alerts
          SET attempts=0, next_attempt_at=NULL, last_error=NULL,
              created = CASE WHEN volume_id=$1 THEN NOW() ELSE NOW() - interval '1 hour' END`,
      [ok.id],
    );
    const failIds = new Set(failing.map((v) => v.id));
    const mock = jest.requireMock("@cocalc/server/messages/admin-alert")
      .default as jest.Mock;
    const real = mock.getMockImplementation()!;
    mock.mockImplementation(async (opts: any) => {
      if ([...failIds].some((id) => opts.subject.includes(id))) {
        calls += 1;
        throw new Error("send failed");
      }
      return await real(opts);
    });
    try {
      // the 20 oldest fail (and back off) ...
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
      // ... and the next pass reaches the newest
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    } finally {
      mock.mockImplementation(real);
    }
    const sent = await messages();
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain(ok.id);
  });

  test("an alert whose hold ended (or became another) is never sent", async () => {
    const v = await restored();
    adminMode = "fail";
    await mark(v.id);
    await sweepCloudVolumeRepairAlerts();
    await endHold(v.id);
    adminMode = "ok";
    await dueNow();
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
    expect(await messages()).toHaveLength(0);
    let { rows } = await pool.query(
      "SELECT superseded_at IS NOT NULL AS superseded FROM compute_cloud_volume_repair_alerts",
    );
    expect(rows).toEqual([{ superseded: true }]);
    // a new hold: its own alert, sent; the old one stays superseded
    await mark(v.id);
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    ({ rows } = await pool.query(
      "SELECT superseded_at IS NOT NULL AS superseded, delivered_at IS NOT NULL AS delivered FROM compute_cloud_volume_repair_alerts ORDER BY created",
    ));
    expect(rows).toEqual([
      { superseded: true, delivered: false },
      { superseded: false, delivered: true },
    ]);
  });

  test("a request's outcome: only the latest one is known without recorded outcomes", () => {
    // (a hub without per-request outcomes, or a mixed-version answer)
    const legacy = { save_done_seq: 2, save_done_ok: true, save_outcomes: [] };
    expect(cloudHomeSaveRequestOutcome(legacy, 2)).toEqual({ ok: true });
    expect(cloudHomeSaveRequestOutcome(legacy, 1)).toEqual({ ok: null });
    expect(cloudHomeSaveRequestOutcome(legacy, 3)).toBeUndefined();
    const mixed = {
      save_done_seq: 5,
      save_done_ok: true,
      save_outcomes: [{ from: 5, to: 5, ok: true }],
    };
    expect(cloudHomeSaveRequestOutcome(mixed, 4)).toEqual({ ok: null });
    expect(cloudHomeSaveRequestOutcome(mixed, 5)).toEqual({ ok: true });
  });

  test("the owner's texts", () => {
    const at = (t: string | Date) => new Date(t).toISOString();
    const hold = {
      last_save_at: "2026-12-18T09:00:00.000Z",
      alerted: true,
      volume_id: "v-1",
    };
    expect(cloudHomeRepairHoldText({ ...hold, case: "running" }, at)).toBe(
      "Saving is paused because the saved copy of /home needs a repair. Last confirmed save: 2026-12-18T09:00:00.000Z. Changes made since then are on this VM and are not saved yet. After the repair, request a new save and wait for it to succeed before deleting this VM or discarding unsaved changes. CoCalc has been alerted. Reference: volume v-1.",
    );
    expect(
      cloudHomeRepairHoldText(
        { ...hold, case: "start", last_save_at: null, alerted: false },
        at,
      ),
    ).toBe(
      "This VM's /home can't be loaded because its saved copy needs a repair. Last confirmed save: no confirmed save yet. Please contact support and mention the reference below. Reference: volume v-1.",
    );
    expect(cloudHomeRepairHoldText({ ...hold, case: "neutral" }, at)).toBe(
      "The saved copy of /home needs a repair. Last confirmed save: 2026-12-18T09:00:00.000Z. Changes since then may be lost if you delete this VM or discard unsaved changes. CoCalc has been alerted. Reference: volume v-1.",
    );
  });

  test("no text claims that saving resumed", () => {
    // (only a verified repair ends a hold: the owner is told the hold was
    //  cleared and what to do next, never that saving resumed)
    const root = join(__dirname, "../../..");
    const forbidden = /Saving has resumed|saving resumes/;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          /\.(ts|tsx)$/.test(entry.name) &&
          !entry.name.endsWith(".d.ts") &&
          path !== __filename &&
          forbidden.test(readFileSync(path, "utf8"))
        ) {
          offenders.push(path);
        }
      }
    };
    for (const pkg of ["server/compute", "util/compute", "frontend/project"]) {
      walk(join(root, pkg));
    }
    walk(join(root, "cli/src"));
    expect(offenders).toEqual([]);
  });
});
