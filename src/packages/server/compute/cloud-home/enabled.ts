/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ComputeVmRow } from "../types";

/** The VM's /home is kept in the cloud: its server and all disks are deleted at every
 * stop. Set when the VM is created, and never changed. (Nothing sets it yet.) */
export const cloudHomeEnabled = (vm: Pick<ComputeVmRow, "metadata">): boolean =>
  vm.metadata?.cloud_home === true;
