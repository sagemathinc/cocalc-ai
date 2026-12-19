/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

// Opt-in real PostgreSQL test (COCALC_TEST_MANAGED_POSTGRES_DB): a deleted
// account's managed VMs on this bay are marked for deletion with delete work
// queued, and its cloud /home volumes are crypto-shredded, both in the
// account deletion's transaction and by the per-bay sweep.
// (CI: a throwaway server where the image has PostgreSQL)
const database = managedPostgresTestDatabase("cloud_home_account_sweep_test");
const describePostgres = database ? describe : describe.skip;
const schema = `cloud_acct_test_${randomUUID().replaceAll("-", "")}`;
let pool: Pool;
let mockMulti = false;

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
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  isMultiBayCluster: () => mockMulti,
}));

import {
  ACCOUNT_DELETION_DELETES_COMPUTE_VOLUMES_SINCE,
  COMPUTE_VOLUME_SWEEP_FIRST_RUN_SETTING,
  computeVolumeSweepCutoff,
  resetComputeVolumeSweepCutoffForTests,
  countKeptComputeVolumesOfDeletedAccounts,
  countLegacyComputeVolumesOfDeletedAccounts,
  requestAccountVmDeletion,
  requestAccountVolumeDeletion,
  resetDeletedAccountSweepForTests,
  sweepDeletedAccountCompute,
  REMOTE_ACCOUNT_CHECKS_PER_SWEEP,
  REMOTE_ACCOUNT_RECHECK_MS,
  type DeletedAccountSweepDeps,
} from "./account-sweep";
import { shredAccountCloudVolumes } from "./deletion";
import {
  decideVolumeDeletion,
  revertLegacySystemDeletions,
  revertLegacySystemVolumeDeletions,
} from "../db";

