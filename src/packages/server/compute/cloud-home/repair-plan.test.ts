/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  });
  return { __esModule: true, default: logger, getLogger: logger };
});

import {
  APPLY_UNAVAILABLE,
  classifyRepairHeadPlan,
  refuseCloudVolumeRepairApply,
  sbCloudRepairHeadPlanArgs,
} from "./repair-plan";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const run = (exit_code: number, summary: unknown) => ({
  exit_code,
  stdout: `${JSON.stringify(summary)}\n`,
});

describe("the dry run of a HEAD repair", () => {
  it("never applies: no --apply, no --snapshot, no secret on the argv", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(sbCloudRepairHeadPlanArgs(id)).toEqual([
      "repair-head",
      id,
      "--json",
    ]);
    expect(() => sbCloudRepairHeadPlanArgs("../x")).toThrow();
  });

  it("a plan: the chosen snapshot in full, its time, and the HEAD an apply would write", () => {
    expect(
      classifyRepairHeadPlan(
        run(0, {
          head_found: { state: "absent-snapshot", snapshot: B, generation: 7 },
          head_validator: '"0x8DCE1"',
          chosen: { snapshot: A, time: 1766000000, host: "h", depth: 3 },
          would_set: {
            snapshot: A,
            generation: 8,
            host: "cocalc-hub",
            index: ["x"],
          },
          applied: false,
          rejected: [],
        }),
      ),
    ).toEqual({
      outcome: "ok",
      head_found: { state: "absent-snapshot", snapshot_id: B, generation: 7 },
      head_validator: '"0x8DCE1"',
      chosen: { snapshot_id: A, time: "2025-12-17T19:33:20.000Z" },
      would_set: { snapshot_id: A, generation: 8 },
    });
  });

  it("a HEAD that verifies: nothing to repair", () => {
    expect(
      classifyRepairHeadPlan(
        run(0, {
          head_found: { state: "ok", snapshot: A, generation: 4 },
          applied: false,
        }),
      ),
    ).toEqual({
      outcome: "nothing-to-repair",
      head_found: { state: "ok", snapshot_id: A, generation: 4 },
    });
  });

  it("ambiguous: every candidate, the chosen one first, never a choice", () => {
    expect(
      classifyRepairHeadPlan(
        run(1, {
          head_found: { state: "missing" },
          chosen: { snapshot: A, time: 10 },
          ambiguous: [{ snapshot: C, time: 20 }],
          applied: false,
        }),
      ),
    ).toMatchObject({
      outcome: "ambiguous",
      candidates: [
        { snapshot_id: A, time: "1970-01-01T00:00:10.000Z" },
        { snapshot_id: C, time: "1970-01-01T00:00:20.000Z" },
      ],
    });
  });

  it("no snapshot verifies", () => {
    expect(
      classifyRepairHeadPlan(
        run(1, {
          head_found: { state: "unreadable", reason: "x", generation: 2 },
          rejected: [{ snapshot: A }],
          applied: false,
        }),
      ),
    ).toMatchObject({
      outcome: "verify-failed",
      head_found: { state: "unreadable", generation: 2 },
    });
  });

  it("anything unexpected is an error, never a plan", () => {
    const cases = [
      // a short id
      run(0, {
        chosen: { snapshot: "abcd", time: 1 },
        would_set: { snapshot: "abcd", generation: 1 },
      }),
      // the chosen snapshot and the HEAD to write disagree
      run(0, {
        chosen: { snapshot: A, time: 1 },
        would_set: { snapshot: B, generation: 1 },
      }),
      // a dry run that says it applied
      run(0, {
        chosen: { snapshot: A, time: 1 },
        would_set: { snapshot: A, generation: 1 },
        applied: true,
      }),
      // no summary
      { exit_code: 0, stdout: "HEAD set\n" },
      // killed
      { exit_code: -1, stdout: "" },
      // an unknown failure
      run(2, { error: "boom /home/secret/path" }),
    ];
    for (const result of cases) {
      const plan = classifyRepairHeadPlan(result);
      expect(plan.outcome).toBe("error");
      expect(plan).not.toHaveProperty("would_set");
      expect(JSON.stringify(plan)).not.toContain("/home/secret");
    }
  });

  it("keeps only validated fields: an unknown HEAD state, a validator with spaces or a negative generation are dropped", () => {
    const plan = classifyRepairHeadPlan(
      run(0, {
        head_found: { state: "weird", snapshot: A },
        head_validator: "has spaces",
        chosen: { snapshot: A, time: 1, problems: ["/path"] },
        would_set: { snapshot: A, generation: -1 },
      }),
    );
    expect(plan.outcome).toBe("error");
    expect(plan.head_found).toBeUndefined();
    expect(plan.head_validator).toBeUndefined();
    expect(JSON.stringify(plan)).not.toContain("/path");
  });
});

describe("applying a repair plan", () => {
  it("is refused: apply-unavailable", () => {
    let error: any;
    try {
      refuseCloudVolumeRepairApply();
    } catch (err) {
      error = err;
    }
    expect(error?.code).toBe("apply-unavailable");
    expect(error?.message).toBe(APPLY_UNAVAILABLE);
  });
});
