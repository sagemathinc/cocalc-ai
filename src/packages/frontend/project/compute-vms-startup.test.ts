/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { vmStartupExpectation } from "./compute-vms-startup";

const NOW = Date.parse("2026-08-22T01:00:00.000Z");

function vm(overrides: Partial<ComputeVm> = {}) {
  return {
    provider: "nebius",
    state: "starting",
    desired_state: "running",
    ...overrides,
  } as ComputeVm;
}

describe("vmStartupExpectation", () => {
  it("sets expectations before a provider generation is recorded", () => {
    expect(vmStartupExpectation(vm(), NOW)).toEqual({
      text: "Usually SSH-ready in about 5 min",
      takingLongerThanUsual: false,
    });
  });

  it("shows elapsed startup time from the current generation", () => {
    expect(
      vmStartupExpectation(
        vm({
          current_instance_timing: {
            generation: 2,
            created_at: new Date(NOW - 48_000),
          },
        }),
        NOW,
      ),
    ).toEqual({
      text: "Usually SSH-ready in about 5 min · 48s elapsed",
      takingLongerThanUsual: false,
    });
  });

  it("calls out starts that exceed twice the usual duration", () => {
    expect(
      vmStartupExpectation(
        vm({
          current_instance_timing: {
            generation: 3,
            created_at: new Date(NOW - 10 * 60_000 - 12_000),
          },
        }),
        NOW,
      ),
    ).toEqual({
      text: "Taking longer than usual · 10m 12s elapsed",
      takingLongerThanUsual: true,
    });
  });

  it("does not make an estimate for other providers or settled VMs", () => {
    expect(vmStartupExpectation(vm({ provider: "gcp" }), NOW)).toBeUndefined();
    expect(vmStartupExpectation(vm({ state: "ready" }), NOW)).toBeUndefined();
    expect(
      vmStartupExpectation(vm({ desired_state: "stopped" }), NOW),
    ).toBeUndefined();
  });

  // seen on lite2b: a restart showed "Taking longer than usual · 782m" from
  // the previous day's instance until the new one was created
  it("ignores the previous instance's timing while a start creates a new one", () => {
    const previous = {
      generation: 1,
      created_at: new Date(NOW - 13 * 3600_000),
      ready_at: new Date(NOW - 13 * 3600_000 + 120_000),
    };
    expect(
      vmStartupExpectation(vm({ current_instance_timing: previous }), NOW),
    ).toEqual({
      text: "Usually SSH-ready in about 5 min",
      takingLongerThanUsual: false,
    });
    // an instance that never became ready, from before the last stop
    expect(
      vmStartupExpectation(
        vm({
          current_instance_timing: {
            generation: 2,
            created_at: new Date(NOW - 3600_000),
          },
          stopped_at: new Date(NOW - 1800_000),
        }),
        NOW,
      ),
    ).toEqual({
      text: "Usually SSH-ready in about 5 min",
      takingLongerThanUsual: false,
    });
  });

  // seen on a pilot: "Taking longer than usual · 187m" the instant Start
  // was clicked, from an earlier attempt's instance that never became ready
  it("counts a start from this browser's click, not an older attempt", () => {
    const olderAttempt = {
      generation: 4,
      created_at: new Date(NOW - 187 * 60_000),
    };
    expect(
      vmStartupExpectation(
        vm({ current_instance_timing: olderAttempt }),
        NOW,
        NOW - 5_000,
      ),
    ).toEqual({
      text: "Usually SSH-ready in about 5 min · 5s elapsed",
      takingLongerThanUsual: false,
    });
    // once the new instance exists, still from the click
    expect(
      vmStartupExpectation(
        vm({
          current_instance_timing: {
            generation: 5,
            created_at: new Date(NOW - 60_000),
          },
        }),
        NOW,
        NOW - 90_000,
      ),
    ).toEqual({
      text: "Usually SSH-ready in about 5 min · 1m 30s elapsed",
      takingLongerThanUsual: false,
    });
    // a stuck start is still called out
    expect(
      vmStartupExpectation(vm(), NOW, NOW - 11 * 60_000)?.takingLongerThanUsual,
    ).toBe(true);
  });

  it("ignores a click that belongs to an earlier start", () => {
    // stopped since the click: a later start made elsewhere
    expect(
      vmStartupExpectation(
        vm({
          stopped_at: new Date(NOW - 3600_000),
          current_instance_timing: {
            generation: 6,
            created_at: new Date(NOW - 20_000),
          },
        }),
        NOW,
        NOW - 2 * 3600_000,
      ),
    ).toEqual({
      text: "Usually SSH-ready in about 5 min · 20s elapsed",
      takingLongerThanUsual: false,
    });
    // far too old
    expect(vmStartupExpectation(vm(), NOW, NOW - 7 * 3600_000)?.text).toBe(
      "Usually SSH-ready in about 5 min",
    );
  });
});
