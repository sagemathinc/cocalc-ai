/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Removing what is left of a volume whose deletion was requested
// (deletion-request.ts): first its objects in R2, then its row, which is also the
// queue. Every step may be repeated, so a hub that dies anywhere in it is
// continued by the next one.
//
// - Nothing is removed while something could still write to the volume: its VM's
//   deletion isn't confirmed, or a credential that can write hasn't expired.
// - Only objects under the volume's own two prefixes are deleted. Both lists are
//   read and checked before the first deletion, and each object right before the
//   call. The credential is limited to these prefixes as well.
// - A failed try is repeated MAX_ATTEMPTS times in all, with growing pauses. Then
//   it stops, and alerts until a person has dealt with it.
// - Each try has a claim. One that lost it, because its hub was taken for dead,
//   can't end the next one's try or remove the row.
// - The row goes last, and not while the volume is still being paid for.

import { randomUUID } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import { deleteR2Object } from "@cocalc/backend/r2";
import getPool from "@cocalc/database/pool";
import {
  conditionAlert,
  conditionCleared,
} from "@cocalc/server/hosts/condition-alert";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { isValidUUID } from "@cocalc/util/misc";
import { recordCloudVolumeEvent } from "./audit";
import { getCloudHomeConfig } from "./config";
import {
  cloudVolumePrefixes,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
} from "./credentials";
import { sanitizeSbCloudText } from "./sb-cloud";
import { listVolumeObjects } from "./volume-list";
import { requireCloudVolumeRole } from "./volume-role";

const logger = getLogger("server:compute:cloud-home:deletion");

/** Tries in all, about two days with the pauses between them. */
export const MAX_ATTEMPTS = 10;
const FIRST_PAUSE_MS = 5 * 60_000;
const MAX_PAUSE_MS = 24 * 60 * 60_000;

/** The pause after this many failed tries: doubled each time. */
export function cleanupPauseMs(attempts: number): number {
  return Math.min(FIRST_PAUSE_MS * 2 ** (attempts - 1), MAX_PAUSE_MS);
}

/** One try works for this long, then lets the next one go on. */
const TRY_MS = 20 * 60_000;
/** After this, the hub that made a try is taken for dead. */
const CLAIM_MS = 30 * 60_000;
/** Longer than a try. */
const CREDENTIAL_TTL_SECONDS = 60 * 60;
const CONCURRENCY = 8;
/** Then a try gives up: more would fail the same way. */
const MAX_FAILED_OBJECTS = 10;

/** A deletion that isn't finished after this alerts, whatever it waits for. */
export const OVERDUE_MS = 3 * 24 * 60 * 60_000;
export const DELETION_ALERT_SUBJECT = "Cloud /home deletion is stuck";
const ALERT_REMINDER_MINUTES = 24 * 60;

interface DeletedVolume {
  id: string;
  vm_id: string | null;
  role: string;
  bucket: string;
  attempts: number;
  /** of this try */
  claim: string;
}

/** The volume's objects. */
export interface CloudVolumeObjects {
  list: (prefix: string) => Promise<string[]>;
  /** an object that is gone already is no error */
  remove: (key: string) => Promise<void>;
  close: () => Promise<void>;
}

/** With a credential for just this volume. */
export async function openCloudVolumeObjects(
  volume: Pick<DeletedVolume, "id" | "vm_id" | "role" | "bucket">,
): Promise<CloudVolumeObjects> {
  const config = await getCloudHomeConfig();
  if (!config) throw new Error("cloud /home isn't configured on this site");
  const { r2 } = config;
  const { bucket } = volume;
  const about = {
    bucket,
    volume_id: volume.id,
    role: requireCloudVolumeRole(volume.role),
    vm_id: volume.vm_id ?? "",
    reason: "delete" as const,
  };
  const credentials = await mintCloudVolumeCredentials({
    r2,
    ...about,
    ttl_seconds: CREDENTIAL_TTL_SECONDS,
  });
  const auth = {
    endpoint: `https://${r2.account_id}.r2.cloudflarestorage.com`,
    accessKey: credentials.access_key_id,
    secretKey: credentials.secret_access_key,
    sessionToken: credentials.session_token,
    bucket,
  };
  return {
    list: async (prefix) =>
      (await listVolumeObjects({ auth, prefix })).map(({ key }) => key),
    remove: (key) => deleteR2Object({ auth, key }),
    close: () =>
      retireCloudVolumeCredentials({
        credentials,
        parent_access_key_id: r2.parent_access_key_id,
        ...about,
      }),
  };
}

/** vols/<id>/ (with HEAD) and lock/vols/<id>/. */
function ownPrefixes(volume_id: string): string[] {
  if (!isValidUUID(volume_id)) throw new Error("invalid cloud volume id");
  return cloudVolumePrefixes(volume_id);
}

