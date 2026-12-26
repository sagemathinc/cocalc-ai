/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting the server of a VM whose /home is in the cloud, at every stop and before
// every start. Nothing on it is kept, so this is the last place that protects what isn't
// saved: only a server that has let go of /home may be deleted (after its final save, or
// once its loss is recorded), or one whose /home is being deleted itself.

import { getComputeVmById, updateComputeVmIf } from "../db";
import type { ComputeVmRow } from "../types";
import {
  deleteProviderComputeServerForGood,
  type ProviderCreateScope,
} from "../provider";
import { cloudHomeEnabled } from "./enabled";
import { hasHold, isHeld, openGrant } from "./restore-grant";
import { cloudHomeInstance, getVmCloudVolume } from "./volumes";

/** Where a VM's servers and boot disks are made, recorded before each create: the
 * provider makes the disk first, so a start that fails can leave one without a server
 * (and without `provider_create`). */
export const SERVER_SCOPE = "cloud_home_server_scope";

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
  if (!volume && !cloudHomeEnabled(vm)) {
    // Its /home is on the disk that this would delete. (One with a cloud /home has no
    // volume before its first start gets that far.) If a VM that has its /home on the disk
    // is ever given a cloud volume, that disk has the only copy until the first save.
    throw new Error("this VM has no /home in the cloud");
  }
  // (whatever the volume's state: its row may be wrong, and the server right)
  const instance = cloudHomeInstance(vm);
  if (isHeld(volume, instance)) {
    throw new Error(`the server '${instance}' is held: an admin has to look`);
  }
  if (volume && volume.state !== "deleting" && hasHold(volume, instance)) {
    throw new Error(`the server '${instance}' has files that aren't saved yet`);
  }
  if (volume?.state !== "deleting" && volume && openGrant(volume, instance)) {
    throw new Error(
      `it isn't known yet whether the server '${instance}' has /home`,
    );
  }
  // (a volume that is being deleted can't be saved any more, and nothing lets go of it)
  if (
    volume &&
    volume.restored_instance !== null &&
    volume.state !== "deleting"
  ) {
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
  const scope: ProviderCreateScope | undefined =
    vm.metadata?.[SERVER_SCOPE] ?? create;
  // (nothing was ever made for it)
  if (!scope && cloudHomeEnabled(vm)) return { boot_disk: "gone" };
  const result = await deleteProviderComputeServerForGood(vm, {
    region: scope?.region ?? vm.region,
    zone: scope?.zone ?? vm.zone,
    account: scope?.account,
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
