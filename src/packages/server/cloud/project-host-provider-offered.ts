/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { normalizeProviderId } from "@cocalc/cloud";
import { getServerSettings } from "@cocalc/database/settings/server-settings";

// Nebius stays enabled for dedicated VMs (project_hosts_nebius_enabled); it
// is offered for project hosts only while that and this further setting are
// both on.
export const NEBIUS_PROJECT_HOSTS_SETTING =
  "project_hosts_nebius_hosts_enabled";

/** Hyperstack project hosts are turned off in this version: refused at
 * admission, regardless of the setting, and the lifecycle and provider
 * actions on an existing Hyperstack project host (start, stop, restart,
 * delete, deprovision, machine change, queued host work) are refused before
 * anything is changed, until the replacement lands. */
export const HYPERSTACK_PROJECT_HOSTS_DISABLED =
  "Hyperstack project hosts are turned off in this version of CoCalc: nothing was done. Existing Hyperstack project hosts need to be removed in the Hyperstack console.";

/** Throws, before anything is changed, for a provider whose project hosts
 * are turned off (Hyperstack). */
export function assertHostProviderNotTurnedOff(cloud: unknown): void {
  if (normalizeProviderId(cloud as any) === "hyperstack") {
    throw Object.assign(new Error(HYPERSTACK_PROJECT_HOSTS_DISABLED), {
      code: "host_provider_turned_off",
    });
  }
}

/** Refuses to create a project host on, or switch one to, a provider that is
 * not offered for new project hosts. For Nebius, existing hosts keep
 * working: their owners can still start, stop, deprovision and delete them.
 * Hyperstack is refused here regardless of the setting, and actions on
 * existing Hyperstack hosts are refused too (assertHostProviderNotTurnedOff
 * on the lifecycle and provider paths). */
export async function assertProjectHostProviderOffered(
  cloud: unknown,
  settings?: Record<string, unknown>,
): Promise<void> {
  assertHostProviderNotTurnedOff(cloud);
  if (normalizeProviderId(cloud as any) !== "nebius") return;
  const current = settings ?? (await getServerSettings());
  if (
    current.project_hosts_nebius_enabled === true &&
    current[NEBIUS_PROJECT_HOSTS_SETTING] === true
  ) {
    return;
  }
  throw new Error(
    "Nebius is not offered for project hosts; use a dedicated VM for Nebius GPUs",
  );
}
