/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting a cloud /home volume (docs/managed-vm-cloud-home.md, "Deletion"):
//
// 1. Crypto-shred, in the same transaction that records the decision (the
//    VM's deletion, the volume's, or the account's): password_encrypted is
//    set to NULL, so the repository can't be opened from then on (the
//    password decrypts the repository key; the VM's copy, in tmpfs, goes
//    with its server). The row becomes state 'deleting', with an audit
//    event (cloud_home_volume_deleted, ids only).
// 2. Durable cleanup (the row is the queue): once no server can write to
//    the volume any more (detached, its VM deleted or stopped), the hub
//    removes the R2 prefixes vols/<id>/ and lock/vols/<id>/ with a
//    credential it mints for just those prefixes from the hub's R2 admin
//    token. Objects under lock/ can't be deleted until 7 days after each
//    was created (Object Lock): refused deletes are retried daily until
//    none is left; then the row is deleted.
//
// Kept volumes: when a VM is deleted and the owner keeps its /home, the
// volume is detached (vm_id NULL, detached_from_vm_id set) when the
// provider confirmed the server's deletion, and listed for the owner, who
// can delete it later the same way. A kept volume is never deleted
// automatically (see docs: Deletion; like a provider disk, deleted with
// the VM or never): it stays, and is billed, until its owner deletes it;
// expires_at is no longer set; a legacy expiry is cleared, and the owner
// is reminded the data is still there (expiry.ts).

import {
  catchUpLedger,
  recordMeterEvent,
  METER_PENDING_MERGE_SQL,
  VOLUME_ESTIMATE_SQL,
} from "./meter";
import getLogger from "@cocalc/backend/logger";
import {
  deleteR2Object,
  listR2ObjectKeys,
  type R2ObjectStoreAuth,
} from "@cocalc/backend/r2";
import getPool, { type PoolClient } from "@cocalc/database/pool";
import type { ComputeVmRow } from "../types";
import { scheduledStopLockKey } from "../vm-lock";
import { getCloudHomeConfig } from "./config";
import {
  cloudVolumePrefixes,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
} from "./credentials";
import { recordCloudVolumeEvent } from "./audit";
import { sanitizeSbCloudText, type CloudVolumeRole } from "./sb-cloud";

const logger = getLogger("server:compute:cloud-home:deletion");

export type CloudVolumeDeleteReason =
  | "vm-delete"
  | "volume-delete"
  | "account-delete"
  /** legacy: a kept volume past its expires_at (kept volumes no longer
   * expire; kept for existing audit rows) */
  | "expired";

/** Who kept a volume: its owner (Keep), or the system (it deleted the VM). */
export type CloudVolumeKeptBy = "owner" | "system";

/** SQL: a kept volume (`volume` names the row): detached, or its VM is
 * being (or was) deleted */
function keptSql(volume: string): string {
  return `(${volume}.vm_id IS NULL OR EXISTS (
    SELECT 1 FROM compute_vms vm
     WHERE vm.id=${volume}.vm_id
       AND (vm.desired_state='deleted' OR vm.deleted_at IS NOT NULL)))`;
}

type Queryable = Pick<PoolClient, "query">;

/** Which volumes a deletion covers. */
export type CloudVolumeSelector =
  /** every volume of the VM, attached or already detached from it */
  | { vm_id: string }
  /** one volume of this owner */
  | { id: string; owner_account_id: string }
  /** every volume of the account */
  | { owner_account_id: string };

function selectorSql(
  selector: CloudVolumeSelector,
  first: number,
): { clause: string; values: unknown[] } {
  if ("vm_id" in selector) {
    return {
      clause: `(vm_id=$${first}::uuid OR detached_from_vm_id=$${first}::uuid)`,
      values: [selector.vm_id],
    };
  }
  if ("id" in selector) {
    return {
      clause: `id=$${first}::uuid AND owner_account_id=$${first + 1}::uuid`,
      values: [selector.id, selector.owner_account_id],
    };
  }
  return {
    clause: `owner_account_id=$${first}::uuid`,
    values: [selector.owner_account_id],
  };
}

export interface ShreddedCloudVolume {
  id: string;
  role: CloudVolumeRole;
  vm_id: string | null;
}

/** Crypto-shred the selected volumes and record why, with one audit event
 * each (ids only), all in one statement on `db`: pass the client of the
 * transaction that records the decision, so the decision and the shred
 * commit together. Volumes already being deleted are left as they are.
 * Returns the volumes shredded now. */
