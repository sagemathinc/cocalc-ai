/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Registry of the frontend halves of the managed compute providers (see
// ./types.ts). Adding a provider: an adapter file and one line here.

import type { ComputeCatalog } from "@cocalc/conat/hub/api/compute";
import {
  findManagedComputeProviderCapabilities,
  MANAGED_COMPUTE_PROVIDER_IDS,
  type ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import { isKnownProvider } from "@cocalc/frontend/hosts/providers/registry";
import type { HostProvider } from "@cocalc/frontend/hosts/types";
import { gcpComputeVmUi } from "./gcp";
import { hyperstackComputeVmUi } from "./hyperstack";
import { nebiusComputeVmUi } from "./nebius";
import { runpodComputeVmUi } from "./runpod";
import type { ComputeVmProviderUi } from "./types";

export type * from "./types";
export {
  compatibleOptions,
  regionFromZone,
  selectablePlacementOptions,
} from "./options";

// Partial: a provider the server offers before this page has its dialog is
// shown as an unknown provider.
const ADAPTERS: Readonly<
  Partial<Record<ManagedComputeProviderId, ComputeVmProviderUi>>
> = {
  gcp: gcpComputeVmUi,
  hyperstack: hyperstackComputeVmUi,
  nebius: nebiusComputeVmUi,
  runpod: runpodComputeVmUi,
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

/** Shown on actions for a VM or volume whose provider this page doesn't
 * know (a newer server than this page). */
export const UNKNOWN_PROVIDER_ACTION_REASON =
  "Reload this page to manage this provider's VMs and volumes.";

/** The catalog with only the providers this page knows. During a rollout
 * the server may offer a provider before every browser has its adapter:
 * that provider is left out here rather than breaking the dialogs, and a
 * default provider it doesn't know is replaced by the first one it does
 * (with that provider's location and machine left to its adapter). */
export function withKnownComputeVmProviders(
  catalog: ComputeCatalog,
): ComputeCatalog {
  const known = (id: unknown) => findComputeVmProviderUi(id) != null;
  // Unchanged when every provider is known, so the catalog keeps its identity
  // (callers memoize on it).
  if (
    catalog.providers.every(known) &&
    catalog.operating_systems.every((os) => os.providers.every(known)) &&
    (known(catalog.defaults.provider) || catalog.providers.length === 0)
  ) {
    return catalog;
  }
  const providers = catalog.providers.filter(known);
  const defaults =
    known(catalog.defaults.provider) || providers.length === 0
      ? catalog.defaults
      : {
          ...catalog.defaults,
          provider: providers[0],
          region: "",
          zone: "",
          machine_type: "",
        };
  return {
    ...catalog,
    providers,
    operating_systems: catalog.operating_systems.map((os) => ({
      ...os,
      providers: os.providers.filter(known),
    })),
    defaults,
  };
}

/** The provider to preselect: the catalog default if it qualifies, else the
 * first offered provider that qualifies, else the first provider id (a
 * placeholder while nothing is offered, e.g. before the catalog loads). */
export function defaultComputeVmProvider(
  catalog: ComputeCatalog | undefined,
  qualifies: (ui: ComputeVmProviderUi) => boolean = () => true,
): ManagedComputeProviderId {
  const ok = (id: unknown) => {
    const ui = findComputeVmProviderUi(id);
    return ui != null && qualifies(ui);
  };
  if (catalog && ok(catalog.defaults.provider)) {
    return catalog.defaults.provider;
  }
  return catalog?.providers.find(ok) ?? MANAGED_COMPUTE_PROVIDER_IDS[0];
}

/** A provider's default location: the catalog defaults when they are its
 * own (they describe the catalog's default provider), else its first region
 * and that region's first zone. */
export function defaultComputeVmLocation(
  catalog: ComputeCatalog,
  id: ManagedComputeProviderId,
): { region?: string; zone?: string } {
  if (id === catalog.defaults.provider && catalog.defaults.region) {
    return {
      region: catalog.defaults.region,
      zone: catalog.defaults.zone || undefined,
    };
  }
  const ui = getComputeVmProviderUi(id);
  const hostCatalog = catalog.provider_catalogs[id];
  const region = ui.regionOptions(hostCatalog, {})[0]?.value;
  const zone = region
    ? ui.zoneOptions(hostCatalog, { region })[0]?.value
    : undefined;
  return { region, zone };
}

// Volume helpers accept any provider value: they also run for existing
// volumes, whose provider this page may not know (then: no increment).
function volumeIncrementGb(id: ManagedComputeProviderId): number | undefined {
  return findComputeVmProviderUi(id)?.capabilities.volumeSizeIncrementGb;
}

/** Volume size accepted by a provider: a positive whole number of GB, in its
 * increment if it has one; undefined if invalid. */
export function effectiveVolumeSizeGb(
  id: ManagedComputeProviderId,
  requestedSizeGb?: number,
): number | undefined {
  const sizeGb = Number(requestedSizeGb);
  if (!Number.isFinite(sizeGb) || sizeGb <= 0) return undefined;
  const increment = volumeIncrementGb(id);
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
  const increment = volumeIncrementGb(id);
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
  const increment = volumeIncrementGb(id);
  return increment ? { min: increment, step: increment } : { min: 10, step: 1 };
}

/** Note about the volume increment, if the provider has one. */
export function volumeIncrementNote(
  id: ManagedComputeProviderId,
): string | undefined {
  const capabilities = findComputeVmProviderUi(id)?.capabilities;
  const increment = capabilities?.volumeSizeIncrementGb;
  return capabilities && increment
    ? `${capabilities.label} persistent volumes are available in ${increment} GB increments.`
    : undefined;
}

/** Problem with a volume size, for form validation. */
export function volumeSizeProblem(
  id: ManagedComputeProviderId,
  sizeGb: number,
): string | undefined {
  if (!Number.isInteger(sizeGb)) return "Size must be a whole number of GB.";
  const capabilities = findComputeVmProviderUi(id)?.capabilities;
  const increment = capabilities?.volumeSizeIncrementGb;
  if (capabilities && increment && sizeGb % increment !== 0) {
    return `${capabilities.label} volumes must be a multiple of ${increment} GB.`;
  }
}

/** Public egress rate as shown to users. */
export function egressPriceLabel(id: ManagedComputeProviderId): string {
  const ui = getComputeVmProviderUi(id);
  return ui.capabilities.egressBilled
    ? `$${ui.egressUsdPerGb.toFixed(2)}/GB on ${ui.label}`
    : `$0/GB on ${ui.label}`;
}

/** The provider's display name, for any id (rows from providers without a
 * dialog here included). */
export function computeVmProviderLabel(id: unknown): string {
  return findManagedComputeProviderCapabilities(id)?.label ?? `${id ?? ""}`;
}

/** The project-host provider whose option and price helpers the VM dialogs
 * reuse, or undefined for a provider without them. */
export function hostProviderForVm(id: unknown): HostProvider | undefined {
  return typeof id === "string" && isKnownProvider(id) ? id : undefined;
}

/** Shown next to a volume size, and on the disabled Enlarge action, for a
 * provider whose volumes can't be enlarged; undefined otherwise. */
export function volumeResizeNote(provider: unknown): string | undefined {
  const capabilities = findManagedComputeProviderCapabilities(provider);
  return capabilities?.volumeResize === "unsupported"
    ? `Volumes from ${capabilities.label} can't be enlarged later; choose the size you need.`
    : undefined;
}

/** What a stop keeps, for providers whose stop deletes the server (and
 * whose /home is a required volume); undefined otherwise. */
/** A VM created with a temporary /home: no /home volume where a stop deletes
 * the disk, so everything in /home is erased at every stop. */
export function vmHasTemporaryHome(vm: {
  home_volume_id?: string | null;
  metadata?: Record<string, any> | null;
}): boolean {
  return (
    !vm.home_volume_id &&
    vm.metadata?.temporary_home === true &&
    vm.metadata?.cloud_home !== true
  );
}

/** A VM whose /home lives in the site's cloud storage: restored at every
 * start, saved every 15 minutes and before every stop. */
export { vmHasCloudHome } from "@cocalc/util/compute-vm-providers";

/** Where the boot disk's size is a choice: a cloud /home is restored onto
 * it. */
export const CLOUD_HOME_BOOT_DISK_NOTE =
  "/home is restored onto the boot disk at every start, so it must fit there, with room to spare.";

export const CLOUD_HOME_STOP_NOTE =
  "Stopping saves /home to cloud storage first, then deletes the server. The next start restores /home.";

export const TEMPORARY_HOME_STOP_WARNING =
  "This VM has a temporary /home: stopping it erases everything in /home.";

export function stopKeepsHomeOnlyNote(
  provider: unknown,
  homeGb?: number,
): string | undefined {
  const capabilities = findManagedComputeProviderCapabilities(provider);
  if (
    !capabilities ||
    capabilities.stopKeepsInstance ||
    capabilities.homeVolume === "optional"
  ) {
    return undefined;
  }
  const size = Number(homeGb);
  return `Stopping deletes the server; only /home${
    Number.isFinite(size) && size > 0 ? ` (${size} GB)` : ""
  } is kept, and the system disk is fresh on each start.`;
}
