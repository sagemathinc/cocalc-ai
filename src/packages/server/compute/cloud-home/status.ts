/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What the VM's page shows about a cloud /home, and what its owner can do there: have it
// saved now, or let a stop go on without the save that fails
// (docs/managed-vm-cloud-home.md: "On the VM's page").

import getLogger from "@cocalc/backend/logger";
import type { ComputeVmCloudHome } from "@cocalc/conat/hub/api/compute";
import { cloudHomeUsdPerMonth } from "@cocalc/util/consts/cloud-home-price";
import { agreeToLoseUnsaved } from "./final-save";
import {
  cloudHomeSaveHealth,
  discardAgreed,
  nextSaveAt,
  SAVE_OVERDUE_MS,
  saveRequested,
} from "./policy";
import { getCloudHomeUsdPerGbMonth } from "./storage-price";
import {
  cloudHomeInstance,
  getVmCloudVolume,
  getVmCloudVolumes,
  NOW,
  updateCloudVolumeIf,
  type CloudVolume,
} from "./volumes";

const logger = getLogger("server:compute:cloud-home:status");

type Vm = Parameters<typeof cloudHomeInstance>[0] & { state?: string };

/** A try of the stop failed, but nothing has since the last good save, and the next try is
 * due or goes on after that save. (Not for ever: nobody may have begun it) */
const savedInStop = ({ last_push_at, ...v }: CloudVolume, now: number) =>
  v.stop_attempts > 0 &&
  !v.save_failing_since &&
  !!last_push_at &&
  now - last_push_at.valueOf() < SAVE_OVERDUE_MS &&
  (!v.stop_attempt_at || v.stop_attempt_at >= last_push_at);

export function cloudHomeStatus(
  v: CloudVolume,
  vm: Vm,
  {
    usd_per_gb_month,
    now = Date.now(),
  }: {
    usd_per_gb_month?: string;
    now?: number;
  } = {},
): ComputeVmCloudHome {
  const health = cloudHomeSaveHealth(v, now);
  // (a server that was let go, or one that hasn't got /home yet, has nothing to save)
  const instance = cloudHomeInstance(vm);
  const on_server = v.restored_instance === instance;
  const stopping = on_server && health.stop_id !== null;
  return {
    last_good_save_at: health.last_good_save_at,
    on_server,
    failing_since: on_server ? health.failing_since : null,
    why: on_server ? health.why : null,
    waits_for: on_server ? health.waits_for : null,
    lasting: on_server && health.lasting,
    save_requested: on_server && saveRequested(v),
    next_save_at: (on_server && nextSaveAt(v)) || null,
    stop: stopping
      ? {
          id: health.stop_id!,
          fails: health.stop_fails || health.failing_since !== null,
          saved: savedInStop(v, now),
          agreed: discardAgreed(v),
          unpaid:
            v.unpaid_instance === v.restored_instance &&
            v.unpaid_counted_at !== null,
        }
      : null,
    // (the next restore clears it)
    changes_lost: !!v.released_because && v.released_because !== "saved",
    restore: on_server
      ? null
      : v.restore_failed_instance === instance
        ? "failed"
        : v.restore_started_instance === instance &&
            v.restore_started_snapshot &&
            v.released_instance !== instance &&
            !["stopped", "deleted"].includes(vm.state ?? "")
          ? "running"
          : null,
    stored_bytes: v.stored_bytes,
    stored_bytes_at: v.stored_bytes_at,
    usd_per_month:
      v.stored_bytes === null || !usd_per_gb_month
        ? null
        : cloudHomeUsdPerMonth(v.stored_bytes, usd_per_gb_month),
    needs_larger_disk: on_server ? health.needs_larger_disk : null,
  };
}

/** By VM; those without a cloud /home aren't in it. Never throws: the list of VMs has to
 * work also if this doesn't. */
export async function cloudHomeStatuses(
  vms: Vm[],
): Promise<Map<string, ComputeVmCloudHome>> {
  let volumes: CloudVolume[];
  let usd_per_gb_month: string | undefined;
  try {
    volumes = await getVmCloudVolumes(vms.map(({ id }) => id));
    if (volumes.length) usd_per_gb_month = await getCloudHomeUsdPerGbMonth();
  } catch (err) {
    logger.warn("cloud /home: can't read the state of VMs", { err: `${err}` });
    return new Map();
  }
  const byVm = new Map(volumes.map((v) => [v.vm_id, v]));
  return new Map(
    vms.flatMap((vm) => {
      const volume = byVm.get(vm.id);
      return volume && volume.state !== "deleting"
        ? [[vm.id, cloudHomeStatus(volume, vm, { usd_per_gb_month })] as const]
        : [];
    }),
  );
}

/** The owner wants /home saved now: nextSaveAt says so from now on, until a save was
 * tried. It is also tried if the saves wait for the owner. */
export async function requestCloudHomeSave(vm: Vm): Promise<void> {
  const instance = cloudHomeInstance(vm);
  const found = await getVmCloudVolume(vm.id);
  if (!found) throw new Error("this VM has no cloud /home");
  const { volume, applied } = await updateCloudVolumeIf(
    { id: found.id, instance },
    (v, { current }) =>
      current &&
      v.state !== "deleting" &&
      v.restored_instance === instance &&
      v.save_waits_for !== "operator",
    () => ({ save_requested_at: NOW }),
  );
  if (applied) return;
  throw new Error(
    volume?.restored_instance === instance &&
      volume.save_waits_for === "operator"
      ? "/home can't be saved until CoCalc has repaired its storage. Please make a support request."
      : "this VM has no /home to save now",
  );
}

/** The owner gives up what isn't saved, so that this stop needs no save any more.
 * `stop_id` and `last_good_save_at` are what the owner was shown. */
export async function stopCloudHomeWithoutSave(
  vm: Vm,
  {
    account_id,
    stop_id,
    last_good_save_at,
  }: { account_id: string; stop_id: string; last_good_save_at: Date | null },
): Promise<void> {
  const { kind } = await agreeToLoseUnsaved({
    instance: cloudHomeInstance(vm),
    stop_id,
    account_id,
    shown_save_at: last_good_save_at,
  });
  if (kind === "agreed") return;
  throw new Error(
    kind === "changed"
      ? "/home was saved, or the VM was stopped anew, since this was shown. Please look again before you decide."
      : "no stop of this VM waits for a save of /home any more",
  );
}
