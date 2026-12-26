/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The cloud drive of a stopped VM whose owner's account can't pay. It is treated like a
// persistent home volume: it goes on being charged, its owner gets three notices
// (funding/unfunded-deletion.ts), and at the date in them the VM is deleted together with
// its drive (deleteUnfundedVm in worker.ts), if the setting "Delete Unfunded Disks" is on.
//
// Nobody gets a notice, and nothing is deleted, while it isn't known what the drive costs,
// or while the VM has a server whose files may be the only copy. Admins see such a drive in
// their daily list (uncharged.ts).

import getPool from "@cocalc/database/pool";
import { DEDICATED_HOST_BILLING_DISK_GRACE_HOURS } from "@cocalc/server/project-host/spend-enforcement";
import type { CloudDriveCost } from "@cocalc/util/compute-notifications";
import {
  CLOUD_HOME_GB,
  HOURS_PER_MONTH,
} from "@cocalc/util/consts/cloud-home-price";
import type { getComputeVmConfig } from "../config";
import type { ComputeVmRow } from "../types";
import { cloudHomeEnabled } from "./enabled";
import { serverHoldsHome } from "./lifecycle";
import { getCloudHomeUsdPerGbMonth } from "./storage-price";
import { getVmCloudVolume } from "./volumes";

/** What the drive of a VM costs now: its last measured size, with all that is kept, at
 * the present price. Undefined: that isn't known, there is no price, or no drive. */
export async function cloudDriveCost(
  vm_id: string,
): Promise<CloudDriveCost | undefined> {
  const stored_bytes = (await getVmCloudVolume(vm_id))?.stored_bytes;
  const usd_per_gb_month = await getCloudHomeUsdPerGbMonth();
  if (stored_bytes == null || !usd_per_gb_month) return;
  const gb = Number(stored_bytes) / CLOUD_HOME_GB;
  return { gb, usd_per_month: gb * Number(usd_per_gb_month) };
}

/** What became of the drive of a VM that is being deleted, or was. Not each deletion takes
 * the drive with it (deletion-request.ts). */
export async function cloudDriveOfDeletedVm(
  vm_id: string,
): Promise<"deleted" | "kept"> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM compute_cloud_volumes
      WHERE (vm_id=$1 OR detached_from_vm_id=$1) AND state <> 'deleting'`,
    [vm_id],
  );
  // (its row is removed some time after its files)
  return rows.length ? "kept" : "deleted";
}

/** What a VM that can't be paid still costs, for its notices and its deletion. Undefined:
 * neither is allowed now. */
export async function unpaidStorage(
  vm: ComputeVmRow,
): Promise<{ cloud_drive?: CloudDriveCost } | undefined> {
  if (!cloudHomeEnabled(vm)) return {}; // (its disk)
  if (await serverHoldsHome(vm)) return;
  const cloud_drive = await cloudDriveCost(vm.id);
  return cloud_drive && { cloud_drive };
}

type Config = Pick<
  Awaited<ReturnType<typeof getComputeVmConfig>>,
  "unfunded_volume_delete_days" | "unfunded_volume_max_exposure_usd"
>;

/** From the first notice of a home volume to its deletion: fewer days if the cost reaches
 * the limit before, but at least one. */
export const unfundedVolumeDays = (
  config: Config,
  hourly_cost_usd: number,
): number =>
  Math.max(
    1,
    Math.min(
      config.unfunded_volume_delete_days,
      config.unfunded_volume_max_exposure_usd / (24 * hourly_cost_usd),
    ),
  );

/** The same of a VM: one with a cloud drive has the time of a home volume, since that is
 * where its files are. */
export const unfundedVmDays = (
  config: Config,
  cloud_drive?: CloudDriveCost,
): number =>
  cloud_drive
    ? unfundedVolumeDays(config, cloud_drive.usd_per_month / HOURS_PER_MONTH)
    : DEDICATED_HOST_BILLING_DISK_GRACE_HOURS / 24;
