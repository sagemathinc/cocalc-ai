/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Finding a Hyperstack volume, where "not found" is acted on (a volume
// taken as gone, deleted or created). Hyperstack's volume list is paged by
// offset, not a snapshot: a volume created and another deleted between two
// page reads can hide one volume from a complete-looking read. So a volume
// is "not found" only when two complete reads in a row agree.

import type {
  VirtualMachine,
  VolumeDetails,
} from "@cocalc/util/compute/cloud/hyperstack/api-types";
import { getVirtualMachines, getVolumes } from "./client";

/** The volume matching `match`, or undefined only when two consecutive
 * complete reads both have none. */
export async function findVolumeConfirmed(
  match: (volume: VolumeDetails) => boolean,
  read: () => Promise<VolumeDetails[]> = () => getVolumes(false),
): Promise<VolumeDetails | undefined> {
  const first = (await read()).find(match);
  if (first) return first;
  return (await read()).find(match);
}

/** Every VM of two consecutive complete reads, once each (by id; the later
 * read's copy), so a VM a page shift hid from one read still appears. */
export async function listVirtualMachinesConfirmed(
  read: () => Promise<VirtualMachine[]> = () => getVirtualMachines(),
): Promise<VirtualMachine[]> {
  const [first, second] = [await read(), await read()];
  const byId = new Map<unknown, VirtualMachine>();
  for (const vm of [...first, ...second]) byId.set(vm.id, vm);
  return [...byId.values()];
}
