/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** The limits of a VM's cloud /home for a membership that doesn't set them
 * (server/compute/cloud-home/limits.ts). A rule for one account, "at least" or
 * "at most", works on these too. */
export const CLOUD_HOME_DEFAULT_LIMITS = {
  /** cloud drives per account */
  cloud_home_max_volumes: 10,
  /** what the files in one /home may use on the disk */
  cloud_home_max_gb: 200,
} as const;
