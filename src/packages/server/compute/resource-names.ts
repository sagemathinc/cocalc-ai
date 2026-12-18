/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ComputeEnvironment } from "./config";
import { createHash } from "node:crypto";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  MANAGED_COMPUTE_PROVIDER_CAPABILITIES,
  MANAGED_COMPUTE_PROVIDER_IDS,
} from "@cocalc/util/compute-vm-providers";

export function computeDeploymentNamespace(): string | undefined {
  const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID?.trim();
  if (!deployment) return;
  return createHash("sha256")
    .update(JSON.stringify([deployment, getConfiguredBayId()]))
    .digest("hex")
    .slice(0, 16);
}

export function computeVmDnsLabelPrefix(): string {
  const namespace = computeDeploymentNamespace();
  return namespace ? `vmd-${namespace}-` : "vm-";
}

export function computeVmDnsLabelIsOwned(label: string): boolean {
  const namespace = computeDeploymentNamespace();
  return (
    !!namespace && new RegExp(`^vmd-${namespace}-[a-f0-9]{32}$`).test(label)
  );
}

export function computeResourceIsOwned(
  name: string | null | undefined,
  environment: ComputeEnvironment,
  resource: "vm" | "vol" = "vm",
): boolean {
  if (!computeDeploymentNamespace()) return false;
  const prefix = environmentPrefix(environment, resource);
  const ids = idHexLengths(prefix)
    .map((length) => `[a-f0-9]{${length}}`)
    .join("|");
  return new RegExp(`^${prefix}(?:${ids})(?:-[a-z0-9-]+)?$`).test(name ?? "");
}

const LEGACY_VM_PREFIX = "cocalc-vm-";
const LEGACY_VOLUME_PREFIX = "cocalc-vol-";

function environmentPrefix(
  environment: ComputeEnvironment,
  resource: "vm" | "vol",
): string {
  const namespace = computeDeploymentNamespace();
  // Do not nest under a legacy prefix: unchanged older hubs sweep that prefix.
  if (namespace)
    return `cocalc-d${namespace}-${environment.slice(0, 1)}-${resource}-`;
  // Production predates environment-scoped names. Preserve its namespace so
  // existing resources remain discoverable while isolating every non-prod bay
  // that may intentionally share the same cloud project or tenant.
  if (environment === "production") {
    return resource === "vm" ? LEGACY_VM_PREFIX : LEGACY_VOLUME_PREFIX;
  }
  return `cocalc-${environment}-${resource}-`;
}

export function managedComputeVmProviderPrefix(
  environment: ComputeEnvironment,
): string {
  return environmentPrefix(environment, "vm");
}

export function managedComputeVolumeProviderPrefix(
  environment: ComputeEnvironment,
): string {
  return environmentPrefix(environment, "vol");
}

// The random part of a name: 24 hex digits of the resource id, fewer (never
// below 16) when the provider limits name length; the deployment prefix is
// never shortened, so ownership checks still see it.
const NAME_ID_HEX = 24;
const MIN_NAME_ID_HEX = 16;

/** The id lengths the namer can produce after this prefix: the full 24, or
 * a provider's shortened length (ownership must not accept other lengths,
 * e.g. a truncated name). */
function idHexLengths(prefix: string): number[] {
  const lengths = new Set([NAME_ID_HEX]);
  for (const id of MANAGED_COMPUTE_PROVIDER_IDS) {
    const max = MANAGED_COMPUTE_PROVIDER_CAPABILITIES[id].maxResourceNameLength;
    if (max == null) continue;
    const room = max - prefix.length;
    if (room >= MIN_NAME_ID_HEX && room < NAME_ID_HEX) lengths.add(room);
  }
  return [...lengths];
}

function namedWithin(
  prefix: string,
  id: string,
  maxLength: number | undefined,
): string {
  const hex = id.replaceAll("-", "");
  const room = maxLength == null ? NAME_ID_HEX : maxLength - prefix.length;
  if (room < MIN_NAME_ID_HEX) {
    throw new Error(
      `managed compute resource name prefix '${prefix}' leaves no room for a unique id within ${maxLength} characters`,
    );
  }
  return `${prefix}${hex.slice(0, Math.min(NAME_ID_HEX, room))}`;
}

export function managedComputeVmProviderName(
  id: string,
  environment: ComputeEnvironment,
  maxLength?: number,
): string {
  return namedWithin(
    managedComputeVmProviderPrefix(environment),
    id,
    maxLength,
  );
}

export function managedComputeVolumeProviderName(
  id: string,
  environment: ComputeEnvironment,
  maxLength?: number,
): string {
  return namedWithin(
    managedComputeVolumeProviderPrefix(environment),
    id,
    maxLength,
  );
}

export function managedComputeVmResourceBelongsToEnvironment(
  name: string | null | undefined,
  environment: ComputeEnvironment,
): boolean {
  return `${name ?? ""}`.startsWith(
    managedComputeVmProviderPrefix(environment),
  );
}

export function managedComputeVolumeResourceBelongsToEnvironment(
  name: string | null | undefined,
  environment: ComputeEnvironment,
): boolean {
  return `${name ?? ""}`.startsWith(
    managedComputeVolumeProviderPrefix(environment),
  );
}
