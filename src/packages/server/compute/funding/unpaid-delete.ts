/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// CoCalc's own order to delete a VM or volume that isn't paid for. It counts only while
// the setting that it was given under is the same (courseDeletionSwitch and
// unfunded_deletion_switch). So that is asked twice: in the transaction with the order,
// and here, before anything is sent to the provider. If it was turned off meanwhile, also
// if it is on again, the order is taken back, and the resource is kept. Not all is as
// before: what a person had agreed to pay for a course's VM ended with the order
// (closeEndedPersonalConsents), and a course's volume may have been detached from its VM by
// then, so a person has to attach it again.
// A VM is asked about when each try of its work begins, not again right before the provider:
// turned off during its stop, it is still deleted. So is one with a cloud /home, once it is
// ordered: that deletes /home, which can't be undone (cloud-home/deletion-request.ts).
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
import { cloudHomeEnabled } from "../cloud-home/enabled";
import { courseDeletionSwitch } from "../config";
import {
  DELETE_REQUESTED,
  deleteTriedByEarlierVersion,
  markDeleteUnsent,
  UNCONFIRMED_DELETE,
  UNPAID_DELETE,
  vmDeletedAt,
} from "../contract";
import { withLockedComputeVm } from "../db";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { updateComputeVolume, withLockedComputeVolume } from "../volume-db";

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
  /** only of a volume: the provider may have been asked. (A VM has its own mark for
   * that: markDeleteUnsent.) */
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
  const note: Order = {
    ...order,
    was: { state, desired_state, ...(enforcement ? { enforcement } : {}) },
  };
  // (nothing was sent yet, if it wasn't being deleted before. But the cloud /home of a VM
  //  is deleted with this order, so it can't be taken back)
  const unsent =
    kind === "vm" &&
    desired_state !== "deleted" &&
    !cloudHomeEnabled({ metadata: metadata ?? null });
  await writeNote(db, kind, id, note, unsent);
}

async function writeNote(
  db: Db,
  kind: Kind,
  id: string,
  note: Order,
  unsent = false,
) {
  await db.query(
    `UPDATE ${TABLES[kind]} SET metadata=COALESCE(metadata,'{}'::jsonb) || $2::jsonb WHERE id=$1`,
    [
      id,
      JSON.stringify({
        ...markDeleteUnsent({ metadata: {} }, unsent).metadata,
        [UNPAID_DELETE]: note,
      }),
    ],
  );
}

/** An order of a hub from before there was this note: by the key of its work, which only
 * CoCalc's own orders have. A later order, by a person or for another reason, isn't one. */
async function orderWithoutNote(
  db: Db,
  kind: Kind,
  row: ComputeVmRow | ComputeVolumeRow,
  working: boolean,
): Promise<"tried" | "queued" | undefined> {
  // (the work of a later try has a key of its own: AGAIN. A first try has attempt 0.)
  const { rows } = await db.query(
    `SELECT idempotency_key LIKE 'billing-delete%'
              OR idempotency_key LIKE 'retention-expired:%' AS unpaid,
            COALESCE(attempt,0) > 0 OR state IN ('done','failed')
              OR (state='in_progress' AND NOT $2)
              OR EXISTS (SELECT 1 FROM compute_resource_work
                          WHERE resource_id=$1 AND idempotency_key LIKE ANY($3)) AS tried
       FROM compute_resource_work
      WHERE resource_id=$1 AND action IN ('delete','delete_volume')
        AND NOT idempotency_key LIKE ANY($3)
      ORDER BY created_at DESC LIMIT 1`,
    [row.id, working, AGAIN],
  );
  if (!rows[0]?.unpaid) return;
  // (an earlier hub may not have known that mark)
  const unsent = kind === "vm" && isUnsent(row);
  return rows[0].tried && !unsent ? "tried" : "queued";
}

/** Of worker.ts: deleteVolumeAgain, processComputeWorkWithLease. */
const AGAIN = [
  "delete-volume-again:%",
  "retry:%:delete:%",
  "retry:%:delete_volume:%",
];

