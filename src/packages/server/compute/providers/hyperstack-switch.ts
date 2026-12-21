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
  if (provider === "hyperstack" && !(await hyperstackSwitchedOn())) {
    throw new HyperstackTurnedOffError();
  }
}
