/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The last save of a cloud /home VM, in its row: "Saved 6 min ago (14 s,
// 120 MB new)" while it runs, "/home saved 2 h ago" otherwise, "Saving
// /home before stop…" while it stops, and a warning when the last save
// failed or a running VM's save is overdue, or is held until CoCalc repairs
// the saved copy.

import { Alert, Button, Modal, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { TimeAgo, Tooltip } from "@cocalc/frontend/components";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import {
  cloudHomeRepairHoldText,
  cloudHomeSaveRequestOutcome,
} from "@cocalc/util/compute/cloud-home-save";
import { human_readable_size } from "@cocalc/util/misc";
import { vmHasCloudHome } from "./compute-vm-providers";

const { Text } = Typography;

/** A running VM saves every 15 minutes (the hub's PUSH_INTERVAL_MS). */
export const CLOUD_HOME_SAVE_INTERVAL_MS = 15 * 60_000;
/** Twice the interval without a save is a problem worth showing. */
export const CLOUD_HOME_SAVE_OVERDUE_MS = 2 * CLOUD_HOME_SAVE_INTERVAL_MS;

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
  // (not while saving is held for a repair: such a save is refused)
  return (
    vmHasCloudHome(vm) &&
    cloudHomeVmRunning(vm) &&
    !vm.cloud_home_status?.save_held
  );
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

type CloudHomeStatus = NonNullable<ComputeVm["cloud_home_status"]>;

export type SaveRequestOutcome =
  | "queued"
  | "saving"
  | "saved"
  | "unchanged"
  | "failed"
  | "unknown";

/** Where the "Save /home now" request with sequence number `seq` stands:
 * done once a finished save covers it, as the save that first covered it
 * went (a later save doesn't change it; the latest save that added nothing
 * is "unchanged"); otherwise saving or queued. */
export function saveRequestOutcome(
  status: CloudHomeStatus | null | undefined,
  seq: number | null | undefined,
): SaveRequestOutcome | undefined {
  if (!status || seq == null || !(seq > 0)) return;
  const done = cloudHomeSaveRequestOutcome(status, seq);
  if (done) {
    if (done.ok === false) return "failed";
    if (done.ok !== true) return "unknown";
    return seq === status.save_done_seq && status.last_save_bytes === 0
      ? "unchanged"
      : "saved";
  }
  return status.saving ? "saving" : "queued";
}

/** The owner's text while saving is held for a repair of the saved copy. */
export function saveHeldText(status: CloudHomeStatus): string | undefined {
  return status.save_held
    ? cloudHomeRepairHoldText(status.save_held, (t) =>
        new Date(t).toLocaleString(),
      )
    : undefined;
}

/** The row's text for a "Save /home now" request. */
export function saveRequestText(
  outcome: SaveRequestOutcome,
  status: CloudHomeStatus,
): string {
  switch (outcome) {
    case "queued":
      return "Save /home now: requested, waiting to start…";
    case "saving":
      return "Save /home now: saving…";
    case "saved":
      return `Save /home now: saved${saveDetails(status)}`;
    case "unchanged":
      return "Save /home now: done, nothing changed since the last save";
    case "unknown":
      return "Save /home now: finished, but its outcome isn't recorded; see the last save";
    case "failed":
      if (status.save_held) {
        return `Save /home now failed. ${saveHeldText(status)}`;
      }
      return status.error
        ? `Save /home now failed: ${status.error}`
        : "Save /home now failed";
  }
}

/** The warning while the hub reports a running VM's saves as overdue. */
export const SAVE_OVERDUE_TEXT = `/home hasn't been saved for over ${Math.round((2 * CLOUD_HOME_SAVE_INTERVAL_MS) / 60_000)} minutes. Work since the last save could be lost if the server fails. Try "Save /home now".`;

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
  requestOutcome?: SaveRequestOutcome,
): string {
  const lastSaveAt = status?.last_save_at
    ? `${new Date(status.last_save_at).valueOf()}`
    : null;
  const error = (!status?.save_held && status?.error) || null;
  const waiting =
    (!status?.save_held && status?.stop_waiting_for_owner) || null;
  // (while saving is held, its alert, role="alert", is what is announced:
  //  not the stored error, a stop waiting for it, or "start it to retry")
  const held = !!status?.save_held;
  const restoreFailed = !!status?.restore_failed && !held;
  const previous = useRef({
    lastSaveAt,
    error,
    waiting,
    restoreFailed,
    requestOutcome,
  });
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const before = previous.current;
    previous.current = {
      lastSaveAt,
      error,
      waiting,
      restoreFailed,
      requestOutcome,
    };
    const requestDone =
      requestOutcome != null &&
      requestOutcome !== before.requestOutcome &&
      (requestOutcome === "saved" ||
        requestOutcome === "unchanged" ||
        requestOutcome === "failed" ||
        requestOutcome === "unknown");
    if (requestDone && status) {
      setAnnouncement(saveRequestText(requestOutcome, status));
    } else if (restoreFailed && !before.restoreFailed) {
      setAnnouncement(restoreFailedText(status?.restore_failures));
    } else if (waiting && waiting !== before.waiting) {
      setAnnouncement(stopWaitingText(waiting) ?? "");
    } else if (error && error !== before.error) {
      setAnnouncement(`/home save failed: ${error}`);
    } else if (lastSaveAt && lastSaveAt !== before.lastSaveAt) {
      setAnnouncement("/home saved to cloud storage");
    }
  }, [lastSaveAt, error, waiting, restoreFailed, requestOutcome]);
  return announcement;
}