/** Throws unless `key` names an object of this volume. */
export function requireOwnObject(volume_id: string, key: string): void {
  const prefix = ownPrefixes(volume_id).find((p) => key.startsWith(p));
  if (
    !prefix ||
    // (an empty, "." or ".." part could end up as another path in the request)
    key
      .slice(prefix.length)
      .split("/")
      .some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("not deleting an object that isn't the volume's");
  }
}

/** Deletes the volume's objects; HEAD's prefix first, so that a half deleted
 * volume doesn't look like a whole one. `finished`: none is left. */
async function removeObjects(
  volume_id: string,
  objects: CloudVolumeObjects,
  stopAt: number,
): Promise<{ removed: number; finished: boolean }> {
  // Both lists, whole and checked, before the first object is deleted: a wrong list
  // is no list to work from.
  const lists: string[][] = [];
  for (const prefix of ownPrefixes(volume_id)) {
    const keys = await objects.list(prefix);
    for (const key of keys) requireOwnObject(volume_id, key);
    lists.push(keys);
  }
  let removed = 0;
  for (const keys of lists) {
    const errors: unknown[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (next < keys.length && errors.length < MAX_FAILED_OBJECTS) {
          if (Date.now() >= stopAt) return;
          const key = keys[next++];
          try {
            requireOwnObject(volume_id, key);
            await objects.remove(key);
            removed += 1;
          } catch (err) {
            errors.push(err);
          }
        }
      }),
    );
    if (errors.length) throw errors[0];
    if (next < keys.length) return { removed, finished: false };
  }
  for (const prefix of ownPrefixes(volume_id)) {
    if ((await objects.list(prefix)).length) {
      throw new Error("there are still objects in storage");
    }
  }
  return { removed, finished: true };
}

/** Nothing can write to volume `v` any more. */
const NO_WRITER = `(v.vm_id IS NULL OR EXISTS (
    SELECT 1 FROM compute_vms vm
     WHERE vm.id=v.vm_id AND vm.deleted_at IS NOT NULL))
  AND NOT EXISTS (
    SELECT 1 FROM compute_resource_events e
     WHERE e.resource_id=v.id AND e.action='cloud_home_credential_minted'
       AND e.details->>'permission' IS DISTINCT FROM 'object-read-only'
       AND e.details->>'reason' IS DISTINCT FROM 'delete'
       AND COALESCE((e.details->>'ended_by')::timestamptz, 'infinity')
           > NOW())`;

const REQUESTED = `v.state='deleting' AND v.password_encrypted IS NULL
  AND v.delete_requested_at IS NOT NULL`;

/** Volume `v` is still being paid for: by its billing state, which is written
 * before a purchase is opened, and because the purchase may be on another bay
 * (the account's home bay); or by a purchase or a course's hold on this one. */
const BILLING_OPEN = `(COALESCE(v.billing_state, 'closed') <> 'closed'
  OR EXISTS (SELECT 1 FROM purchases p
              WHERE p.account_id=v.owner_account_id
                AND p.service='dedicated-host'
                AND p.tag='dedicated-host:' || v.id::text
                AND p.period_end IS NULL)
  OR EXISTS (SELECT 1 FROM compute_funding_reservations r
              WHERE r.resource_id=v.id AND r.state <> 'settled'))`;

/** Removes the row of a volume without objects. The only place that does, so the
 * only one that must know when it may. */
async function purgeRow(volume: DeletedVolume, removed: number): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT ${BILLING_OPEN} AS billing_open,
              COALESCE(v.stored_bytes, 0) + COALESCE(v.pushed_bytes_since_measured, 0)
                AS stored_bytes
         FROM compute_cloud_volumes v
        WHERE v.id=$1 AND v.cleanup_claim=$2 AND ${REQUESTED} AND ${NO_WRITER}
          FOR UPDATE OF v`,
      [volume.id, volume.claim],
    );
    if (!rows[0]) throw new Error("it may not be removed any more");
    if (rows[0].billing_open !== false) {
      throw new Error("its billing is still open");
    }
    await recordCloudVolumeEvent(
      {
        volume_id: volume.id,
        action: "cloud_home_volume_purged",
        status: "success",
        actor_kind: "worker",
        old_state: "deleting",
        new_state: "deleted",
        details: {
          vm_id: volume.vm_id,
          role: volume.role,
          removed,
          // (until now: for the list in uncharged.ts)
          stored_bytes: Number(rows[0].stored_bytes),
        },
      },
      client,
    );
    await client.query("DELETE FROM compute_cloud_volumes WHERE id=$1", [
      volume.id,
    ]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** The next volume that is due; the try counts from here, also if the hub dies. */
async function claimNext(): Promise<DeletedVolume | undefined> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET cleanup_attempts=cleanup_attempts + 1, cleanup_claim=$3,
            updated_at=NOW(),
            cleanup_next_at=NOW() + $2 * interval '1 millisecond'
      WHERE id=(SELECT v.id FROM compute_cloud_volumes v
                 WHERE ${REQUESTED} AND ${NO_WRITER}
                   AND v.cleanup_attempts < $1 AND v.cleanup_next_at <= NOW()
                 ORDER BY v.cleanup_next_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, vm_id, role, bucket, cleanup_attempts AS attempts,
                cleanup_claim AS claim`,
    [MAX_ATTEMPTS, CLAIM_MS, randomUUID()],
  );
  return rows[0];
}

