/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Where managed VM cloud /home lives, from the site settings. The hub mints
// with the R2 admin API token (r2_api_token) from the dedicated VM /home
// parent key, named by its id only: the hub never holds that key's secret,
// so rolling it in Cloudflare (the emergency revoke) needs no change here.
// Volumes live in one bucket per R2 region, `${r2_bucket_prefix}-vmhome-
// ${region}` (buckets.ts); a volume's bucket is recorded on its row when it
// is created, and never derived again.

import { getServerSettings } from "@cocalc/database/settings/server-settings";
import type { CloudHomeR2Parent } from "./credentials";

export interface CloudHomeConfig {
  r2: CloudHomeR2Parent;
  /** r2_bucket_prefix: the buckets are `${bucketPrefix}-vmhome-${region}` */
  bucketPrefix: string;
}

export function cloudHomeConfigFromSettings(
  settings: Record<string, unknown>,
): CloudHomeConfig | undefined {
  const value = (name: string) => `${settings[name] ?? ""}`.trim();
  const config = {
    r2: {
      account_id: value("r2_account_id"),
      api_token: value("r2_api_token"),
      parent_access_key_id: value("managed_vm_home_r2_access_key_id"),
    },
    bucketPrefix: value("r2_bucket_prefix"),
  };
  if (
    !config.r2.account_id ||
    !config.r2.api_token ||
    !config.r2.parent_access_key_id ||
    !config.bucketPrefix
  ) {
    return undefined;
  }
  // never the project-backup key: VM credentials must come from a parent
  // key used for nothing else, so that rolling it revokes only them
  if (config.r2.parent_access_key_id === value("r2_access_key_id")) {
    throw new Error(
      "managed VM /home must use its own R2 access key, not the backup key",
    );
  }
  return config;
}

/** The cloud /home configuration, or undefined when it isn't set up. */
export async function getCloudHomeConfig(): Promise<
  CloudHomeConfig | undefined
> {
  return cloudHomeConfigFromSettings(
    (await getServerSettings()) as Record<string, unknown>,
  );
}
