/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Registry of the frontend halves of the managed compute providers (see
// ./types.ts). Adding a provider: an adapter file and one line here.

import type { ManagedComputeProviderId } from "@cocalc/util/compute-vm-providers";
import { gcpComputeVmUi } from "./gcp";
import { nebiusComputeVmUi } from "./nebius";
import type { ComputeVmProviderUi } from "./types";

export type * from "./types";
export {
  compatibleOptions,
  regionFromZone,
  selectablePlacementOptions,
} from "./options";

const ADAPTERS: Readonly<
  Record<ManagedComputeProviderId, ComputeVmProviderUi>
> = {
  gcp: gcpComputeVmUi,
  nebius: nebiusComputeVmUi,
};

/** The adapter of a provider; throws for an unknown id, so that a new
 * provider can never silently use another provider's dialog. */
export function getComputeVmProviderUi(
  id: ManagedComputeProviderId,
): ComputeVmProviderUi {
  const adapter = Object.prototype.hasOwnProperty.call(ADAPTERS, id)
    ? ADAPTERS[id]
    : undefined;
  if (adapter == null) {
    throw new Error(`unknown managed compute provider '${id}'`);
  }
  return adapter;
}

/** The adapter of a provider, or undefined for a value this frontend doesn't
 * know: rows from a newer server must still render (shown without
 * provider-specific hints), not break the whole list. */
export function findComputeVmProviderUi(
  value: unknown,
): ComputeVmProviderUi | undefined {
  return typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(ADAPTERS, value)
    ? ADAPTERS[value as ManagedComputeProviderId]
    : undefined;
}

/** Volume size accepted by a provider: a positive whole number of GB, in its
 * increment if it has one; undefined if invalid. */
export function effectiveVolumeSizeGb(
  id: ManagedComputeProviderId,
  requestedSizeGb?: number,
): number | undefined {
  const sizeGb = Number(requestedSizeGb);
  if (!Number.isFinite(sizeGb) || sizeGb <= 0) return undefined;
  const increment =
    getComputeVmProviderUi(id).capabilities.volumeSizeIncrementGb;
  if (increment && sizeGb % increment !== 0) return undefined;
  return sizeGb;
}

/** A requested volume size rounded up to the provider's increment (default
 * 50 GB, or one increment). */
export function normalizedVolumeSizeGb(
  id: ManagedComputeProviderId,
  requestedSizeGb?: number,
): number {
  const sizeGb = Number(requestedSizeGb);
  const increment =
    getComputeVmProviderUi(id).capabilities.volumeSizeIncrementGb;
  if (!increment) {
    return Number.isFinite(sizeGb) && sizeGb > 0 ? sizeGb : 50;
  }
  if (!Number.isFinite(sizeGb) || sizeGb <= 0) return increment;
  return Math.max(1, Math.ceil(sizeGb / increment)) * increment;
}

/** Smallest new volume and the step of the size input. */
export function volumeSizeInput(id: ManagedComputeProviderId): {
  min: number;
  step: number;
} {
  const increment =
    getComputeVmProviderUi(id).capabilities.volumeSizeIncrementGb;
  return increment ? { min: increment, step: increment } : { min: 10, step: 1 };
}

/** Note about the volume increment, if the provider has one. */
export function volumeIncrementNote(
  id: ManagedComputeProviderId,
): string | undefined {
  const { label, volumeSizeIncrementGb } =
    getComputeVmProviderUi(id).capabilities;
  return volumeSizeIncrementGb
    ? `${label} persistent volumes are available in ${volumeSizeIncrementGb} GB increments.`
    : undefined;
}

/** Problem with a volume size, for form validation. */
export function volumeSizeProblem(
  id: ManagedComputeProviderId,
  sizeGb: number,
): string | undefined {
  if (!Number.isInteger(sizeGb)) return "Size must be a whole number of GB.";
  const { label, volumeSizeIncrementGb } =
    getComputeVmProviderUi(id).capabilities;
  if (volumeSizeIncrementGb && sizeGb % volumeSizeIncrementGb !== 0) {
    return `${label} volumes must be a multiple of ${volumeSizeIncrementGb} GB.`;
  }
}

/** Public egress rate as shown to users. */
export function egressPriceLabel(id: ManagedComputeProviderId): string {
  const ui = getComputeVmProviderUi(id);
  return ui.capabilities.egressBilled
    ? `$${ui.egressUsdPerGb.toFixed(2)}/GB on ${ui.label}`
    : `$0/GB on ${ui.label}`;
}