describePostgres(
  "a deleted account's VMs and volumes (real PostgreSQL)",
  () => {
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
      // the columns used here, as in util/db-schema
      await pool.query(`
      CREATE TABLE accounts(account_id uuid PRIMARY KEY, deleted boolean,
        home_bay_id text, deleted_at timestamp);
      CREATE TABLE server_settings(name text PRIMARY KEY, value text,
        readonly boolean);
      CREATE TABLE compute_cloud_volumes(
        id uuid PRIMARY KEY, vm_id uuid, owner_account_id uuid,
        owning_bay_id varchar(64), role varchar(16), bucket text, region varchar(16),
        password_encrypted text, state varchar(16), restored_instance text,
        detached_from_vm_id uuid, delete_requested_at timestamp,
        delete_requested_by uuid, delete_reason varchar(32),
        cleanup_attempts integer, cleanup_next_at timestamp,
        cleanup_error text, created_at timestamp, updated_at timestamp);
      CREATE TABLE compute_vms(id uuid PRIMARY KEY, name text, state text,
        desired_state text, metadata jsonb, owner_account_id uuid,
        owning_bay_id text, project_id uuid, public_hostname text,
        bootstrap_revision text, funding_mode text, deleted_at timestamp,
        error text, expires_at timestamp,
        updated_at timestamp);
      CREATE TABLE compute_volumes(id uuid PRIMARY KEY, name text,
        owner_account_id uuid, owning_bay_id text, state text,
        role text, funding_mode text,
        desired_state text, attached_vm_id uuid, attachment_state text,
        metadata jsonb, deleted_at timestamp, updated_at timestamp);
      CREATE TABLE compute_resource_events(id uuid PRIMARY KEY,
        resource_kind text, resource_id uuid, owner_account_id uuid,
        project_id uuid, actor_account_id uuid, actor_kind text,
        action text, idempotency_key text, old_state text, new_state text,
        status text, details jsonb, created_at timestamp);
      CREATE TABLE compute_resource_work(id uuid PRIMARY KEY,
        resource_kind text, resource_id uuid, action text,
        idempotency_key text, payload jsonb, state text, attempt integer,
        not_before timestamp, created_at timestamp, updated_at timestamp);
    `);
    });

    beforeEach(async () => {
      mockMulti = false;
      resetDeletedAccountSweepForTests();
      resetComputeVolumeSweepCutoffForTests();
      // this code first ran here at the constant cutoff
      await pool.query(
        `INSERT INTO server_settings(name, value) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET value=EXCLUDED.value`,
        [
          COMPUTE_VOLUME_SWEEP_FIRST_RUN_SETTING,
          ACCOUNT_DELETION_DELETES_COMPUTE_VOLUMES_SINCE.toISOString(),
        ],
      );
      await pool.query(`DELETE FROM accounts; DELETE FROM compute_cloud_volumes;
      DELETE FROM compute_volumes;
      DELETE FROM compute_vms; DELETE FROM compute_resource_events;
      DELETE FROM compute_resource_work`);
    });

    afterAll(async () => {
      await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool?.end();
    });

    async function account(
      opts: { deleted?: boolean; home?: string; deleted_at?: Date } = {},
    ) {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO accounts(account_id, deleted, home_bay_id, deleted_at) VALUES ($1,$2,$3,$4)",
        [
          id,
          opts.deleted ?? false,
          opts.home ?? "bay-0",
          opts.deleted ? (opts.deleted_at ?? new Date()) : null,
        ],
      );
      return id;
    }
    /** deleted before the cutoff (the backlog) */
    const beforeCutoff = new Date(
      ACCOUNT_DELETION_DELETES_COMPUTE_VOLUMES_SINCE.valueOf() - 86400_000,
    );

    async function vm(
      owner: string,
      opts: {
        cloud_home?: boolean;
        desired_state?: string;
        on_delete?: string;
        bay?: string;
      } = {},
    ) {
      const id = randomUUID();
      const metadata: Record<string, unknown> = {};
      if (opts.cloud_home) metadata.cloud_home = true;
      if (opts.on_delete) metadata.cloud_home_on_delete = opts.on_delete;
      await pool.query(
        `INSERT INTO compute_vms(id, name, state, desired_state, metadata,
         owner_account_id, owning_bay_id, public_hostname,
         bootstrap_revision, funding_mode, updated_at)
       VALUES ($1, $2, 'running', $3, $4, $5, $6, 'h.example', 'r1',
               'account-prepaid', NOW())`,
        [
          id,
          `vm-${id.slice(0, 4)}`,
          opts.desired_state ?? "running",
          metadata,
          owner,
          opts.bay ?? "bay-0",
        ],
      );
      return id;
    }

    async function volume(owner: string, vm_id: string | null) {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO compute_cloud_volumes(id, vm_id, owner_account_id,
         owning_bay_id, role, bucket, password_encrypted, state, created_at)
       VALUES ($1, $2, $3, 'bay-0', 'home', 'vm-home', 'enc', 'ready', NOW())`,
        [id, vm_id, owner],
      );
      return id;
    }

    const vmRow = async (id: string) =>
      (await pool.query("SELECT * FROM compute_vms WHERE id=$1", [id])).rows[0];
    const volumeRow = async (id: string) =>
      (
        await pool.query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [
          id,
        ])
      ).rows[0];
    const work = async (id: string) =>
      (
        await pool.query(
          "SELECT action, state, idempotency_key FROM compute_resource_work WHERE resource_id=$1",
          [id],
        )
      ).rows;
    const vmEvents = async (id: string) =>
      (
        await pool.query(
          `SELECT action, actor_kind, actor_account_id, old_state, status,
                details FROM compute_resource_events WHERE resource_id=$1`,
          [id],
        )
      ).rows;

    test("a VM the system had marked for deletion before stop-first: the account's deletion is never turned back into a stop", async () => {
      const owner = await account();
      const legacy = await vm(owner, { desired_state: "deleted" });
      await pool.query(
        `INSERT INTO compute_resource_work(id, resource_kind, resource_id,
           action, idempotency_key, payload, state, attempt, created_at,
           updated_at)
         VALUES (gen_random_uuid(), 'vm', $1, 'delete', 'expire:x', '{}',
                 'queued', 0, NOW(), NOW())`,
        [legacy],
      );
      const client = await pool.connect();
      try {
        await requestAccountVmDeletion(client, {
          account_id: owner,
          actor_account_id: null,
        });
      } finally {
        client.release();
      }
      // its delete work is still the legacy item (deduped)...
      expect(await work(legacy)).toEqual([
        { action: "delete", state: "queued", idempotency_key: "expire:x" },
      ]);
      // ...but it is marked as an explicit deletion, so it is not reverted
      expect((await vmRow(legacy)).metadata.delete_requested_by).toBe(
        "account-delete",
      );
      expect(await revertLegacySystemDeletions()).toEqual([]);
      expect((await vmRow(legacy)).desired_state).toBe("deleted");
    });

    test("account deletion marks the account's VMs for deletion with delete work, and shreds its volumes", async () => {
      const owner = await account();
      const admin = randomUUID();
      const other = await account();
      const home = await vm(owner, { cloud_home: true });
      const plain = await vm(owner);
      // already being deleted with its /home kept: the account deletion
      // overrides the disposition (its volume is shredded anyway)
      const keeping = await vm(owner, {
        cloud_home: true,
        desired_state: "deleted",
        on_delete: "keep",
      });
      const elsewhere = await vm(owner, { bay: "bay-1" });
      const others = await vm(other, { cloud_home: true });
      const homeVolume = await volume(owner, home);
      const keptVolume = await volume(owner, keeping);
      const otherVolume = await volume(other, others);

      // as accounts/delete.ts does, in the deletion's transaction
      const client = await pool.connect();
      let marked: string[];
      try {
        await client.query("BEGIN");
        marked = await requestAccountVmDeletion(client, {
          account_id: owner,
          actor_account_id: admin,
        });
        await shredAccountCloudVolumes(client, {
          account_id: owner,
          actor_account_id: admin,
        });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      expect(marked.sort()).toEqual([home, plain].sort());

      for (const id of [home, plain]) {
        const row = await vmRow(id);
        expect(row.desired_state).toBe("deleted");
        expect(row.state).toBe("deleting");
        expect(await work(id)).toEqual([
          {
            action: "delete",
            state: "queued",
            idempotency_key: `account-delete:${owner}`,
          },
        ]);
      }
      expect((await vmRow(home)).metadata.cloud_home_on_delete).toBe("delete");
      expect(
        (await vmRow(plain)).metadata.cloud_home_on_delete,
      ).toBeUndefined();
      expect((await vmRow(keeping)).metadata.cloud_home_on_delete).toBe(
        "delete",
      );
      expect(await vmEvents(home)).toEqual([
        {
          action: "delete",
          actor_kind: "human",
          actor_account_id: admin,
          old_state: "running",
          status: "requested",
          details: { reason: "account-delete", cloud_home: "delete" },
        },
      ]);
      // another bay's VM and another account's are untouched
      expect((await vmRow(elsewhere)).desired_state).toBe("running");
      expect((await vmRow(others)).desired_state).toBe("running");
      expect(await work(elsewhere)).toEqual([]);
      expect(await work(keeping)).toEqual([]);

      for (const id of [homeVolume, keptVolume]) {
        const row = await volumeRow(id);
        expect(row.password_encrypted).toBeNull();
        expect(row.state).toBe("deleting");
        expect(row.delete_reason).toBe("account-delete");
      }
      expect((await volumeRow(otherVolume)).password_encrypted).toBe("enc");

      // a retry marks nothing more and queues no more work
      expect(
        await requestAccountVmDeletion(pool, {
          account_id: owner,
          actor_account_id: null,
        }),
      ).toEqual([]);
      expect(await work(home)).toHaveLength(1);
    });

    test("delete work already queued for a VM is not queued twice", async () => {
      const owner = await account();
      const id = await vm(owner);
      await pool.query(
        `INSERT INTO compute_resource_work(id, resource_kind, resource_id,
         action, idempotency_key, payload, state, attempt)
       VALUES ($1, 'vm', $2, 'delete', 'earlier', '{}', 'queued', 0)`,
        [randomUUID(), id],
      );
      expect(
        await requestAccountVmDeletion(pool, {
          account_id: owner,
          actor_account_id: null,
        }),
      ).toEqual([id]);
      expect(await work(id)).toEqual([
        { action: "delete", state: "queued", idempotency_key: "earlier" },
      ]);
      expect((await vmEvents(id))[0].actor_kind).toBe("system");
    });

    async function computeVolume(
      owner: string,
      opts: {
        attached_vm_id?: string;
        metadata?: object;
        role?: string;
        funding_mode?: string;
      } = {},
    ) {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO compute_volumes(id, name, owner_account_id, owning_bay_id,
           state, desired_state, attached_vm_id, attachment_state, metadata,
           role, funding_mode, updated_at)
         VALUES ($1, 'data', $2, 'bay-0', 'ready', 'ready', $3, $4, $5, $6, $7, NOW())`,
        [
          id,
          owner,
          opts.attached_vm_id ?? null,
          opts.attached_vm_id ? "attached" : "detached",
          opts.metadata ?? {},
          opts.role ?? "home",
          opts.funding_mode ?? "account-prepaid",
        ],
      );
      return id;
    }

    test("account deletion also deletes the account's compute volumes (detached, attached, course); none is reverted", async () => {
      const gone = await account({ deleted: true });
      const other = await account();
      const goneVm = await vm(gone);
      const detached = await computeVolume(gone);
      const attached = await computeVolume(gone, { attached_vm_id: goneVm });
      // a course volume whose service ended (what the revert of deletions
      // the system decided before stop-first looks for)
      const course = await computeVolume(gone, {
        metadata: {
          billing: {
            course_funding: { service_ended_at: new Date().toISOString() },
          },
        },
      });
      const unfunded = await computeVolume(gone, {
        metadata: { billing: { enforcement: { state: "unfunded" } } },
      });
      const others = await computeVolume(other);
      expect(
        await sweepDeletedAccountCompute(undefined, { computeVolumes: true }),
      ).toEqual([gone]);
      const ids = [detached, attached, course, unfunded];
      for (const id of ids) {
        const row = (
          await pool.query("SELECT * FROM compute_volumes WHERE id=$1", [id])
        ).rows[0];
        expect(row.desired_state).toBe("deleted");
        expect(row.state).toBe("deleting");
        expect(row.metadata.delete_requested_by).toBe("account-delete");
        expect(await work(id)).toEqual([
          {
            action: "delete_volume",
            state: "queued",
            idempotency_key: `account-delete:${gone}`,
          },
        ]);
        expect((await vmEvents(id))[0]).toMatchObject({
          action: "delete",
          actor_kind: "system",
        });
      }
      // never taken for a deletion the system decided: not even without the
      // event (the marker alone)
      await pool.query("DELETE FROM compute_resource_events");
      expect(await revertLegacySystemVolumeDeletions()).toEqual([]);
      for (const id of ids) {
        expect(
          (
            await pool.query(
              "SELECT desired_state FROM compute_volumes WHERE id=$1",
              [id],
            )
          ).rows[0].desired_state,
        ).toBe("deleted");
      }
      expect(
        (
          await pool.query(
            "SELECT desired_state FROM compute_volumes WHERE id=$1",
            [others],
          )
        ).rows[0].desired_state,
      ).toBe("ready");
    });

    test("by default (site setting off) the sweep keeps the compute volumes of an account deleted before the cutoff and only counts them", async () => {
      const gone = await account({ deleted: true, deleted_at: beforeCutoff });
      const vol = await computeVolume(gone);
      expect(await countKeptComputeVolumesOfDeletedAccounts()).toBe(1);
      // (the site setting is unavailable here: off)
      expect(await sweepDeletedAccountCompute()).toEqual([]);
      expect(
        await sweepDeletedAccountCompute(undefined, { computeVolumes: false }),
      ).toEqual([]);
      const row = (
        await pool.query("SELECT * FROM compute_volumes WHERE id=$1", [vol])
      ).rows[0];
      expect(row.desired_state).toBe("ready");
      expect(row.metadata.delete_requested_by).toBeUndefined();
      expect(await work(vol)).toEqual([]);
      expect(await countKeptComputeVolumesOfDeletedAccounts()).toBe(1);
      // with it on: deleted
      expect(
        await sweepDeletedAccountCompute(undefined, { computeVolumes: true }),
      ).toEqual([gone]);
      expect(await work(vol)).toHaveLength(1);
      expect(await countKeptComputeVolumesOfDeletedAccounts()).toBe(0);
    });

    test("a volume that isn't a managed (v2) one is never touched by account deletion: no change, event or work; counted apart", async () => {
      const gone = await account({ deleted: true });
      const otherRole = await computeVolume(gone, { role: "other" });
      const otherFunding = await computeVolume(gone, {
        funding_mode: "legacy",
      });
      const managed = await computeVolume(gone);
      expect(await countLegacyComputeVolumesOfDeletedAccounts()).toBe(2);
      expect(
        await sweepDeletedAccountCompute(undefined, { computeVolumes: true }),
      ).toEqual([gone]);
      for (const id of [otherRole, otherFunding]) {
        const row = (
          await pool.query("SELECT * FROM compute_volumes WHERE id=$1", [id])
        ).rows[0];
        expect(row.desired_state).toBe("ready");
        expect(row.metadata.delete_requested_by).toBeUndefined();
        expect(await work(id)).toEqual([]);
        expect(await vmEvents(id)).toEqual([]);
      }
      expect(await work(managed)).toHaveLength(1);
      // the deletion itself, in its transaction: the same
      const client = await pool.connect();
      try {
        await requestAccountVolumeDeletion(client, {
          account_id: gone,
          actor_account_id: null,
        });
      } finally {
        client.release();
      }
      expect(await work(otherRole)).toEqual([]);
      expect(await countLegacyComputeVolumesOfDeletedAccounts()).toBe(2);
    });

    test("a managed disk the system meant to delete before stop-first is marked by the account's deletion, so it is never reverted (batch or per disk)", async () => {
      const gone = await account({ deleted: true, deleted_at: beforeCutoff });
      const vol = await computeVolume(gone, {
        metadata: { billing: { enforcement: { state: "unfunded" } } },
      });
      await pool.query(
        "UPDATE compute_volumes SET desired_state='deleted', state='deleting' WHERE id=$1",
        [vol],
      );
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await requestAccountVolumeDeletion(client, {
          account_id: gone,
          actor_account_id: null,
        });
        await client.query("COMMIT");
        // a replay adds nothing
        await requestAccountVolumeDeletion(client, {
          account_id: gone,
          actor_account_id: null,
        });
      } finally {
        client.release();
      }
      const row = async () =>
        (await pool.query("SELECT * FROM compute_volumes WHERE id=$1", [vol]))
          .rows[0];
      expect((await row()).metadata.delete_requested_by).toBe("account-delete");
      expect(await work(vol)).toHaveLength(1);
      expect(await vmEvents(vol)).toHaveLength(1);
      // the batch revert and the sweep (setting off) leave it deleted
      expect(await revertLegacySystemVolumeDeletions()).toEqual([]);
      await sweepDeletedAccountCompute(undefined, { computeVolumes: false });
      expect((await row()).desired_state).toBe("deleted");
      // and so does the removal's own decision
      expect((await decideVolumeDeletion(vol)).decision).toBe("delete");
      expect((await row()).desired_state).toBe("deleted");
    });

    test("legacy counts include a volume whose funding mode is unset", async () => {
      const gone = await account({ deleted: true });
      const vol = await computeVolume(gone);
      await pool.query(
        "UPDATE compute_volumes SET funding_mode=NULL WHERE id=$1",
        [vol],
      );
      expect(await countLegacyComputeVolumesOfDeletedAccounts()).toBe(1);
    });

    test("a volume already being deleted is not marked or queued again", async () => {
      const gone = await account({ deleted: true });
      const vol = await computeVolume(gone);
      const client = await pool.connect();
      try {
        for (let i = 0; i < 2; i++) {
          await requestAccountVolumeDeletion(client, {
            account_id: gone,
            actor_account_id: null,
          });
        }
      } finally {
        client.release();
      }
      expect(await work(vol)).toHaveLength(1);
      expect(await vmEvents(vol)).toHaveLength(1);
    });

    test("an account deleted since the cutoff: the sweep deletes its compute volumes even with the setting off (local and homed on another bay)", async () => {
      // homed here
      const local = await account({ deleted: true });
      const localVolume = await computeVolume(local);
      expect(
        await sweepDeletedAccountCompute(undefined, { computeVolumes: false }),
      ).toEqual([local]);
      expect(await work(localVolume)).toHaveLength(1);
      expect(await countKeptComputeVolumesOfDeletedAccounts()).toBe(0);
    });

    test("a volume left on this bay by an account homed (and deleted, since the cutoff) on another bay is deleted by this bay's sweep, setting off", async () => {
      mockMulti = true;
      // e.g. created here, then the account moved to bay-1, which deleted it
      const gone = await account({ home: "bay-1" });
      const backlog = await account({ home: "bay-1" });
      const goneVolume = await computeVolume(gone);
      const backlogVolume = await computeVolume(backlog);
      const deps: DeletedAccountSweepDeps = {
        directoryHome: async () => null,
        bays: async () => ["bay-0", "bay-1"],
        askBay: async (_bay, id) => ({
          deleted: true,
          home_bay_id: "bay-1",
          deleted_at: (id === gone ? new Date() : beforeCutoff).toISOString(),
        }),
      };
      expect(
        (
          await sweepDeletedAccountCompute(deps, { computeVolumes: false })
        ).sort(),
      ).toEqual([gone]);
      expect(await work(goneVolume)).toHaveLength(1);
      expect(
        (
          await pool.query("SELECT metadata FROM compute_volumes WHERE id=$1", [
            goneVolume,
          ])
        ).rows[0].metadata.delete_requested_by,
      ).toBe("account-delete");
      // the backlog one (deleted before the cutoff) waits for the setting
      expect(await work(backlogVolume)).toEqual([]);
      // an older bay that doesn't say when: treated as the backlog
      resetDeletedAccountSweepForTests();
      const unknown = await account({ home: "bay-1" });
      const unknownVolume = await computeVolume(unknown);
      expect(
        await sweepDeletedAccountCompute(
          {
            ...deps,
            askBay: async () => ({ deleted: true, home_bay_id: "bay-1" }),
          },
          { computeVolumes: false },
        ),
      ).toEqual([]);
      expect(await work(unknownVolume)).toEqual([]);
    });

    test("the cutoff is the later of the constant and the first run on this bay (stored once): a deployment that upgrades later keeps its interim deletions as backlog", async () => {
      // a deployment where this code first ran 3 days after the constant
      const firstRun = new Date(
        ACCOUNT_DELETION_DELETES_COMPUTE_VOLUMES_SINCE.valueOf() +
          3 * 86400_000,
      );
      await pool.query("UPDATE server_settings SET value=$2 WHERE name=$1", [
        COMPUTE_VOLUME_SWEEP_FIRST_RUN_SETTING,
        firstRun.toISOString(),
      ]);
      resetComputeVolumeSweepCutoffForTests();
      expect((await computeVolumeSweepCutoff()).valueOf()).toBe(
        firstRun.valueOf(),
      );
      // deleted between the constant and this deployment's first run
      const interim = await account({
        deleted: true,
        deleted_at: new Date(firstRun.valueOf() - 86400_000),
      });
      const interimVolume = await computeVolume(interim);
      const fresh = await account({
        deleted: true,
        deleted_at: new Date(firstRun.valueOf() + 1000),
      });
      const freshVolume = await computeVolume(fresh);
      expect(
        await sweepDeletedAccountCompute(undefined, { computeVolumes: false }),
      ).toEqual([fresh]);
      expect(await work(interimVolume)).toEqual([]);
      expect(await work(freshVolume)).toHaveLength(1);
      // no row yet: the first call stores now, once
      await pool.query("DELETE FROM server_settings WHERE name=$1", [
        COMPUTE_VOLUME_SWEEP_FIRST_RUN_SETTING,
      ]);
      resetComputeVolumeSweepCutoffForTests();
      const before = Date.now();
      const stored = await computeVolumeSweepCutoff();
      expect(stored.valueOf()).toBeGreaterThanOrEqual(before - 1000);
      resetComputeVolumeSweepCutoffForTests();
      expect((await computeVolumeSweepCutoff()).valueOf()).toBe(
        stored.valueOf(),
      );
    });

    test("the sweep finds an account that has only compute volumes", async () => {
      const gone = await account({ deleted: true });
      const only = await computeVolume(gone);
      expect(
        await sweepDeletedAccountCompute(undefined, { computeVolumes: true }),
      ).toEqual([gone]);
      expect(await work(only)).toHaveLength(1);
      expect(
        await sweepDeletedAccountCompute(undefined, { computeVolumes: true }),
      ).toEqual([]);
    });

    test("the sweep deletes a locally deleted account's volumes and VMs and leaves others", async () => {
      const gone = await account({ deleted: true });
      const live = await account();
      const goneVm = await vm(gone, { cloud_home: true });
      const goneKept = await volume(gone, null);
      const goneAttached = await volume(gone, goneVm);
      const liveVm = await vm(live, { cloud_home: true });
      const liveVolume = await volume(live, liveVm);
      const liveKept = await volume(live, null);

      expect(await sweepDeletedAccountCompute()).toEqual([gone]);
      for (const id of [goneKept, goneAttached]) {
        const row = await volumeRow(id);
        expect(row.password_encrypted).toBeNull();
        expect(row.delete_reason).toBe("account-delete");
        expect(row.delete_requested_by).toBeNull();
      }
      expect((await vmRow(goneVm)).desired_state).toBe("deleted");
      expect((await vmRow(goneVm)).metadata.cloud_home_on_delete).toBe(
        "delete",
      );
      expect(await work(goneVm)).toHaveLength(1);
      expect((await vmEvents(goneVm))[0].actor_kind).toBe("system");

      for (const id of [liveVolume, liveKept]) {
        expect((await volumeRow(id)).password_encrypted).toBe("enc");
      }
      expect((await vmRow(liveVm)).desired_state).toBe("running");
      // nothing left to do
      expect(await sweepDeletedAccountCompute()).toEqual([]);
    });

    test("the sweep asks the home bay about an account homed elsewhere, following a rehome", async () => {
      mockMulti = true;
      // this bay's row is stale: the account moved to bay-1, then bay-2,
      // which deleted it (its directory entry is gone)
      const gone = await account({ home: "bay-1" });
      const live = await account({ home: "bay-1" });
      const goneVolume = await volume(gone, null);
      const liveVolume = await volume(live, null);
      const asked: string[] = [];
      const deps: DeletedAccountSweepDeps = {
        directoryHome: async (id) => (id === live ? "bay-1" : null),
        bays: async () => ["bay-0", "bay-1", "bay-2"],
        askBay: async (bay, id) => {
          asked.push(`${bay}:${id === gone ? "gone" : "live"}`);
          if (id === live) return { deleted: false, home_bay_id: "bay-1" };
          return bay === "bay-1"
            ? { deleted: false, home_bay_id: "bay-2" }
            : { deleted: true, home_bay_id: "bay-2" };
        },
      };
      expect(await sweepDeletedAccountCompute(deps)).toEqual([gone]);
      expect(asked.sort()).toEqual(["bay-1:gone", "bay-1:live", "bay-2:gone"]);
      expect((await volumeRow(goneVolume)).password_encrypted).toBeNull();
      expect((await volumeRow(liveVolume)).password_encrypted).toBe("enc");
      // a live account isn't asked about again on every sweep
      asked.length = 0;
      await sweepDeletedAccountCompute(deps);
      expect(asked).toEqual([]);
    });

    test("for an account without a row here or a directory entry, every bay is asked", async () => {
      mockMulti = true;
      // a VM placed on this bay for an account homed on bay-2: no row here
      const gone = randomUUID();
      const goneVm = await vm(gone);
      const goneVolume = await volume(gone, null);
      const asked: string[] = [];
      const deps: DeletedAccountSweepDeps = {
        directoryHome: async () => null,
        bays: async () => ["bay-0", "bay-1", "bay-2"],
        askBay: async (bay) => {
          asked.push(bay);
          return bay === "bay-2"
            ? { deleted: true, home_bay_id: "bay-2" }
            : { deleted: false, home_bay_id: null };
        },
      };
      expect(await sweepDeletedAccountCompute(deps)).toEqual([gone]);
      expect(asked).toEqual(["bay-1", "bay-2"]);
      expect((await volumeRow(goneVolume)).password_encrypted).toBeNull();
      expect((await vmRow(goneVm)).desired_state).toBe("deleted");
      expect(await work(goneVm)).toHaveLength(1);
    });

    test("a failed or contradictory remote answer deletes nothing", async () => {
      mockMulti = true;
      const a = await account({ home: "bay-1" });
      const b = await account({ home: "bay-1" });
      const va = await volume(a, null);
      const vb = await volume(b, null);
      const deps: DeletedAccountSweepDeps = {
        directoryHome: async () => null,
        bays: async () => ["bay-0", "bay-1"],
        askBay: async (_bay, id) => {
          if (id === a) throw new Error("timeout");
          return { deleted: "yes" } as any;
        },
      };
      expect(await sweepDeletedAccountCompute(deps)).toEqual([]);
      expect((await volumeRow(va)).password_encrypted).toBe("enc");
      expect((await volumeRow(vb)).password_encrypted).toBe("enc");
    });

    test("only the authoritative home bay's deleted=true counts; ambiguity shreds nothing", async () => {
      mockMulti = true;
      // a bay whose row says deleted but names another home, which is live
      const staleDeleted = await account({ home: "bay-1" });
      // the chain ends at a bay without a row
      const deadEnd = await account({ home: "bay-1" });
      // no directory entry, no usable local chain: two bays claim the home
      const twoHomes = randomUUID();
      // the directory's home names another bay, which says deleted: that
      // bay is not the home its own row names, so not believed
      const directoryStale = await account({ home: "bay-1" });
      const volumes = await Promise.all(
        [staleDeleted, deadEnd, twoHomes, directoryStale].map((a) =>
          volume(a, null),
        ),
      );
      const deps: DeletedAccountSweepDeps = {
        directoryHome: async (id) =>
          id === staleDeleted || id === directoryStale ? "bay-1" : null,
        bays: async () => ["bay-0", "bay-1", "bay-2"],
        askBay: async (bay, id) => {
          if (id === staleDeleted) {
            return bay === "bay-1"
              ? { deleted: true, home_bay_id: "bay-2" }
              : { deleted: false, home_bay_id: "bay-2" };
          }
          if (id === deadEnd) {
            return bay === "bay-1"
              ? { deleted: true, home_bay_id: "bay-2" }
              : { deleted: false, home_bay_id: null };
          }
          if (id === twoHomes) {
            return { deleted: bay === "bay-2", home_bay_id: bay };
          }
          // directoryStale
          return bay === "bay-1"
            ? { deleted: true, home_bay_id: "bay-2" }
            : { deleted: true, home_bay_id: "bay-1" };
        },
      };
      expect(await sweepDeletedAccountCompute(deps)).toEqual([]);
      for (const v of volumes) {
        expect((await volumeRow(v)).password_encrypted).toBe("enc");
      }
    });

    test("a row here saying deleted but naming another home bay is never taken on its own word: the home bay decides", async () => {
      mockMulti = true;
      // (synthetic conflicting rows: this bay says deleted, bay-1 is home)
      const live = await account({ deleted: true, home: "bay-1" });
      const unavailable = await account({ deleted: true, home: "bay-1" });
      const confirmed = await account({ deleted: true, home: "bay-1" });
      const [vLive, vUnavailable, vConfirmed] = await Promise.all(
        [live, unavailable, confirmed].map((a) => volume(a, null)),
      );
      const asked: string[] = [];
      const deps: DeletedAccountSweepDeps = {
        directoryHome: async () => "bay-1",
        bays: async () => ["bay-0", "bay-1"],
        askBay: async (bay, id) => {
          asked.push(
            `${bay}:${id === live ? "live" : id === unavailable ? "unavailable" : "confirmed"}`,
          );
          if (id === unavailable) throw new Error("bay-1 unreachable");
          return { deleted: id === confirmed, home_bay_id: "bay-1" };
        },
      };
      expect(await sweepDeletedAccountCompute(deps)).toEqual([confirmed]);
      expect(asked.sort()).toEqual([
        "bay-1:confirmed",
        "bay-1:live",
        "bay-1:unavailable",
      ]);
      expect((await volumeRow(vLive)).password_encrypted).toBe("enc");
      expect((await volumeRow(vUnavailable)).password_encrypted).toBe("enc");
      expect((await volumeRow(vConfirmed)).password_encrypted).toBeNull();
      // (single bay: this bay's row is the only one, and is believed)
      mockMulti = false;
      resetDeletedAccountSweepForTests();
      resetComputeVolumeSweepCutoffForTests();
      // this code first ran here at the constant cutoff
      await pool.query(
        `INSERT INTO server_settings(name, value) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET value=EXCLUDED.value`,
        [
          COMPUTE_VOLUME_SWEEP_FIRST_RUN_SETTING,
          ACCOUNT_DELETION_DELETES_COMPUTE_VOLUMES_SINCE.toISOString(),
        ],
      );
      expect(await sweepDeletedAccountCompute(deps)).toEqual(
        expect.arrayContaining([live, unavailable]),
      );
      expect((await volumeRow(vLive)).password_encrypted).toBeNull();
    });

    test("every owner homed elsewhere is reached in turn, cycle after cycle (no starved tail)", async () => {
      mockMulti = true;
      const owners: string[] = [];
      // 3 pages of 10 owners each, plus some: more than a sweep checks
      for (let i = 0; i < 37; i++) {
        const a = await account({ home: "bay-1" });
        await volume(a, null);
        owners.push(a);
      }
      const asked = new Map<string, number>();
      const deps: DeletedAccountSweepDeps = {
        directoryHome: async () => "bay-1",
        bays: async () => ["bay-0", "bay-1"],
        askBay: async (_bay, id) => {
          asked.set(id, (asked.get(id) ?? 0) + 1);
          return { deleted: false, home_bay_id: "bay-1" };
        },
      };
      const opts = { checksPerSweep: 5, pageSize: 10 };
      let now = Date.now();
      // one cycle: ceil(37 / 5) = 8 sweeps reach every owner exactly once
      for (let i = 0; i < 8; i++) {
        await sweepDeletedAccountCompute(deps, { ...opts, now });
        now += 60_000;
      }
      expect(asked.size).toBe(37);
      expect([...asked.values()].every((n) => n === 1)).toBe(true);
      // nobody is due again within the hour: later sweeps ask nobody
      asked.clear();
      await sweepDeletedAccountCompute(deps, { ...opts, now });
      expect(asked.size).toBe(0);
      // the next cycles, after the recheck time: everyone again, each once
      // per cycle (the cursor keeps rotating)
      for (let cycle = 0; cycle < 2; cycle++) {
        now += REMOTE_ACCOUNT_RECHECK_MS;
        asked.clear();
        for (let i = 0; i < 8; i++) {
          await sweepDeletedAccountCompute(deps, { ...opts, now });
          now += 60_000;
        }
        expect(asked.size).toBe(37);
        expect([...asked.values()].every((n) => n === 1)).toBe(true);
      }
      // and an owner deleted at its home is found within one cycle
      const gone = owners[23];
      deps.askBay = async (_bay, id) => ({
        deleted: id === gone,
        home_bay_id: "bay-1",
      });
      now += REMOTE_ACCOUNT_RECHECK_MS;
      const found: string[] = [];
      for (let i = 0; i < 8; i++) {
        found.push(
          ...(await sweepDeletedAccountCompute(deps, { ...opts, now })),
        );
        now += 60_000;
      }
      expect(found).toEqual([gone]);
    });

    test("remote checks per sweep are bounded, and single-bay sites ask nobody", async () => {
      const askBay = jest.fn(async () => ({
        deleted: false,
        home_bay_id: "bay-1",
      }));
      const deps = {
        directoryHome: async () => null,
        bays: async () => ["bay-0", "bay-1"],
        askBay,
      };
      for (let i = 0; i < REMOTE_ACCOUNT_CHECKS_PER_SWEEP + 5; i++) {
        await volume(await account({ home: "bay-1" }), null);
      }
      await sweepDeletedAccountCompute(deps);
      expect(askBay).not.toHaveBeenCalled();
      mockMulti = true;
      await sweepDeletedAccountCompute(deps);
      expect(askBay).toHaveBeenCalledTimes(REMOTE_ACCOUNT_CHECKS_PER_SWEEP);
    });
  },
);