export default function CloudHomeSaveStatus({
  vm,
  now = Date.now(),
  onDiscardUnsaved,
  saveRequestSeq,
}: {
  vm: CloudHomeVm;
  now?: number;
  /** the sequence number of this browser's latest "Save /home now"
   * request (saveCloudHome's cloud_home_save_seq): its outcome is shown */
  saveRequestSeq?: number;
  /** "Stop and discard unsaved changes" (the owner's choice while a stop
   * waits for them); not offered without it */
  onDiscardUnsaved?: () => void | Promise<void>;
}) {
  const status = vm.cloud_home_status;
  const requestOutcome = saveRequestOutcome(status, saveRequestSeq);
  const announcement = useSaveAnnouncement(status, requestOutcome);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  if (!status || !vmHasCloudHome(vm)) return null;
  const running = cloudHomeVmRunning(vm);
  const stopping = cloudHomeVmStopping(vm);
  const lastSave = toDate(status.last_save_at);
  const lastRestore = toDate(status.last_restore_at);
  // a running VM has /home as of its restore until its first save
  const savedThrough = lastSave ?? (running ? lastRestore : undefined);
  // the hub's report (running, no successful save for two intervals) or
  // the row's own reading of the times
  // (while saving is held, the hold's alert says what to do: no "try Save
  //  /home now")
  const hubOverdue = running && !!status.save_overdue && !status.save_held;
  const overdue =
    hubOverdue ||
    (running &&
      !status.saving &&
      savedThrough != null &&
      now - savedThrough.valueOf() > CLOUD_HOME_SAVE_OVERDUE_MS);
  const waitingText = stopWaitingText(status.stop_waiting_for_owner);
  const lines: ReactElement[] = [];
  if (hubOverdue) {
    // (antd's Alert is role="alert": announced when it appears)
    lines.push(
      <Alert
        key="overdue"
        type="warning"
        showIcon
        style={{ ...lineStyle, padding: "2px 8px", marginBottom: 2 }}
        message={SAVE_OVERDUE_TEXT}
      />,
    );
  }
  const heldText = saveHeldText(status);
  if (heldText) {
    // (an Alert, role="alert": announced when it appears. The hold's own
    //  text says what to do: the stored error and "start it to retry"
    //  would only contradict it)
    lines.push(
      <Alert
        key="held"
        type="warning"
        showIcon
        style={{ ...lineStyle, padding: "2px 8px", marginBottom: 2 }}
        message={heldText}
      />,
    );
  }
  if (status.restore_failed && status.save_held?.case !== "start") {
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
  if (status.error && !heldText) {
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
  if (requestOutcome && running && !stopping) {
    lines.push(
      <Text
        key="request"
        type={requestOutcome === "failed" ? undefined : "secondary"}
        style={requestOutcome === "failed" ? warningStyle : lineStyle}
      >
        {requestOutcome === "failed" && (status.save_held || status.error)
          ? status.save_held
            ? "Save /home now failed: saving is paused (see above)"
            : "Save /home now failed (the error is above)"
          : saveRequestText(requestOutcome, status)}
      </Text>,
    );
  }
  if (stopping && !waitingText) {
    lines.push(
      <Text key="saving" type="secondary" style={lineStyle}>
        Saving /home before stop…
      </Text>,
    );
  } else if (
    running &&
    status.saving &&
    requestOutcome !== "saving" &&
    requestOutcome !== "queued"
  ) {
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
