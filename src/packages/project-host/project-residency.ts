/*
G1: whether a project's files may be accessed (and its home volume created on
first use) on this host.

Archive and move delete the host's local `projects` row and report the volume
as not provisioned, but the bay keeps `host_id`. Without this check, a file
call after archiving creates an empty volume, a write "succeeds" into it, and
the next start's restore from backup moves that home aside.

Resident means:
- the local `projects` row exists (placement registered it; archive and move
  delete it), and
- the provisioning ledger doesn't say the volume was deleted here
  (`provisioned=0`: archived, evicted, or restoring before its start finishes).

A never-started project has its row and no ledger entry, so it is resident and
still gets its volume on first use (file browser, uploads, handouts).
*/

import { ConatError } from "@cocalc/conat/core/client";
import { getProjectProvisioning } from "./sqlite/provisioning";
import { getProject } from "./sqlite/projects";

export const PROJECT_NOT_RESIDENT = "PROJECT_NOT_RESIDENT";

export function isProjectResident(project_id: string): boolean {
  if (getProject(project_id) == null) return false;
  return getProjectProvisioning(project_id)?.provisioned !== false;
}

export function assertProjectResident(project_id: string): void {
  if (isProjectResident(project_id)) return;
  throw new ConatError(`project ${project_id} is not resident on this host`, {
    code: PROJECT_NOT_RESIDENT,
  });
}
