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
//
// A hub from before there was such a setting orders without this note, and may not have
// told the owner. What it ordered isn't carried out, whatever the setting is: then all of
// it begins anew here.

import { getLogger } from "@cocalc/backend/logger";
import type { PoolClient } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getConfiguredClusterSeedBayId } from "@cocalc/server/cluster-config";
import { getInterBayBridge } from "@cocalc/server/inter-bay/bridge";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { unfunded_deletion_switch } from "@cocalc/util/db-schema/site-defaults";
import { courseDeletionSwitch } from "../config";
import {
  DELETE_REQUESTED,
  markDeleteUnsent,
  PROVIDER_DELETED,
  unconfirmedDelete,
  UNPAID_DELETE,
} from "../contract";
import { withLockedComputeVm } from "../db";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { withLockedComputeVolume } from "../volume-db";

const logger = getLogger("server:compute:unpaid-delete");

const SEED_TIMEOUT_MS = 10_000;
const TABLES = { vm: "compute_vms", volume: "compute_volumes" } as const;
type Kind = keyof typeof TABLES;
type Payer = "account" | "course";
/** metadata.billing.enforcement.state while it is deleted */
export const DELETING_UNFUNDED = "deprovision_pending";
type Db = Pick<PoolClient, "query">;

interface Order {
  payer: Payer;
  switched_on: string;
  was: { state: string; desired_state: string; enforcement?: string };
  /** the provider may have been asked */
  sent?: boolean;
}

const SETTINGS = [
  "compute_vm_unfunded_deletion",
  "compute_vm_course_retention_enabled",
];

function switchOf(
  payer: Payer,
  rows: { name: string; value?: unknown }[],
): string | null {
  const settings: Record<string, unknown> = Object.fromEntries(
    rows.map(({ name, value }) => [name, value]),
  );
  return payer === "course"
    ? (courseDeletionSwitch(settings) ?? null)
    : unfunded_deletion_switch(settings.compute_vm_unfunded_deletion);
}

/** Which time the deletion was turned on, or null if it is off: as it is on this bay
 * now, not as it was cached, and with `lock` until the transaction ends. */
export async function deletionSwitch(
  db: Db,
  payer: Payer,
  lock = false,
): Promise<string | null> {
  const { rows } = await db.query(
    `SELECT name,value FROM server_settings WHERE name=ANY($1)
      ORDER BY name${lock ? " FOR SHARE" : ""}`,
    [SETTINGS],
  );
  return switchOf(payer, rows);
}

/** Is it still the same at the seed, where admins save the settings? This bay's copy can
 * be old. Asked right before an order. Throws if the seed doesn't answer: then nothing
 * is ordered. */
