/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The size of a volume in R2: the sum of its objects, compressed and encrypted, with
// its history. It is billed, so a list that may be incomplete is an error, and never
// a size (volume-list.ts). What a save adds while the volume is listed may be
// missing: it counts the next day.

import { getCloudHomeConfig } from "./config";
import {
  cloudVolumePrefixes,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
} from "./credentials";
import { listVolumeObjects } from "./volume-list";
import type { CloudVolumeRole } from "./volume-role";

export interface MeasuredVolume {
  id: string;
  vm_id: string | null;
  role: CloudVolumeRole;
  bucket: string;
}

const CREDENTIAL_TTL_SECONDS = 30 * 60;

/** Lists the volume with a credential that can only read, and only this volume. Asks
 * for no more pages once `signal` is aborted. */
export async function measureVolumeInR2(
  { id, vm_id, role, bucket }: MeasuredVolume,
  signal: AbortSignal,
): Promise<number> {
  const config = await getCloudHomeConfig();
  if (!config) throw new Error("cloud /home isn't configured on this site");
  const { r2 } = config;
  const about = {
    bucket,
    volume_id: id,
    role,
    vm_id: vm_id ?? "",
    reason: "measure" as const,
  };
  const credentials = await mintCloudVolumeCredentials({
    r2,
    ...about,
    ttl_seconds: CREDENTIAL_TTL_SECONDS,
  });
  const auth = {
    endpoint: `https://${r2.account_id}.r2.cloudflarestorage.com`,
    accessKey: credentials.access_key_id,
    secretKey: credentials.secret_access_key,
    sessionToken: credentials.session_token,
    bucket,
  };
  try {
    let bytes = 0;
    for (const prefix of cloudVolumePrefixes(id)) {
      for (const { size } of await listVolumeObjects({
        auth,
        prefix,
        signal,
      })) {
        bytes += size;
      }
    }
    return bytes;
  } finally {
    await retireCloudVolumeCredentials({
      credentials,
      parent_access_key_id: r2.parent_access_key_id,
      ...about,
    });
  }
}
