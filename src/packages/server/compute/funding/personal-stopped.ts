/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

// A course's VM that its owner continues on their own money runs within the limit
// and until the time that they approved. Once it has stopped, whatever the reason, it
// is like any other VM they pay for: its disk is kept and charged to their account,
// they can start it again, and it is only deleted for lack of money after notices.
//
// So its funding agreement ends with its first stop. The end is a stored time, the
// same on every try: up to then the agreement's own reservations are settled, and
// closed, and from then on the usual billing charges it. Nothing is charged twice, or
// left out. A home volume that the same approval moved goes with it. So does what is
// left of either if it is deleted before that is done: see VM_LAST_STRETCH_SQL.
//
// All that only if its owner approved it (`stopped_vm`). An earlier text said that the
// charges end with the approved limit, and the disk with them. So for such an approval
// they do end there, the hold is released, and the VM can't be started, until its owner
// approves again. But nothing deletes the disk by itself: see
// retained-course-storage.ts.

import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getManagedComputeProviderCapabilities } from "@cocalc/util/compute-vm-providers";
import { toDecimal } from "@cocalc/util/money";
import { PENDING_STOP_SETTLEMENT } from "../contract";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { getComputeVolumeById } from "../volume-db";
import { meterCourseVm } from "./vm-funding";
import { meterCourseVolume } from "./volume-funding";

/** Deleted, but its agreement ended before that: its owner still owes the usual charge
 * from there to the deletion. (Not if the agreement itself paid until the deletion.) The
 * deletion doesn't wait for it: recoverTerminalCourseVmFunding makes the VM an ordinary
 * one afterwards, and closeDeletedComputeVmBilling then charges this once. */
export const VM_LAST_STRETCH_SQL = `(deleted_at IS NOT NULL
  AND metadata#>>'{billing,course_funding,binding,source,kind}'='personal'
  AND metadata#>>'{billing,course_funding,stopped_vm}'='kept'
  AND COALESCE((metadata#>>'{billing,course_funding,ended_at}')::timestamptz,
    GREATEST(stopped_at,(metadata#>>'{billing,course_funding,binding,storage_delete_at}')::timestamptz))<deleted_at)`;

/** The same for a volume (recoverTerminalCourseVolumeFunding,
 * closeDeletedComputeVolumeBilling). */
export const VOLUME_LAST_STRETCH_SQL = `(deleted_at IS NOT NULL
  AND metadata#>>'{billing,course_funding,binding,source,kind}'='personal'
  AND (metadata#>>'{billing,course_funding,with_vm}' IS NOT NULL
    OR metadata#>>'{billing,course_funding,alone}'='kept')
  AND COALESCE(metadata#>>'{billing,course_funding,ended_at}',
    metadata#>>'{billing,course_funding,binding,storage_delete_at}')::timestamptz<deleted_at)`;

/** Its owner pays for it by an agreement: only then there is one to end below. A course's
 * VM or volume is settled without asking, so that no failure of that keeps it from being
 * settled. */
export const ownersAgreement = ({
  metadata,
}: Pick<ComputeVmRow | ComputeVolumeRow, "metadata">): boolean =>
  metadata?.billing?.course_funding?.binding?.source?.kind === "personal";

/** Ends the agreement of a stopped VM, or of a deleted one. Returns the VM as an ordinary one, whose
 * stopped charge is owed since the end of the agreement (settleStop opens it), or
 * nothing if that has to wait: it isn't stopped, its owner is just switching it to
 * another agreement, its network use isn't known up to the end yet, or a payer
 * doesn't answer. Every step can be repeated. */