export async function shredCloudVolumes(
  db: Queryable,
  opts: {
    selector: CloudVolumeSelector;
    reason: CloudVolumeDeleteReason;
    actor_account_id: string | null;
    actor_kind: string;
    idempotency_key: string;
  },
): Promise<ShreddedCloudVolume[]> {
  const sel = selectorSql(opts.selector, 5);
  const { rows } = await db.query(
    `WITH shredded AS (
       UPDATE compute_cloud_volumes
          SET password_encrypted=NULL, state='deleting',
              delete_requested_at=NOW(), delete_requested_by=$1,
              delete_reason=$2, cleanup_attempts=0, cleanup_next_at=NOW(),
              cleanup_error=NULL, restored_instance=NULL, updated_at=NOW(),
              -- a kept volume (detached already; one deleted with its VM is
              -- still attached here) keeps when it was kept, also one kept
              -- before kept_at existed, so its kept days stay the owner's
              kept_at=CASE WHEN vm_id IS NULL AND detached_at IS NOT NULL
                           THEN COALESCE(kept_at, detached_at)
                           ELSE kept_at END,
              -- the storage meter: the deletion day's size, kept on the
              -- volume (as an unwritten event) and written to the day
              -- table after this commits, by the rollover or the purge.
              -- The shred never touches the day table, so it never waits
              -- for it (see docs: The storage meter).
              meter_pending=${METER_PENDING_MERGE_SQL}
        WHERE state <> 'deleting' AND ${sel.clause}
        RETURNING id, role, vm_id, detached_from_vm_id, owner_account_id),
     events AS (
       INSERT INTO compute_resource_events (
         id, resource_kind, resource_id, owner_account_id, project_id,
         actor_account_id, actor_kind, action, idempotency_key, old_state,
         new_state, status, details, created_at)
       SELECT gen_random_uuid(), 'cloud_volume', s.id, s.owner_account_id,
              NULL, $1, $3, 'cloud_home_volume_deleted', $4, NULL,
              'deleting', 'success',
              jsonb_build_object(
                'vm_id', COALESCE(s.vm_id, s.detached_from_vm_id),
                'role', s.role, 'reason', $2::text),
              NOW()
         FROM shredded s
       RETURNING 1),
     -- every credential minted for these volumes that hasn't expired is
     -- retired now (R2 can't revoke one alone: it stays valid until its
     -- expiry, which the event keeps)
     retired AS (
       INSERT INTO compute_resource_events (
         id, resource_kind, resource_id, owner_account_id, project_id,
         actor_account_id, actor_kind, action, idempotency_key, old_state,
         new_state, status, details, created_at)
       SELECT gen_random_uuid(), 'cloud_volume', m.resource_id,
              m.owner_account_id, NULL, $1, $3,
              'cloud_home_credential_retired',
              'cloud-home-credential:retire:' || (m.details->>'credential_id'),
              NULL, NULL, 'success',
              jsonb_build_object(
                'vm_id', m.details->'vm_id', 'role', m.details->'role',
                'reason', 'shred', 'permission', m.details->'permission',
                'credential_id', m.details->'credential_id',
                'expires_at', m.details->'expires_at'),
              NOW()
         FROM compute_resource_events m
         JOIN shredded s ON m.resource_id = s.id
        WHERE m.resource_kind='cloud_volume'
          AND m.action='cloud_home_credential_minted'
          AND m.details->>'credential_id' IS NOT NULL
          AND (m.details->>'expires_at')::timestamptz > NOW()
          AND NOT EXISTS (
            SELECT 1 FROM compute_resource_events r
             WHERE r.resource_id = m.resource_id
               AND r.action='cloud_home_credential_retired'
               AND r.details->>'credential_id' = m.details->>'credential_id')
       RETURNING 1)
     -- (a data-modifying CTE runs whether or not it is referenced)
     SELECT id, role, COALESCE(vm_id, detached_from_vm_id) AS vm_id
       FROM shredded`,
    [
      opts.actor_account_id,
      opts.reason,
      opts.actor_kind,
      opts.idempotency_key,
      ...sel.values,
    ],
  );
  return rows.map(({ id, role, vm_id }) => ({ id, role, vm_id }));
}

