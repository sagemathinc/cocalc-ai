/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deciding that a cloud /home volume is deleted. This can't be undone: the
// volume's password is erased in the same transaction that records who asked,
// why and when, so from then on the hub can't open it. Its objects in R2 and its
// row are removed later (deletion.ts).
//
// A volume is treated like a persistent disk. It is deleted only because
// - its owner deletes the VM together with its /home,
// - its owner deletes the /home of a VM that is already deleted, or
// - the owner's account is deleted.
// Never because funding ended or is missing, a course's included, and never
// because the system deletes the VM. There is no reason for that, here or in the
// table (compute_cloud_volumes_deletion_request).
//
// The bay that owns the VM is authoritative: call these only there.

import getPool, { type PoolClient } from "@cocalc/database/pool";
import { recordCloudVolumeEvent } from "./audit";

type Queryable = Pick<PoolClient, "query">;

type CloudVolumeDeleteReason = "vm-delete" | "volume-delete" | "account-delete";

/** Until the first try to remove the objects: what the hub was doing with the
 * volume when it was requested is over by then. */
export const FIRST_CLEANUP_DELAY_MS = 15 * 60_000;

interface Request {
  reason: CloudVolumeDeleteReason;
  actor_account_id: string | null;
  /** human, agent or system */
  actor_kind: string;
  idempotency_key: string;
  /** who started an account's deletion */
  initiator?: string;
}

/** The only way to delete a volume. Locks the volumes: lock their VMs before. One
 * that is already being deleted keeps its first request. Returns the ids of those
 * requested now. */
async function requestDeletion(
  db: Queryable,
  where: "id" | "vm_id" | "owner_account_id",
  value: string,
  request: Request,
): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT id, vm_id, role, state FROM compute_cloud_volumes
      WHERE ${where}=$1::uuid AND state <> 'deleting' ORDER BY id FOR UPDATE`,
    [value],
  );
  for (const { id, vm_id, role, state } of rows) {
    await db.query(
      `UPDATE compute_cloud_volumes
          SET state='deleting', password_encrypted=NULL,
              delete_requested_at=NOW(), delete_requested_by=$2,
              delete_reason=$3, cleanup_attempts=0, cleanup_error=NULL,
              cleanup_next_at=NOW() + $4 * interval '1 millisecond',
              updated_at=NOW()
        WHERE id=$1`,
      [id, request.actor_account_id, request.reason, FIRST_CLEANUP_DELAY_MS],
    );
    await recordCloudVolumeEvent(
      {
        volume_id: id,
        action: "cloud_home_volume_deletion_requested",
        status: "success",
        actor_kind: request.actor_kind,
        actor_account_id: request.actor_account_id,
        idempotency_key: request.idempotency_key,
        old_state: state,
        new_state: "deleting",
        details: {
          vm_id,
          role,
          reason: request.reason,
          initiator: request.initiator,
        },
      },
      db,
    );
  }
  return rows.map(({ id }) => id);
}

/** The VM's row, locked: before its volume, as everywhere (volumes.ts). */
async function lockVm(db: Queryable, vm_id: string) {
  const { rows } = await db.query(
    `SELECT owner_account_id, desired_state, deleted_at
       FROM compute_vms WHERE id=$1 FOR SHARE`,
    [vm_id],
  );
  const vm = rows[0];
  return (
    vm && { ...vm, deleted: vm.deleted_at || vm.desired_state === "deleted" }
  );
}

/** A VM is being deleted: what becomes of its /home. In the transaction (`db`)
 * that marks the VM as deleted, after it did. Returns whether /home is deleted
 * now. */
export async function decideCloudHomeOfDeletedVm(
  db: Queryable,
  opts: {
    vm_id: string;
    /** true: /home is deleted with the VM. Only the VM's owner can decide that.
     * false: it stays, like a disk of its own, until its owner deletes it
     * (deleteCloudVolumeOfDeletedVm). Always false if the system deletes the VM:
     * it expired, or has no funding. */
    delete_home: boolean;
    actor_account_id: string | null;
    actor_kind: "human" | "agent" | "system";
    idempotency_key: string;
  },
): Promise<boolean> {
  if (opts.delete_home !== true) return false;
  const vm = await lockVm(db, opts.vm_id);
  if (!vm?.deleted) throw new Error("the VM of this /home isn't being deleted");
  if (
    !opts.actor_account_id ||
    opts.actor_account_id !== vm.owner_account_id ||
    opts.actor_kind === "system"
  ) {
    throw new Error("only the owner of a VM can delete its /home");
  }
  const ids = await requestDeletion(db, "vm_id", opts.vm_id, {
    reason: "vm-delete",
    actor_account_id: opts.actor_account_id,
    actor_kind: opts.actor_kind,
    idempotency_key: opts.idempotency_key,
  });
  return ids.length > 0;
}

/** The owner deletes the /home that a deleted VM left. */
export async function deleteCloudVolumeOfDeletedVm(opts: {
  id: string;
  owner_account_id: string;
  actor_kind: "human" | "agent";
  idempotency_key: string;
}): Promise<
  | "requested"
  | "already-requested"
  /** no such volume, or not this account's */
  | "not-found"
  /** its VM exists: delete that instead */
  | "in-use"
> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT vm_id FROM compute_cloud_volumes
        WHERE id=$1 AND owner_account_id=$2`,
      [opts.id, opts.owner_account_id],
    );
    let result: Awaited<ReturnType<typeof deleteCloudVolumeOfDeletedVm>>;
    if (!rows[0]) {
      result = "not-found";
    } else if (
      rows[0].vm_id &&
      !(await lockVm(client, rows[0].vm_id))?.deleted
    ) {
      result = "in-use";
    } else {
      const ids = await requestDeletion(client, "id", opts.id, {
        reason: "volume-delete",
        actor_account_id: opts.owner_account_id,
        actor_kind: opts.actor_kind,
        idempotency_key: opts.idempotency_key,
      });
      result = ids.length ? "requested" : "already-requested";
    }
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** An account is being deleted: so are all its volumes on this bay. In the
 * transaction (`db`) that marks the account as deleted, before it does. Not the
 * account's VMs: the objects of a volume stay until its VM is gone. */
export async function deleteCloudVolumesOfAccount(
  db: Queryable,
  opts: {
    account_id: string;
    /** null: the system (`initiator` says why) */
    actor_account_id: string | null;
    initiator: string;
  },
): Promise<string[]> {
  // First the VMs: a volume that is being created for one of them
  // (ensureCloudVolume) is either there afterwards, or refused, because that
  // looks at the account after it locked the VM.
  await db.query(
    `SELECT id FROM compute_vms
      WHERE owner_account_id=$1 AND deleted_at IS NULL ORDER BY id FOR SHARE`,
    [opts.account_id],
  );
  return await requestDeletion(db, "owner_account_id", opts.account_id, {
    reason: "account-delete",
    actor_account_id: opts.actor_account_id,
    actor_kind: opts.actor_account_id ? "human" : "system",
    idempotency_key: `account-delete:${opts.account_id}`,
    initiator: opts.initiator,
  });
}
