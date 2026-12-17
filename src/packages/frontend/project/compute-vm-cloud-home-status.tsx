/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The last save of a cloud /home VM, in its row: "Saved 6 min ago (14 s,
// 120 MB new)" while it runs, "/home saved 2 h ago" once stopped, and a
// warning when the last save failed or a running VM's save is overdue.

import { Typography } from "antd";
import type { ReactElement } from "react";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { TimeAgo, Tooltip } from "@cocalc/frontend/components";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { human_readable_size } from "@cocalc/util/misc";
import { vmHasCloudHome } from "./compute-vm-providers";

const { Text } = Typography;

/** A running VM saves every 15 minutes: twice that without a save is a
 * problem worth showing. */
export const CLOUD_HOME_SAVE_OVERDUE_MS = 30 * 60_000;

type CloudHomeVm = Pick<
  ComputeVm,
  | "state"
  | "desired_state"
  | "home_volume_id"
  | "metadata"
  | "cloud_home_status"
>;

function cloudHomeVmRunning(vm: CloudHomeVm): boolean {
  return vm.state === "ready" && vm.desired_state === "running";
}

/** "Save /home now" applies: a running cloud /home VM (the server still
 * refuses if its current server hasn't restored /home). */
export function canSaveCloudHomeNow(vm: CloudHomeVm): boolean {
  return vmHasCloudHome(vm) && cloudHomeVmRunning(vm);
}

export function formatSaveDuration(ms: number): string {
  if (ms < 1000) return "under 1 s";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** "(14 s, 120 MB new)", or "" when neither is known. */
export function saveDetails(
  status: NonNullable<ComputeVm["cloud_home_status"]>,
): string {
  const parts: string[] = [];
  if (status.last_save_ms != null) {
    parts.push(formatSaveDuration(status.last_save_ms));
  }
  if (status.last_save_bytes != null) {
    parts.push(
      status.last_save_bytes > 0
        ? `${human_readable_size(status.last_save_bytes, true)} new`
        : "nothing new",
    );
  }
  return parts.length ? ` (${parts.join(", ")})` : "";
}

function toDate(value: string | Date | null | undefined): Date | undefined {
  if (value == null) return;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? undefined : date;
}

const lineStyle = { fontSize: 12 } as const;
const warningStyle = { ...lineStyle, color: UI_COLORS.warning } as const;

export default function CloudHomeSaveStatus({
  vm,
  now = Date.now(),
}: {
  vm: CloudHomeVm;
  now?: number;
}) {
  const status = vm.cloud_home_status;
  if (!status || !vmHasCloudHome(vm)) return null;
  const running = cloudHomeVmRunning(vm);
  const stopped = vm.state === "stopped";
  if (!running && !stopped) return null;
  const lastSave = toDate(status.last_save_at);
  const lastRestore = toDate(status.last_restore_at);
  // a running VM has /home as of its restore until its first save
  const savedThrough = lastSave ?? (running ? lastRestore : undefined);
  const overdue =
    running &&
    !status.saving &&
    savedThrough != null &&
    now - savedThrough.valueOf() > CLOUD_HOME_SAVE_OVERDUE_MS;
  const lines: ReactElement[] = [];
  if (status.error) {
    lines.push(
      <Text key="error" style={warningStyle}>
        Last /home save failed: {status.error}
      </Text>,
    );
  }
  if (lastSave) {
    lines.push(
      <Tooltip
        key="saved"
        title={`/home last saved ${lastSave.toLocaleString()}`}
      >
        <Text
          type={overdue ? undefined : "secondary"}
          style={overdue ? warningStyle : lineStyle}
        >
          {running ? "Saved " : "/home saved "}
          <TimeAgo date={lastSave} click_to_toggle={false} />
          {running ? saveDetails(status) : ""}
          {overdue ? " (overdue)" : ""}
        </Text>
      </Tooltip>,
    );
  } else if (running && lastRestore) {
    lines.push(
      <Tooltip
        key="restored"
        title={`/home restored ${lastRestore.toLocaleString()}`}
      >
        <Text
          type={overdue ? undefined : "secondary"}
          style={overdue ? warningStyle : lineStyle}
        >
          Not saved yet; restored{" "}
          <TimeAgo date={lastRestore} click_to_toggle={false} />
          {overdue ? " (overdue)" : ""}
        </Text>
      </Tooltip>,
    );
  }
  if (running && status.saving) {
    lines.push(
      <Text key="saving" type="secondary" style={lineStyle}>
        Saving /home…
      </Text>,
    );
  }
  if (!lines.length) return null;
  // polite: a save finishing or failing is announced without moving focus
  return (
    <div
      role="status"
      aria-label="Cloud /home save status"
      style={{ display: "flex", flexDirection: "column" }}
    >
      {lines}
    </div>
  );
}
