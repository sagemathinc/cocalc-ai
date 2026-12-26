/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Who may finish a restore. On the server, its last step puts the restored folder in
// the place of /home/user (vm-restore.ts). From then on the server has files that may be
// the only copy, so the hub must always know whether that has happened:
// - each try has a number, and a server does nothing for a lower one than it has seen;
// - before the last step, the hub writes a grant to the volume's row, only while the VM is
//   meant to run and hasn't been stopped since the try began;
// - the grant stays until the server has said how that try ended. While it is there, the
//   server isn't deleted, and nothing else is restored;
// - to find that out later (a lost connection, another hub, a stop), a new number is taken
//   to the server first. So an older worker can't change the answer any more.
//
// A server whose records don't agree with the row is held: nobody touches it before a
// person has looked.

import type { PoolClient } from "@cocalc/database/pool";
import {
  HAS_HOME,
  updateCloudVolumeIf,
  type CloudVolume,
  type NotExchanged,
  type RestoreGrant,
} from "./volumes";

const isOf = (instance: string, of: { instance: string } | null) =>
  of?.instance === instance;

/** The grant that is open for this server. */
export const openGrant = (
  v: Pick<CloudVolume, "restore_grant">,
  instance: string,
): RestoreGrant | undefined =>
  isOf(instance, v.restore_grant) ? v.restore_grant! : undefined;

/** Nobody may touch this server before a person has looked. */
export const isHeld = (
  v: Pick<CloudVolume, "server_hold"> | undefined,
  instance: string,
): boolean => !!v && isOf(instance, v.server_hold) && !v.server_hold!.keep;

/** Somebody has to look, or has looked and said that its /home is right, and that isn't
 * done yet: in both cases the server has files that aren't saved. */
export const hasHold = (
  v: Pick<CloudVolume, "server_hold">,
  instance: string,
): boolean => isOf(instance, v.server_hold);

/** A hold as an admin saw it in the list (listHeldServers). */
export interface SeenHold {
  instance: string;
  since: string;
  decided: "keep" | null;
}

/** It is still that one: not another server's, nor a later one of the same server, and
 * nobody has decided about it since. */
export const isSeenHold = (
  { server_hold: hold }: Pick<CloudVolume, "server_hold">,
  seen: SeenHold,
): boolean =>
  !!hold &&
  hold.instance === seen.instance &&
  hold.since === seen.since &&
  !!hold.keep === (seen.decided === "keep");

/** What belongs to a decision about a hold, also in the VM's row: all of it is written, or
 * nothing. */
export type WithDecision = (
  volume: CloudVolume,
  db: PoolClient,
) => Promise<unknown>;

export const NO_HOLD = {
  server_hold: null,
  restore_grant: null,
  no_answer: null,
} as const;

/** Before anything is put on this server's disk: a new try, that starts from this save,
 * or with an empty folder (null). A later try on the same server may only start from the
 * same: over the files of another save, those that were deleted since would stay.
 * - superseded: the VM has another server now, or isn't meant to run
 * - other-version: this server began with another one. Only a new server can start
 *   from this one
 * - open: it isn't known yet how an earlier try ended */
export async function beginRestore(
  id: string,
  instance: string,
  snapshot: string | null,
  /** for /home on its disk, if known */
  disk_room_bytes: number | null = null,
): Promise<RestoreGrant | "superseded" | "other-version" | "open"> {
  const { volume, vm, applied } = await updateCloudVolumeIf(
    { id, instance },
    (v, vm) =>
      vm.runs &&
      !openGrant(v, instance) &&
      (v.restore_started_instance !== instance ||
        v.restore_started_snapshot === snapshot),
    (v) => ({
      restore_started_instance: instance,
      restore_started_snapshot: snapshot,
      restore_number: v.restore_number + 1,
      // (an earlier server's: there is a new one only once that is gone)
      restore_grant: null,
      // (a later try finds less room, because of what the earlier one has restored)
      disk_room_bytes:
        (v.restore_started_instance === instance ? v.disk_room_bytes : null) ??
        disk_room_bytes,
    }),
  );
  if (applied) {
    return {
      instance,
      snapshot,
      number: volume!.restore_number,
      stop_generation: vm.stop_generation,
      at: new Date().toISOString(),
    };
  }
  if (!volume || !vm.runs) return "superseded";
  return openGrant(volume, instance) ? "open" : "other-version";
}

/** This try may put its folder in the place of /home/user. Not if there was a later one,
 * or the VM was stopped since it began. */
export async function grantRestore(
  id: string,
  grant: RestoreGrant,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance: grant.instance },
    (v, vm) =>
      vm.runs &&
      vm.stop_generation === grant.stop_generation &&
      v.restore_number === grant.number &&
      v.restore_started_instance === grant.instance &&
      v.restore_started_snapshot === grant.snapshot &&
      !openGrant(v, grant.instance) &&
      !isHeld(v, grant.instance),
    () => ({ restore_grant: grant }),
  );
  return applied;
}

