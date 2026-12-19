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

import { spawnSync } from "node:child_process";
import {
  APPLY_UNAVAILABLE,
  classifyRepairHeadPlan,
  refuseCloudVolumeRepairApply,
  sbCloudRepairHeadPlanArgs,
} from "./repair-plan";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const T = 1766000000; // 2025-12-17T19:33:20Z
const run = (exit_code: number, summary: unknown) => ({
  exit_code,
  stdout: `${JSON.stringify(summary)}\n`,
});
/** a candidate as the pinned repair-head prints it */
const cand = (snapshot: string, time = T) => ({
  snapshot,
  parent: null,
  depth: 3,
  time,
  host: "h",
  has_children: false,
  registered: false,
  verified: true,
  trees: 1,
  packs: 1,
  pack_bytes: 10,
});
const planOut = (extra: any = {}) => ({
  verify: "full",
  index_source: "list",
  unreadable_snapshots: [],
  skipped_no_volume: [],
  unconfirmed_volume: [],
  head_found: { state: "absent-snapshot", snapshot: B, generation: 7 },
  rejected: [],
  chosen: cand(A),
  would_set: {
    snapshot: A,
    generation: 8,
    host: "cocalc-hub",
    time: "t",
    index: ["x"],
  },
  applied: false,
  ...extra,
});
const VOLUME = "11111111-1111-4111-8111-111111111111";

