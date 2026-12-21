/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack's on/off switch (compute_vm_hyperstack_enabled). While it is
// off, nothing new is created or attached on Hyperstack: admission refuses,
// queued work stops the VM or fails the volume with the reason, and the
// adapter's create/start/attach entry points refuse as a backstop. Existing
// VMs can still be stopped and deleted, and existing resources stay billed.

import { getHyperstackComputeSettings } from "./hyperstack-catalog";
import { hyperstackBlocked } from "./hyperstack-block";
import type { ManagedComputeProviderAdapter } from "./types";

// ---- the temporary code block (see ./hyperstack-block) ----

export const HYPERSTACK_BLOCKED =
  "Hyperstack is blocked in this version of CoCalc until its fresh-proof fixes ship: nothing was done on Hyperstack and nothing was changed";

export class HyperstackBlockedError extends Error {
  readonly code = "provider_blocked";
  constructor() {
    super(HYPERSTACK_BLOCKED);
    this.name = "HyperstackBlockedError";
  }
}

export function isProviderBlockedError(err: unknown): boolean {
  return (err as any)?.code === "provider_blocked";
}

// The provider id is compared with spaces, tabs, carriage returns and
// newlines trimmed from both ends, then with ASCII A-Z lowercased (only
// those: full Unicode lowercasing differs between JavaScript and PostgreSQL,
// e.g. for the Kelvin sign). Exactly the same in TypeScript and in SQL
// (btrim with these characters, translate for A-Z), so the two can't
// disagree about a row.
const PROVIDER_TRIM = /^[ \t\r\n]+|[ \t\r\n]+$/g;
const PROVIDER_TRIM_SQL = "E' \\t\\r\\n'";
const ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz";

function normalizedProviderId(provider: unknown): string {
  return `${provider ?? ""}`
    .replace(PROVIDER_TRIM, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Whether every path of this provider is blocked in code (only Hyperstack,
 * while ./hyperstack-block says so). The id is normalized as above, so a
 * differently written id is never let through. */
export function computeProviderBlocked(provider: unknown): boolean {
  return normalizedProviderId(provider) === "hyperstack" && hyperstackBlocked();
}

/** The provider ids blocked in code, for SQL (bind it to the placeholder of
 * notBlockedProviderSql). Removed together with the block. */
export function blockedComputeProviderIds(): string[] {
  return hyperstackBlocked() ? ["hyperstack"] : [];
}

/** A SQL condition true when `column` (a provider id) is not blocked in
 * code, normalized exactly like computeProviderBlocked. `param`
 * is the placeholder bound to blockedComputeProviderIds(), e.g. "$2". Every
 * SQL path that changes a VM's or volume's state or deletion intent, or
 * queues work for it, outside the guarded worker dispatch uses it, so a
 * blocked row is never selected (before any LIMIT) nor changed. */
export function notBlockedProviderSql(
  param: string,
  column = "provider",
): string {
  return `NOT (translate(btrim(COALESCE(${column},''), ${PROVIDER_TRIM_SQL}), '${ASCII_UPPER}', '${ASCII_LOWER}') = ANY(${param}::text[]))`;
}

/** Throws before anything is read or changed if the provider is blocked. */
export function assertComputeProviderNotBlocked(provider: unknown): void {
  if (computeProviderBlocked(provider)) throw new HyperstackBlockedError();
}

function guardFunctions<T extends object>(target: T, check: () => void): T {
  const guarded: any = Array.isArray(target) ? [] : {};
  for (const key of Object.keys(target)) {
    const value = (target as any)[key];
    guarded[key] =
      typeof value === "function"
        ? (...args: any[]) => {
            check();
            return value(...args);
          }
        : value;
  }
  return guarded;
}

function guardMethods<T extends object>(target: T, check: () => void): T {
  return new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      if (typeof value !== "function") return value;
      return (...args: any[]) => {
        check();
        return value.apply(obj, args);
      };
    },
  });
}

/** The Hyperstack adapter with the block checked first in every entry
 * point: getContext and each operation, each volume operation, and every
 * method of its cloud. A blocked call makes no Hyperstack call at all. */
export function guardHyperstackAdapter(
  adapter: ManagedComputeProviderAdapter,
): ManagedComputeProviderAdapter {
  const check = () => assertComputeProviderNotBlocked(adapter.id);
  return {
    ...guardFunctions(adapter, check),
    cloud: guardMethods(adapter.cloud, check),
    volumes: adapter.volumes && guardFunctions(adapter.volumes, check),
  };
}

// ---- the site setting ----

export const HYPERSTACK_TURNED_OFF =
  "Hyperstack is turned off on this site, so nothing was created on it";

export class HyperstackTurnedOffError extends Error {
  readonly code = "provider_turned_off";
  constructor() {
    super(HYPERSTACK_TURNED_OFF);
    this.name = "HyperstackTurnedOffError";
  }
}

export function isProviderTurnedOffError(err: unknown): boolean {
  return (err as any)?.code === "provider_turned_off";
}

export async function hyperstackSwitchedOn(): Promise<boolean> {
  return (await getHyperstackComputeSettings()).enabled;
}

/** Throws (before anything is created or attached) while the provider is
 * turned off. Only Hyperstack has this switch here. */
export async function assertProviderSwitchedOn(
  provider: string | undefined,
): Promise<void> {
  assertComputeProviderNotBlocked(provider);
  if (provider === "hyperstack" && !(await hyperstackSwitchedOn())) {
    throw new HyperstackTurnedOffError();
  }
}