/** Run fn in a transaction on its own client. */
async function inTransaction<T>(
  fn: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** What happens to a deleted VM's cloud /home. */
export type CloudHomeOnVmDelete = "delete" | "keep";

/** The VM's /home disposition once its deletion is decided
 * (compute_vms.metadata.cloud_home_on_delete): decided once. */
export const CLOUD_HOME_ON_DELETE_KEY = "cloud_home_on_delete";

/** The owner (or an agent) deletes a VM: in ONE transaction, under the
 * VM's lock (the one starts take), the VM is marked for deletion with its
 * /home disposition, and, unless its /home is kept, its volumes are
 * crypto-shredded; a kept /home gets an audit event too. The disposition
 * is decided once: the same decision again changes nothing (replay: true),
 * a different one is refused (a kept /home can be deleted later on its
 * own, deleteKeptCloudVolume). Returns the VM row and the shredded
 * volumes. */
export async function recordVmDeletion(opts: {
  vm_id: string;
  cloud_home: CloudHomeOnVmDelete;
  actor_account_id: string;
  actor_kind: string;
  idempotency_key: string;
}): Promise<{
  vm: ComputeVmRow;
  shredded: ShreddedCloudVolume[];
  replay: boolean;
}> {
  if (opts.cloud_home !== "delete" && opts.cloud_home !== "keep") {
    throw new Error("cloud_home must be 'delete' or 'keep'");
  }
  return await inTransaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      scheduledStopLockKey(opts.vm_id),
    ]);
    const { rows: locked } = await db.query<ComputeVmRow>(
      "SELECT * FROM compute_vms WHERE id=$1 FOR UPDATE",
      [opts.vm_id],
    );
    const current = locked[0];
    if (!current || current.deleted_at) {
      throw new Error("compute VM not found");
    }
    const decided = current.metadata?.[CLOUD_HOME_ON_DELETE_KEY];
    if (decided === opts.cloud_home) {
      return { vm: current, shredded: [], replay: true };
    }
    if (decided === "delete" || decided === "keep") {
      throw Object.assign(
        new Error(
          decided === "keep"
            ? "this VM is already being deleted with its /home kept; delete the kept /home on its own (Kept /home data) once the VM is gone"
            : "this VM is already being deleted together with its /home",
        ),
        { code: 409 },
      );
    }
    const { rows } = await db.query<ComputeVmRow>(
      `UPDATE compute_vms SET desired_state='deleted', state='deleting',
              metadata=jsonb_set(COALESCE(metadata, '{}'::jsonb),
                                 '{${CLOUD_HOME_ON_DELETE_KEY}}', to_jsonb($2::text)),
              updated_at=NOW()
        WHERE id=$1 RETURNING *`,
      [opts.vm_id, opts.cloud_home],
    );
    if (opts.cloud_home === "keep") {
      // kept by the owner: until the owner deletes it (no expiry)
      await db.query(
        `WITH kept AS (
           UPDATE compute_cloud_volumes
              SET kept_by='owner', expiry_notified_days=NULL,
                  expires_at=NULL, updated_at=NOW()
            WHERE vm_id=$1::uuid AND state <> 'deleting'
            RETURNING id, owner_account_id, vm_id, role, state, expires_at)
         INSERT INTO compute_resource_events (
           id, resource_kind, resource_id, owner_account_id, project_id,
           actor_account_id, actor_kind, action, idempotency_key, old_state,
           new_state, status, details, created_at)
         SELECT gen_random_uuid(), 'cloud_volume', k.id, k.owner_account_id,
                NULL, $2, $3, 'cloud_home_volume_kept', $4, k.state, k.state,
                'success',
                jsonb_build_object('vm_id', k.vm_id, 'role', k.role,
                                   'kept_by', 'owner',
                                   'expires_at', k.expires_at), NOW()
           FROM kept k`,
        [
          opts.vm_id,
          opts.actor_account_id,
          opts.actor_kind,
          opts.idempotency_key,
        ],
      );
      return { vm: rows[0], shredded: [], replay: false };
    }
    const shredded = await shredCloudVolumes(db, {
      selector: { vm_id: opts.vm_id },
      reason: "vm-delete",
      actor_account_id: opts.actor_account_id,
      actor_kind: opts.actor_kind,
      idempotency_key: opts.idempotency_key,
    });
    return { vm: rows[0], shredded, replay: false };
  });
}

