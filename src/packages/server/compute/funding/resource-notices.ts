import getPool from "@cocalc/database/pool";
import { getLogger } from "@cocalc/backend/logger";
import { v5 as uuidv5 } from "uuid";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { resolveAccountHomeBay } from "@cocalc/server/bay-directory";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { receiveComputeResourceNotice } from "@cocalc/server/notifications/compute-resource";
import {
  LEASE_EXPIRED_STOP_KEY,
  LEASE_EXPIRED_STOP_RETRY_KEY,
} from "@cocalc/server/compute/db";
import type {
  ComputeResourceNotice,
  ComputeResourceNoticeReason,
} from "@cocalc/util/compute-notifications";

const logger = getLogger("compute:funding:resource-notices");
let cursor = "00000000-0000-0000-0000-000000000000";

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
    cloud_home: boolean;
    course_ended: boolean | null;
    course_payer: string | null;
    action: string;
    state: string;
    idempotency_key: string;
    created_at: Date;
    updated_at: Date;
    completed_at: Date | null;
  }>(
    `SELECT w.id,w.resource_id,w.resource_kind,w.action,w.state,w.idempotency_key,w.created_at,w.updated_at,
    COALESCE(v.owner_account_id,d.owner_account_id) AS account_id,
    COALESCE(v.name,d.name,'') AS resource_name,
    COALESCE(v.metadata->>'cloud_home','') = 'true' AS cloud_home,
    CASE WHEN w.action='stop' THEN v.stopped_at ELSE COALESCE(v.deleted_at,d.deleted_at) END AS completed_at,
    -- a course VM's stop is "funding ended" only once its funding window
    -- closed (not a payer outage), and its payer (the instructor) is told too
    -- (a COURSE binding: personal funding uses the same slot)
    CASE WHEN v.metadata#>>'{billing,course_funding,binding,source,kind}'='course'
      THEN (v.metadata#>>'{billing,course_funding,binding,stop_at}')::timestamptz <= w.created_at
    END AS course_ended,
    CASE WHEN v.metadata#>>'{billing,course_funding,binding,source,kind}'='course'
      THEN v.metadata#>>'{billing,course_funding,binding,payer_account_id}'
    END AS course_payer
    FROM compute_resource_work w
    LEFT JOIN compute_vms v ON w.resource_kind='vm' AND v.id=w.resource_id
    LEFT JOIN compute_volumes d ON w.resource_kind='volume' AND d.id=w.resource_id
    WHERE COALESCE(v.owning_bay_id,d.owning_bay_id)=$1 AND w.id>$2
      AND w.action IN ('stop','delete','delete_volume')
      AND (w.idempotency_key LIKE 'course-%' OR w.idempotency_key LIKE 'volume-funding-stop:%'
        OR (w.action='stop' AND w.idempotency_key LIKE 'spot-price-stop:%')
        OR (w.action='stop' AND w.idempotency_key LIKE 'billing-stop:%')
        -- (an expiry stop's retries: only for the completion, below)
        OR (w.action='stop' AND w.idempotency_key LIKE 'lease-expired-stop%')
        OR COALESCE(v.metadata#>'{billing,course_funding}',d.metadata#>'{billing,course_funding}') IS NOT NULL)
      AND CASE WHEN w.state='done' THEN w.payload->>'funding_notice_completed' IS DISTINCT FROM 'true'
        ELSE w.payload->>'funding_notice_requested' IS DISTINCT FROM 'true' END
    ORDER BY w.id LIMIT 25`,
    [getConfiguredBayId(), cursor],
  );
  cursor =
    rows.length === 25
      ? rows[rows.length - 1].id
      : "00000000-0000-0000-0000-000000000000";
  for (const row of rows) {
    try {
      // One notice per phase per actual stop: an expiry stop's retry is
      // never a second "stopping" notice (the first stop's was), but the
      // retry that actually stops the VM brings the "stopped" one (the
      // first stop may have finished without stopping it). The completion's
      // id comes from the VM's stopped_at, so it is sent once whichever
      // stop completes.
      if (
        row.state !== "done" &&
        row.idempotency_key.startsWith(LEASE_EXPIRED_STOP_RETRY_KEY)
      ) {
        await getPool().query(
          "UPDATE compute_resource_work SET payload=COALESCE(payload,'{}') || '{\"funding_notice_requested\":true}'::jsonb WHERE id=$1",
          [row.id],
        );
        continue;
      }
      // A work item may complete as a no-op after its generation is superseded.
      // Never call that a confirmed stop/deletion without a resource timestamp.
      if (
        row.state === "done" &&
        (!row.completed_at || row.completed_at < row.created_at)
      ) {
        await getPool().query(
          "UPDATE compute_resource_work SET payload=COALESCE(payload,'{}') || '{\"funding_notice_completed\":true}'::jsonb WHERE id=$1",
          [row.id],
        );
        continue;
      }
      const phase = row.state === "done" ? "completed" : "requested";
      const { home_bay_id: home } = await resolveAccountHomeBay({
        account_id: row.account_id,
      });
      // Multiple intents (timer, funding sweep, manual stop) can converge on
      // the same provider-confirmed edge. Emit its completion only once.
      const edge =
        phase === "completed"
          ? row.completed_at!.toISOString()
          : row.idempotency_key;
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
        ...stopNoticeReason({ ...row, course_ended: !!row.course_ended }),
        ...(row.cloud_home ? { cloud_home: true } : {}),
        ...(row.course_payer ? { course: true } : {}),
        observed_at: (phase === "completed"
          ? row.completed_at!
          : row.created_at
        ).toISOString(),
      };
      if (home === getConfiguredBayId())
        await receiveComputeResourceNotice(notice);
      else
        await createInterBayAccountLocalClient({
          client: getInterBayFabricClient(),
          dest_bay: home,
          timeout: 5000,
        }).computeFundingReceiveResourceNotice(notice);
      // a distinct payer (a course's instructor) is told too when CoCalc ends
      // the VM (its own notice id, so each is delivered once)
      if (
        notice.reason &&
        notice.reason !== "spot_price_above_max" &&
        row.course_payer &&
        row.course_payer !== row.account_id
      ) {
        await sendComputeResourceNotice({
          ...notice,
          id: uuidv5(`${notice.id}:payer:${row.course_payer}`, uuidv5.URL),
          account_id: row.course_payer,
          // (its own text: a student's VM, not the payer's)
          audience: "payer",
        });
      }
      await getPool().query(
        `UPDATE compute_resource_work SET payload=COALESCE(payload,'{}') || $2::jsonb WHERE id=$1`,
        [row.id, JSON.stringify({ [`funding_notice_${phase}`]: true })],
      );
    } catch (err) {
      logger.warn("compute lifecycle notice pending", { work_id: row.id, err });
    }
  }
}

