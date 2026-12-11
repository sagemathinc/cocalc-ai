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
import {
  getProjectVolume,
  markProjectVolumeAbsent,
} from "./sqlite/project-volumes";
import { withProjectVolumeLifecycleLock } from "./project-volume-lifecycle";

export const PROJECT_NOT_RESIDENT = "PROJECT_NOT_RESIDENT";

// Projects whose storage deleteVolume is removing on this host right now.  The
// ledger is set to not provisioned only at the end of the deletion, so without
// this a client call during it (after the fs caches were invalidated) would
// pass the check and build a filesystem on a home that is going away.  Set
// synchronously before any storage is touched and held until the deletion
// returns; by then the ledger says not provisioned (or, for a deletion that
// keeps provisioning unchanged, the caller decides what comes next).
const deleting = new Map<string, number>();

export async function whileProjectStorageDeleting<T>(
  project_id: string,
  fn: () => Promise<T>,
): Promise<T> {
  deleting.set(project_id, (deleting.get(project_id) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const n = (deleting.get(project_id) ?? 1) - 1;
    if (n <= 0) deleting.delete(project_id);
    else deleting.set(project_id, n);
  }
}

// Removes a project's home here: it is recorded absent FIRST, then removed
// (and its staged archive snapshots cleaned up).  So if the removal or a later
// step fails, or the host crashes in between, the project is already not
// resident here (fail closed) until a start or restore records the home again;
// a client call can never recreate an empty home in its place.
export async function removingHome(
  project_id: string,
  remove: () => Promise<void>,
): Promise<void> {
  markProjectVolumeAbsent(project_id, "home");
  await remove();
}

export function isProjectResident(project_id: string): boolean {
  if (deleting.has(project_id)) return false;
  if (getProject(project_id) == null) return false;
  // The home was removed here (a deletion, even one whose later cleanup or
  // reporting failed, or one that leaves the ledger to its caller; a restore
  // swapping it; the inventory audit finding it gone): not resident until a
  // start or restore records it present again.  (A project never started has
  // no row at all: resident, nothing to restore.)
  if (getProjectVolume(project_id, "home")?.present === false) return false;
  return getProjectProvisioning(project_id)?.provisioned !== false;
}

// G1 for client file access: the home if it exists, else a new one, but only
// for a resident project.  `existing` must never create (it throws if the home
// vanished since it was found).  Creation waits for the lifecycle lock, which a
// deletion holds from start to ledger update, and checks residency again
// inside it, so a call that passed the first check just before a deletion can
// never recreate the home afterwards.
export async function getResidentHomeOrCreate<V>({
  project_id,
  existing,
  create,
}: {
  project_id: string;
  existing: () => Promise<V | undefined>;
  create: () => Promise<V>;
}): Promise<V> {
  assertProjectResident(project_id);
  const vol = await existing();
  if (vol !== undefined) return vol;
  return await withProjectVolumeLifecycleLock(project_id, async () => {
    assertProjectResident(project_id);
    return (await existing()) ?? (await create());
  });
}

export function assertProjectResident(project_id: string): void {
  if (!isProjectResident(project_id)) {
    throw new ConatError(
      `project ${project_id} has no files on this host right now (archived, moved, or its storage changed): start or restore it in CoCalc to bring its files back`,
      { code: PROJECT_NOT_RESIDENT },
    );
  }
}
