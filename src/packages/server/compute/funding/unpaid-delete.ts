/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// CoCalc's own order to delete a VM or volume that isn't paid for. It counts only while
// the setting that it was given under is the same (courseDeletionSwitch and
// unfunded_deletion_switch). So that is asked twice: in the transaction with the order,
// and here, before anything is sent to the provider. If it was turned off meanwhile, also
// if it is on again, the order is taken back, and the resource is as it was before.
// What a person asked for, or a VM's own expiration, isn't concerned.

import { getLogger } from "@cocalc/backend/logger";
import type { PoolClient } from "@cocalc/database/pool";
import { unfunded_deletion_switch } from "@cocalc/util/db-schema/site-defaults";
import { courseDeletionSwitch } from "../config";
import { DELETE_REQUESTED, markDeleteUnsent, UNPAID_DELETE } from "../contract";
import { withLockedComputeVm } from "../db";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { withLockedComputeVolume } from "../volume-db";

const logger = getLogger("server:compute:unpaid-delete");

const TABLES = { vm: "compute_vms", volume: "compute_volumes" } as const;
type Kind = keyof typeof TABLES;
type Payer = "account" | "course";
/** metadata.billing.enforcement.state, for one that its owner's account pays for */
export const DELETING_UNFUNDED = "deprovision_pending";
type Db = Pick<PoolClient, "query">;

interface Order {
  payer: Payer;
  switched_on: string;
  was: { state: string; desired_state: string; enforcement?: string };
  /** the provider may have been asked */
  sent?: boolean;
}

/** Which time the deletion was turned on, or null if it is off: as it is on this bay
 * now, not as it was cached, and with `lock` until the transaction ends. */
export async function deletionSwitch(
  db: Db,
  payer: Payer,
  lock = false,
): Promise<string | null> {
  const { rows } = await db.query(
    `SELECT name,value FROM server_settings
      WHERE name IN ('compute_vm_unfunded_deletion','compute_vm_course_retention_enabled')
      ORDER BY name${lock ? " FOR SHARE" : ""}`,
  );
  const settings = Object.fromEntries(rows.map((r) => [r.name, r.value]));
  return payer === "course"
    ? (courseDeletionSwitch(settings) ?? null)
    : unfunded_deletion_switch(settings.compute_vm_unfunded_deletion);
}

/** Notes the order on the resource, in the transaction with it. `was` is the row
 * before. */
export async function noteUnpaidDelete(
  db: Db,
  kind: Kind,
  id: string,
  {
    was: { state, desired_state, metadata },
    ...order
  }: Omit<Order, "was"> & {
    was:
      | Pick<ComputeVmRow, "state" | "desired_state" | "metadata">
      | Pick<ComputeVolumeRow, "state" | "desired_state" | "metadata">;
  },
): Promise<void> {
  const enforcement = metadata?.billing?.enforcement?.state;
  await writeNote(db, kind, id, {
    ...order,
    was: { state, desired_state, ...(enforcement ? { enforcement } : {}) },
  });
}

async function writeNote(db: Db, kind: Kind, id: string, note: Order) {
  await db.query(
    `UPDATE ${TABLES[kind]} SET metadata=COALESCE(metadata,'{}'::jsonb) || $2::jsonb WHERE id=$1`,
    [id, JSON.stringify({ [UNPAID_DELETE]: note })],
  );
}

/** Before an order is carried out (`send`), or given again.
 * - go: it still counts, or it isn't one of these.
 * - kept: it was taken back.
 * - wait: it doesn't count any more, but the provider may have been asked before. So
 *   the volume may be gone, and only a person decides now. (A VM's delete goes on then:
 *   it has lost its access, and perhaps its instance.) */
export async function checkUnpaidDelete(
  kind: Kind,
  id: string,
  { send }: { send: boolean },
): Promise<"go" | "kept" | "wait"> {
  const check = async (
    client: PoolClient,
    row: ComputeVmRow | ComputeVolumeRow | undefined,
  ) => {
    const { enforcement } = row?.metadata?.billing ?? {};
    const order: Order | undefined =
      row?.metadata?.[UNPAID_DELETE] ??
      // (of a hub from before there was a switch)
      (kind === "volume" && enforcement?.state === DELETING_UNFUNDED
        ? {
            payer: "account",
            switched_on: enforcement.deletion?.switched_on ?? "",
            was: row,
            sent: true,
          }
        : undefined);
    const expires_at = (row as ComputeVmRow | undefined)?.expires_at;
    if (
      !order ||
      row!.deleted_at ||
      row!.desired_state !== "deleted" ||
      row!.metadata![DELETE_REQUESTED] ||
      (expires_at && expires_at.valueOf() <= Date.now())
    )
      return "go";
    if (kind === "vm" && order.sent) return "go";
    if (
      (await deletionSwitch(client, order.payer, true)) === order.switched_on
    ) {
      if (send && !order.sent)
        await writeNote(client, kind, id, { ...order, sent: true });
      return "go";
    }
    if (order.sent) return "wait";
    const { [UNPAID_DELETE]: _, ...metadata } = markDeleteUnsent(
      row!,
      false,
    ).metadata;
    // (what its owner was told doesn't count any more: advanceUnfundedDeletion)
    if (order.payer === "account")
      metadata.billing = {
        ...metadata.billing,
        enforcement: { ...enforcement, state: order.was.enforcement },
      };
    await client.query(
      `UPDATE ${TABLES[kind]} SET state=$2,desired_state=$3,metadata=$4::jsonb,updated_at=NOW() WHERE id=$1`,
      [id, order.was.state, order.was.desired_state, JSON.stringify(metadata)],
    );
    if (order.payer === "course")
      await client.query(
        "UPDATE compute_course_retentions SET state='ended',reason='turned-off' WHERE resource_id=$1 AND state='deleted'",
        [id],
      );
    logger.info("an unpaid disk isn't deleted: that was turned off", {
      kind,
      id,
      order,
    });
    return "kept";
  };
  return kind === "vm"
    ? await withLockedComputeVm(id, check)
    : await withLockedComputeVolume(id, check);
}
