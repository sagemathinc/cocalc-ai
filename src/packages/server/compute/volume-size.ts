/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  MANAGED_COMPUTE_PROVIDER_CAPABILITIES,
  getManagedComputeProviderCapabilities,
} from "@cocalc/util/compute-vm-providers";
import type { ManagedComputeProviderId } from "./types";

export const NEBIUS_COMPUTE_VOLUME_INCREMENT_GB =
  MANAGED_COMPUTE_PROVIDER_CAPABILITIES.nebius.volumeSizeIncrementGb!;

export function validComputeVolumeSizeIncrement(
  provider: ManagedComputeProviderId,
  requestedSizeGb: number,
): boolean {
  const increment =
    getManagedComputeProviderCapabilities(provider).volumeSizeIncrementGb;
  return increment == null || requestedSizeGb % increment === 0;
}

export function effectiveComputeVolumeSizeGb(
  provider: ManagedComputeProviderId,
  requestedSizeGb: number,
): number {
  const increment =
    getManagedComputeProviderCapabilities(provider).volumeSizeIncrementGb;
  if (increment == null) return requestedSizeGb;
  return Math.max(
    increment,
    Math.ceil(requestedSizeGb / increment) * increment,
  );
}
