/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A cloud /home in the life of its VM: what the compute worker (../worker.ts) calls
// when it starts, stops or deletes a VM, and the saves while the VM runs. The steps
// themselves are in run.ts, final-save.ts and delete-server.ts. The worker does only one
// thing with a VM at a time, which they rely on.

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { authorizedKeysOf } from "../authorized-keys";
import { getComputeVmById } from "../db";
import {
  canDeleteProviderComputeServerForGood,
  providerComputeInstanceExists,
} from "../provider";
import type { ComputeVmRow } from "../types";
import {
  ensureComputeVmControllerPublicKey,
  withComputeVmControllerIdentity,
} from "../vm-ssh-identity";
import { outsideWorkSlots } from "../work-lease";
import { CloudVolumePlacementError, placeCloudVolume } from "./buckets";
import { getCloudHomeConfig } from "./config";
import { deleteCloudHomeServer, SERVER_SCOPE } from "./delete-server";
import { isSpot, NO_SPOT_MESSAGE } from "./enabled";
import {
  cancelFinalSave,
  finalSaveCloudHome,
  recordLostServer,
  type FinalSaveOptions,
} from "./final-save";
import { nextSaveAt, saveRequested } from "./policy";
import {
  holdAgainIfTooLate,
  restoreCloudHome,
  saveCloudHome,
  type CloudHomeServer,
  type RestoreOutcome,
} from "./run";
import { endHold, hasHold, isHeld, openGrant } from "./restore-grant";
import { pinnedSbCloudBinary } from "./sb-cloud-binary";
import { makeVmShell, type VmShell } from "./vm-ssh";
import {
  cloudHomeInstance,
  CloudVolumeRefusedError,
  ensureCloudVolume,
  getVmCloudVolume,
  getVmCloudVolumes,
  type CloudVolume,
} from "./volumes";

export { cloudHomeEnabled } from "./enabled";

const logger = getLogger("server:compute:cloud-home:lifecycle");

/** how often a restore looks whether the VM is still meant to run */
const WANTED_CHECK_MS = 5_000;
const SAVES_AT_ONCE = 8;
/** also how long "Save now" waits at most for its save to begin */
const SAVES_LOOK_MS = 15_000;
/** A save records when the next one is due. If it couldn't even do that, the VM isn't
 * tried again sooner than this. */
const SAVE_APART_MS = 30_000;

const NOT_CONFIGURED = "cloud /home isn't configured on this site";

/** (each step on it fails with this reason, and a save counts as a failed one) */
const NO_ADDRESS: VmShell = {
  run: async () => {
    throw new Error("the VM's server has no address");
  },
};

/** The VM's present server, for the steps on it. */
async function withServer<T>(
  vm: ComputeVmRow,
  fn: (server: CloudHomeServer) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const config = await getCloudHomeConfig();
  return await withComputeVmControllerIdentity(vm, async (controller) =>
    fn({
      instance: cloudHomeInstance(vm),
      at: { provider: vm.provider, vm_region: vm.region },
      // (thrown where it is used, so a save without it has failed, with this reason)
      get r2() {
        if (!config) throw new Error(NOT_CONFIGURED);
        return config.r2;
      },
      signal,
      // (as they are when they are needed: a restore can take an hour)
      sshKeys: async () =>
        authorizedKeysOf(
          (await getComputeVmById(vm.id)) ?? vm,
          controller.publicKey,
        ),
      shell: vm.public_ip
        ? makeVmShell(
            {
              vm_id: vm.id,
              generation: vm.instance_generation,
              host: vm.public_ip,
              user: vm.ssh_user || "user",
              privateKeyPath: controller.privateKeyPath,
            },
            { signal },
          )
        : NO_ADDRESS,
    }),
  );
}

const holdsHome = (
  volume: CloudVolume | undefined,
  vm: ComputeVmRow,
): volume is CloudVolume => {
  if (!volume) return false;
  const instance = cloudHomeInstance(vm);
  // (a held server is one also while its volume is being deleted)
  if (isHeld(volume, instance)) return true;
  return (
    volume.state !== "deleting" &&
    (volume.restored_instance === instance ||
      hasHold(volume, instance) ||
      !!openGrant(volume, instance))
  );
};

/** The VM's present server has /home, or may have it, so it must not be deleted yet. */
export const serverHoldsHome = async (vm: ComputeVmRow): Promise<boolean> =>
  holdsHome(await getVmCloudVolume(vm.id), vm);

/** "held": nobody may touch the VM's present server before an admin has looked. "kept":
 * one has, and its files are saved next. If that takes too long it is held again here. */
export async function holdOfServer(
  vm: ComputeVmRow,
): Promise<"held" | "kept" | undefined> {
  const volume = await getVmCloudVolume(vm.id);
  const instance = cloudHomeInstance(vm);
  if (!volume || !hasHold(volume, instance)) return;
  if (isHeld(volume, instance)) return "held";
  const at = { provider: vm.provider, vm_region: vm.region };
  return (await holdAgainIfTooLate({ instance, at }, volume)) ? "held" : "kept";
}

// ---- start

