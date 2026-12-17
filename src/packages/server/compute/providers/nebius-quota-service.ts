/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Reads the Nebius tenant's quota allowances (cached like the capacity
// advice) and applies them: to the catalog, and to a create, start or
// machine change. Reading fails open: without quotas everything is offered,
// except quotas a failed start named in the last hours.

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { NebiusProvider, type NebiusQuotaAllowance } from "@cocalc/cloud";
import type { HostCatalog } from "@cocalc/conat/hub/api/hosts";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getNebiusRegionKeys } from "@cocalc/server/cloud/nebius-credentials";
import { getProviderContext } from "@cocalc/server/cloud/provider-context";
import {
  effectiveVmCapabilities,
  type ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import {
  applyNebiusQuotasToCatalog,
  nebiusPendingQuotaUse,
  nebiusQuotaMarks,
  nebiusQuotaRefusalMessage,
  nebiusQuotaShortfall,
  type NebiusQuotaMachine,
} from "./nebius-quota";

const logger = getLogger("server:compute:nebius-quota");

/** As long as the capacity advice is cached. */
export const NEBIUS_QUOTA_CACHE_MS = 60_000;

// made at first use, not at import (tests mock the SDK by its first instance)
let nebiusProvider: NebiusProvider | undefined;
let quotaCache:
  | {
      project_id: string;
      checked_at: number;
      allowances?: NebiusQuotaAllowance[];
      error?: string;
    }
  | undefined;
const quotaRequests = new Map<string, Promise<NebiusQuotaAllowance[]>>();

async function nebiusQuotaCreds() {
  const region = getNebiusRegionKeys(await getServerSettings())[0];
  if (!region) return undefined;
  return (await getProviderContext("nebius", { region })).creds;
}

/** Forget the cached quotas, e.g. after a start failed on one. */
export function invalidateNebiusQuotaCache(): void {
  quotaCache = undefined;
}

/** The tenant's quota allowances in every region; throws if they can't be
 * read. fresh skips the cache (and refills it). */
export async function getNebiusQuotaAllowances(opts?: {
  fresh?: boolean;
}): Promise<NebiusQuotaAllowance[]> {
  const creds = await nebiusQuotaCreds();
  if (!creds) return [];
  const cached = quotaCache;
  if (
    !opts?.fresh &&
    cached &&
    cached.project_id === creds.parentId &&
    Date.now() - cached.checked_at < NEBIUS_QUOTA_CACHE_MS
  ) {
    if (cached.allowances) return cached.allowances;
    throw new Error(cached.error ?? "Nebius quotas could not be read");
  }
  const pending = quotaRequests.get(creds.parentId);
  if (pending) return await pending;
  const request = (nebiusProvider ??= new NebiusProvider())
    .listQuotaAllowances(creds)
    .then(
      (allowances) => {
        quotaCache = {
          project_id: creds.parentId,
          checked_at: Date.now(),
          allowances,
        };
        return allowances;
      },
      (err) => {
        // a failure is cached too: the catalog is not slowed down by retrying
        // a read that fails on every load
        quotaCache = {
          project_id: creds.parentId,
          checked_at: Date.now(),
          error: `${err?.message ?? err}`,
        };
        throw err;
      },
    );
  quotaRequests.set(creds.parentId, request);
  try {
    return await request;
  } finally {
    if (quotaRequests.get(creds.parentId) === request) {
      quotaRequests.delete(creds.parentId);
    }
  }
}

let lastWarning = 0;

/** The quotas to apply: read from Nebius, or when that fails (logged), the
 * quotas failed starts named recently; undefined when there are none. */
export async function loadNebiusQuotaAllowances(): Promise<
  NebiusQuotaAllowance[] | undefined
> {
  try {
    return await getNebiusQuotaAllowances();
  } catch (err) {
    if (Date.now() - lastWarning > NEBIUS_QUOTA_CACHE_MS) {
      lastWarning = Date.now();
      logger.warn(
        "Nebius quotas could not be read; offering every Nebius machine",
        { err: `${(err as any)?.message ?? err}` },
      );
    }
    const marks = nebiusQuotaMarks();
    return marks.length ? marks : undefined;
  }
}

/** The catalog without the Nebius machines a quota leaves no room for. */
export async function applyNebiusQuotas(
  catalog: HostCatalog,
): Promise<HostCatalog> {
  return applyNebiusQuotasToCatalog(catalog, await loadNebiusQuotaAllowances());
}

/** The states of a VM asked to run whose instance may not be in the quota
 * usage yet: not created, being created, or being started or recreated
 * (a start of a stopped VM commits "starting"; a Spot or failed-start
 * recovery "recovering"; a restart asked for during a stop "stopping").
 * A "ready" VM's instance is in the usage; a "failed" one is left out (its
 * instance is usually there, and counting it twice would hold a slot for a
 * VM nobody is starting). Counting a VM whose instance is already in the
 * usage refuses too early, never too late. */
export const NEBIUS_PENDING_QUOTA_STATES = [
  "requested",
  "provisioning",
  "starting",
  "recovering",
  "stopping",
  "stopped",
] as const;

/** The lock that serializes Nebius quota admissions in a region: a start
 * or create holds it from its quota check to its commit
 * (scheduled-stop.ts ComputeQuotaAdmission). */
export function nebiusQuotaLockKey(region: string): string {
  return `compute-nebius-quota:${region}`;
}

/** Other Nebius VMs in the region asked to run whose instance may not be
 * in the quota usage yet (NEBIUS_PENDING_QUOTA_STATES).
 *
 * Best effort: only this bay's VMs are counted (compute_vms is per bay),
 * while the tenant's quota is shared by every bay using the same Nebius
 * project. Starts on two bays can still both take the last slot; Nebius
 * then refuses one of them, and that start is stopped with the quota
 * message (and the quota remembered, nebiusQuotaMarks). */
export async function nebiusPendingQuotaMachines(
  region: string,
  excludeVmId?: string,
): Promise<NebiusQuotaMachine[]> {
  const { rows } = await getPool().query(
    `SELECT state, cpu, ram_gb, gpu_count, provider_spec,
            boot_disk_gb, home_volume_id, metadata
       FROM compute_vms
      WHERE provider='nebius'
        AND region=$1
        AND deleted_at IS NULL
        AND desired_state='running'
        AND state = ANY($3::text[])
        AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [region, excludeVmId ?? null, [...NEBIUS_PENDING_QUOTA_STATES]],
  );
  return rows.map((row) => ({
    platform: row.provider_spec?.platform,
    vcpus: Number(row.cpu ?? 0),
    memory_gib: Number(row.ram_gb ?? 0),
    gpus: Number(row.gpu_count ?? 0),
    // a new boot disk: a new VM, or one whose stop keeps none
    ...(nebiusStartCreatesBootDisk({ ...row, provider: "nebius" })
      ? { boot_disk_gb: Number(row.boot_disk_gb ?? 0) }
      : {}),
  }));
}

/** Whether a start of this VM creates its boot disk: a new VM (never
 * created), or one whose stop keeps no boot disk (a cloud /home VM). */
export function nebiusStartCreatesBootDisk(vm: {
  provider: ManagedComputeProviderId;
  state?: string | null;
  home_volume_id?: string | null;
  metadata?: Record<string, any> | null;
}): boolean {
  return (
    vm.state === "requested" ||
    !effectiveVmCapabilities(vm).stoppedVmKeepsBootDisk
  );
}

/** Why Nebius can't run this machine in this region now (a quota with no
 * room, counting other VMs being started), or undefined. */
export async function nebiusQuotaRefusal(opts: {
  region: string;
  machine: NebiusQuotaMachine;
  exclude_vm_id?: string;
}): Promise<string | undefined> {
  const allowances = await loadNebiusQuotaAllowances();
  if (!allowances?.length) return undefined;
  // without the others first: no database read for the common case
  if (nebiusQuotaShortfall(allowances, opts.region, opts.machine)) {
    return nebiusQuotaRefusalMessage(opts.region);
  }
  let pending: NebiusQuotaMachine[] = [];
  try {
    pending = await nebiusPendingQuotaMachines(opts.region, opts.exclude_vm_id);
  } catch (err) {
    logger.warn("pending Nebius VMs could not be counted", {
      err: `${(err as any)?.message ?? err}`,
    });
  }
  if (!pending.length) return undefined;
  return nebiusQuotaShortfall(
    allowances,
    opts.region,
    opts.machine,
    nebiusPendingQuotaUse(pending),
  )
    ? nebiusQuotaRefusalMessage(opts.region)
    : undefined;
}
