/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Kept cloud /home volumes are never deleted automatically (William, Dec 18
// 2026: like a provider disk, deleted with its VM or never). They stay, and
// are billed as storage, until their owner deletes them. An expiry set
// before this changed is cleared, and nothing is deleted for it.

import getPool from "@cocalc/database/pool";
import type { ShreddedCloudVolume } from "./deletion";

/** Clear expiries set before kept volumes stopped expiring. */
export async function clearLegacyCloudVolumeExpiry(): Promise<number> {
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET expires_at=NULL, expiry_notified_days=NULL, updated_at=NOW()
      WHERE expires_at IS NOT NULL AND state <> 'deleting'`,
  );
  return rowCount ?? 0;
}

/** One pass: legacy expiries are cleared; nothing is deleted. (The
 * signature is kept for the worker.) */
export async function maintainKeptCloudVolumes(
  _opts: { notify?: unknown } = {},
): Promise<{ expired: ShreddedCloudVolume[]; notified: number }> {
  await clearLegacyCloudVolumeExpiry();
  return { expired: [], notified: 0 };
}