/** A server was already made for the VM's present generation, or its start was given up.
 * It is missing now, so the next one needs a new generation: a server's name in the
 * volume's row stands for one disk. */
export async function serverWasMade(vm: ComputeVmRow): Promise<boolean> {
  const create = vm.metadata?.provider_create;
  if (
    create?.generation === vm.instance_generation &&
    create.state === "confirmed"
  ) {
    return true;
  }
  const { rows } = await getPool().query(
    `SELECT 1 FROM compute_vm_instances
      WHERE vm_id=$1 AND generation=$2 AND deleted_at IS NOT NULL`,
    [vm.id, vm.instance_generation],
  );
  return rows.length > 0;
}

/** Before a new server is made, and while the VM has none: nothing of an earlier one may
 * be left, or the new one gets its disk. Throws if an earlier server still exists. */
export async function clearForNewServer(
  vm: ComputeVmRow,
): ReturnType<typeof deleteCloudHomeServer> {
  await recordLostServerOf(vm);
  return await deleteCloudHomeServer(vm.id);
}

/** The provider was asked for the VM's server and doesn't have it. If that server had
 * /home, what it hadn't saved is lost. */
export async function recordLostServerOf(vm: ComputeVmRow): Promise<void> {
  const volume = await getVmCloudVolume(vm.id);
  const held = volume?.server_hold;
  const lost =
    held?.instance ??
    volume?.restored_instance ??
    volume?.restore_grant?.instance;
  if (!volume || !lost || (volume.state === "deleting" && !held)) return;
  const scope = vm.metadata?.[SERVER_SCOPE] ?? vm.metadata?.provider_create;
  // (asked again: only this answer is certain, and only from the account it was made in)
  const instance_id = vm.provider_instance_id;
  if (await providerComputeInstanceExists(vm, { ...scope, instance_id })) {
    throw new Error(`the server '${lost}' was missing, and is there now`);
  }
  logger.warn("cloud /home: a server is gone without a final save", {
    vm_id: vm.id,
    lost,
  });
  await recordLostServer(lost);
  await endHold(volume.id, lost);
}

/** Before a server is made for the VM: its volume, and all that a restore needs.
 * Returns why the VM can't be started, if that doesn't pass by itself.
 *
 * No server may be made that could be taken away or replaced without a last save (Spot),
 * or that couldn't be deleted together with its disk. */
export async function prepareHome(
  vm: ComputeVmRow,
): Promise<string | undefined> {
  if (isSpot(vm)) return NO_SPOT_MESSAGE;
  try {
    if (!canDeleteProviderComputeServerForGood(vm.provider)) {
      throw new SetupError(
        `${vm.provider} can't delete a server together with its boot disk`,
      );
    }
    if (!(await getCloudHomeConfig())) throw new SetupError(NOT_CONFIGURED);
    await pinnedSbCloudBinary().catch((err) => {
      throw new SetupError(`${(err as Error)?.message ?? err}`);
    });
    await ensureCloudVolume({
      instance: cloudHomeInstance(vm),
      placement: () => placeCloudVolume(vm.region),
    });
  } catch (err) {
    if (err instanceof CloudVolumeRefusedError) return err.message;
    if (
      !(err instanceof CloudVolumePlacementError || err instanceof SetupError)
    ) {
      throw err;
    }
    const { message } = err;
    logger.error("cloud /home: a VM can't be started", {
      vm_id: vm.id,
      message,
    });
    void adminAlert({
      subject: "VMs with a cloud /home can't be started",
      body: `The VM ${vm.id} (${vm.region}) wasn't started: ${message}. See docs/managed-vm-cloud-home.md.`,
      dedupMinutes: 24 * 60,
      dedupBySubject: true,
    });
    return "CoCalc can't provide the VM's /home right now. Its files are safe. CoCalc's admins have been told; please try again later.";
  }
}

/** Something that an admin has to repair. */
class SetupError extends Error {}

const wantedAs = (vm: ComputeVmRow, row: ComputeVmRow | undefined) =>
  row?.desired_state === "running" &&
  !row.deleted_at &&
  row.instance_generation === vm.instance_generation;

/** Put /home on the VM's new server, which can take an hour. It ends early once the VM
 * isn't meant to run any more. A server that has /home keeps it as it is. */
export async function restoreHome(vm: ComputeVmRow): Promise<RestoreOutcome> {
  const unwanted = new AbortController();
  const look = async () => {
    // (if that can't be found out, it goes on)
    const row = await getComputeVmById(vm.id).catch(() => vm);
    if (!wantedAs(vm, row)) unwanted.abort(new Error("no longer wanted"));
  };
  await look();
  if (unwanted.signal.aborted) return { kind: "superseded" };
  const timer = setInterval(look, WANTED_CHECK_MS);
  try {
    return await outsideWorkSlots(() =>
      withServer(
        vm,
        (server) => restoreCloudHome(server, () => placeCloudVolume(vm.region)),
        unwanted.signal,
      ),
    );
  } finally {
    clearInterval(timer);
  }
}

// ---- stop

/** One try to save /home before the VM's server is deleted: see finalSaveCloudHome.
 * `true` if the server may be deleted: then it must be, whatever is asked for now. */
