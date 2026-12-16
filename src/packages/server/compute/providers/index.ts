/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Registry of managed compute ("Virtual Machines") provider adapters. All
// provider-specific server behaviour is reached through
// getComputeProviderAdapter(); see ./types.ts for how to add a provider.
//
// The adapters use generic helpers from ../provider, which in turn uses this
// registry. That import cycle is safe because neither side touches the other
// at module load time; keep it that way (no top-level calls across it).

import {
  MANAGED_COMPUTE_PROVIDER_IDS,
  type ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import { gcpComputeProviderAdapter } from "./gcp";
import { hyperstackComputeProviderAdapter } from "./hyperstack";
import { nebiusComputeProviderAdapter } from "./nebius";
import { runpodComputeProviderAdapter } from "./runpod";
import type { ManagedComputeProviderAdapter } from "./types";

export type {
  ManagedComputeCloud,
  ManagedComputeProviderAdapter,
  ManagedComputeProviderCapabilities,
  ManagedComputeProviderContext,
  ManagedComputeProviderId,
  OrphanProviderResource,
  ProviderComputeVolumeOps,
  ProviderInventory,
  ProviderInventoryAddress,
  ProviderInventoryDisk,
  ProviderInventoryInstance,
  ProviderInventoryRequest,
  ProviderVolumeSpec,
} from "./types";

// Built on first use, not at load time, because of the import cycle above.
let registry:
  | Record<ManagedComputeProviderId, ManagedComputeProviderAdapter>
  | undefined;

function getRegistry() {
  registry ??= {
    gcp: gcpComputeProviderAdapter,
    nebius: nebiusComputeProviderAdapter,
    hyperstack: hyperstackComputeProviderAdapter,
    runpod: runpodComputeProviderAdapter,
  };
  return registry;
}

export function getComputeProviderAdapter(
  id: ManagedComputeProviderId,
): ManagedComputeProviderAdapter {
  const adapters = getRegistry();
  const adapter = Object.prototype.hasOwnProperty.call(adapters, id)
    ? adapters[id]
    : undefined;
  if (adapter == null) {
    throw new Error(`unknown managed compute provider '${id}'`);
  }
  return adapter;
}

/** Every registered adapter, in MANAGED_COMPUTE_PROVIDER_IDS order. */
export function listComputeProviderAdapters(): ManagedComputeProviderAdapter[] {
  const adapters = getRegistry();
  return MANAGED_COMPUTE_PROVIDER_IDS.map((id) => adapters[id]);
}
