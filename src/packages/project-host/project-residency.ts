/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Whether this host holds a project's files, so that writing into its home is
safe.  A project archived (or moved away) from this host has its local row
deleted (deleteProjectLocal) and its provisioning ledger set to not
provisioned: its files are only in its backup, and a write would land in a
new, empty home that its restore later moves aside.  A new project that was
never started has a local row (placement creates it) and no ledger row: it
is resident, with nothing to restore.

(Shared with the fs factory's guard, plan v3.24 G1: keep the rule the same.)
*/

import { ConatError } from "@cocalc/conat/util";
import { getProject } from "./sqlite/projects";
import { getProjectProvisioning } from "./sqlite/provisioning";

export const PROJECT_NOT_RESIDENT = "PROJECT_NOT_RESIDENT";

export function isProjectResident(project_id: string): boolean {
  if (getProject(project_id) == null) return false;
  return getProjectProvisioning(project_id)?.provisioned !== false;
}

export function assertProjectResident(project_id: string): void {
  if (!isProjectResident(project_id)) {
    throw new ConatError(
      `project ${project_id} is not on this host (archived or moved): restore it first`,
      { code: PROJECT_NOT_RESIDENT },
    );
  }
}
