/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** Whether the hub removes the replaced versions of saved cloud /homes: the site setting
 * managed_vm_home_cleanup. "look" only finds out what would be removed. */
export const CLOUD_HOME_CLEANUP = ["no", "look", "yes"] as const;

export type CloudHomeCleanup = (typeof CLOUD_HOME_CLEANUP)[number];

/** What isn't one of them means "no". */
export const cloudHomeCleanup = (value: unknown): CloudHomeCleanup =>
  CLOUD_HOME_CLEANUP.find((v) => v === `${value ?? ""}`.trim()) ?? "no";
