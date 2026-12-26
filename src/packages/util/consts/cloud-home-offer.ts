/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** Who may create a VM whose /home is in the cloud: the site setting
 * managed_vm_home_offered. It never affects VMs that exist. */
export const CLOUD_HOME_OFFERED = ["no", "admins", "yes"] as const;

export type CloudHomeOffered = (typeof CLOUD_HOME_OFFERED)[number];

/** What isn't one of them means "no". */
export const cloudHomeOfferedTo = (value: unknown): CloudHomeOffered =>
  CLOUD_HOME_OFFERED.find((v) => v === `${value ?? ""}`.trim()) ?? "no";
