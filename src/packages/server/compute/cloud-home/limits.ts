/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// How many cloud /homes an account may have, and how large each may be: limits of its
// membership (docs/managed-vm-cloud-home.md: "Limits of the membership").

import { CLOUD_HOME_DEFAULT_LIMITS as DEFAULTS } from "@cocalc/util/cloud-home-limits";
import getLogger from "@cocalc/backend/logger";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { plain_number } from "@cocalc/util/db-schema/site-defaults";
import { getDedicatedHostAdmissionSnapshotForAccount } from "@cocalc/server/project-host/admission";

const logger = getLogger("server:compute:cloud-home:limits");

export interface CloudHomeLimits {
  max_volumes: number;
  /** of the files in /home, as they are on the disk */
  max_bytes: number;
}

/** Those of the VM's owner, also if a course pays. Their home bay knows them. */
export async function cloudHomeLimits(
  account_id: string,
): Promise<CloudHomeLimits> {
  const { effective_limits: limits } =
    await getDedicatedHostAdmissionSnapshotForAccount(account_id);
  return {
    max_volumes:
      limits?.cloud_home_max_volumes ?? DEFAULTS.cloud_home_max_volumes,
    max_bytes: (limits?.cloud_home_max_gb ?? DEFAULTS.cloud_home_max_gb) * 1e9,
  };
}

const DEFAULT_MAX_ADDED_GB_PER_DAY = 1000;

/** How much the saves of one drive may add on one UTC day, before those of the timer and
 * the owner's requests wait for the next day. Undefined: any amount, if the setting is 0,
 * and also if it can't be read: that /home is saved matters more. */
export async function maxAddedGbPerDay(): Promise<number | undefined> {
  try {
    const settings = (await getServerSettings()) as Record<string, unknown>;
    const gb = plain_number(settings.managed_vm_home_max_added_gb_per_day);
    if (gb === 0) return undefined;
    // (an empty setting isn't "no limit")
    return gb > 0 && Number.isFinite(gb) ? gb : DEFAULT_MAX_ADDED_GB_PER_DAY;
  } catch (err) {
    logger.warn("cloud /home: the limit of a day could not be read", {
      err: `${err}`,
    });
  }
}