describe("the dry run of a HEAD repair", () => {
  it("argv: repair-head with no volume argument (the volume is SBCLOUD_NAME), full verification, --json; never --apply or --snapshot", () => {
    expect(sbCloudRepairHeadPlanArgs(VOLUME)).toEqual([
      "repair-head",
      "--verify",
      "full",
      "--json",
    ]);
    expect(() => sbCloudRepairHeadPlanArgs("../x")).toThrow();
  });

  // Run against the pinned sb-cloud when SBCLOUD_TEST_BINARY names it: its
  // own parser accepts the argv (no usage error, exit 2), and rejects the
  // form with a volume argument. No repository is needed: it fails later,
  // on the missing credentials, never on the arguments.
  const binary = process.env.SBCLOUD_TEST_BINARY;
  (binary ? it : it.skip)(
    "the pinned sb-cloud's parser accepts the argv",
    () => {
      const env = {
        PATH: "/usr/bin:/bin",
        HOME: "/nonexistent",
        SBCLOUD_NAME: VOLUME,
      };
      const ours = spawnSync(binary!, sbCloudRepairHeadPlanArgs(VOLUME), {
        env,
        encoding: "utf8",
        timeout: 20_000,
      });
      // (parsed, then refused for the missing credentials: exit 1, its own
      //  error, no signal)
      expect(ours.error).toBeUndefined();
      expect(ours.signal).toBeNull();
      expect(ours.status).toBe(1);
      expect(ours.stderr).toMatch(/set SBCLOUD_CREDS/);
      expect(ours.stderr).not.toMatch(/unexpected argument|Usage:/);
      const positional = spawnSync(binary!, ["repair-head", VOLUME, "--json"], {
        env,
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(positional.error).toBeUndefined();
      expect(positional.signal).toBeNull();
      expect(positional.status).toBe(2);
    },
  );

  it("a plan: a dry run, fully verified, from a recognised HEAD", () => {
    expect(
      classifyRepairHeadPlan(run(0, planOut({ head_validator: '"0x8DCE1"' }))),
    ).toEqual({
      outcome: "ok",
      head_found: { state: "absent-snapshot", snapshot_id: B, generation: 7 },
      head_validator: '"0x8DCE1"',
      verify: "full",
      chosen: { snapshot_id: A, time: "2025-12-17T19:33:20.000Z" },
      would_set: { snapshot_id: A, generation: 8 },
    });
  });

  it("a HEAD that verifies: nothing to repair", () => {
    expect(
      classifyRepairHeadPlan(
        run(0, {
          verify: "full",
          index_source: "list",
          head_found: { state: "ok", snapshot: A, generation: 4 },
          applied: false,
        }),
      ),
    ).toEqual({
      outcome: "nothing-to-repair",
      verify: "full",
      head_found: { state: "ok", snapshot_id: A, generation: 4 },
    });
  });

  // (a verifier that reads every index file in the store, not only the ones
  //  the saved copy lists, can pass a HEAD a cold pull can't restore: only
  //  index_source "list" proves anything)
  it.each([
    ["no index_source (a build without filtered verification)", {}],
    ["index_source null", { index_source: null }],
    ["index_source listing (a legacy HEAD)", { index_source: "listing" }],
    ["an unknown index_source", { index_source: "everything" }],
    ["a non-string index_source", { index_source: ["list"] }],
  ])(
    "a HEAD that verifies, %s: unverified, never nothing to repair",
    (_name, extra) => {
      expect(
        classifyRepairHeadPlan(
          run(0, {
            verify: "full",
            head_found: { state: "ok", snapshot: A, generation: 4 },
            applied: false,
            ...extra,
          }),
        ),
      ).toEqual({
        outcome: "unverified",
        verify: "full",
        head_found: { state: "ok", snapshot_id: A, generation: 4 },
      });
    },
  );

  it.each([
    ["no index_source", { index_source: undefined }],
    ["index_source listing", { index_source: "listing" }],
  ])(
    "a chosen snapshot, %s: unverified, never a usable choice",
    (_name, extra) => {
      const plan = classifyRepairHeadPlan(
        run(0, planOut({ head_validator: '"0x8DCE1"', ...extra })),
      );
      expect(plan.outcome).toBe("unverified");
      // (what it found is still shown, but no HEAD to write)
      expect(plan.chosen).toEqual({
        snapshot_id: A,
        time: "2025-12-17T19:33:20.000Z",
      });
      expect(plan).not.toHaveProperty("would_set");
      // (nor the HEAD validator an apply would bind to)
      expect(plan).not.toHaveProperty("head_validator");
    },
  );

  it("ambiguous: every candidate, the chosen one first, never a choice", () => {
    expect(
      classifyRepairHeadPlan(
        run(1, {
          verify: "full",
          head_found: { state: "missing" },
          rejected: [],
          chosen: cand(A, T),
          ambiguous: [cand(C, T + 10)],
          applied: false,
          error: "the newest snapshot is ambiguous",
          index_source: "list",
        }),
      ),
    ).toMatchObject({
      outcome: "ambiguous",
      candidates: [
        { snapshot_id: A, time: "2025-12-17T19:33:20.000Z" },
        { snapshot_id: C, time: "2025-12-17T19:33:30.000Z" },
      ],
    });
  });

  it.each([
    ["no index_source", {}],
    ["index_source listing", { index_source: "listing" }],
  ])("ambiguous, %s: unverified, the candidates shown", (_name, extra) => {
    expect(
      classifyRepairHeadPlan(
        run(1, {
          verify: "full",
          head_found: { state: "missing" },
          rejected: [],
          chosen: cand(A, T),
          ambiguous: [cand(C, T + 10)],
          applied: false,
          error: "the newest snapshot is ambiguous",
          head_validator: "absent",
          ...extra,
        }),
      ),
    ).toEqual({
      outcome: "unverified",
      verify: "full",
      head_found: { state: "missing" },
      candidates: [
        { snapshot_id: A, time: "2025-12-17T19:33:20.000Z" },
        { snapshot_id: C, time: "2025-12-17T19:33:30.000Z" },
      ],
    });
  });

  it("no snapshot verifies", () => {
    expect(
      classifyRepairHeadPlan(
        run(1, {
          verify: "full",
          head_found: { state: "unreadable", reason: "x", generation: 2 },
          rejected: [cand(A)],
          applied: false,
          error: "no snapshot verifies",
        }),
      ),
    ).toMatchObject({
      outcome: "verify-failed",
      head_found: { state: "unreadable", generation: 2 },
    });
  });

  it("anything not a valid, fully verified dry run is an error, never a plan", () => {
    const cases = [
      // index verification only
      run(0, planOut({ verify: "index" })),
      // a candidate not verified
      run(0, planOut({ chosen: { ...cand(A), verified: false } })),
      // no "applied", or applied
      run(0, planOut({ applied: undefined })),
      run(0, planOut({ applied: true })),
      // an unknown HEAD state, or none
      run(0, planOut({ head_found: { state: "weird" } })),
      run(0, planOut({ head_found: undefined })),
      // a short id
      run(
        0,
        planOut({
          chosen: cand("abcd"),
          would_set: { snapshot: "abcd", generation: 8 },
        }),
      ),
      // the chosen snapshot and the HEAD to write disagree
      run(0, planOut({ would_set: { snapshot: B, generation: 8 } })),
      // a generation that doesn't go forward
      run(0, planOut({ would_set: { snapshot: A, generation: 7 } })),
      // times out of range (3000-01-01 itself is out)
      run(0, planOut({ chosen: cand(A, 5) })),
      run(0, planOut({ chosen: cand(A, 99_999_999_999) })),
      run(0, planOut({ chosen: cand(A, 32_503_680_000) })),
      // a named HEAD with an invalid or missing generation (then no
      // forward check could be made)
      run(
        0,
        planOut({
          head_found: { state: "absent-snapshot", snapshot: B, generation: -1 },
        }),
      ),
      run(
        0,
        planOut({
          head_found: {
            state: "absent-snapshot",
            snapshot: B,
            generation: 1e19,
          },
        }),
      ),
      run(
        0,
        planOut({ head_found: { state: "fails-verification", snapshot: B } }),
      ),
      run(
        0,
        planOut({
          head_found: { state: "unreadable", reason: "x", generation: -3 },
        }),
      ),
      // exit 0 with an ambiguous choice
      run(0, planOut({ ambiguous: [cand(C)] })),
      // a HEAD that verifies, with a replacement (needs --snapshot)
      run(
        0,
        planOut({ head_found: { state: "ok", snapshot: B, generation: 7 } }),
      ),
      // an ambiguous answer with a bad candidate
      run(
        1,
        planOut({
          would_set: undefined,
          ambiguous: [{ ...cand(C), verified: false }],
        }),
      ),
      // no summary; killed; an unknown failure with caller text
      { exit_code: 0, stdout: "HEAD set\n" },
      { exit_code: -1, stdout: "" },
      run(2, {
        verify: "full",
        head_found: { state: "missing" },
        applied: false,
        error: "boom /home/secret/path",
      }),
    ];
    for (const result of cases) {
      const plan = classifyRepairHeadPlan(result);
      expect(plan.outcome).toBe("error");
      expect(plan).not.toHaveProperty("would_set");
      expect(plan).not.toHaveProperty("chosen");
      expect(JSON.stringify(plan)).not.toContain("/home/secret");
    }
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