/** The owner deletes one kept volume (or, again, one being deleted: a
 * no-op). Returns false if the owner has no such volume. Only a detached
 * volume, or one whose VM is being deleted, can be deleted this way. */
export async function deleteKeptCloudVolume(opts: {
  id: string;
  owner_account_id: string;
  idempotency_key: string;
}): Promise<{ found: boolean; shredded: boolean }> {
  return await inTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT v.state, v.vm_id,
              (v.vm_id IS NULL OR vm.desired_state='deleted'
               OR vm.deleted_at IS NOT NULL) AS kept
         FROM compute_cloud_volumes v
         LEFT JOIN compute_vms vm ON vm.id = v.vm_id
        WHERE v.id=$1 AND v.owner_account_id=$2
        FOR UPDATE OF v`,
      [opts.id, opts.owner_account_id],
    );
    if (!rows[0]) return { found: false, shredded: false };
    if (rows[0].state === "deleting") return { found: true, shredded: false };
    if (!rows[0].kept) {
      throw new Error(
        "this /home belongs to a VM that isn't deleted: delete the VM instead",
      );
    }
    const shredded = await shredCloudVolumes(db, {
      selector: { id: opts.id, owner_account_id: opts.owner_account_id },
      reason: "volume-delete",
      actor_account_id: opts.owner_account_id,
      actor_kind: "human",
      idempotency_key: opts.idempotency_key,
    });
    return { found: true, shredded: shredded.length > 0 };
  });
}

/** Account deletion: every cloud /home volume the account owns on this bay
 * is crypto-shredded (on `db`, the deletion's transaction) and queued for
 * cleanup. */
export async function shredAccountCloudVolumes(
  db: Queryable,
  opts: { account_id: string; actor_account_id: string | null },
): Promise<ShreddedCloudVolume[]> {
  return await shredCloudVolumes(db, {
    selector: { owner_account_id: opts.account_id },
    reason: "account-delete",
    actor_account_id: opts.actor_account_id,
    actor_kind: opts.actor_account_id ? "human" : "system",
    idempotency_key: `account-delete:${opts.account_id}`,
  });
}

/** The provider confirmed the VM's server is deleted: its volumes are
 * detached (a kept one stays for the owner, with no expiry, also when the
 * system deleted the VM; one being deleted may now be cleaned up, since no
 * server can write to it any more). */
export async function detachCloudVolumesOfDeletedVm(
  vm_id: string,
): Promise<number> {
  return await inTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE compute_cloud_volumes
        SET vm_id=NULL, detached_from_vm_id=$1, detached_at=NOW(),
            kept_by=CASE WHEN state='deleting' THEN kept_by
                         ELSE COALESCE(kept_by, 'system') END,
            -- kept now (one being deleted isn't kept)
            kept_at=CASE WHEN state='deleting' THEN kept_at
                         ELSE COALESCE(kept_at, NOW()) END,
            expires_at=CASE WHEN state='deleting' THEN expires_at ELSE NULL END,
            expiry_notified_days=CASE WHEN state='deleting'
                                      THEN expiry_notified_days ELSE NULL END,
            released_instance=COALESCE(restored_instance, released_instance),
            restored_instance=NULL, stop_instance=NULL,
            stop_requested_at=NULL, stop_attempt_at=NULL, stop_blocked=NULL,
            discard_requested_at=NULL, discard_requested_by=NULL,
            updated_at=NOW()
      WHERE vm_id=$1
      RETURNING id, state, ${VOLUME_ESTIMATE_SQL} AS estimate`,
      [vm_id],
    );
    // the storage meter: today's row records the Keep (billed to the owner
    // from today), in the same transaction
    for (const row of rows) {
      if (row.state === "deleting") continue;
      const size = Number(row.estimate);
      await recordMeterEvent(client, row.id, { before: size, after: size });
    }
    return rows.length;
  });
}

/** "Renew" a kept volume: kept volumes no longer expire, so this clears a
 * legacy expiry (from before Dec 18 2026), if any. Kept for the API and CLI.
 * Returns found: false if the owner has no such kept volume. */