/** The number to take to the server, to find out how the granted try ended. */
export async function nextRestoreNumber(
  id: string,
  grant: RestoreGrant,
): Promise<number | undefined> {
  const { volume, applied } = await updateCloudVolumeIf(
    { id, instance: grant.instance },
    (v, vm) =>
      vm.current && openGrant(v, grant.instance)?.number === grant.number,
    (v) => ({ restore_number: v.restore_number + 1 }),
  );
  return applied ? volume!.restore_number : undefined;
}

/** It is known how the granted try ended, and the server doesn't have /home. */
export async function endGrant(id: string, grant: RestoreGrant): Promise<void> {
  await updateCloudVolumeIf(
    { id, instance: grant.instance },
    (v) => openGrant(v, grant.instance)?.number === grant.number,
    () => ({ restore_grant: null }),
  );
}

/** The same, for a start: its last step ended without the folder in its place, and no late
 * one can do that any more (settle in vm-restore.ts). Returns how often this server has said
 * so, and since when: whatever else happens meanwhile doesn't set that back. */
export async function countNotExchanged(
  id: string,
  grant: RestoreGrant,
): Promise<NotExchanged | undefined> {
  const { instance } = grant;
  const { volume, applied } = await updateCloudVolumeIf(
    { id, instance },
    (v) => openGrant(v, instance)?.number === grant.number,
    ({ not_exchanged: before }) => ({
      restore_grant: null,
      not_exchanged: isOf(instance, before)
        ? { ...before!, times: before!.times + 1 }
        : { instance, since: new Date().toISOString(), times: 1 },
    }),
  );
  return applied ? volume!.not_exchanged! : undefined;
}

/** A start or a stop waits for this server, and it gives no usable answer: since when. That
 * counts on through other starts and stops, until it has answered (hasAnswered) or its
 * files were saved. After an admin's 'keep' it counts from that. Undefined if the VM has
 * another server by now. */
export async function noAnswerSince(
  id: string,
  instance: string,
): Promise<Date | undefined> {
  const { volume, applied } = await updateCloudVolumeIf(
    { id, instance },
    (_v, vm) => vm.current,
    (v) =>
      isOf(instance, v.no_answer)
        ? {}
        : { no_answer: { instance, since: new Date().toISOString() } },
  );
  return applied ? new Date(volume!.no_answer!.since) : undefined;
}

/** It has said whether it has /home, or that all of the save is beside it: the next time
 * without an answer is a new one. */
export async function hasAnswered(id: string, instance: string): Promise<void> {
  await updateCloudVolumeIf(
    { id, instance },
    (v) => isOf(instance, v.no_answer),
    () => ({ no_answer: null }),
  );
}

/** Nobody touches this server any more, before a person has looked. False if the VM has
 * another one by now. */
export async function holdServer(
  id: string,
  instance: string,
  why: string,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (_v, vm) => vm.current,
    (v) =>
      isOf(instance, v.server_hold) && !v.server_hold!.keep
        ? {}
        : {
            server_hold: { instance, since: new Date().toISOString(), why },
          },
  );
  return applied;
}

/** An admin has looked at a held server: its /home/user is right, and is saved from now
 * on, once the server has marked it (adoptHomeCommand). It has a limited time for that,
 * as it is switched on for it: then it is held again (holdKeptServerAgain). */
export async function keepHeldServer(
  id: string,
  seen: SeenHold,
  also?: WithDecision,
): ReturnType<typeof updateCloudVolumeIf> {
  const { instance } = seen;
  return await updateCloudVolumeIf(
    { id, instance, writes_vm: true },
    // (a volume that is being deleted can't be saved any more)
    (v, vm) =>
      vm.current &&
      isSeenHold(v, seen) &&
      isHeld(v, instance) &&
      v.state !== "deleting",
    (v) => ({
      server_hold: { ...v.server_hold!, keep: true },
      no_answer: { instance, since: new Date().toISOString() },
      restore_number: v.restore_number + 1,
    }),
    also,
  );
}

/** Since when an admin's 'keep' waits for this server to mark its folder. */
export const keptSince = (
  v: Pick<CloudVolume, "server_hold" | "no_answer">,
  instance: string,
): Date | undefined =>
  hasHold(v, instance) && !isHeld(v, instance) && isOf(instance, v.no_answer)
    ? new Date(v.no_answer!.since)
    : undefined;

/** That took too long. False if something has changed since then. */
export async function holdKeptServerAgain(
  id: string,
  instance: string,
  since: Date,
  why: string,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (v, vm) =>
      vm.current && keptSince(v, instance)?.valueOf() === since.valueOf(),
    () => ({
      server_hold: { instance, since: new Date().toISOString(), why },
    }),
  );
  return applied;
}

/** The server has marked the folder that an admin says is right. */
export async function recordKeptServer(
  id: string,
  instance: string,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (v, vm) => vm.current && hasHold(v, instance) && !isHeld(v, instance),
    () => ({ ...HAS_HOME(instance), server_hold: null }),
  );
  return applied;
}

/** The server is gone (an admin's decision about one: giveUpHeldServer). */
export async function endHold(id: string, instance: string): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (v) => isOf(instance, v.server_hold),
    () => NO_HOLD,
  );
  return applied;
}
