/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import type { ComputeVmRow, ComputeVolumeRow } from "./types";

/** Record that a VM or volume is to be deleted on request, after ownership and
 * authorization were checked. The state, the event and the work are committed
 * together on the locked row, so a worker sees all of the request or nothing,
 * see oldFundingDeletionVerdict.
 */
export async function requestComputeDeletion<
  T extends ComputeVmRow | ComputeVolumeRow,
>(opts: {
  kind: "vm" | "volume";
  resource: T;
  actor_account_id: string;
  actor_kind: string;
  idempotency_key: string;
}): Promise<T> {
  const { kind, resource, idempotency_key } = opts;
  const vm = kind === "vm";
  const table = vm ? "compute_vms" : "compute_volumes";
  const action = vm ? "delete" : "delete_volume";
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const {
      rows: [old],
    } = await client.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [
      resource.id,
    ]);
    if (!old || old.deleted_at)
      throw new Error(`compute ${vm ? "VM" : "volume"} is already deleted`);
    if (!vm && (old.attached_vm_id || old.attachment_state !== "detached"))
      throw new Error("cannot delete an attached or uncertain compute volume");
    const {
      rows: [next],
    } = await client.query<T>(
      `UPDATE ${table} SET desired_state='deleted',state='deleting',${vm ? "" : "error=NULL,"}updated_at=NOW()
       WHERE id=$1 RETURNING *`,
      [resource.id],
    );
    await client.query(
      `INSERT INTO compute_resource_events (id,resource_kind,resource_id,owner_account_id,project_id,actor_account_id,actor_kind,action,idempotency_key,old_state,new_state,status,details,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'delete',$8,$9,'deleting','requested','{}',NOW())`,
      [
        randomUUID(),
        kind,
        resource.id,
        old.owner_account_id,
        vm ? (old.project_id ?? null) : null,
        opts.actor_account_id,
        opts.actor_kind,
        idempotency_key,
        old.state,
      ],
    );
    // A deletion because funding ended may be queued. It becomes this one, as
    // the other could be dropped later. One in progress can't be changed, so
    // this one is queued after it.
    const { rowCount } = await client.query(
      `UPDATE compute_resource_work SET idempotency_key=$3,payload=payload-'funding_epoch',not_before=NULL,updated_at=NOW()
       WHERE resource_id=$1 AND action=$2 AND state='queued' AND payload->>'funding_epoch' IS NOT NULL`,
      [resource.id, action, idempotency_key],
    );
    if (!rowCount)
      await client.query(
        `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
         SELECT $1,$2,$3,$4,$5,'{}','queued',0,NOW(),NOW()
         WHERE NOT EXISTS (SELECT 1 FROM compute_resource_work WHERE resource_id=$3 AND action=$4
           AND state IN ('queued','in_progress') AND payload->>'funding_epoch' IS NULL)`,
        [randomUUID(), kind, resource.id, action, idempotency_key],
      );
    await client.query("COMMIT");
    return next;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
