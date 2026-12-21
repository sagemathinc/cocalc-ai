/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// TEMPORARY MERGE PRECONDITION: every Hyperstack path is blocked in code.
//
// While this is true, CoCalc creates, changes and deletes nothing at
// Hyperstack and changes no Hyperstack resource state, whatever the site
// settings say (the API key and compute_vm_hyperstack_enabled don't matter).
// With an API key set, read-only calls still happen: the pricebook and flavor
// reads behind price estimates (loadHyperstackPriceIndex,
// findHyperstackFlavor), and the admin spend monitor's billing reads.
//
//   - the adapter refuses at every entry point (getContext, each operation,
//     its volume operations and every method of its cloud), see
//     guardHyperstackAdapter in ./hyperstack-switch;
//   - the catalog offers no Hyperstack machine;
//   - the API refuses creating, starting, stopping, deleting and changing
//     Hyperstack VMs and volumes;
//   - the worker fails queued work on a Hyperstack VM or volume with
//     HYPERSTACK_BLOCKED and leaves the VM or volume row untouched, and its
//     inventory, observation, metering and funding passes skip Hyperstack.
//
// This is removed only together with the reviewed fresh-proof fixes of
// #1816, and for no other reason. Tests that exercise the adapter's logic
// behind the block replace this module with jest.mock; nothing in production
// configuration can turn it off.

export const HYPERSTACK_BLOCKED_UNTIL_FRESH_PROOF_FIXES = true;

export function hyperstackBlocked(): boolean {
  return HYPERSTACK_BLOCKED_UNTIL_FRESH_PROOF_FIXES;
}
