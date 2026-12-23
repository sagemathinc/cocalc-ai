/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { cloudHomePriceFromSetting } from "@cocalc/util/consts/cloud-home-price";

/** What 1 GB of a cloud /home costs in a month, in dollars. Undefined: no admin has
 * set a price, so storage isn't billed, and no cloud /home may be offered. This is
 * the only place that reads the setting: whatever charges, estimates or shows the
 * present price asks here. What a past day cost is in the meter's records
 * (storage-billing.ts). */
export async function getCloudHomeUsdPerGbMonth(): Promise<string | undefined> {
  const settings = (await getServerSettings()) as Record<string, unknown>;
  return cloudHomePriceFromSetting(settings.managed_vm_home_usd_per_gb_month);
}
