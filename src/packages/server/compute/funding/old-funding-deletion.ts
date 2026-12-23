/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// The end of its funding no longer deletes anything of a course
// (fundingEndDeletes), but a worker from before that rule may have requested
// such a deletion. The two functions that delete a VM or a volume ask here first.

import getPool from "@cocalc/database/pool";
import { randomUUID } from "node:crypto";
import { getLogger } from "@cocalc/backend/logger";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import {
  ComputeWorkLeaseLostError,
  markCurrentComputeWorkLeaseLost,
  requireCurrentComputeWorkLease,
} from "../work-lease";

const logger = getLogger("compute:funding:old-funding-deletion");

/** When a deletion was held, in metadata.billing.course_funding. */
export const DELETION_HELD_AT = "deletion_held_at";

export type DeletionVerdict =
  /** go ahead */
  | "delete"
  /** only the funding deadline wanted it, and nothing was done: taken back */
  | "kept"
  /** the same, but a worker may have begun it. Neither finished nor taken back:
   * the daily alert shows it, and the owner can still delete it. */
  | "held";

/** Whether to go ahead with a deletion. Decided on the locked row, before
 * anything is done at the provider.
 *
 * Every other deletion wins: a user's (requestComputeDeletion commits its event
 * and state together), an expiry, and any with work of its own. */
export async function oldFundingDeletionVerdict(
  kind: "vm" | "volume",
  resource: ComputeVmRow | ComputeVolumeRow,
): Promise<DeletionVerdict> {
  if (
    resource.deleted_at ||
    resource.metadata?.billing?.course_funding?.binding?.source?.kind !==
      "course"
  )
    return "delete";
  const vm = kind === "vm";
  const table = vm ? "compute_vms" : "compute_volumes";
  const action = vm ? "delete" : "delete_volume";
  // <prefix><funding epoch>
  const prefix = `${vm ? "course-delete" : "course-volume-delete"}:${resource.id}:`;
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // Only the worker that has this work decides. Its row is locked first, as in
    // every write under a lease.
    const lease = requireCurrentComputeWorkLease();
    if (lease) {
      const { rowCount } = await client.query(
        `UPDATE compute_resource_work SET locked_at=NOW(),updated_at=NOW()
         WHERE id=$1 AND state='in_progress' AND locked_by=$2 AND attempt=$3`,
        [lease.id, lease.worker_id, lease.attempt],
      );
      if (!rowCount) {
        markCurrentComputeWorkLeaseLost();
        throw new ComputeWorkLeaseLostError();
      }
    }
    const {
      rows: [row],
    } = await client.query(
      `SELECT desired_state,state,deleted_at,metadata,
        ${vm ? "COALESCE(expires_at<=clock_timestamp(),FALSE)" : "FALSE"} AS expired
       FROM ${table} WHERE id=$1 FOR UPDATE`,
      [resource.id],
    );
    const {
      rows: [old],
    } = await client.query(
      `SELECT id,idempotency_key,created_at::text AS created_at FROM compute_resource_work
       WHERE resource_id=$1 AND action=$2 AND idempotency_key=$3 || (payload->>'funding_epoch')
       ORDER BY created_at DESC LIMIT 1`,
      [resource.id, action, prefix],
    );
    const funding = row?.metadata?.billing?.course_funding;
    const {
      rows: [{ wanted }],
    } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM compute_resource_events
           WHERE resource_id=$1 AND action='delete' AND status='requested')
         OR EXISTS (SELECT 1 FROM compute_resource_work
           WHERE resource_id=$1 AND action=$2 AND payload->>'funding_epoch' IS NULL) AS wanted`,
      [resource.id, action],
    );
    if (
      !row ||
      row.deleted_at ||
      !old ||
      row.expired ||
      wanted ||
      funding?.binding?.source?.kind !== "course"
    ) {
      await client.query("COMMIT");
      return "delete";
    }
    let verdict: DeletionVerdict = "kept";
    if (funding[DELETION_HELD_AT]) verdict = "held";
    else if (row.desired_state === "deleted") {
      // Any work of this resource deletes it while that is its desired state.
      // So nothing was done only if no work was begun since: neither this one
      // before, nor another.
      const {
        rows: [{ begun }],
      } = await client.query(
        `SELECT EXISTS (SELECT 1 FROM compute_resource_work
           WHERE resource_id=$1 AND (updated_at>=$2::timestamp OR id=$3::uuid)
             AND (attempt>0 OR (state<>'queued' AND id IS DISTINCT FROM $4::uuid))) AS begun`,
        [resource.id, old.created_at, old.id, lease?.id ?? null],
      );
      let state: string;
      if (begun) {
        verdict = "held";
        state = row.state;
        await client.query(
          `UPDATE ${table} SET metadata=jsonb_set(metadata,$2::text[],to_jsonb(clock_timestamp())),updated_at=NOW() WHERE id=$1`,
          [resource.id, ["billing", "course_funding", DELETION_HELD_AT]],
        );
      } else {
        const { rows } = await client.query(
          `UPDATE ${table} SET updated_at=NOW(),${
            vm
              ? "desired_state='stopped',state=CASE WHEN stopped_at IS NULL THEN 'stopping' ELSE 'stopped' END"
              : "desired_state='ready',state=CASE WHEN ready_at IS NULL THEN 'failed' ELSE 'ready' END"
          } WHERE id=$1 RETURNING state`,
          [resource.id],
        );
        state = rows[0].state;
        await client.query(
          `UPDATE compute_resource_work SET state='done',error='taken back: course funding no longer deletes',updated_at=NOW()
           WHERE id=$1 AND state='queued'`,
          [old.id],
        );
      }
      await client.query(
        `INSERT INTO compute_resource_events (id,resource_kind,resource_id,owner_account_id,project_id,actor_kind,action,idempotency_key,old_state,new_state,status,details,created_at)
         VALUES ($1,$2,$3,$4,$5,'worker','funding_delete',$6,$7,$8,$9,$10,NOW())`,
        [
          randomUUID(),
          kind,
          resource.id,
          resource.owner_account_id,
          vm ? (resource.project_id ?? null) : null,
          old.idempotency_key,
          row.state,
          state,
          verdict,
          {
            reason: begun
              ? "The end of course funding no longer deletes, but a worker may have begun this deletion. It is neither finished nor taken back."
              : "The end of course funding no longer deletes, and no worker had begun this deletion. It was taken back.",
          },
        ],
      );
      logger.warn("a deletion requested by an old funding deadline", {
        kind,
        id: resource.id,
        verdict,
      });
    }
    await client.query("COMMIT");
    return verdict;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
