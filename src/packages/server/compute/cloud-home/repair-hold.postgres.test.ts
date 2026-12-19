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

// The message system as adminAlert uses it here: deduplicated by subject
// (a repeat returns the earlier message's id).
const sent: Array<{ id: number; subject: string; body: string }> = [];
let adminMode: "ok" | "no-admins" | "fail" = "ok";
let beforeSend: (() => Promise<void>) | undefined;
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async (opts: any) => {
    await beforeSend?.();
    if (adminMode === "fail") throw new Error("database unavailable");
    if (adminMode === "no-admins") return undefined;
    expect(opts.errorOnFail).toBe(true);
    expect(opts.dedupBySubject).toBe(true);
    const earlier = sent.find((m) => m.subject === opts.subject);
    if (earlier) return earlier.id;
    const id = sent.length + 1;
    sent.push({ id, subject: opts.subject, body: opts.body });
    return id;
  }),
}));

import { cloudHomeStatuses } from "./status";
import { runWithComputeWorkLease } from "../work-lease";
import {
  REPAIR_ALERT_AGE_MS,
  sweepCloudVolumeRepairAlerts,
} from "./repair-alerts";
import {
  beginCloudHomeFinalSave,
  blockCloudHomeFinalSave,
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
        created timestamp NOT NULL DEFAULT NOW(), claimed_by text,
        claimed_at timestamp, attempts integer NOT NULL DEFAULT 0,
        delivered_at timestamp, message_id integer, superseded_at timestamp,
        last_error text, UNIQUE (episode_id, kind));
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
    sent.length = 0;
    adminMode = "ok";
    beforeSend = undefined;
    // (each test's alerts only)
    await pool.query("DELETE FROM compute_cloud_volume_repair_alerts");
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

  test("admins are alerted once per hold episode and kind, with ids only", async () => {
    const v = await restored();
    await mark(v.id);
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain(v.id);
    expect(sent[0].body).toContain(v.id);
    expect(sent[0].body).toContain(v.vm_id!);
    // a repeat mark in the same episode: nothing new
    await mark(v.id);
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
    expect(sent).toHaveLength(1);
    // a day into the hold: the age alert, once
    await pool.query(
      "UPDATE compute_cloud_volumes SET repair_required_at = NOW() - ($2::bigint * interval '1 millisecond') - interval '1 minute' WHERE id=$1",
      [v.id, REPAIR_ALERT_AGE_MS],
    );
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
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
    expect(sent).toHaveLength(2);
    expect(sent[0].subject).not.toBe(sent[1].subject);
    const { rows } = await pool.query(
      "SELECT DISTINCT message_id FROM compute_cloud_volume_repair_alerts WHERE delivered_at IS NOT NULL",
    );
    expect(rows).toHaveLength(2);
  });

  test("competing sweepers send each alert once", async () => {
    const vs = await Promise.all([restored(), restored(), restored()]);
    for (const v of vs) await mark(v.id);
    const results = await Promise.all([
      sweepCloudVolumeRepairAlerts({ worker: "a" }),
      sweepCloudVolumeRepairAlerts({ worker: "b" }),
      sweepCloudVolumeRepairAlerts({ worker: "c" }),
    ]);
    expect(results.reduce((n, r) => n + r.delivered, 0)).toBe(3);
    expect(sent).toHaveLength(3);
  });

  test("a crash after the send: the stale claim is taken over and the retry sends nothing new", async () => {
    const v = await restored();
    await mark(v.id);
    // the first sweeper sends, then dies before recording delivery
    const spy = jest.spyOn(pool, "query").mockImplementation(async function (
      this: any,
      ...args: any[]
    ) {
      if (`${args[0]}`.includes("SET delivered_at=NOW()")) {
        throw new Error("crashed");
      }
      return (Pool.prototype.query as any).apply(this, args);
    } as any);
    await expect(
      sweepCloudVolumeRepairAlerts({ worker: "dead" }),
    ).rejects.toThrow("crashed");
    spy.mockRestore();
    expect(sent).toHaveLength(1);
    // the claim is still fresh: another sweeper leaves it
    expect(await sweepCloudVolumeRepairAlerts({ worker: "w" })).toEqual({
      delivered: 0,
    });
    // stale: taken over, and the message system returns the earlier one
    await pool.query(
      "UPDATE compute_cloud_volume_repair_alerts SET claimed_at = NOW() - interval '1 hour'",
    );
    expect(await sweepCloudVolumeRepairAlerts({ worker: "w" })).toEqual({
      delivered: 1,
    });
    expect(sent).toHaveLength(1);
    const { rows } = await pool.query(
      "SELECT message_id, attempts FROM compute_cloud_volume_repair_alerts",
    );
    expect(rows).toEqual([{ message_id: 1, attempts: 2 }]);
  });

  test("no admin to send to, or a failed send: not delivered, retried", async () => {
    const v = await restored();
    await mark(v.id);
    for (const mode of ["no-admins", "fail"] as const) {
      adminMode = mode;
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
      const status = (await cloudHomeStatuses([v.vm_id!])).get(v.vm_id!)!;
      expect(status.save_held?.alerted).toBe(false);
    }
    const { rows } = await pool.query(
      "SELECT last_error, claimed_by FROM compute_cloud_volume_repair_alerts",
    );
    expect(rows).toEqual([{ last_error: "send failed", claimed_by: null }]);
    adminMode = "ok";
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
  });

  test("an alert whose hold ended (or became another) is never sent", async () => {
    const v = await restored();
    adminMode = "fail";
    await mark(v.id);
    await sweepCloudVolumeRepairAlerts();
    await endHold(v.id);
    adminMode = "ok";
    expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
    expect(sent).toHaveLength(0);
    const { rows } = await pool.query(
      "SELECT superseded_at IS NOT NULL AS superseded FROM compute_cloud_volume_repair_alerts",
    );
    expect(rows).toEqual([{ superseded: true }]);
    // ended between the claim and the send: rechecked, superseded
    await mark(v.id);
    // (the recheck runs right before sending)
    const original = pool.query.bind(pool);
    const spy = jest
      .spyOn(pool, "query")
      .mockImplementation(async (...args: any[]) => {
        if (`${args[0]}`.includes("repair_episode_id=$2")) {
          await original(
            "UPDATE compute_cloud_volumes SET repair_required_at=NULL, repair_episode_id=NULL WHERE id=$1",
            [v.id],
          );
        }
        return await (original as any)(...args);
      });
    try {
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
    } finally {
      spy.mockRestore();
    }
    expect(sent).toHaveLength(0);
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
