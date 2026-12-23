/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type {
  ManagedComputeFundingMode,
  ManagedComputeProviderId,
} from "@cocalc/conat/hub/api/compute";
import { findComputeVmProviderUi } from "./compute-vm-providers";

export function providerEgressIsFree(
  provider: ManagedComputeProviderId,
): boolean {
  const ui = findComputeVmProviderUi(provider);
  return ui != null && !ui.capabilities.egressBilled;
}

export function egressRateLabel({
  provider,
  funding_mode,
}: {
  provider: ManagedComputeProviderId;
  funding_mode: ManagedComputeFundingMode;
}): string {
  if (providerEgressIsFree(provider)) return "Egress is free";
  const ui = findComputeVmProviderUi(provider);
  if (ui == null) return "Egress rate unavailable";
  const { egressUsdPerGb } = ui;
  return `Egress $${egressUsdPerGb.toFixed(2)}/GB${funding_mode === "site-funded" ? " · paid by site" : ""}`;
}
