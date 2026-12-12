/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The provider instance names of managed compute VMs ("Virtual Machines"),
// in every environment and deployment. A provider account can hold VMs
// CoCalc didn't create (e.g. made by hand in the Hyperstack console), so the
// managed inventory claims an unexpected instance only if its name matches.
//
// The names come from managedComputeVmProviderName in
// server/compute/resource-names.ts: "cocalc-vm-" (production), or
// "cocalc-<environment>-vm-", or "cocalc-d<16 hex>-<e>-vm-" (a namespaced
// deployment), then exactly 24 hex digits.

const MANAGED_COMPUTE_VM_NAME_RE =
  /^cocalc-(?:vm|(?:development|staging|production)-vm|d[a-f0-9]{16}-[a-z]-vm)-[a-f0-9]{24}$/;

export function isManagedComputeVmName(
  name: string | null | undefined,
): boolean {
  return MANAGED_COMPUTE_VM_NAME_RE.test(`${name ?? ""}`);
}
