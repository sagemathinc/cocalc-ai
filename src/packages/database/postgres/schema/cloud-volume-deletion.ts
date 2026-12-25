/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The check of who may delete a cloud drive, and why, got another name when it got
// another reason (util/db-schema/compute-cloud-volumes.ts). The generic pass only adds the
// new one: as long as the old one is there too, that reason is refused.

import type { Client } from "@cocalc/database/pool";

export const LEGACY_CLOUD_VOLUME_DELETION_CONSTRAINT =
  "compute_cloud_volumes_deletion_request";

export async function cloudVolumeDeletionSchemaNeedsSync(
  db: Client,
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT EXISTS(
       SELECT 1 FROM pg_constraint
       WHERE conname=$1 AND conrelid=to_regclass('compute_cloud_volumes')
     ) AS exists`,
    [LEGACY_CLOUD_VOLUME_DELETION_CONSTRAINT],
  );
  return rows[0]?.exists === true;
}

/** Run it after the constraint with the new name was added. */
export async function ensureCloudVolumeDeletionSchema(
  db: Client,
): Promise<void> {
  await db.query(
    `ALTER TABLE compute_cloud_volumes
       DROP CONSTRAINT IF EXISTS ${LEGACY_CLOUD_VOLUME_DELETION_CONSTRAINT}`,
  );
}
