/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Nebius quotas are a bigger limit than its stock: the tenant has a quota per
// region for each kind of resource (e.g. compute.instance.non-gpu.vcpu, or
// compute.instance.gpu.h100), and a VM that would exceed one fails with
// RESOURCE_EXHAUSTED. Nebius machines a quota leaves no room for are not
// offered, and creating or starting one is refused up front.
//
// A quota's usage counts the tenant's running instances, so a quota of 4 GPUs
// with 4 in use offers no 5th. A quota that isn't reported (or a read that
// failed) leaves the machine offered: this only ever removes what Nebius
// says can't run.

import type { HostCatalog } from "@cocalc/conat/hub/api/hosts";
import type { NebiusQuotaAllowance } from "@cocalc/cloud";

export const NEBIUS_NON_GPU_VCPU_QUOTA = "compute.instance.non-gpu.vcpu";
// not reported for our tenant today; checked if Nebius ever reports it
export const NEBIUS_NON_GPU_MEMORY_QUOTA = "compute.instance.non-gpu.memory";
export const NEBIUS_GPU_QUOTA_PREFIX = "compute.instance.gpu.";
/** Instances per region: every Nebius VM is one instance while it runs (a
 * stopped Nebius VM keeps no instance). */
export const NEBIUS_INSTANCE_COUNT_QUOTA = "compute.instance.count";
export const NEBIUS_DISK_COUNT_QUOTA = "compute.disk.count";
/** In bytes. */
export const NEBIUS_NETWORK_SSD_SIZE_QUOTA = "compute.disk.size.network-ssd";

/** The hardware of a Nebius preset, as the catalog or a VM records it.
 * boot_disk_gb is set when the start creates its (network SSD) boot disk:
 * a new VM, or one whose stop keeps no boot disk. */
export interface NebiusQuotaMachine {
  platform?: string | null;
  vcpus?: number | null;
  memory_gib?: number | null;
  gpus?: number | null;
  boot_disk_gb?: number | null;
}

/** How much of one quota a machine takes. */
export interface NebiusQuotaNeed {
  quota: string;
  amount: number;
  unit: "count" | "gib";
}

export interface NebiusQuotaShortfall {
  quota: string;
  region: string;
  needed: number;
  available: number;
  limit: number;
  usage: number;
  /** of other VMs being created, not yet in the usage */
  pending: number;
}

/** The plain-language refusal of a machine that a quota leaves no room for. */
export function nebiusQuotaRefusalMessage(region: string): string {
  return `Nebius has no capacity left for this machine type in ${region} for CoCalc right now (quota reached); choose another machine or region`;
}

/** The GPU model of a Nebius GPU platform, as its quota names it:
 * gpu-h100-sxm -> h100, gpu-l40s-a -> l40s, gpu-rtx6000 -> rtx6000. */
export function nebiusGpuQuotaModel(
  platform: string | null | undefined,
): string | undefined {
  const match = /^gpu-([a-z0-9]+)/i.exec(`${platform ?? ""}`.trim());
  return match?.[1]?.toLowerCase();
}

/** The quotas a Nebius preset takes: one instance; a GPU machine its GPUs
 * of their model, a CPU-only machine its vCPUs (and memory); and a new boot
 * disk, when there is one, one disk and its size of network SSD. */
export function nebiusQuotaNeeds(
  machine: NebiusQuotaMachine,
): NebiusQuotaNeed[] {
  const needs: NebiusQuotaNeed[] = [
    { quota: NEBIUS_INSTANCE_COUNT_QUOTA, amount: 1, unit: "count" },
  ];
  const gpus = Number(machine.gpus ?? 0);
  if (gpus > 0) {
    const model = nebiusGpuQuotaModel(machine.platform);
    if (model) {
      needs.push({
        quota: `${NEBIUS_GPU_QUOTA_PREFIX}${model}`,
        amount: gpus,
        unit: "count",
      });
    }
  } else {
    const vcpus = Number(machine.vcpus ?? 0);
    if (vcpus > 0) {
      needs.push({
        quota: NEBIUS_NON_GPU_VCPU_QUOTA,
        amount: vcpus,
        unit: "count",
      });
    }
    const memory = Number(machine.memory_gib ?? 0);
    if (memory > 0) {
      needs.push({
        quota: NEBIUS_NON_GPU_MEMORY_QUOTA,
        amount: memory,
        unit: "gib",
      });
    }
  }
  const bootDiskGb = Number(machine.boot_disk_gb ?? 0);
  if (bootDiskGb > 0) {
    needs.push(
      { quota: NEBIUS_DISK_COUNT_QUOTA, amount: 1, unit: "count" },
      { quota: NEBIUS_NETWORK_SSD_SIZE_QUOTA, amount: bootDiskGb, unit: "gib" },
    );
  }
  return needs;
}

