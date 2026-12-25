/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// How many cloud /homes an account may have, and how large each may be: limits of its
// membership (docs/managed-vm-cloud-home.md: "Limits of the membership").

import { getDedicatedHostAdmissionSnapshotForAccount } from "@cocalc/server/project-host/admission";

// (as the descriptions of these limits in the tier editor say)
export const DEFAULT_MAX_VOLUMES = 10;
export const DEFAULT_MAX_GB = 200;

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
    max_volumes: limits?.cloud_home_max_volumes ?? DEFAULT_MAX_VOLUMES,
    max_bytes: (limits?.cloud_home_max_gb ?? DEFAULT_MAX_GB) * 1e9,
  };
}
