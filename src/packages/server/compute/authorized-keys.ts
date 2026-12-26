/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ComputeVmRow } from "./types";

/** All SSH keys that a VM accepts: its owner's, its projects', and the hub's own. */
export function authorizedKeysOf(
  vm: Pick<ComputeVmRow, "ssh_public_key" | "metadata">,
  controllerPublicKey: string,
): string[] {
  const keys = [
    vm.ssh_public_key,
    ...(vm.metadata?.ssh_public_keys ?? []),
    ...(vm.metadata?.project_ssh_public_keys ?? []),
    controllerPublicKey,
  ];
  return [...new Set(keys.map((key) => `${key ?? ""}`.trim()).filter(Boolean))];
}
