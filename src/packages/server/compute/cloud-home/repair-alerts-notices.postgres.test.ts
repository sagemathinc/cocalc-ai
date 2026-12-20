/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Repair alerts through the REAL message path (adminAlert, send, the
// account notice and notifications-core) on real PostgreSQL, with the real
// tables (from util/db-schema): a delivery is recorded only together with
// its message, its notification event and its outbox row, or none of them.

import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

const database = managedPostgresTestDatabase("cloud_home_repair_notices_test");
const describePostgres = database ? describe : describe.skip;
const schema = `repair_notices_${randomUUID().replaceAll("-", "")}`;
const options = `-c search_path=${schema} -c statement_timeout=15000`;
let pool: Pool;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
  getClient: () => new Client({ database, options }),
}));
const SUPPORT = "11111111-1111-4111-8111-111111111111";
const ADMIN = "22222222-2222-4222-8222-222222222222";
jest.mock("@cocalc/database/settings/server-settings", () => ({
  __esModule: true,
  getServerSettings: async () => ({
    support_account_id: SUPPORT,
    // (every managed VM provider's switch on, as on a site that uses them)
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
    silly: () => {},
  });
  return { __esModule: true, default: logger, getLogger: logger };
});

import { SCHEMA } from "@cocalc/util/schema";
import { syncSchema } from "@cocalc/database/postgres/schema";
import * as sendModule from "@cocalc/server/messages/send";
import * as accountNotice from "@cocalc/server/messages/account-notice";
import { sweepCloudVolumeRepairAlerts } from "./repair-alerts";

const TABLES = [
  "accounts",
  "messages",
  "notification_events",
  "notification_targets",
  "notification_target_outbox",
  "compute_cloud_volumes",
  "compute_cloud_volume_repair_alerts",
];

describePostgres(
  "cloud /home repair alerts through the real message path",
  () => {
    beforeAll(async () => {
      const admin = new Pool({ database });
      try {
        await admin.query(`CREATE SCHEMA ${schema}`);
      } finally {
        await admin.end();
      }
      pool = new Pool({ database, max: 6, options });
      pool.on("error", () => {});
      await syncSchema(
        Object.fromEntries(TABLES.map((name) => [name, SCHEMA[name]])) as any,
      );
      await pool.query(
        `INSERT INTO accounts(account_id, first_name, last_name, created, email_address, groups)
       VALUES ($1, 'CoCalc', 'Support', NOW(), 'support@example.com', NULL),
              ($2, 'Site', 'Admin', NOW(), 'admin@example.com', ARRAY['admin'])`,
        [SUPPORT, ADMIN],
      );
    }, 60_000);

    afterAll(async () => {
      await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool?.end();
    });

    let afterCommitted: jest.SpyInstance;
    let bestEffortMirror: jest.SpyInstance;
    beforeEach(() => {
      afterCommitted = jest.spyOn(sendModule, "afterMessageCommitted");
      bestEffortMirror = jest.spyOn(
        accountNotice,
        "mirrorSystemMessageToAccountNoticeBestEffort",
      );
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    async function counts() {
      const { rows } = await pool.query(
        `SELECT (SELECT COUNT(*)::int FROM messages) AS messages,
              (SELECT COUNT(*)::int FROM notification_events) AS events,
              (SELECT COUNT(*)::int FROM notification_target_outbox) AS outbox,
              (SELECT unread_message_count FROM accounts WHERE account_id=$1) AS unread`,
        [ADMIN],
      );
      return rows[0];
    }

    /** a volume held for a repair in a new episode */
    async function held(id = randomUUID()) {
      await pool.query(
        `INSERT INTO compute_cloud_volumes(id, vm_id, owner_account_id, owning_bay_id,
         role, bucket, state, repair_required_at, repair_episode_id, repair_revision)
       VALUES ($1, $2, $3, 'bay-0', 'home', 'b', 'ready', NOW(), gen_random_uuid(), 1)
       ON CONFLICT (id) DO UPDATE
         SET repair_required_at=NOW(), repair_episode_id=gen_random_uuid(),
             repair_revision=compute_cloud_volumes.repair_revision + 1`,
        [id, randomUUID(), randomUUID()],
      );
      return id;
    }
    const endHold = (id: string) =>
      pool.query(
        "UPDATE compute_cloud_volumes SET repair_required_at=NULL, repair_episode_id=NULL WHERE id=$1",
        [id],
      );
    const deliveredFor = async (id: string) =>
      (
        await pool.query(
          `SELECT a.delivered_at IS NOT NULL AS delivered
           FROM compute_cloud_volume_repair_alerts a
           JOIN compute_cloud_volumes v ON v.repair_episode_id = a.episode_id
          WHERE v.id=$1 AND a.kind='initial'`,
          [id],
        )
      ).rows[0]?.delivered;

    test("a delivery commits its message, notification event and outbox row together; a rejected outbox write records nothing, and the retry delivers", async () => {
      const before = await counts();
      const volume = await held();
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
      let now = await counts();
      expect([
        now.messages - before.messages,
        now.events - before.events,
        now.outbox - before.outbox,
      ]).toEqual([1, 1, 1]);
      expect(afterCommitted).toHaveBeenCalledTimes(1);
      expect(bestEffortMirror).not.toHaveBeenCalled();

      // a new episode, while the outbox refuses new rows
      await endHold(volume);
      await held(volume);
      await pool.query(
        "ALTER TABLE notification_target_outbox ADD CONSTRAINT reject_all CHECK (false) NOT VALID",
      );
      try {
        expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 0 });
      } finally {
        await pool.query(
          "ALTER TABLE notification_target_outbox DROP CONSTRAINT reject_all",
        );
      }
      const afterReject = await counts();
      expect([
        afterReject.messages - now.messages,
        afterReject.events - now.events,
        afterReject.outbox - now.outbox,
      ]).toEqual([0, 0, 0]);
      expect(await deliveredFor(volume)).toBe(false);
      expect(afterCommitted).toHaveBeenCalledTimes(1);

      // the retry (after its backoff) delivers all three
      await pool.query(
        "UPDATE compute_cloud_volume_repair_alerts SET next_attempt_at=NULL",
      );
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
      now = await counts();
      expect([
        now.messages - afterReject.messages,
        now.events - afterReject.events,
        now.outbox - afterReject.outbox,
      ]).toEqual([1, 1, 1]);
      expect(await deliveredFor(volume)).toBe(true);
      expect(afterCommitted).toHaveBeenCalledTimes(2);
      const { rows } = await pool.query(
        `SELECT message_id FROM compute_cloud_volume_repair_alerts
        ORDER BY delivered_at DESC NULLS LAST LIMIT 1`,
      );
      expect(afterCommitted).toHaveBeenLastCalledWith(rows[0].message_id);
      expect(bestEffortMirror).not.toHaveBeenCalled();
    });

    test("send with a client, then ROLLBACK: no message, notice, outbox row or unread change, and nothing after a commit", async () => {
      const before = await counts();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const id = await sendModule.default({
          to_ids: [ADMIN],
          subject: `test ${randomUUID()}`,
          body: "body",
          client,
        });
        expect(typeof id).toBe("number");
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      expect(await counts()).toEqual(before);
      expect(afterCommitted).not.toHaveBeenCalled();
      expect(bestEffortMirror).not.toHaveBeenCalled();
      expect(
        sendModule.testMessages.filter((m: any) =>
          m.subject?.startsWith("test "),
        ),
      ).toEqual([]);
    });

    test("a hold cleared while its alert is being sent waits for the delivery; it never commits an alert for an ended hold", async () => {
      const volume = await held();
      // the clear starts once the sender holds the volume's row
      let clear: Promise<unknown> | undefined;
      let cleared = false;
      const send = sendModule.default;
      const sendSpy = jest
        .spyOn(sendModule, "default")
        .mockImplementation((async (opts: any) => {
          clear = endHold(volume).then(() => (cleared = true));
          await new Promise((resolve) => setTimeout(resolve, 200));
          // (still waiting for the sender's lock)
          expect(cleared).toBe(false);
          return await send(opts);
        }) as any);
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
      await clear;
      expect(cleared).toBe(true);
      // then a new hold: its own alert
      sendSpy.mockRestore();
      await held(volume);
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    });

    test("a new hold episode marked while the previous one's alert is being sent waits for the delivery", async () => {
      const volume = await held();
      let remark: Promise<unknown> | undefined;
      let remarked = false;
      const send = sendModule.default;
      const sendSpy = jest
        .spyOn(sendModule, "default")
        .mockImplementation((async (opts: any) => {
          // (a clear and a new mark at once: another episode)
          remark = pool
            .query(
              "UPDATE compute_cloud_volumes SET repair_episode_id=gen_random_uuid(), repair_revision=repair_revision+1 WHERE id=$1",
              [volume],
            )
            .then(() => (remarked = true));
          await new Promise((resolve) => setTimeout(resolve, 200));
          expect(remarked).toBe(false);
          return await send(opts);
        }) as any);
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
      await remark;
      expect(remarked).toBe(true);
      sendSpy.mockRestore();
      // the new episode gets its own alert
      expect(await sweepCloudVolumeRepairAlerts()).toEqual({ delivered: 1 });
    });
  },
);