/** Ends a try. Does nothing if another one has begun since. */
async function endTry(
  volume: DeletedVolume,
  next: { attempts: number; pause_ms: number; error: string | null },
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes
        SET cleanup_attempts=$3, cleanup_error=$4, cleanup_claim=NULL,
            updated_at=NOW(),
            cleanup_next_at=NOW() + $5 * interval '1 millisecond'
      WHERE id=$1 AND state='deleting' AND cleanup_claim=$2`,
    [volume.id, volume.claim, next.attempts, next.error, next.pause_ms],
  );
}

export type CloudVolumeCleanup = { id: string; removed: number } & (
  | { outcome: "purged" }
  /** time was up: the next try goes on, at once */
  | { outcome: "unfinished" }
  | { outcome: "failed"; error: string }
);

async function cleanUp(
  volume: DeletedVolume,
  open: typeof openCloudVolumeObjects,
  try_ms: number,
): Promise<CloudVolumeCleanup> {
  const { id, attempts } = volume;
  let objects: CloudVolumeObjects | undefined;
  try {
    objects = await open(volume);
    const { removed, finished } = await removeObjects(
      id,
      objects,
      Date.now() + try_ms,
    );
    if (!finished) {
      // it got on, so it isn't one of the failures that are counted
      if (!removed) throw new Error("nothing was removed in time");
      await endTry(volume, { attempts: 0, pause_ms: 0, error: null });
      return { id, removed, outcome: "unfinished" };
    }
    await purgeRow(volume, removed);
    logger.info("cloud /home: a volume was removed", { id, removed });
    return { id, removed, outcome: "purged" };
  } catch (err) {
    const error =
      sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(0, 500) ||
      "unknown error";
    logger.warn("cloud /home: a volume could not be removed", {
      id,
      attempts,
      error,
    });
    const pause_ms = attempts < MAX_ATTEMPTS ? cleanupPauseMs(attempts) : 0;
    await endTry(volume, { attempts, pause_ms, error });
    return { id, removed: 0, outcome: "failed", error };
  } finally {
    // (what was done counts, whatever this says)
    await objects?.close().catch((err) =>
      logger.warn("cloud /home: could not retire the cleanup's credential", {
        id,
        err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
          0,
          300,
        ),
      }),
    );
  }
}

/** Alerts while a deletion on this bay has failed for good or is overdue. From the
 * rows alone, so no restart loses an alert. Returns how many there are. Throws if
 * no admin can be told.
 * A maintenance task of its own, on every bay, and not part of the cleanup: that
 * can take hours, hang or fail, and this has to say so. */
export async function alertStuckCloudVolumeDeletions(): Promise<number> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM compute_cloud_volumes
      WHERE state='deleting'
        AND ((cleanup_attempts >= $1 AND cleanup_next_at <= NOW())
             OR delete_requested_at < NOW() - $2 * interval '1 millisecond')
      ORDER BY id`,
    [MAX_ATTEMPTS, OVERDUE_MS],
  );
  if (!rows.length) {
    await conditionCleared(DELETION_ALERT_SUBJECT);
    return 0;
  }
  await conditionAlert({
    subject: DELETION_ALERT_SUBJECT,
    body: [
      `${rows.length} deleted cloud /home volume(s) on ${getConfiguredBayId()} still have data in storage or a record. They can't be opened any more.`,
      "",
      ...rows.slice(0, 20).map(({ id }) => `- ${id}`),
      "",
      "See cleanup_error in compute_cloud_volumes, and docs/managed-vm-cloud-home.md, Deleting a volume.",
    ].join("\n"),
    reminderMinutes: ALERT_REMINDER_MINUTES,
    required: true,
  });
  return rows.length;
}

/** Works on up to `limit` volumes that are due, one after the other. For a
 * maintenance task of every bay; several may run at once. What doesn't get done is
 * reported by alertStuckCloudVolumeDeletions, which must run on its own. */
export async function cleanUpDeletedCloudVolumes({
  limit = 10,
  open = openCloudVolumeObjects,
  try_ms = TRY_MS,
}: {
  limit?: number;
  open?: typeof openCloudVolumeObjects;
  try_ms?: number;
} = {}): Promise<CloudVolumeCleanup[]> {
  const done: CloudVolumeCleanup[] = [];
  while (done.length < limit) {
    const volume = await claimNext();
    if (!volume) break;
    done.push(await cleanUp(volume, open, try_ms));
  }
  return done;
}
