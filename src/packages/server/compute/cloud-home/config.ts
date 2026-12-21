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
import { parseStoreConfig } from "./store-tokens";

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
  // (the storage gateway, when the site has one: credentials come from it)
  const store = parseStoreConfig({
    url: value("managed_vm_home_store_url"),
    adminKey: value("managed_vm_home_store_admin_key"),
    adminKeyId: value("managed_vm_home_store_admin_key_id"),
  });
  return store ? { ...config, r2: { ...config.r2, store } } : config;
}

/** The cloud /home configuration, or undefined when it isn't set up. */
export async function getCloudHomeConfig(): Promise<
  CloudHomeConfig | undefined
> {
  return cloudHomeConfigFromSettings(
    (await getServerSettings()) as Record<string, unknown>,
  );
}

/** What provisioning the per-region buckets needs (buckets.ts): the R2
 * admin token, account and prefix, once an admin turned it on
 * (managed_vm_home_provision_buckets). Not the parent key: that is created
 * after the buckets, scoped to them. */
export interface CloudHomeProvisioning {
  accountId: string;
  apiToken: string;
  bucketPrefix: string;
}

export function cloudHomeProvisioningFromSettings(
  settings: Record<string, unknown>,
): CloudHomeProvisioning | undefined {
  const value = (name: string) => `${settings[name] ?? ""}`.trim();
  const on = settings.managed_vm_home_provision_buckets;
  if (!(on === true || on === "yes" || on === "true")) return undefined;
  const config = {
    accountId: value("r2_account_id"),
    apiToken: value("r2_api_token"),
    bucketPrefix: value("r2_bucket_prefix"),
  };
  return config.accountId && config.apiToken && config.bucketPrefix
    ? config
    : undefined;
}

export async function getCloudHomeProvisioning(): Promise<
  CloudHomeProvisioning | undefined
> {
  return cloudHomeProvisioningFromSettings(
    (await getServerSettings()) as Record<string, unknown>,
  );
}
