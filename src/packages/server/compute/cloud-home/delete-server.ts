/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting the server of a VM whose /home is in the cloud, at every stop and before
// every start. Nothing on it is kept, so this is the last place that protects what isn't
// saved: only a server that has let go of /home may be deleted (after its final save, or
// once its loss is recorded).

import { updateComputeVmIf } from "../db";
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
 * name, with the files of an older /home on it, and the restore would mix them. */
export async function deleteCloudHomeServer(
  vm: ComputeVmRow,
): Promise<{ boot_disk: "gone" } | { boot_disk: "left"; error: string }> {
  const volume = await getVmCloudVolume(vm.id);
  if (!volume) {
    // (its /home is on the disk that this would delete)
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
