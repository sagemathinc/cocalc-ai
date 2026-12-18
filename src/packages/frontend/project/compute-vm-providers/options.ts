/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { HostFieldOption } from "@cocalc/frontend/hosts/providers/registry";
import type { ComputeVmAvailability } from "./types";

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

/** Availability from a stock count ("12", "25+", "0"). */
export function stockCountAvailability(
  stock: string | number | null | undefined,
): ComputeVmAvailability {
  const n = Number.parseInt(`${stock ?? ""}`, 10);
  if (!Number.isFinite(n)) return "unknown";
  if (n >= 10) return "high";
  if (n >= 3) return "medium";
  return n > 0 ? "low" : "unknown";
}

/** Availability from a stock level ("HIGH", "MEDIUM", "LOW", "NONE"). */
export function stockLevelAvailability(
  stock: string | null | undefined,
): ComputeVmAvailability {
  const level = `${stock ?? ""}`.toLowerCase();
  if (level === "high" || level === "medium" || level === "low") return level;
  return "unknown";
}

/** Availability from a capacity report's level ("high", "medium",
 * "low", "limited", "available", "unavailable", ...). */
export function capacityAvailability(
  level: string | null | undefined,
): ComputeVmAvailability {
  const l = `${level ?? ""}`.toLowerCase();
  if (/high|plenty|available/.test(l) && !/unavailable/.test(l)) return "high";
  if (/medium|moderate/.test(l)) return "medium";
  if (/low|limited|scarce/.test(l)) return "low";
  return "unknown";
}
