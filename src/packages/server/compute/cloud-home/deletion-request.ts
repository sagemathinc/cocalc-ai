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
// - its owner deletes the /home of a VM that is already deleted,
// - the owner's account is deleted, or
// - the owner's account can't pay for it, and CoCalc deletes the VM together with its
//   /home after all notices (deleteCloudHomeOfUnfundedVm).
// Not for any other reason that the system has to delete a VM, and never because of what
// a course, a sponsor or the site pays or doesn't. The table knows these reasons too
// (compute_cloud_volumes_deletion_requested).
//
// The bay that owns the VM is authoritative: call these only there.
//
// The order of locks, here and wherever a volume is created or changed: the
// account's fence, the VM, the volume. Whoever needs an earlier one takes it
// first. A volume is created only under its account's fence (ensureCloudVolume),
// so while an account's deletion holds it, no volume of that account can appear.

import getPool, { type PoolClient } from "@cocalc/database/pool";
import { assertAccountNotRehoming } from "@cocalc/server/accounts/rehome-fence";
import { UNPAID_DELETE } from "../contract";
import { recordCloudVolumeEvent } from "./audit";

type Queryable = Pick<PoolClient, "query">;

type CloudVolumeDeleteReason =
  | "vm-delete"
  | "volume-delete"
  | "account-delete"
  | "no-funding";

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

/** The only way to delete a volume. Locks the volumes, so lock a VM before this,
 * never afterwards. One that is already being deleted keeps its first request. Returns
 * the ids of those requested now. */
async function requestDeletion(
  db: Queryable,
  where: "id" | "vm_id" | "owner_account_id",
  value: string,
  request: Request,
): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT id, vm_id, role, state,
            server_hold IS NOT NULL OR restore_grant IS NOT NULL AS unclear
       FROM compute_cloud_volumes
      WHERE ${where}=$1::uuid AND state <> 'deleting' ORDER BY id FOR UPDATE`,
    [value],
  );
  for (const { id, vm_id, role, state, unclear } of rows) {
    // (seen before too, but this is the look that counts: its row is locked. Whoever asks
    //  for this deletes the VM in the same transaction, so that must not happen either)
    if (request.reason === "no-funding" && unclear) {
      throw new Error("a server of this /home may have the only copy of files");
    }
    await db.query(
      `UPDATE compute_cloud_volumes
          SET state='deleting', password_encrypted=NULL,
              delete_requested_at=NOW(), delete_requested_by=$2,
              delete_reason=$3::text, cleanup_attempts=0, cleanup_error=NULL,
              cleanup_next_at=NOW() + $4 * interval '1 millisecond',
              -- (its last hours may not be charged yet: the row stays until a pass
              --  of charge.ts did that, whether or not a purchase is open)
              billing_state=CASE WHEN charge_from IS NULL
                                 THEN billing_state ELSE 'open' END,
              -- (its owner deletes the VM with all that is on it. Nobody else can
              --  decide that for a server that is held.)
              server_hold=CASE WHEN $3::text='vm-delete'
                               THEN NULL ELSE server_hold END,
              restore_grant=CASE WHEN $3::text='vm-delete'
                                 THEN NULL ELSE restore_grant END,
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

/** The VM's row, locked. */
async function lockVm(db: Queryable, vm_id: string) {
  const { rows } = await db.query(
    `SELECT owner_account_id, desired_state, deleted_at
       FROM compute_vms WHERE id=$1 FOR SHARE`,
    [vm_id],
  );
  return rows[0];
}

/** A VM is being deleted: what becomes of its /home. In the transaction (`db`)
 * that marks the VM as deleted, after it did: it has the VM's lock then, so this
 * doesn't take the account's fence. Returns whether /home is deleted now. */
export async function decideCloudHomeOfDeletedVm(
  db: Queryable,
  opts: {
    vm_id: string;
    /** true: /home is deleted with the VM. Only the VM's owner can decide that.
     * false: it stays, like a disk of its own, until its owner deletes it
     * (deleteCloudVolumeOfDeletedVm). Always false if the system deletes the VM
     * (but see deleteCloudHomeOfUnfundedVm). */
    delete_home: boolean;
    actor_account_id: string | null;
    actor_kind: "human" | "agent" | "system";
    idempotency_key: string;
  },
): Promise<boolean> {
  if (opts.delete_home !== true) return false;
  const vm = await lockVm(db, opts.vm_id);
  if (!vm || !(vm.deleted_at || vm.desired_state === "deleted")) {
    throw new Error("the VM of this /home isn't being deleted");
  }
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

/** CoCalc deletes a VM that its owner's account can't pay for, after all notices: its
 * /home is deleted with it. In the transaction (`db`) that gives that order, after it did,
 * like decideCloudHomeOfDeletedVm. So from then on the order can't be taken back, also if
 * an admin turns the setting off (noteUnpaidDelete). Only a VM that its owner's account
 * pays for: whoever else pays, or no longer does, /home stays. */
export async function deleteCloudHomeOfUnfundedVm(
  db: Queryable,
  { vm_id, idempotency_key }: { vm_id: string; idempotency_key: string },
): Promise<void> {
  const { rows } = await db.query(
    `SELECT 1 FROM compute_vms
      WHERE id=$1 AND desired_state='deleted' AND deleted_at IS NULL
        AND funding_mode IN ('account-prepaid', 'account-postpaid')
        AND metadata#>'{billing,course_funding}' IS NULL
        AND metadata#>>'{${UNPAID_DELETE},payer}'='account'
        FOR SHARE`,
    [vm_id],
  );
  if (!rows[0]) {
    throw new Error("this VM isn't being deleted because its owner can't pay");
  }
  await requestDeletion(db, "vm_id", vm_id, {
    reason: "no-funding",
    actor_account_id: null,
    actor_kind: "system",
    idempotency_key,
  });
}

/** The owner deletes the /home that a deleted VM left. Only once the provider
 * confirmed the VM's deletion: until then its server may still use /home. */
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
  /** its VM exists, or isn't confirmed to be gone */
  | "in-use"
> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await assertAccountNotRehoming({
      db: client,
      account_id: opts.owner_account_id,
      action: "delete a cloud /home",
    });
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
      !(await lockVm(client, rows[0].vm_id))?.deleted_at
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
 * account's VMs: the objects of a volume stay until its VM is gone.
 *
 * It locks no VM, so none can hold up the account's deletion. A volume that is
 * being created is either there already, or its creation waits for the fence, and
 * then finds the account deleted. */
export async function deleteCloudVolumesOfAccount(
  db: Queryable,
  opts: {
    account_id: string;
    /** null: the system (`initiator` says why) */
    actor_account_id: string | null;
    initiator: string;
  },
): Promise<string[]> {
  // (the caller has it: it must be its first lock)
  await assertAccountNotRehoming({
    db,
    account_id: opts.account_id,
    action: "delete the account's cloud /homes",
  });
  // A hub may run before its database has the table. Then there is no volume, and an
  // account can be deleted all the same.
  const { rows } = await db.query(
    "SELECT to_regclass('compute_cloud_volumes') IS NULL AS missing",
  );
  if (rows[0]?.missing) return [];
  return await requestDeletion(db, "owner_account_id", opts.account_id, {
    reason: "account-delete",
    actor_account_id: opts.actor_account_id,
    actor_kind: opts.actor_account_id ? "human" : "system",
    idempotency_key: `account-delete:${opts.account_id}`,
    initiator: opts.initiator,
  });
}