/** Why CoCalc stopped the VM, from the stop's work key. */
export function stopNoticeReason(row: {
  action: string;
  idempotency_key: string;
  course_ended?: boolean;
}): { reason?: ComputeResourceNotice["reason"] } {
  const key = row.idempotency_key;
  if (row.action !== "stop") return {};
  if (key.startsWith("spot-price-stop:"))
    return { reason: "spot_price_above_max" };
  if (
    key.startsWith(LEASE_EXPIRED_STOP_KEY) ||
    key.startsWith(LEASE_EXPIRED_STOP_RETRY_KEY)
  )
    return { reason: "lease_expired" };
  if (key.startsWith("billing-stop:")) return { reason: "billing_unpaid" };
  // (a course stop from a payer outage or a failed check is not "funding
  //  ended": it gets the generic stop text)
  if (key.startsWith("course-stop:") && row.course_ended)
    return { reason: "course_funding_ended" };
  return {};
}

export async function sendComputeResourceNotice(
  notice: ComputeResourceNotice,
): Promise<void> {
  const { home_bay_id: home } = await resolveAccountHomeBay({
    account_id: notice.account_id,
  });
  if (home === getConfiguredBayId()) await receiveComputeResourceNotice(notice);
  else
    await createInterBayAccountLocalClient({
      client: getInterBayFabricClient(),
      dest_bay: home,
      timeout: 5000,
    }).computeFundingReceiveResourceNotice(notice);
}

/** Tell a VM's owner that its stop (or start) needs them: once per VM
 * instance and reason (the notice id is derived from both). Best effort:
 * a failure is logged, never thrown; the VM's state shows the same. */
export async function notifyComputeVmOwner(
  vm: {
    id: string;
    owner_account_id: string;
    name?: string | null;
    instance_generation: number;
  },
  reason: ComputeResourceNoticeReason,
  opts: {
    /** what the notice is about beyond the VM instance (e.g. one expiry):
     * once per edge */
    edge?: string;
    /** throw a failed delivery (the caller retries) instead of logging it */
    throwOnFail?: boolean;
    /** also tell this payer (a course VM's instructor), with the payer's
     * own text, when it isn't the owner */
    payer?: string | null;
  } = {},
): Promise<void> {
  try {
    await sendComputeResourceNotice({
      id: uuidv5(
        `compute-vm-owner:${getConfiguredBayId()}:${vm.id}:g${vm.instance_generation}:${reason}${opts.edge ? `:${opts.edge}` : ""}`,
        uuidv5.URL,
      ),
      account_id: vm.owner_account_id,
      resource_id: vm.id,
      resource_kind: "vm",
      resource_name: `${vm.name ?? ""}`.slice(0, 200),
      action: "stop",
      phase: "requested",
      reason,
      observed_at: new Date().toISOString(),
    });
    if (opts.payer && opts.payer !== vm.owner_account_id) {
      await sendComputeResourceNotice({
        id: uuidv5(
          `compute-vm-owner:${getConfiguredBayId()}:${vm.id}:g${vm.instance_generation}:${reason}${opts.edge ? `:${opts.edge}` : ""}:payer:${opts.payer}`,
          uuidv5.URL,
        ),
        account_id: opts.payer,
        resource_id: vm.id,
        resource_kind: "vm",
        resource_name: `${vm.name ?? ""}`.slice(0, 200),
        action: "stop",
        phase: "requested",
        reason,
        audience: "payer",
        observed_at: new Date().toISOString(),
      });
    }
  } catch (err) {
    if (opts.throwOnFail) throw err;
    logger.warn("compute VM owner notice not delivered", {
      vm_id: vm.id,
      reason,
      err,
    });
  }
}
