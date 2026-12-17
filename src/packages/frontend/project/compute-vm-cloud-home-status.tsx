/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The last save of a cloud /home VM, in its row: "Saved 6 min ago (14 s,
// 120 MB new)" while it runs, "/home saved 2 h ago" otherwise, "Saving
// /home before stop…" while it stops, and a warning when the last save
// failed or a running VM's save is overdue.

import { Button, Modal, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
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
/** A stop of a cloud /home VM saves /home first: the VM is stopping, or
 * still ready with a stop requested. */
function cloudHomeVmStopping(vm: CloudHomeVm): boolean {
  return (
    vm.state === "stopping" ||
    (vm.state === "ready" && vm.desired_state === "stopped")
  );
}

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
const visuallyHidden = {
  position: "absolute",
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;
const warningStyle = { ...lineStyle, color: UI_COLORS.warning } as const;

type StopWaitingReason = NonNullable<
  NonNullable<ComputeVm["cloud_home_status"]>["stop_waiting_for_owner"]
>;

/** Why a stop waits for the owner, in words. */
export const STOP_WAITING_TEXT: Record<StopWaitingReason, string> = {
  budget:
    "Saving /home before stopping has failed for 30 minutes. The VM keeps running (and billed); the save is retried every 10 minutes.",
  stale:
    "/home was saved from somewhere else meanwhile, so this VM's copy wasn't saved over it. The VM keeps running (and billed).",
  repair:
    "/home needs an operator's repair before it can be saved. The VM keeps running (and billed).",
  unsaved:
    "/home on this server can't be saved safely. The VM keeps running (and billed).",
};

export function stopWaitingText(
  reason: string | null | undefined,
): string | undefined {
  return reason ? STOP_WAITING_TEXT[reason as StopWaitingReason] : undefined;
}

export function restoreFailedText(failures: number | null | undefined) {
  return `Restoring /home failed${failures ? ` (${failures}×)` : ""}, so the VM was stopped. Start it to retry.`;
}

/** The confirmation of "Stop and discard unsaved changes". /home is shared
 * by everyone using the VM, so their unsaved changes go too. */
export function discardConfirmText(
  lastSaveAt: string | Date | null | undefined,
): string {
  const at = toDate(lastSaveAt);
  return `Changes to /home since ${at ? at.toLocaleString() : "the last save"} will be lost, including those of everyone else using this VM (other project or group members with access). This can't be undone.`;
}

/** What to announce, politely, when a save finishes or fails while the
 * row is shown: never the relative times, which change every minute. */
function useSaveAnnouncement(
  status: NonNullable<ComputeVm["cloud_home_status"]> | null | undefined,
): string {
  const lastSaveAt = status?.last_save_at
    ? `${new Date(status.last_save_at).valueOf()}`
    : null;
  const error = status?.error ?? null;
  const waiting = status?.stop_waiting_for_owner ?? null;
  const restoreFailed = !!status?.restore_failed;
  const previous = useRef({ lastSaveAt, error, waiting, restoreFailed });
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const before = previous.current;
    previous.current = { lastSaveAt, error, waiting, restoreFailed };
    if (restoreFailed && !before.restoreFailed) {
      setAnnouncement(restoreFailedText(status?.restore_failures));
    } else if (waiting && waiting !== before.waiting) {
      setAnnouncement(stopWaitingText(waiting) ?? "");
    } else if (error && error !== before.error) {
      setAnnouncement(`/home save failed: ${error}`);
    } else if (lastSaveAt && lastSaveAt !== before.lastSaveAt) {
      setAnnouncement("/home saved to cloud storage");
    }
  }, [lastSaveAt, error, waiting, restoreFailed]);
  return announcement;
}

export default function CloudHomeSaveStatus({
  vm,
  now = Date.now(),
  onDiscardUnsaved,
}: {
  vm: CloudHomeVm;
  now?: number;
  /** "Stop and discard unsaved changes" (the owner's choice while a stop
   * waits for them); not offered without it */
  onDiscardUnsaved?: () => void | Promise<void>;
}) {
  const status = vm.cloud_home_status;
  const announcement = useSaveAnnouncement(status);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  if (!status || !vmHasCloudHome(vm)) return null;
  const running = cloudHomeVmRunning(vm);
  const stopping = cloudHomeVmStopping(vm);
  const lastSave = toDate(status.last_save_at);
  const lastRestore = toDate(status.last_restore_at);
  // a running VM has /home as of its restore until its first save
  const savedThrough = lastSave ?? (running ? lastRestore : undefined);
  const overdue =
    running &&
    !status.saving &&
    savedThrough != null &&
    now - savedThrough.valueOf() > CLOUD_HOME_SAVE_OVERDUE_MS;
  const waitingText = stopWaitingText(status.stop_waiting_for_owner);
  const lines: ReactElement[] = [];
  if (status.restore_failed) {
    lines.push(
      <Text key="restore-failed" style={warningStyle}>
        {restoreFailedText(status.restore_failures)}
      </Text>,
    );
  }
  if (waitingText) {
    lines.push(
      <Text key="waiting" style={warningStyle}>
        {waitingText}
      </Text>,
    );
  }
  if (status.error) {
    lines.push(
      <Text key="error" style={warningStyle}>
        {status.restore_failed
          ? "Last /home restore failed: "
          : "Last /home save failed: "}
        {status.error}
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
  if (stopping && !waitingText) {
    lines.push(
      <Text key="saving" type="secondary" style={lineStyle}>
        Saving /home before stop…
      </Text>,
    );
  } else if (running && status.saving) {
    lines.push(
      <Text key="saving" type="secondary" style={lineStyle}>
        Saving /home…
      </Text>,
    );
  }
  if (waitingText && onDiscardUnsaved) {
    lines.push(
      <Button
        key="discard"
        danger
        size="small"
        style={{ width: "fit-content", marginTop: 4 }}
        onClick={() => setConfirmDiscard(true)}
      >
        Stop and discard unsaved changes
      </Button>,
    );
  }
  return (
    <>
      {/* polite: only real events are announced (a save finished or
          failed, a stop waits for the owner, a restore failed) */}
      <div role="status" style={visuallyHidden}>
        {announcement}
      </div>
      {lines.length > 0 && (
        <div
          role="group"
          aria-label="Cloud /home save status"
          style={{ display: "flex", flexDirection: "column" }}
        >
          {lines}
        </div>
      )}
      {onDiscardUnsaved && (
        <Modal
          open={confirmDiscard && !!waitingText}
          title="Stop and discard unsaved changes?"
          okText="Discard and stop"
          okButtonProps={{ danger: true }}
          cancelText="Cancel"
          confirmLoading={discarding}
          onCancel={() => setConfirmDiscard(false)}
          onOk={async () => {
            setDiscarding(true);
            try {
              await onDiscardUnsaved();
            } finally {
              setDiscarding(false);
              setConfirmDiscard(false);
            }
          }}
        >
          {discardConfirmText(status.last_save_at)}
        </Modal>
      )}
    </>
  );
}