export async function seedAgrees(
  payer: Payer,
  switched_on: string | null,
): Promise<boolean> {
  const seed = getConfiguredClusterSeedBayId();
  // (its own setting is checked in the transaction)
  if (seed === getConfiguredBayId()) return true;
  const { settings } = await getInterBayBridge()
    .bayOps(seed, { timeout_ms: SEED_TIMEOUT_MS })
    .getSiteSettings({
      names: SETTINGS,
      source_bay_id: getConfiguredBayId(),
    });
  return switchOf(payer, settings) === switched_on;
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

/** An order of a hub from before there was this note: by the key of its work, which only
 * CoCalc's own orders have. A later order, by a person or for another reason, isn't one. */
async function orderWithoutNote(
  db: Db,
  kind: Kind,
  { id, metadata }: ComputeVmRow | ComputeVolumeRow,
): Promise<"tried" | "queued" | undefined> {
  const { rows } = await db.query(
    `SELECT key LIKE 'billing-delete%' OR key LIKE 'retention-expired:%' AS unpaid,
            attempt > 1 OR state IN ('done','failed') OR again AS tried
       FROM (SELECT idempotency_key AS key,state,COALESCE(attempt,0) AS attempt,created_at,
                    EXISTS (SELECT 1 FROM compute_resource_work a WHERE a.resource_id=$1
                       AND a.idempotency_key LIKE 'delete-volume-again:%') AS again
               FROM compute_resource_work
              WHERE resource_id=$1 AND action IN ('delete','delete_volume')
                AND idempotency_key NOT LIKE 'delete-volume-again:%') w
      ORDER BY created_at DESC LIMIT 1`,
    [id],
  );
  if (!rows[0]?.unpaid) return;
  return rows[0].tried ||
    (kind === "vm" &&
      (metadata?.[PROVIDER_DELETED] || unconfirmedDelete({ metadata })))
    ? "tried"
    : "queued";
}

/** False: it certainly isn't one of these orders (without a look at the database). */
export const mayBeUnpaidDelete = ({
  desired_state,
  deleted_at,
  metadata,
}: ComputeVmRow | ComputeVolumeRow): boolean =>
  desired_state === "deleted" &&
  !deleted_at &&
  !metadata?.[DELETE_REQUESTED] &&
  !!(
    metadata?.[UNPAID_DELETE] ||
    (metadata?.billing?.enforcement?.state ?? "ok") !== "ok" ||
    metadata?.billing?.course_funding
  );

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
    if (!row || row.deleted_at || row.desired_state !== "deleted") return "go";
    const { expires_at } = row as Partial<ComputeVmRow>;
    if (
      row.metadata?.[DELETE_REQUESTED] ||
      (expires_at && expires_at.valueOf() <= Date.now())
    )
      return "go";
    const order: Order | undefined = row.metadata?.[UNPAID_DELETE];
    if (!order) {
      const old = await orderWithoutNote(client, kind, row);
      if (!old) return "go";
      if (old === "tried") return kind === "vm" ? "go" : "wait";
      await takeBack(client, kind, row);
      return "kept";
    }
    if (kind === "vm" && order.sent) return "go";
    if (
      (await deletionSwitch(client, order.payer, true)) === order.switched_on
    ) {
      if (send && !order.sent)
        await writeNote(client, kind, id, { ...order, sent: true });
      return "go";
    }
    if (order.sent) return "wait";
    await takeBack(client, kind, row, order);
    return "kept";
  };
  const result =
    kind === "vm"
      ? await withLockedComputeVm(id, check)
      : await withLockedComputeVolume(id, check);
  if (result === "kept") {
    logger.info("an unpaid disk isn't deleted: its order doesn't count", {
      kind,
      id,
    });
    void adminAlert({
      subject: `An unpaid ${kind === "vm" ? "VM" : "home volume"} is kept: ${id}`,
      body: `CoCalc had ordered to delete the ${kind === "vm" ? "VM" : "home volume"} ${id}, which isn't paid for. The setting "Delete Unfunded Disks" was changed since, or a hub of an earlier version ordered it. So it is kept, at the site's cost for now. While the setting is on, its owner gets the full time again, with all notices.`,
      dedupMinutes: 24 * 60,
      dedupBySubject: true,
    });
  }
  return result;
}

/** The resource is as before the order. What its owner was told doesn't count any more
 * (advanceUnfundedDeletion). Without a note, nobody knows what they were told, so it is
 * as if it had always been paid until now. */
async function takeBack(
  client: PoolClient,
  kind: Kind,
  row: ComputeVmRow | ComputeVolumeRow,
  order?: Order,
) {
  const { state, desired_state, enforcement } =
    order?.was ??
    (kind === "vm"
      ? { state: "stopped", desired_state: "stopped" }
      : { state: "ready", desired_state: "ready" });
  const { [UNPAID_DELETE]: _, ...metadata } = markDeleteUnsent(
    row,
    false,
  ).metadata;
  if (metadata.billing?.enforcement && order?.payer !== "course") {
    const { enforcement: before, ...billing } = metadata.billing;
    metadata.billing = {
      ...billing,
      ...(order ? { enforcement: { ...before, state: enforcement } } : {}),
    };
  }
  await client.query(
    `UPDATE ${TABLES[kind]} SET state=$2,desired_state=$3,metadata=$4::jsonb,updated_at=NOW() WHERE id=$1`,
    [row.id, state, desired_state, JSON.stringify(metadata)],
  );
  await client.query(
    "UPDATE compute_course_retentions SET state='ended',reason='turned-off' WHERE resource_id=$1 AND state='deleted'",
    [row.id],
  );
}
