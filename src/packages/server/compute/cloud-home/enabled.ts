/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ComputeVmRow } from "../types";

/** The VM's /home is kept in the cloud: its server and all disks are deleted at every
 * stop. Set when the VM is created, and never changed. (Nothing sets it yet. Whatever
 * does must refuse Spot, and a provider without `bootDisk`: see prepareHome.) */
export const cloudHomeEnabled = (vm: Pick<ComputeVmRow, "metadata">): boolean =>
  vm.metadata?.cloud_home === true;

/** Also one that would only fall back to Standard, or return to Spot. */
export const isSpot = (
  vm: Pick<ComputeVmRow, "desired_pricing_model" | "effective_pricing_model">,
): boolean =>
  vm.desired_pricing_model === "spot" || vm.effective_pricing_model === "spot";

/** A Spot server is taken away without a last save. */
export const NO_SPOT_MESSAGE =
  "A VM whose /home is in the cloud can't use Spot, because its provider may take it away before /home is saved. Change its pricing to Standard.";
