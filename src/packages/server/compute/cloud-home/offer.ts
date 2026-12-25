/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Whether a new VM may have its /home in the cloud, for whom, and on what terms
// (docs/managed-vm-cloud-home.md: "Offering it").

import getLogger from "@cocalc/backend/logger";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import type { ComputeCloudHomeOffer } from "@cocalc/conat/hub/api/compute";
import isAdmin from "@cocalc/server/accounts/is-admin";
import {
  getManagedComputeProviderCapabilities,
  MANAGED_COMPUTE_PROVIDER_IDS,
  type ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import { cloudHomeOfferedTo } from "@cocalc/util/consts/cloud-home-offer";
import { canDeleteProviderComputeServerForGood } from "../provider";
import { CloudVolumePlacementError, placeCloudVolume } from "./buckets";
import { getCloudHomeConfig } from "./config";
import { NO_SPOT_MESSAGE } from "./enabled";
import { cloudHomeLimits } from "./limits";
import { pinnedSbCloudBinary } from "./sb-cloud-binary";
import { getCloudHomeUsdPerGbMonth } from "./storage-price";

const logger = getLogger("server:compute:cloud-home:offer");

/** What this account may be offered, or undefined: the site doesn't offer it, or not to
 * them, or it isn't set up completely. */
export async function cloudHomeOffer(
  account_id: string,
): Promise<ComputeCloudHomeOffer | undefined> {
  const settings = (await getServerSettings()) as Record<string, unknown>;
  const offered = cloudHomeOfferedTo(settings.managed_vm_home_offered);
  if (offered === "no") return;
  if (offered === "admins" && !(await isAdmin(account_id))) return;
  try {
    const usd_per_gb_month = await getCloudHomeUsdPerGbMonth();
    if (!usd_per_gb_month) throw new Error("no price is set");
    if (!(await getCloudHomeConfig())) throw new Error("no storage is set up");
    if (!`${settings.managed_vm_home_buckets ?? ""}`.trim()) {
      throw new Error("no bucket is configured");
    }
    await pinnedSbCloudBinary();
    const { max_volumes, max_bytes } = await cloudHomeLimits(account_id);
    if (!(max_volumes > 0)) return;
    return {
      providers: MANAGED_COMPUTE_PROVIDER_IDS.filter(
        canDeleteProviderComputeServerForGood,
      ),
      usd_per_gb_month,
      max_gb: max_bytes / 1e9,
      max_volumes,
    };
  } catch (err) {
    logger.warn("cloud /home: it is switched on, but can't be offered", {
      err: `${err}`,
    });
  }
}

/** Throws, for the person who creates the VM, if it can't have its /home in the cloud.
 * Returns how many such VMs they may have. */
export async function requireCloudHomeOffer({
  account_id,
  by_agent,
  provider,
  region,
  spot,
  expires,
  home_volume,
  course_funded,
  windows,
}: {
  account_id: string;
  /** an agent asks for it, with a grant of its owner */
  by_agent: boolean;
  provider: ManagedComputeProviderId;
  region: string;
  /** also only as a fallback */
  spot: boolean;
  /** a time is asked for at which the VM is deleted */
  expires: boolean;
  home_volume: boolean;
  course_funded: boolean;
  windows: boolean;
}): Promise<{ max_volumes: number }> {
  const offer = await cloudHomeOffer(account_id);
  if (!offer) {
    throw new Error("a cloud drive for /home isn't available on this site");
  }
  if (by_agent) {
    // (each VM that an agent creates has a time at which it is deleted)
    throw new Error(
      "an agent can't create a VM with a cloud drive: its owner has to do that",
    );
  }
  if (windows) throw new Error("Windows VMs can't have a cloud drive");
  if (!offer.providers.includes(provider)) {
    throw new Error(
      `${getManagedComputeProviderCapabilities(provider).label} VMs can't have a cloud drive`,
    );
  }
  if (spot) throw new Error(NO_SPOT_MESSAGE);
  if (home_volume) {
    throw new Error(
      "choose either a cloud drive or a persistent volume for /home, not both",
    );
  }
  if (course_funded) {
    // (Not to be allowed before charge.ts charges the course's payer for the drive: it
    //  charges the drive's owner, who is the student.)
    throw new Error("a VM paid by a course can't have a cloud drive yet");
  }
  if (expires) throw new Error(NO_EXPIRY_MESSAGE);
  try {
    // (its volume is placed at the first start; this is only to say it now)
    await placeCloudVolume(region);
  } catch (err) {
    if (!(err instanceof CloudVolumePlacementError)) throw err;
    logger.error("cloud /home: no place for a new one", { region, err });
    throw new Error(
      `a cloud drive isn't available in ${region} right now. Please choose another region, or a persistent disk`,
    );
  }
  return offer;
}

/** A stopped one costs no more than its drive, and its files would go with it. */
export const NO_EXPIRY_MESSAGE =
  "a VM with a cloud drive can't have a time at which it is deleted. Let it stop automatically instead: then only its drive is charged";
