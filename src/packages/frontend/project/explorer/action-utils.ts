import { isSnapshotsPath } from "@cocalc/util/consts/snapshots";
import { lite } from "@cocalc/frontend/lite";

export const ACTION_BUTTONS_DIR = [
  "download",
  "compress",
  "delete",
  "rename",
  "duplicate",
  "move",
  "copy",
  // managed VMs exist only with a hub (not in Lite)
  ...(lite ? [] : (["copy_vm", "publish"] as const)),
] as const;

export const ACTION_BUTTONS_FILE = [
  "download",
  "compress",
  "delete",
  "rename",
  "duplicate",
  "move",
  "copy",
  // managed VMs exist only with a hub (not in Lite)
  ...(lite ? [] : (["copy_vm", "publish"] as const)),
] as const;

export const ACTION_BUTTONS_MULTI = [
  "download",
  "compress",
  "delete",
  "move",
  "copy",
  ...(lite ? [] : (["copy_vm"] as const)),
] as const;

const DISABLED_SNAPSHOT_ACTIONS = new Set(["move", "compress"]);

export function isDisabledSnapshots(name: string) {
  return DISABLED_SNAPSHOT_ACTIONS.has(name);
}

export function isSnapshotPath(path?: string) {
  return isSnapshotsPath(path);
}
