/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { HostFieldOption } from "@cocalc/frontend/hosts/providers/registry";

/** Options a new VM can use: enabled, priced and compatible. */
export function compatibleOptions(
  options: HostFieldOption[],
): HostFieldOption[] {
  return options.filter((option) => {
    const meta = (option.meta ?? {}) as { compatible?: boolean };
    return (
      !option.disabled &&
      option.stateLabel !== "price unavailable" &&
      meta.compatible !== false
    );
  });
}

/** Locations that can be selected, even if a price is not shown yet. */
export function selectablePlacementOptions(
  options: HostFieldOption[],
): HostFieldOption[] {
  return options.filter((option) => {
    const meta = (option.meta ?? {}) as { compatible?: boolean };
    return !option.disabled && meta.compatible !== false;
  });
}

/** The region of a zone such as "us-central1-a". */
export function regionFromZone(zone?: string): string {
  return `${zone ?? ""}`.replace(/-[a-z]$/, "");
}