export async function renewKeptCloudVolume(opts: {
  id: string;
  owner_account_id: string;
  idempotency_key: string;
}): Promise<{ found: boolean; expires_at?: Date }> {
  return await inTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT v.state, v.expires_at, v.kept_by, ${keptSql("v")} AS kept
         FROM compute_cloud_volumes v
        WHERE v.id=$1 AND v.owner_account_id=$2
        FOR UPDATE OF v`,
      [opts.id, opts.owner_account_id],
    );
    const row = rows[0];
    if (!row) return { found: false };
    if (row.state === "deleting") {
      throw new Error("this /home is already deleted");
    }
    if (!row.kept) {
      throw new Error(
        "this /home belongs to a VM that isn't deleted: it doesn't expire",
      );
    }
    const kept_by: CloudVolumeKeptBy =
      row.kept_by === "owner" ? "owner" : "system";
    const { rows: updated } = await db.query(
      `UPDATE compute_cloud_volumes
          SET expires_at=NULL, kept_by=$2, expiry_notified_days=NULL,
              updated_at=NOW()
        WHERE id=$1 RETURNING expires_at`,
      [opts.id, kept_by],
    );
    const expires_at: Date | undefined = updated[0].expires_at ?? undefined;
    await recordCloudVolumeEvent(
      {
        volume_id: opts.id,
        action: "cloud_home_volume_renewed",
        status: "success",
        actor_kind: "human",
        actor_account_id: opts.owner_account_id,
        idempotency_key: opts.idempotency_key,
        old_state: row.state,
        new_state: row.state,
        details: {
          kept_by,
          previous_expires_at: row.expires_at
            ? new Date(row.expires_at).toISOString()
            : null,
          expires_at: null,
        },
      },
      db,
    );
    return { found: true, expires_at };
  });
}

/** A kept or deleting volume, as listed for its owner. */
export interface OwnerCloudVolume {
  id: string;
  role: CloudVolumeRole;
  state: "kept" | "deleting";
  owning_bay_id: string;
  /** the VM it belonged to, and its name */
  vm_id: string | null;
  vm_name: string | null;
  detached_at: Date | null;
  last_save_at: Date | null;
  created_at: Date | null;
  delete_requested_at: Date | null;
  /** a deleting volume's cleanup is waiting (e.g. the 7-day lock) */
  cleanup_error: string | null;
  /** legacy: kept volumes no longer expire (always null) */
  expires_at: Date | null;
  /** legacy: always null */
  renew_days: number | null;
  /** stored size in bytes, history included (estimate: last measurement
   * plus what saves added since) */
  stored_bytes: number | null;
  /** its place in the list: pass the last one's as `after` for the next
   * page (opaque) */
  cursor: string;
}

/** The most volumes one page lists. */
export const OWNER_CLOUD_VOLUME_PAGE_MAX = 500;

/** "<sort time in UTC to the microsecond>|<id>": the list's order is by
 * sort time (when it was detached, deleted, or created) newest first, then
 * id. The time is UTC on every bay: timestamps are stored without a time
 * zone and every pool session is UTC (database/pool), and the query
 * converts from the session's time zone explicitly anyway, so cursors from
 * different bays compare as text. */
const CURSOR =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6})\|([0-9a-f-]{36})$/;

export function parseOwnerCloudVolumeCursor(cursor: string): {
  at: string;
  id: string;
} {
  const m = CURSOR.exec(`${cursor ?? ""}`);
  if (!m) throw new Error("invalid cloud volume list cursor");
  return { at: m[1], id: m[2] };
}

/** The list's order of two cursors: negative if `a` comes first (newer,
 * or as new with the smaller id: uuid order is the lowercase hex order). */
export function compareOwnerCloudVolumeCursors(
  a: { at: string; id: string },
  b: { at: string; id: string },
): number {
  if (a.at !== b.at) return a.at > b.at ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The owner's volumes without a live VM: kept ones, and ones being
 * deleted (until their R2 objects are gone). One page at a time (kept
 * volumes never expire, so the list can grow): `after` is the last listed
 * volume's cursor. `id`: just that volume (if it is the owner's and has no
 * live VM). */
export async function listOwnerCloudVolumes(
  owner_account_id: string,
  opts: { id?: string; after?: string; limit?: number } = {},
): Promise<OwnerCloudVolume[]> {
  const limit = Math.max(
    1,
    Math.min(
      OWNER_CLOUD_VOLUME_PAGE_MAX,
      opts.limit ?? OWNER_CLOUD_VOLUME_PAGE_MAX,
    ),
  );
  const after = opts.after ? parseOwnerCloudVolumeCursor(opts.after) : null;
  const { rows } = await getPool().query(
    `SELECT x.*,
            to_char(x.sort_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS sort_key
       FROM (
       SELECT v.id, v.role, v.state, v.owning_bay_id,
              COALESCE(v.vm_id, v.detached_from_vm_id) AS vm_id,
              vm.name AS vm_name, v.detached_at, v.last_push_at, v.created_at,
              v.delete_requested_at, v.cleanup_error, v.kept_by,
              v.stored_bytes, v.pushed_bytes_since_measured,
              -- in UTC (see CURSOR)
              (COALESCE(v.detached_at, v.delete_requested_at, v.created_at,
                        'epoch'::timestamp)
                 AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'UTC'
                AS sort_at
         FROM compute_cloud_volumes v
         LEFT JOIN compute_vms vm
           ON vm.id = COALESCE(v.vm_id, v.detached_from_vm_id)
        WHERE v.owner_account_id=$1
          AND (v.vm_id IS NULL OR v.state='deleting'
               OR vm.desired_state='deleted' OR vm.deleted_at IS NOT NULL)
          AND ($2::uuid IS NULL OR v.id=$2::uuid)) x
      WHERE $3::timestamp IS NULL
         OR x.sort_at < $3::timestamp
         OR (x.sort_at = $3::timestamp AND x.id > $4::uuid)
      ORDER BY x.sort_at DESC, x.id
      LIMIT $5`,
    [
      owner_account_id,
      opts.id ?? null,
      after?.at ?? null,
      after?.id ?? null,
      limit,
    ],
  );
  return rows.map((row) => ({
    id: row.id,
    role: row.role,
    state: row.state === "deleting" ? "deleting" : "kept",
    owning_bay_id: row.owning_bay_id,
    vm_id: row.vm_id ?? null,
    vm_name: row.vm_name ?? null,
    detached_at: row.detached_at ?? null,
    last_save_at: row.last_push_at ?? null,
    created_at: row.created_at ?? null,
    delete_requested_at: row.delete_requested_at ?? null,
    cleanup_error: row.cleanup_error ?? null,
    expires_at: null,
    renew_days: null,
    stored_bytes:
      row.stored_bytes == null && row.pushed_bytes_since_measured == null
        ? null
        : Number(row.stored_bytes ?? 0) +
          Number(row.pushed_bytes_since_measured ?? 0),
    cursor: `${row.sort_key}|${row.id}`,
  }));
}

// ---------- cleanup: remove the R2 objects, then the row ----------

/** A pass that didn't finish (an error, objects left, or a delete R2
 * refused) is retried after an hour. There is no Object Lock on cloud /home
 * (see docs: Buckets), so nothing is expected to wait days. */
export const CLOUD_VOLUME_ERROR_RETRY_MS = 60 * 60_000;
/** a claimed pass that didn't finish (a crashed hub) is retried after this */
const CLAIM_MS = 30 * 60_000;

/** The R2 side of a cleanup, replaceable in tests. */
export interface CloudVolumeObjectStore {
  /** keys under the prefix */
  list(prefix: string): Promise<string[]>;
  /** delete one object (a missing one is fine) */
  remove(key: string): Promise<void>;
  /** done with this volume */
  close(): void | Promise<void>;
}

export type CloudVolumeObjectStoreFactory = (volume: {
  id: string;
  bucket: string;
  role: CloudVolumeRole;
  vm_id: string | null;
}) => Promise<CloudVolumeObjectStore>;

/** The real store: a credential minted for exactly the volume's two
 * prefixes, from the VM /home parent key with the hub's R2 admin token. */
export const r2CloudVolumeObjectStore: CloudVolumeObjectStoreFactory = async (
  volume,
) => {
  const config = await getCloudHomeConfig();
  if (!config) {
    throw new Error("cloud /home isn't configured on this site (R2 settings)");
  }
  const vm_id = volume.vm_id ?? "";
  const creds = await mintCloudVolumeCredentials({
    r2: config.r2,
    bucket: volume.bucket,
    volume_id: volume.id,
    role: volume.role,
    vm_id,
    reason: "delete",
    permission: "object-read-write",
    ttl_seconds: 60 * 60,
  });
  const auth: R2ObjectStoreAuth = {
    endpoint: `https://${config.r2.account_id}.r2.cloudflarestorage.com`,
    accessKey: creds.access_key_id,
    secretKey: creds.secret_access_key,
    sessionToken: creds.session_token,
    bucket: volume.bucket,
    region: "auto",
  };
  return {
    list: (prefix) => listR2ObjectKeys({ auth, prefix }),
    remove: (key) => deleteR2Object({ auth, key, acceptMissing: true }),
    close: () =>
      retireCloudVolumeCredentials({
        credentials: creds,
        parent_access_key_id: config.r2.parent_access_key_id,
        bucket: volume.bucket,
        volume_id: volume.id,
        role: volume.role,
        vm_id,
        reason: "delete",
        permission: "object-read-write",
      }),
  };
};

/** The latest expiry of a credential minted for the volume that is still
 * valid (other than the cleanup's own, reason "delete"), or undefined. */
async function unexpiredCredentialUntil(
  volume_id: string,
): Promise<Date | undefined> {
  const { rows } = await getPool().query(
    `SELECT MAX((details->>'expires_at')::timestamptz) AS until
       FROM compute_resource_events
      WHERE resource_id=$1 AND action='cloud_home_credential_minted'
        AND details->>'reason' IS DISTINCT FROM 'delete'
        AND (details->>'expires_at')::timestamptz > NOW()`,
    [volume_id],
  );
  return rows[0]?.until ? new Date(rows[0].until) : undefined;
}

/** after the last credential's expiry, before the final pass */
const CREDENTIAL_EXPIRY_MARGIN_MS = 2 * 60_000;

/** A delete R2 refused (403, or 409 as under an Object Lock rule, which
 * cloud /home buckets no longer have): the other objects are still deleted,
 * and the pass ends as an error, retried, with the refusal recorded. */
function refusedDelete(err: unknown): number | undefined {
  const status = (err as { statusCode?: number })?.statusCode;
  return status === 403 || status === 409 ? status : undefined;
}

export type CloudVolumeCleanupOutcome =
  | { id: string; outcome: "purged"; deleted: number }
  /** empty now, but a credential minted for it (a VM's, or the hub's own
   * HEAD check or retention run) is still valid and could write again:
   * listed and deleted again after it expired, then the row goes */
  | { id: string; outcome: "waiting"; deleted: number; until: Date }
  | { id: string; outcome: "error"; deleted: number; error: string };

/** Claim the volumes due for cleanup (crypto-shredded, and no server can
 * write to them any more) and remove their R2 objects. A volume whose
 * prefixes are empty afterwards is deleted; otherwise it is retried later.
 * Returns what happened to each. */
export async function cleanupDeletedCloudVolumes({
  limit = 10,
  store = r2CloudVolumeObjectStore,
}: {
  limit?: number;
  store?: CloudVolumeObjectStoreFactory;
} = {}): Promise<CloudVolumeCleanupOutcome[]> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET cleanup_next_at=NOW() + ($2::int * interval '1 millisecond'),
            cleanup_attempts=COALESCE(cleanup_attempts, 0) + 1,
            updated_at=NOW()
      WHERE id IN (
        SELECT v.id FROM compute_cloud_volumes v
         WHERE v.state='deleting' AND v.password_encrypted IS NULL
           AND COALESCE(v.cleanup_next_at, 'epoch') <= NOW()
           -- no server can write to it: detached, its VM deleted, or
           -- stopped (a stopped cloud /home VM has no server)
           AND (v.vm_id IS NULL OR EXISTS (
                 SELECT 1 FROM compute_vms vm
                  WHERE vm.id=v.vm_id
                    AND (vm.deleted_at IS NOT NULL
                         OR (vm.state='stopped'
                             AND vm.desired_state IN ('stopped', 'deleted')))))
         ORDER BY v.cleanup_next_at NULLS FIRST
         LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING id, bucket, role, COALESCE(vm_id, detached_from_vm_id) AS vm_id`,
    [limit, CLAIM_MS],
  );
  const outcomes: CloudVolumeCleanupOutcome[] = [];
  for (const volume of rows) {
    outcomes.push(await cleanupOne(volume, store));
  }
  return outcomes;
}

async function cleanupOne(
  volume: {
    id: string;
    bucket: string;
    role: CloudVolumeRole;
    vm_id: string | null;
  },
  factory: CloudVolumeObjectStoreFactory,
): Promise<CloudVolumeCleanupOutcome> {
  let deleted = 0;
  const refused = new Map<number, number>();
  let store: CloudVolumeObjectStore | undefined;
  try {
    store = await factory(volume);
    // vols/ first: HEAD goes first, so nothing looks like a live volume
    for (const prefix of cloudVolumePrefixes(volume.id)) {
      for (const key of await store.list(prefix)) {
        if (!key.startsWith(prefix)) continue; // never outside the volume
        try {
          await store.remove(key);
          deleted += 1;
        } catch (err) {
          const status = refusedDelete(err);
          if (status == null) throw err;
          refused.set(status, (refused.get(status) ?? 0) + 1);
        }
      }
    }
    let left = 0;
    for (const prefix of cloudVolumePrefixes(volume.id)) {
      left += (await store.list(prefix)).length;
    }
    // a holder of a still-valid credential could write new objects (e.g. a
    // HEAD check or retention run that raced the shred): the row stays
    // until it expired, then this lists and deletes again
    const until =
      left === 0 ? await unexpiredCredentialUntil(volume.id) : undefined;
    if (until) {
      const delay =
        Math.max(0, until.valueOf() - Date.now()) + CREDENTIAL_EXPIRY_MARGIN_MS;
      await scheduleCleanup(
        volume.id,
        delay,
        "storage is empty; a final check runs after the volume's last credential expired",
      );
      logger.info(
        "cloud /home volume cleanup waits for credentials to expire",
        {
          volume_id: volume.id,
          deleted,
          until,
        },
      );
      return { id: volume.id, outcome: "waiting", deleted, until };
    }
    if (left === 0) {
      // the storage meter's rows are completed (through the day deletion
      // was requested, with any events not yet written) before the row,
      // their only source, is removed; if that fails, the purge is retried
      // (the key is long gone: only the row's removal waits)
      await inTransaction(async (client) => {
        const { rowCount } = await client.query(
          `SELECT 1 FROM compute_cloud_volumes
            WHERE id=$1 AND state='deleting' AND password_encrypted IS NULL
            FOR UPDATE`,
          [volume.id],
        );
        if (rowCount) await catchUpLedger(client, volume.id);
        await client.query(
          `WITH gone AS (
           DELETE FROM compute_cloud_volumes
            WHERE id=$1 AND state='deleting' AND password_encrypted IS NULL
            RETURNING id, owner_account_id, role)
         INSERT INTO compute_resource_events (
           id, resource_kind, resource_id, owner_account_id, project_id,
           actor_account_id, actor_kind, action, idempotency_key, old_state,
           new_state, status, details, created_at)
         SELECT gen_random_uuid(), 'cloud_volume', g.id, g.owner_account_id,
                NULL, NULL, 'worker', 'cloud_home_volume_purged',
                'cloud-home-purged:' || g.id::text, 'deleting', 'deleted',
                'success',
                jsonb_build_object('vm_id', $2::text, 'role', g.role,
                                   'objects_deleted', $3::int),
                NOW()
           FROM gone g`,
          [volume.id, volume.vm_id, deleted],
        );
      });
      logger.info("cloud /home volume purged", {
        volume_id: volume.id,
        deleted,
      });
      return { id: volume.id, outcome: "purged", deleted };
    }
    const refusals = [...refused]
      .map(([status, n]) => `${n} delete(s) refused by R2 (${status})`)
      .join(", ");
    const error = `${left} object(s) still in storage${refusals ? `: ${refusals}` : ""}; retried`;
    await scheduleCleanup(volume.id, CLOUD_VOLUME_ERROR_RETRY_MS, error);
    logger.warn("cloud /home volume cleanup didn't finish (retried)", {
      volume_id: volume.id,
      deleted,
      left,
      refused: Object.fromEntries(refused),
    });
    return { id: volume.id, outcome: "error", deleted, error };
  } catch (err) {
    const error =
      sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(0, 500) ||
      "cleanup failed";
    await scheduleCleanup(volume.id, CLOUD_VOLUME_ERROR_RETRY_MS, error).catch(
      () => {},
    );
    logger.warn("cloud /home volume cleanup failed", {
      volume_id: volume.id,
      deleted,
      error,
    });
    return { id: volume.id, outcome: "error", deleted, error };
  } finally {
    await store?.close();
  }
}

async function scheduleCleanup(
  id: string,
  delayMs: number,
  error: string,
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes
        SET cleanup_next_at=NOW() + ($2::int * interval '1 millisecond'),
            cleanup_error=$3, updated_at=NOW()
      WHERE id=$1 AND state='deleting'`,
    [id, delayMs, error],
  );
}
