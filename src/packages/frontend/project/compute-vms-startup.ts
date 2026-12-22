/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { findComputeVmProviderUi } from "./compute-vm-providers";

const STARTING_STATES = new Set(["requested", "provisioning", "starting"]);

function elapsedLabel(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return remainingSeconds ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
}

// When this browser last asked each VM to start (client clock): a start's
// elapsed time counts from the click, never from an older attempt's
// instance (seen on a pilot: "Taking longer than usual · 187m" the instant
// Start was clicked, from an earlier attempt that never became ready).
const startRequestedAt = new Map<string, number>();

/** Record that this browser just asked the VM to start. */
export function noteVmStartRequested(vmId: string, at = Date.now()): void {
  startRequestedAt.set(vmId, at);
}

/** When this browser last asked the VM to start, if it did. */
export function vmStartRequestedAt(vmId: string): number | undefined {
  return startRequestedAt.get(vmId);
}

/** A click older than this is not this start's (e.g. a start made later
 * from elsewhere). */
const START_REQUEST_MAX_AGE_MS = 6 * 3600_000;
/** Server and browser clocks may differ by this much. */
const CLOCK_SKEW_MS = 60_000;

function toMs(value: string | Date | null | undefined): number {
  return value == null ? NaN : new Date(value).valueOf();
}

export interface VmStartupExpectation {
  text: string;
  takingLongerThanUsual: boolean;
}

export function vmStartupExpectation(
  vm: Pick<
    ComputeVm,
    | "provider"
    | "state"
    | "desired_state"
    | "current_instance_timing"
    | "stopped_at"
  >,
  now = Date.now(),
  /** when this browser asked for this start (vmStartRequestedAt) */
  requestedAtMs?: number,
): VmStartupExpectation | undefined {
  const expectedStartMs = findComputeVmProviderUi(vm.provider)?.expectedStartMs;
  if (
    expectedStartMs == null ||
    vm.desired_state !== "running" ||
    !STARTING_STATES.has(vm.state)
  ) {
    return;
  }
  const expected = `Usually SSH-ready in about ${Math.round(expectedStartMs / 60_000)} min`;
  const timing = vm.current_instance_timing;
  const createdAtMs = toMs(timing?.created_at);
  const stoppedAtMs = toMs(vm.stopped_at);
  // this browser's click, unless a later stop, a later ready instance or
  // its age shows it belongs to an earlier start
  const clickMs =
    requestedAtMs != null &&
    Number.isFinite(requestedAtMs) &&
    now - requestedAtMs >= 0 &&
    now - requestedAtMs < START_REQUEST_MAX_AGE_MS &&
    !(Number.isFinite(stoppedAtMs) && stoppedAtMs > requestedAtMs) &&
    !(toMs(timing?.ready_at) > requestedAtMs)
      ? requestedAtMs
      : undefined;
  // Until the start creates its instance, the timing is the previous
  // instance's (a ready one, one older than the last stop, or one created
  // before this browser's click): not this start.
  const previousInstance =
    timing?.ready_at != null ||
    (Number.isFinite(stoppedAtMs) && createdAtMs < stoppedAtMs) ||
    (clickMs != null && createdAtMs < clickMs - CLOCK_SKEW_MS);
  // this start began at the click, or (reloaded page, a start made
  // elsewhere) when its instance was created
  const startedAtMs = clickMs ?? (previousInstance ? NaN : createdAtMs);
  if (!Number.isFinite(startedAtMs)) {
    return {
      text: expected,
      takingLongerThanUsual: false,
    };
  }
  const elapsedMs = Math.max(0, now - startedAtMs);
  const elapsed = `${elapsedLabel(elapsedMs)} elapsed`;
  if (elapsedMs >= 2 * expectedStartMs) {
    return {
      text: `Taking longer than usual · ${elapsed}`,
      takingLongerThanUsual: true,
    };
  }
  return {
    text: `${expected} · ${elapsed}`,
    takingLongerThanUsual: false,
  };
}
