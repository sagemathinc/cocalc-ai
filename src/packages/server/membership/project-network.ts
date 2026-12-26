/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Whether projects that run on an account's membership may reach the internet.
//
// A tier may set this explicitly (CoCalc Star's free tier allows it).
// Otherwise: free accounts have priority 0, and all paid, admin, and
// site-license tiers have a positive priority. This is derived from the
// resolved runtime account after sponsorship/course attribution instead of the
// legacy site default, which historically enabled internet for every project.
export function membershipAllowsProjectNetwork({
  shared_compute_priority,
  project_network,
}: {
  shared_compute_priority?: unknown;
  project_network?: boolean;
}): boolean {
  const priority = Number(shared_compute_priority);
  return project_network ?? (Number.isFinite(priority) && priority > 0);
}
