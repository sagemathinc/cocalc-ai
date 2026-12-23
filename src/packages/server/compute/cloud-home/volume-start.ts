/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What a server with a cloud /home volume starts from: a new repository, an
// empty folder, or the last save. Decided here and nowhere else, because a
// wrong answer hands the user an empty /home in place of their files.
//
// R2 alone can't tell: sb-cloud says "no HEAD" also for a bucket or a name
// that has no repository at all, such as a wrongly mapped volume. So "no HEAD"
// means "nothing was saved" only if the hub's own record agrees. If the two
// disagree, nothing is created or restored and a person must look.
//
// The command that creates a repository can't be built without this decision
// (sbCloudCommand in sb-cloud.ts), and volumes.ts repeats it on the locked row
// before it records anything.

import type { HubHead, HubHeadUnknownReason } from "./hub-head";

/** What the hub's record says about a volume. */
export interface CloudVolumeRecord {
  id: string;
  state: "new" | "ready" | "error" | "deleting";
  head_generation: number | null;
  head_snapshot: string | null;
  key_file: string | null;
  /** a push was started: from then on it may have been saved */
  push_started_at: Date | null;
  last_push_at: Date | null;
  emptied_at: Date | null;
}

/** The record and R2 disagree, or the volume can't be used. Never retried by
 * itself: alert.
 * - no-head: R2 has no HEAD, but the volume was saved before, or a push of it
 *   was started
 * - unexpected-head: R2 has a HEAD, but the repository was never created
 * - head-behind: R2 has less than the last confirmed save, or another one in
 *   its place
 * - emptied: R2's HEAD is an empty folder pushed over the last save
 * - not-usable: the volume is being deleted, or in error */
export type CloudVolumeStartProblem =
  | "no-head"
  | "unexpected-head"
  | "head-behind"
  | "emptied"
  | "not-usable";

export type CloudVolumeStart =
  /** create the repository; then decide again */
  | CloudVolumeInit
  /** the repository exists and nothing was ever saved: an empty folder */
  | { kind: "empty" }
  | { kind: "restore"; head: { generation: number; snapshot: string } }
  /** R2 couldn't be read: nothing is known yet. Ask again or alert, as
   * hubHeadRetryMayHelp says. */
  | { kind: "unknown"; reason: HubHeadUnknownReason }
  | { kind: "problem"; problem: CloudVolumeStartProblem };

export interface CloudVolumeInit {
  kind: "init";
  volume_id: string;
}

// the init decisions made here, so that no other object passes for one
const inits = new WeakSet<CloudVolumeInit>();

/** Nothing in the record says that the volume ever had a save, or may have had
 * one: a push was started, but the hub never learned how it ended. (Its key file
 * is stored only once it has one, see learnCloudVolumeKeyFile.) */
function neverSaved(volume: CloudVolumeRecord): boolean {
  return (
    volume.head_generation == null &&
    volume.head_snapshot == null &&
    volume.key_file == null &&
    volume.push_started_at == null &&
    volume.last_push_at == null &&
    volume.emptied_at == null
  );
}

/** `r2`: the HEAD the hub itself read in R2 (readCloudVolumeHeadOnHub). */
export function decideCloudVolumeStart(
  volume: CloudVolumeRecord,
  r2: HubHead,
): CloudVolumeStart {
  const problem = (problem: CloudVolumeStartProblem) =>
    ({ kind: "problem", problem }) as const;
  if (volume.state !== "new" && volume.state !== "ready") {
    return problem("not-usable");
  }
  if (r2.kind === "unknown") return { kind: "unknown", reason: r2.reason };
  if (r2.kind === "none") {
    if (!neverSaved(volume)) return problem("no-head");
    if (volume.state === "ready") return { kind: "empty" };
    const init: CloudVolumeInit = { kind: "init", volume_id: volume.id };
    inits.add(init);
    return init;
  }
  if (volume.state === "new") return problem("unexpected-head");
  const { generation, snapshot } = r2;
  const restore = { kind: "restore", head: { generation, snapshot } } as const;
  const last = volume.head_generation;
  if (last == null || generation > last) {
    // A save that was pushed, but not recorded by the hub, also the very first
    // one: R2 has it, so it is restored like any other.
    return volume.emptied_at ? problem("emptied") : restore;
  }
  return generation === last && snapshot === volume.head_snapshot
    ? restore
    : problem("head-behind");
}

/** A push of this volume from this server was recorded as started. */
export interface CloudVolumePushStart {
  volume_id: string;
  instance: string;
}

const pushStarts = new WeakSet<CloudVolumePushStart>();

/** What allows a push command to be built (sbCloudPushCommand). Only for
 * startCloudVolumeSave, with the row as it is once push_started_at is
 * committed: a push that ran without that record could leave a save the hub
 * doesn't know may exist. */
export function cloudVolumePushStarted(volume: {
  id: string;
  push_started_at: Date | null;
  restored_instance: string | null;
}): CloudVolumePushStart {
  if (!volume.push_started_at || !volume.restored_instance) {
    throw new Error("cloud volume: no push was recorded as started");
  }
  const start = { volume_id: volume.id, instance: volume.restored_instance };
  pushStarts.add(start);
  return start;
}

/** Throws unless `start` is of a push of this volume from this server. */
export function requireCloudVolumePushStart(
  start: CloudVolumePushStart,
  volume_id: string,
  instance: string,
): void {
  if (
    !pushStarts.has(start) ||
    start.volume_id !== volume_id ||
    start.instance !== instance
  ) {
    throw new Error("cloud volume: no push was recorded as started");
  }
}

/** Throws unless `init` is decideCloudVolumeStart's answer for this volume. */
export function requireCloudVolumeInit(
  init: CloudVolumeInit,
  volume_id: string,
): void {
  if (!inits.has(init) || init.volume_id !== volume_id) {
    throw new Error("cloud volume: creating a repository was not decided");
  }
}