const GIB = 2 ** 30;

/** An allowance's limit and usage in a need's unit; undefined when they
 * can't be compared (an unknown memory unit). */
function inNeedUnit(
  allowance: NebiusQuotaAllowance,
  need: NebiusQuotaNeed,
  value: number,
): number | undefined {
  if (need.unit === "count") return value;
  const unit = allowance.unit.trim().toLowerCase();
  // Nebius reports sizes in bytes, also when it leaves the unit out
  if (unit === "" || unit === "byte" || unit === "bytes" || unit === "b") {
    return value / GIB;
  }
  if (["gib", "gibibyte", "gibibytes", "gb", "gigabyte"].includes(unit)) {
    return value;
  }
  return undefined;
}

/** The room left in an allowance: undefined when it doesn't limit anything
 * (no limit, or deleted), 0 when it is frozen. */
export function nebiusQuotaRoom(
  allowance: NebiusQuotaAllowance,
): { limit: number; usage: number; available: number } | undefined {
  if (allowance.state === "frozen") {
    return { limit: 0, usage: allowance.usage, available: 0 };
  }
  // a deleted allowance limits nothing; any other (active, provisioning, or
  // a state Nebius left unspecified) is taken at its limit
  if (allowance.state === "deleted") return undefined;
  if (allowance.limit == null || !Number.isFinite(allowance.limit)) {
    return undefined;
  }
  const usage = Number.isFinite(allowance.usage) ? allowance.usage : 0;
  return {
    limit: allowance.limit,
    usage,
    available: Math.max(0, allowance.limit - usage),
  };
}

/** The allowance of each quota in a region, the one in force first. */
function allowancesIn(
  allowances: readonly NebiusQuotaAllowance[],
  region: string,
): Map<string, NebiusQuotaAllowance> {
  const rank = (a: NebiusQuotaAllowance) =>
    a.state === "active"
      ? 3
      : a.state === "frozen"
        ? 2
        : a.state === "deleted"
          ? 0
          : 1;
  const byName = new Map<string, NebiusQuotaAllowance>();
  for (const allowance of allowances) {
    if (allowance.region !== region) continue;
    const previous = byName.get(allowance.name);
    if (!previous || rank(allowance) > rank(previous)) {
      byName.set(allowance.name, allowance);
    }
  }
  return byName;
}

/** Sums what other machines being created take of each quota. */
export function nebiusPendingQuotaUse(
  machines: readonly NebiusQuotaMachine[],
): Map<string, number> {
  const pending = new Map<string, number>();
  for (const machine of machines) {
    for (const need of nebiusQuotaNeeds(machine)) {
      pending.set(need.quota, (pending.get(need.quota) ?? 0) + need.amount);
    }
  }
  return pending;
}

/** The first quota that leaves no room for this machine in this region,
 * or undefined. */
export function nebiusQuotaShortfall(
  allowances: readonly NebiusQuotaAllowance[],
  region: string,
  machine: NebiusQuotaMachine,
  pending?: ReadonlyMap<string, number>,
): NebiusQuotaShortfall | undefined {
  const byName = allowancesIn(allowances, region);
  for (const need of nebiusQuotaNeeds(machine)) {
    const allowance = byName.get(need.quota);
    if (!allowance) continue;
    const room = nebiusQuotaRoom(allowance);
    if (!room) continue;
    const limit = inNeedUnit(allowance, need, room.limit);
    const usage = inNeedUnit(allowance, need, room.usage);
    if (limit == null || usage == null) continue;
    const others = pending?.get(need.quota) ?? 0;
    const available = Math.max(0, limit - usage - others);
    if (need.amount > available) {
      return {
        quota: need.quota,
        region,
        needed: need.amount,
        available,
        limit,
        usage,
        pending: others,
      };
    }
  }
  return undefined;
}

type CatalogInstanceType = NebiusQuotaMachine & {
  name?: string;
  regions?: string[] | null;
};

