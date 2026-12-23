/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { parseR2Region, type R2Region } from "./r2-regions";

/** A bucket for managed VM cloud /home, and where it is. */
export interface CloudHomeBucket {
  region: R2Region;
  bucket: string;
}

/** The site setting managed_vm_home_buckets: `region=bucket`, separated by
 * commas or white space, at most one per region. Throws if any entry is wrong:
 * a list that is only partly understood is not used at all. */
export function parseCloudHomeBuckets(
  value: string | null | undefined,
): CloudHomeBucket[] {
  const list: CloudHomeBucket[] = [];
  for (const entry of `${value ?? ""}`.split(/[\s,]+/).filter(Boolean)) {
    const [name, bucket, ...rest] = entry.split("=");
    const region = parseR2Region(name);
    if (
      !region ||
      rest.length ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? "")
    ) {
      throw new Error(`not region=bucket: ${entry.slice(0, 100)}`);
    }
    if (list.some((b) => b.region === region || b.bucket === bucket)) {
      throw new Error(`region or bucket listed twice: ${entry}`);
    }
    list.push({ region, bucket });
  }
  return list;
}