export async function endPersonalVmFunding(
  id: string,
): Promise<ComputeVmRow | undefined> {
  const {
    rows: [vm],
  } = await getPool().query<ComputeVmRow>(
    // (the agreement charges the disk until storage_delete_at at most. So if this is
    //  that late, it ends there, and the usual charge begins there. But not before the
    //  VM stopped: its run was never charged after its authorization)
    `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,course_funding,ended_at}',
        COALESCE(metadata#>'{billing,course_funding,ended_at}',to_jsonb(GREATEST(stopped_at,
          LEAST(clock_timestamp(),(metadata#>>'{billing,course_funding,binding,storage_delete_at}')::timestamptz)))))
      WHERE id=$1 AND owning_bay_id=$2 AND stopped_at IS NOT NULL
        AND ((deleted_at IS NULL AND state='stopped' AND desired_state='stopped')
          OR ${VM_LAST_STRETCH_SQL})
        AND NOT metadata ? '${PENDING_STOP_SETTLEMENT}'
        AND metadata#>>'{billing,course_funding,binding,source,kind}'='personal'
        AND metadata#>>'{billing,course_funding,stopped_vm}'='kept'
        AND NOT EXISTS (SELECT 1 FROM compute_vm_personal_consents c
          WHERE c.vm_id=compute_vms.id AND c.state='preparing')
        AND NOT EXISTS (SELECT 1 FROM compute_resource_work w
          WHERE w.resource_id=compute_vms.id AND w.action='personal_funding_handoff'
            AND COALESCE(w.payload#>>'{result,state}','') NOT IN ('committed','aborted'))
      RETURNING *`,
    [id, getConfiguredBayId()],
  );
  if (!vm) return;
  const { course_funding: funding, egress } = vm.metadata.billing;
  const at = new Date(funding.ended_at);
  const metered = getManagedComputeProviderCapabilities(
    vm.provider,
  ).egressBilled;
  if (metered && !(Date.parse(egress?.metered_through_at) >= at.valueOf()))
    return;
  const result = await meterCourseVm(
    vm,
    false,
    metered
      ? {
          bytes: Number(egress.total_bytes ?? 0),
          complete_through: egress.metered_through_at,
          finalized: true,
        }
      : undefined,
  );
  if (!result?.settled) return;
  const {
    rows: [ordinary],
  } = await getPool().query<ComputeVmRow>(
    // (what a funding switch leaves if it is interrupted before the new charge)
    `UPDATE compute_vms SET billing_state='transitioning',billing_updated_at=clock_timestamp(),
        metadata=metadata || jsonb_build_object(
          'billing',((metadata->'billing') - 'course_funding') || jsonb_build_object(
            'past_course_funding',metadata#>'{billing,course_funding}','switched_while','stopped'),
          '${PENDING_STOP_SETTLEMENT}',jsonb_build_object('at',$4::text,'instance_generation',instance_generation)),
        updated_at=clock_timestamp()
      WHERE id=$1 AND owning_bay_id=$2
        AND (deleted_at IS NOT NULL OR (state='stopped' AND desired_state='stopped'))
        AND metadata#>>'{billing,course_funding,funding_epoch}'=$3
      RETURNING *`,
    [id, getConfiguredBayId(), funding.funding_epoch, at.toISOString()],
  );
  return ordinary;
}

/** The same for a home volume that came with such a VM (`with_vm`), once that VM
 * isn't funded by the same approval any more, or is deleted. And for one that its owner
 * keeps without a VM (`alone`), once that agreement is over. And for either once the
 * volume itself is deleted. Returns whether it is an ordinary volume now: its charge,
 * owed since the end of the agreement, is opened by the usual follow-up of a funding
 * switch, or else by the close of a deleted volume's billing. */
export async function endPersonalVolumeFunding(id: string): Promise<boolean> {
  const {
    rows: [volume],
  } = await getPool().query<ComputeVolumeRow>(
    `UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,ended_at}',
        COALESCE(metadata#>'{billing,course_funding,ended_at}',to_jsonb(
          LEAST(clock_timestamp(),(metadata#>>'{billing,course_funding,binding,storage_delete_at}')::timestamptz))))
      WHERE id=$1 AND owning_bay_id=$2 AND ready_at IS NOT NULL
        AND (${VOLUME_LAST_STRETCH_SQL} OR (deleted_at IS NULL AND desired_state='ready'
        AND metadata#>>'{billing,course_funding,binding,source,kind}'='personal'
        AND (metadata#>>'{billing,course_funding,with_vm}' IS NOT NULL
          OR (metadata#>>'{billing,course_funding,alone}'='kept'
            AND metadata#>'{billing,course_funding,service_ended_at}' IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM compute_vms v
          WHERE v.id::text=compute_volumes.metadata#>>'{billing,course_funding,with_vm}' AND v.deleted_at IS NULL
            AND v.metadata#>>'{billing,course_funding,source,consent_id}'
              =compute_volumes.metadata#>>'{billing,course_funding,source,consent_id}')))
      RETURNING *`,
    [id, getConfiguredBayId()],
  );
  if (!volume) return false;
  const { funding_epoch, ended_at } = volume.metadata.billing.course_funding;
  await meterCourseVolume(volume);
  const committed = (await getComputeVolumeById(id))?.metadata?.billing
    ?.course_funding?.committed_usd;
  if (committed == null || !toDecimal(committed).eq(0)) return false;
  const { rowCount } = await getPool().query(
    `UPDATE compute_volumes SET billing_state='transitioning',billing_updated_at=clock_timestamp(),
        metadata=metadata || jsonb_build_object(
          'billing',((metadata->'billing') - 'course_funding') || jsonb_build_object(
            'past_course_funding',metadata#>'{billing,course_funding}','funding_since',$4::text)),
        updated_at=clock_timestamp()
      WHERE id=$1 AND owning_bay_id=$2 AND (deleted_at IS NOT NULL OR desired_state='ready')
        AND metadata#>>'{billing,course_funding,funding_epoch}'=$3
        AND metadata#>>'{billing,course_funding,ended_at}' IS NOT NULL`,
    [id, getConfiguredBayId(), funding_epoch, new Date(ended_at).toISOString()],
  );
  return rowCount === 1;
}
