import getPool from "@cocalc/database/pool";
import { getLogger } from "@cocalc/backend/logger";
import { v5 as uuidv5 } from "uuid";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { resolveAccountHomeBay } from "@cocalc/server/bay-directory";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import {
  cloudDriveCost,
  cloudDriveOfDeletedVm,
} from "@cocalc/server/compute/cloud-home/unpaid";
import { receiveComputeResourceNotice } from "@cocalc/server/notifications/compute-resource";
import type {
  ComputeResourceNotice,
  ComputeResourceReceipt,
} from "@cocalc/util/compute-notifications";

const logger = getLogger("compute:funding:resource-notices");
let cursor = "00000000-0000-0000-0000-000000000000";

/** To the owner's home bay, where a notice with the same id is stored once. */
export async function sendComputeResourceNotice(
  notice: ComputeResourceNotice,
): Promise<ComputeResourceReceipt | undefined> {
  const { home_bay_id: home } = await resolveAccountHomeBay({
    account_id: notice.account_id,
  });
  if (home === getConfiguredBayId())
    return await receiveComputeResourceNotice(notice);
  return await createInterBayAccountLocalClient({
    client: getInterBayFabricClient(),
    dest_bay: home,
    timeout: 5000,
  }).computeFundingReceiveResourceNotice(notice);
}

/** Work with this payload stops or deletes what its owner's account can't pay
 * for: they are told once it is done (not that it was requested), also if this work
 * failed and other work did it. A stop has the VM's `stop_generation` too: a stop after
 * a later request of its owner isn't this one. Earlier such work doesn't have the
 * payload, so nothing is told about that. */
export const NO_FUNDING_WORK = {
  no_funding: true,
  funding_notice_requested: true,
};

/** Work is durable before notification delivery starts. Never GC undelivered
 * funded work if work-queue retention is introduced. No provider action waits
 * for email or an account bay; lost replies retry the same account-home event.
 */
export async function deliverComputeResourceNotices(): Promise<void> {
  const { rows } = await getPool().query<{
    id: string;
    resource_id: string;
    resource_kind: "vm" | "volume";
    account_id: string;
    resource_name: string;
    action: string;
    state: string;
    idempotency_key: string;
    no_funding: boolean;
    created_at: Date;
    updated_at: Date;
    completed_at: Date | null;
    confirmed: boolean;
    cloud_home: boolean;
    course_funded: boolean;
  }>(
    `SELECT * FROM (SELECT w.id,w.payload,w.resource_id,w.resource_kind,w.action,w.state,w.idempotency_key,
    (w.payload->>'no_funding' IS NOT DISTINCT FROM 'true') AS no_funding,w.created_at,w.updated_at,
    COALESCE(v.owner_account_id,d.owner_account_id) AS account_id,
    COALESCE(v.name,d.name,'') AS resource_name,
    COALESCE(v.metadata->'cloud_home'='true',FALSE) AS cloud_home,
    v.metadata#>'{billing,course_funding}' IS NOT NULL AS course_funded,
    c.completed_at,
    (w.state='done' OR w.payload->>'no_funding' IS NOT DISTINCT FROM 'true')
      AND c.completed_at IS NOT NULL AND c.completed_at>=w.created_at
      AND (w.action<>'stop' OR w.payload->>'stop_generation' IS NULL
        OR w.payload->>'stop_generation'=COALESCE(v.stop_generation,0)::text) AS confirmed
    FROM compute_resource_work w
    LEFT JOIN compute_vms v ON w.resource_kind='vm' AND v.id=w.resource_id
    LEFT JOIN compute_volumes d ON w.resource_kind='volume' AND d.id=w.resource_id
    CROSS JOIN LATERAL (SELECT CASE WHEN w.action='stop' THEN v.stopped_at
      ELSE COALESCE(v.deleted_at,d.deleted_at) END AS completed_at) c
    WHERE COALESCE(v.owning_bay_id,d.owning_bay_id)=$1 AND w.id>$2
      AND w.action IN ('stop','delete','delete_volume')
      AND (w.idempotency_key LIKE 'course-%' OR w.idempotency_key LIKE 'volume-funding-stop:%'
        OR (w.action='stop' AND w.idempotency_key LIKE 'spot-price-stop:%')
        OR w.payload->>'no_funding'='true'
        OR COALESCE(v.metadata#>'{billing,course_funding}',d.metadata#>'{billing,course_funding}') IS NOT NULL)) work
    WHERE CASE WHEN state='done' OR confirmed THEN payload->>'funding_notice_completed' IS DISTINCT FROM 'true'
        ELSE payload->>'funding_notice_requested' IS DISTINCT FROM 'true' END
    ORDER BY id LIMIT 25`,
    [getConfiguredBayId(), cursor],
  );
  cursor =
    rows.length === 25
      ? rows[rows.length - 1].id
      : "00000000-0000-0000-0000-000000000000";
  for (const row of rows) {
    try {
      // A work item may complete as a no-op after its generation is superseded.
      // Never call that a confirmed stop/deletion without a resource timestamp.
      if (row.state === "done" && !row.confirmed) {
        await getPool().query(
          "UPDATE compute_resource_work SET payload=COALESCE(payload,'{}') || '{\"funding_notice_completed\":true}'::jsonb WHERE id=$1",
          [row.id],
        );
        continue;
      }
      const phase = row.confirmed ? "completed" : "requested";
      // Multiple intents (timer, funding sweep, manual stop) can converge on
      // the same provider-confirmed edge. Emit its completion only once.
      const edge =
        phase === "completed"
          ? row.completed_at!.toISOString()
          : row.idempotency_key;
      const cloud_drive =
        row.cloud_home && row.action === "stop" && !row.course_funded
          ? await cloudDriveCost(row.resource_id)
          : undefined;
      const notice: ComputeResourceNotice = {
        id: uuidv5(
          `compute-resource:${getConfiguredBayId()}:${row.resource_id}:${row.action}:${edge}:${phase}`,
          uuidv5.URL,
        ),
        account_id: row.account_id,
        resource_id: row.resource_id,
        resource_kind: row.resource_kind,
        resource_name: row.resource_name.slice(0, 200),
        action: row.action === "stop" ? "stop" : "delete",
        phase,
        ...(cloud_drive ? { cloud_drive } : {}),
        ...(row.cloud_home && row.action === "delete"
          ? { cloud_drive_is: await cloudDriveOfDeletedVm(row.resource_id) }
          : {}),
        ...(row.action === "stop" &&
        row.idempotency_key.startsWith("spot-price-stop:")
          ? { reason: "spot_price_above_max" as const }
          : row.no_funding
            ? { reason: "no_funding" as const }
            : {}),
        observed_at: (phase === "completed"
          ? row.completed_at!
          : row.created_at
        ).toISOString(),
      };
      await sendComputeResourceNotice(notice);
      await getPool().query(
        `UPDATE compute_resource_work SET payload=COALESCE(payload,'{}') || $2::jsonb WHERE id=$1`,
        [row.id, JSON.stringify({ [`funding_notice_${phase}`]: true })],
      );
    } catch (err) {
      logger.warn("compute lifecycle notice pending", { work_id: row.id, err });
    }
  }
}