function catalogRegions(catalog: HostCatalog): string[] {
  const regions = catalog.entries.find(
    ({ kind, scope }) => kind === "regions" && scope === "global",
  )?.payload as Array<{ name?: string }> | undefined;
  const names = (regions ?? [])
    .map(({ name }) => `${name ?? ""}`.trim())
    .filter(Boolean);
  if (names.length) return names;
  const images = catalog.entries.find(
    ({ kind, scope }) => kind === "images" && scope === "global",
  )?.payload as Array<{ region?: string | null }> | undefined;
  return Array.from(
    new Set(
      (images ?? [])
        .map(({ region }) => `${region ?? ""}`.trim())
        .filter(Boolean),
    ),
  );
}

/** The catalog without the Nebius presets a quota leaves no room for, in
 * the regions where it doesn't: a preset leaves those regions (all of them:
 * it leaves the catalog). What was left out is listed in a "quota_blocked"
 * entry. */
export function applyNebiusQuotasToCatalog(
  catalog: HostCatalog,
  allowances: readonly NebiusQuotaAllowance[] | undefined,
): HostCatalog {
  if (!allowances?.length) return catalog;
  const allRegions = catalogRegions(catalog);
  const blocked: Array<
    NebiusQuotaShortfall & { machine_type: string; platform?: string }
  > = [];
  const entries = catalog.entries.map((entry) => {
    if (
      entry.kind !== "instance_types" ||
      entry.scope !== "global" ||
      !Array.isArray(entry.payload)
    ) {
      return entry;
    }
    const payload = (entry.payload as CatalogInstanceType[]).flatMap(
      (machine) => {
        const regions = machine.regions?.length ? machine.regions : allRegions;
        const open = regions.filter((region) => {
          const shortfall = nebiusQuotaShortfall(allowances, region, machine);
          if (!shortfall) return true;
          blocked.push({
            ...shortfall,
            machine_type: `${machine.name ?? ""}`,
            ...(machine.platform ? { platform: machine.platform } : {}),
          });
          return false;
        });
        if (open.length === regions.length) return [machine];
        return open.length ? [{ ...machine, regions: open }] : [];
      },
    );
    return { ...entry, payload };
  });
  return {
    ...catalog,
    entries: [
      ...entries.filter(({ kind }) => kind !== "quota_blocked"),
      { kind: "quota_blocked", scope: "global", payload: blocked },
    ],
  };
}

// A start that failed with RESOURCE_EXHAUSTED names its quota, e.g.
// "Quota limit exceeded ... quota compute.instance.non-gpu.vcpu ... 2 of 0".
const QUOTA_NAME_RE = /quota\s+[`'"]?([a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+)/i;

/** The quota a Nebius quota error names, or undefined for any other error
 * (e.g. a RESOURCE_EXHAUSTED rate limit, which names none). */
export function nebiusQuotaExceededName(err: unknown): string | undefined {
  const message = `${(err as any)?.message ?? err ?? ""}`;
  const code = (err as any)?.code;
  if (!/quota/i.test(message)) return undefined;
  if (
    !/RESOURCE_EXHAUSTED|exceeded/i.test(message) &&
    code !== 8 &&
    code !== "RESOURCE_EXHAUSTED"
  ) {
    return undefined;
  }
  return QUOTA_NAME_RE.exec(message)?.[1];
}

/** How long a quota error is remembered when quotas can't be read. */
export const NEBIUS_QUOTA_MARK_MS = 6 * 60 * 60 * 1000;

const quotaMarks = new Map<string, number>();

/** Remembers that a quota had no room in a region (learned from a failed
 * start), for when quotas can't be read. */
export function markNebiusQuotaExhausted(
  region: string,
  quota: string,
  now = Date.now(),
): void {
  quotaMarks.set(`${region}\u0000${quota}`, now + NEBIUS_QUOTA_MARK_MS);
}

/** The remembered quota errors, as allowances with no room. */
export function nebiusQuotaMarks(now = Date.now()): NebiusQuotaAllowance[] {
  const marks: NebiusQuotaAllowance[] = [];
  for (const [key, expires] of quotaMarks) {
    if (expires <= now) {
      quotaMarks.delete(key);
      continue;
    }
    const [region, name] = key.split("\u0000");
    marks.push({
      name,
      region,
      limit: 0,
      usage: 0,
      state: "active",
      usage_state: "unknown",
      unit: "",
      service: "compute",
      description: "learned from a failed start",
    });
  }
  return marks;
}

export function clearNebiusQuotaMarks(): void {
  quotaMarks.clear();
}