export async function finalSave(
  vm: ComputeVmRow,
  opts: Omit<FinalSaveOptions, "controllerPublicKey">,
): Promise<"stop" | "keep-running" | "undecided" | "cancelled" | "held"> {
  if (!(await getVmCloudVolume(vm.id))) {
    // (its first start didn't get that far)
    return (await opts.stillWanted()) ? "stop" : "cancelled";
  }
  const controllerPublicKey = await ensureComputeVmControllerPublicKey(vm);
  const result = await outsideWorkSlots(() =>
    withServer(vm, (server) =>
      finalSaveCloudHome(server, { ...opts, controllerPublicKey }),
    ),
  );
  const { action } = result;
  return action === "keep-running" && result.undecided ? "undecided" : action;
}

/** For a VM that is meant to run, before anything is done with its server: a stop that
 * was under way has ended. False if it is too late for that: the server must be deleted,
 * and the VM needs a new one. */
export async function keepServer(
  vm: ComputeVmRow,
  paidTimeLeft: FinalSaveOptions["paidTimeLeft"],
): Promise<boolean> {
  const ended = await cancelFinalSave(cloudHomeInstance(vm), paidTimeLeft);
  return ended !== "too-late";
}

// ---- while it runs

/** The VMs of this bay whose /home is to be saved now, the longest due first. */
async function dueSaves(): Promise<
  { vm: ComputeVmRow; trigger: "timer" | "owner" }[]
> {
  const { rows } = await getPool().query<ComputeVmRow & { busy: boolean }>(
    `SELECT vm.*,
            EXISTS (
              SELECT 1 FROM compute_resource_work AS work
               WHERE work.resource_id=vm.id AND work.state='in_progress'
            ) AS busy
       FROM compute_vms AS vm
       JOIN compute_cloud_volumes AS home ON home.vm_id=vm.id
      WHERE vm.owning_bay_id=$1 AND vm.deleted_at IS NULL
        AND home.state <> 'deleting'
        AND home.restored_instance = vm.id || ':g' || vm.instance_generation`,
    [getConfiguredBayId()],
  );
  const volumes = new Map(
    (await getVmCloudVolumes(rows.map(({ id }) => id))).map((v) => [
      v.vm_id,
      v,
    ]),
  );
  const now = Date.now();
  return rows
    .flatMap(({ busy, ...vm }) => {
      const volume = volumes.get(vm.id);
      const at = volume && nextSaveAt(volume)?.valueOf();
      if (at === undefined || at > now) return [];
      if (isHeld(volume, cloudHomeInstance(vm))) return [];
      const requested = saveRequested(volume!);
      // (it stays due: startCloudVolumeSave)
      if (!requested && volume!.removal_holds_timer) return [];
      // While a stop waits, its tries are the saves, and another one would only be in
      // their way. But the owner may have repaired what makes them fail.
      if (volume!.stop_instance === cloudHomeInstance(vm)) {
        if (!requested || busy) return [];
      }
      const trigger = requested ? ("owner" as const) : ("timer" as const);
      return [{ vm, trigger, at }];
    })
    .sort((a, b) => a.at - b.at);
}

/** when the last save of a VM began, by VM */
const begun = new Map<string, number>();

/** The timed saves, and those that owners ask for, of all VMs of this bay: begins what
 * is due, and what becomes due meanwhile, until nothing is left. A long save holds up no
 * other. Only one hub process may run it at a time. */
export async function runCloudHomeSaves({
  stopped = () => false,
  look_ms = SAVES_LOOK_MS,
  save = async (vm: ComputeVmRow, trigger: "timer" | "owner") => {
    await withServer(vm, (server) => saveCloudHome(server, trigger));
  },
}: {
  stopped?: () => boolean;
  look_ms?: number;
  /** another one only in tests */
  save?: (vm: ComputeVmRow, trigger: "timer" | "owner") => Promise<unknown>;
} = {}): Promise<void> {
  const running = new Map<string, Promise<void>>();
  const begin = (vm: ComputeVmRow, trigger: "timer" | "owner") => {
    begun.set(vm.id, Date.now());
    const done = save(vm, trigger)
      .then(
        () => {},
        (err) =>
          logger.warn("cloud /home: a save couldn't be made", {
            vm_id: vm.id,
            err: `${err}`,
          }),
      )
      .finally(() => running.delete(vm.id));
    running.set(vm.id, done);
  };
  while (!stopped()) {
    for (const [id, at] of begun) {
      if (Date.now() - at >= SAVE_APART_MS) begun.delete(id);
    }
    try {
      for (const { vm, trigger } of await dueSaves()) {
        if (running.size >= SAVES_AT_ONCE) break;
        if (running.has(vm.id) || begun.has(vm.id)) continue;
        begin(vm, trigger);
      }
    } catch (err) {
      if (!running.size) throw err;
      logger.warn("cloud /home: can't look up which saves are due", { err });
    }
    if (!running.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      ...running.values(),
      new Promise((done) => {
        timer = setTimeout(done, look_ms);
      }),
    ]);
    clearTimeout(timer);
  }
}
