/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { uuid } from "@cocalc/util/misc";

// A call that stops a container can arrive long after its caller stopped
// waiting for it. By then the project may have been started again, and the new
// container has the same name. So the caller can give the call a permit and
// withdraw it when it goes on; the runner refuses a call whose permit is gone.
//
// Permits live in this process: only for a caller in the runner's own process.
// The project host's agent worker is another process, so a stop with a permit
// from there would always be refused as too late.
const permits = new Set<string>();

export function grantStopPermit(): { permit: string; withdraw: () => void } {
  const permit = uuid();
  permits.add(permit);
  return { permit, withdraw: () => void permits.delete(permit) };
}

export function assertStopPermitted({
  project_id,
  permit,
}: {
  project_id?: string;
  permit?: string;
}): void {
  if (permit != null && !permits.has(permit)) {
    throw Error(
      `the request to stop project ${project_id} came too late and was not carried out`,
    );
  }
}
