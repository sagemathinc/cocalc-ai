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
// Only a decision: it allows nothing by itself. Whoever has made it may hold an old
// row, so volumes.ts repeats it on the locked row before it permits a repository to
// be created (startCloudVolumeInit) and before it records anything.

import type { HubHead, HubHeadUnknownReason } from "./hub-head";

/** What the hub's record says about a volume. null: it isn't so; undefined: not
 * known, so nothing is decided. */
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
  /** create the repository (startCloudVolumeInit); then decide again */
  | { kind: "init" }
  /** the repository exists and nothing was ever saved: an empty folder */
  | { kind: "empty" }
  | { kind: "restore"; head: { generation: number; snapshot: string } }
  /** R2 couldn't be read: nothing is known yet. Ask again or alert, as
   * hubHeadRetryMayHelp says. */
  | { kind: "unknown"; reason: HubHeadUnknownReason }
  | { kind: "problem"; problem: CloudVolumeStartProblem };

const RECORD: (keyof CloudVolumeRecord)[] = [
  "id",
  "state",
  "head_generation",
  "head_snapshot",
  "key_file",
  "push_started_at",
  "last_push_at",
  "emptied_at",
];

/** Nothing in the record says that the volume ever had a save, or may have had
 * one: a push was started, but the hub never learned how it ended. (Its key file
 * is stored only once it has one, see learnCloudVolumeKeyFile.) */
function neverSaved(volume: CloudVolumeRecord): boolean {
  return (
    volume.head_generation === null &&
    volume.head_snapshot === null &&
    volume.key_file === null &&
    volume.push_started_at === null &&
    volume.last_push_at === null &&
    volume.emptied_at === null
  );
}

/** `r2`: the HEAD the hub itself read in R2 (readCloudVolumeHeadOnHub). Throws if
 * a field of the record is missing. */
export function decideCloudVolumeStart(
  volume: CloudVolumeRecord,
  r2: HubHead,
): CloudVolumeStart {
  const problem = (problem: CloudVolumeStartProblem) =>
    ({ kind: "problem", problem }) as const;
  const missing = RECORD.filter((field) => volume[field] === undefined);
  if (missing.length) {
    throw new Error(`cloud volume: its record lacks ${missing.join(", ")}`);
  }
  if (volume.state !== "new" && volume.state !== "ready") {
    return problem("not-usable");
  }
  if (r2.kind === "unknown") return { kind: "unknown", reason: r2.reason };
  if (r2.kind === "none") {
    if (!neverSaved(volume)) return problem("no-head");
    return { kind: volume.state === "ready" ? "empty" : "init" };
  }
  if (volume.state === "new") return problem("unexpected-head");
  const { generation, snapshot } = r2;
  const restore = { kind: "restore", head: { generation, snapshot } } as const;
  const last = volume.head_generation;
  if (last === null || generation > last) {
    // A save that was pushed, but not recorded by the hub, also the very first
    // one: R2 has it, so it is restored like any other.
    return volume.emptied_at ? problem("emptied") : restore;
  }
  return generation === last && snapshot === volume.head_snapshot
    ? restore
    : problem("head-behind");
}
