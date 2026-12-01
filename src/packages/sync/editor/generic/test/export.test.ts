/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { legacyPatchId } from "patchflow";
import { export_history } from "../export";

describe("export_history", () => {
  it("decodes patch-id timestamps into time_utc", () => {
    const t = Date.UTC(2025, 6, 9, 21, 23, 25);
    const entries = export_history(
      ["__filesystem__", "acct-1"],
      [{ time: legacyPatchId(t), userId: 1, patch: [] }],
      { patch_lengths: true, patches: false },
    );

    expect(entries).toHaveLength(1);
    expect(entries[0].time_utc.getTime()).toBe(t);
    // JSON output should never contain null for time_utc.
    expect(JSON.parse(JSON.stringify(entries))[0].time_utc).not.toBeNull();
  });

  it("prefers wall time when present", () => {
    const patchIdTime = Date.UTC(2025, 0, 1, 0, 0, 0);
    const wallTime = Date.UTC(2026, 0, 1, 0, 0, 0);
    const entries = export_history(
      ["acct-0"],
      [{ time: legacyPatchId(patchIdTime), wall: wallTime, patch: [] }],
      {},
    );
    expect(entries[0].time_utc.getTime()).toBe(wallTime);
  });

  it("falls back to epoch for malformed time values", () => {
    const entries = export_history(
      ["acct-0"],
      [{ time: "not-a-patch-id", patch: [] }],
      {},
    );
    expect(entries[0].time_utc.getTime()).toBe(0);
  });

  it("adds version details and attributes disk loads to the project", () => {
    const t = Date.UTC(2026, 11, 1);
    const id = legacyPatchId(t);
    const entries = export_history(
      ["acct-0", "acct-1"],
      [
        { time: id, userId: 1, version: 3, patch: [] },
        { time: id, userId: 0, file: true, patch: [] },
        { time: id, userId: 1, isSnapshot: true, snapshot: "x" },
      ],
      { details: true, project_id: "proj" },
    );
    expect(entries.map(({ account_id }) => account_id)).toEqual([
      "acct-1",
      "proj",
      "acct-1",
    ]);
    expect(entries[0]).toMatchObject({ id: `${id}`, version: 3 });
    expect(entries[1].from_file).toBe(true);
    expect(entries[2].is_snapshot).toBe(true);
    expect(entries[0].is_snapshot).toBeUndefined();
  });
});
