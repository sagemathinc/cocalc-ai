/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** The status a host is shown with: an "off" host with no provider instance
 * is "deprovisioned". */
export function hostDisplayStatus(host: {
  status?: string | null;
  provider_instance_id?: string | null;
}): string {
  const status = `${host?.status ?? ""}`;
  if (status === "off" && !`${host?.provider_instance_id ?? ""}`.trim()) {
    return "deprovisioned";
  }
  return status;
}
