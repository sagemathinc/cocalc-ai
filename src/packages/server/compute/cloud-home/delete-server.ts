/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting the server of a VM whose /home is in the cloud, at every stop and before
// every start. Nothing on it is kept, so this is the last place that protects what isn't
// saved: only a server that has let go of /home may be deleted (after its final save, or
// once its loss is recorded).

import { getComputeVmById, updateComputeVmIf } from "../db";
import type { ComputeVmRow } from "../types";
import {
  deleteProviderComputeServerForGood,
  type ProviderCreateScope,
} from "../provider";
import { getVmCloudVolume } from "./volumes";

/** Delete the VM's server and its boot disk at the provider. Throws unless the server is
 * gone. With `left`, its disk isn't, and still costs money: call this again. Once it is,
 * its id is removed from the VM's row, so that the next server gets a new disk.
 *
 * A new server may be created only after "gone". It would get a disk that is left by its
 * name, with the files of an older /home on it, and the restore would mix them.
 *
 * The checks here look once. The caller must see to it that nothing else works on the VM
 * until this returns: no start, no restore and no save. */
export async function deleteCloudHomeServer(
  vm_id: string,
): Promise<{ boot_disk: "gone" } | { boot_disk: "left"; error: string }> {
  // (as they are now, not as the caller read them: a create may have begun since)
  const vm = await getComputeVmById(vm_id);
  if (!vm) throw new Error("there is no such VM");
  const volume = await getVmCloudVolume(vm_id);
  if (!volume) {
    // Its /home is on the disk that this would delete. This goes by the volume alone,
    // also by one in state "new": if a VM that has its /home on the disk is ever given a
    // cloud volume, that disk has the only copy until the first save.
    throw new Error("this VM has no /home in the cloud");
  }
  if (volume.restored_instance !== null) {
    throw new Error(
      `the server '${volume.restored_instance}' still has /home: its last save isn't done`,
    );
  }
  const create: (ProviderCreateScope & { state?: string }) | undefined =
    vm.metadata?.provider_create;
  if (create?.state === "pending") {
    // (the worker finds out first, see resolveProviderCreate)
    throw new Error("it isn't known yet whether a server is being created");
  }
  const result = await deleteProviderComputeServerForGood(vm, {
    region: create?.region ?? vm.region,
    zone: create?.zone ?? vm.zone,
    account: create?.account,
  });
  if (result.boot_disk === "gone") await forgetBootDisk(vm);
  return result;
}

async function forgetBootDisk(vm: ComputeVmRow) {
  const id = vm.metadata?.runtime?.diskIds?.boot;
  if (!id) return;
  await updateComputeVmIf(
    vm.id,
    (row) => row.metadata?.runtime?.diskIds?.boot === id,
    ({ metadata }) => {
      const { boot: _, ...diskIds } = metadata!.runtime.diskIds;
      return {
        metadata: { ...metadata, runtime: { ...metadata!.runtime, diskIds } },
      };
    },
  );
}