/** (A hub of an earlier version sends without taking the mark away.) */
const isUnsent = (vm: Pick<ComputeVmRow, "metadata" | "deleted_at">) =>
  markDeleteUnsent(vm, false).unsent &&
  !deleteTriedByEarlierVersion(vm) &&
  !vmDeletedAt(vm);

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

/** What an order is worth now:
 * - go: it still counts, or it isn't one of these.
 * - kept: it was taken back, now or before, or nobody wants the volume deleted any more.
 * - wait: it doesn't count any more, but the provider may have been asked before. So
 *   the volume may be gone, and only a person decides now. (A VM's delete goes on then:
 *   it has lost its access, and perhaps its instance.) */
type Worth = "go" | "kept" | "wait";

async function worthOf(
  client: PoolClient,
  kind: Kind,
  row: ComputeVmRow | ComputeVolumeRow | undefined,
  working: boolean,
): Promise<Worth | "taken back"> {
  if (!row || row.deleted_at) return "go";
  const { expires_at } = row as Partial<ComputeVmRow>;
  if (expires_at && expires_at.valueOf() <= Date.now()) return "go";
  // (whatever else is wanted of a VM has its own work, which goes on)
  if (row.desired_state !== "deleted") return kind === "vm" ? "go" : "kept";
  if (row.metadata?.[DELETE_REQUESTED]) return "go";
  const order: Order | undefined = row.metadata?.[UNPAID_DELETE];
  if (!order) {
    const old = await orderWithoutNote(client, kind, row, working);
    if (!old) return "go";
    if (old === "tried") return kind === "vm" ? "go" : "wait";
  } else {
    if (kind === "vm" && !isUnsent(row)) return "go";
    if ((await deletionSwitch(client, order.payer, true)) === order.switched_on)
      return "go";
    // (the same for a volume: its order leaves no error in the row, and a try that failed
    // does, whoever made it)
    if (order.sent || (kind === "volume" && row.error)) return "wait";
  }
  await takeBack(client, kind, row, order);
  return "taken back";
}

function tellTakenBack(kind: Kind, id: string) {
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

/** Before anything is done for an order (`working`: by its work), or it is given again. */
export async function checkUnpaidDelete(
  kind: Kind,
  id: string,
  { working }: { working: boolean },
): Promise<Worth> {
  const check = (
    client: PoolClient,
    row: ComputeVmRow | ComputeVolumeRow | undefined,
  ) => worthOf(client, kind, row, working);
  const worth =
    kind === "vm"
      ? await withLockedComputeVm(id, check)
      : await withLockedComputeVolume(id, check);
  if (worth !== "taken back") return worth;
  tellTakenBack(kind, id);
  return "kept";
}

/** The last step before the provider is asked to delete a volume, whoever wants it: false
 * if it must not be asked. From here on nobody knows whether the volume still exists. (For
 * a VM, remove() has this step. It looks at the row's state, not at the setting.) */
export async function beginVolumeDelete(id: string): Promise<boolean> {
  const worth = await withLockedComputeVolume(id, async (client, row) => {
    if (row.deleted_at) return "kept";
    const worth = await worthOf(client, "volume", row, true);
    if (worth !== "go") return worth;
    const order: Order | undefined = row.metadata?.[UNPAID_DELETE];
    if (order && !order.sent)
      await writeNote(client, "volume", id, { ...order, sent: true });
    await updateComputeVolume(
      id,
      { state: "deleting", error: null },
      { client },
    );
    return worth;
  });
  if (worth === "taken back") tellTakenBack("volume", id);
  return worth === "go";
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
  const {
    [UNPAID_DELETE]: _order,
    [UNCONFIRMED_DELETE]: _failed,
    ...metadata
  } = markDeleteUnsent(row, false).metadata;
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
  // (its work finds nothing to do any more; this only ends what still waits)
  await client.query(
    `UPDATE compute_resource_work SET state='done',error='the order was taken back',updated_at=NOW()
      WHERE resource_id=$1 AND state='queued' AND action IN ('delete','delete_volume')`,
    [row.id],
  );
  await client.query(
    "UPDATE compute_course_retentions SET state='ended',reason='turned-off' WHERE resource_id=$1 AND state='deleted'",
    [row.id],
  );
}
