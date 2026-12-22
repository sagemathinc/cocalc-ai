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
  const createdAtMs =
    timing?.created_at == null ? NaN : new Date(timing.created_at).valueOf();
  const stoppedAtMs =
    vm.stopped_at == null ? NaN : new Date(vm.stopped_at).valueOf();
  // Until the start creates its instance, the timing is the previous
  // instance's (a ready one, or one older than the last stop): not this start.
  const previousInstance =
    timing?.ready_at != null ||
    (Number.isFinite(stoppedAtMs) && createdAtMs < stoppedAtMs);
  if (!Number.isFinite(createdAtMs) || previousInstance) {
    return {
      text: expected,
      takingLongerThanUsual: false,
    };
  }
  const elapsedMs = Math.max(0, now - createdAtMs);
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
