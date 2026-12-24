/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  cloudHomeSaveHealth,
  lastGoodSaveAt,
  nextSaveAt,
  saveWaitsFor,
  spareBytes,
} from "./policy";
import type { SbCloudOutcome } from "./sb-cloud";
import type { CloudVolume } from "./volumes";

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));

const running = {
  attempts: 0,
  save_failing_since: null,
  save_waits_for: null,
  last_push_at: at(10),
  last_restore_at: at(0),
  push_started_at: at(9),
  last_push_error_at: null,
} as const;

test("a running VM is saved every 15 minutes, counted from its restore at first", () => {
  expect(nextSaveAt(running)).toEqual(at(25));
  expect(
    nextSaveAt({ ...running, last_push_at: null, push_started_at: null }),
  ).toEqual(at(15));
  // a restore on a new server comes after the last save
  expect(nextSaveAt({ ...running, last_restore_at: at(60) })).toEqual(at(75));
});

test("a push whose end isn't known, or that couldn't be confirmed, isn't repeated at once", () => {
  // the hub died meanwhile, or its look at R2 is paused for hours: not counted
  expect(nextSaveAt({ ...running, push_started_at: at(200) })).toEqual(at(215));
  // the hub couldn't look: counted, but no failure
  expect(
    nextSaveAt({ ...running, push_started_at: at(200), attempts: 2 }),
  ).toEqual(at(215));
});

test("a failed save is tried again after 5 minutes, and after 5 of them every hour", () => {
  const failed = {
    ...running,
    save_failing_since: at(20),
    push_started_at: at(20),
  };
  for (const attempts of [1, 4]) {
    expect(nextSaveAt({ ...failed, attempts })).toEqual(at(25));
    // also one that failed before its push started
    expect(
      nextSaveAt({ ...failed, attempts, last_push_error_at: at(22) }),
    ).toEqual(at(27));
  }
  expect(nextSaveAt({ ...failed, attempts: 5 })).toEqual(at(80));
  expect(nextSaveAt({ ...failed, attempts: 50 })).toEqual(at(80));
});

test("nothing is saved by itself while someone has to act", () => {
  for (const save_waits_for of ["owner", "operator"] as const) {
    expect(nextSaveAt({ ...running, attempts: 1, save_waits_for })).toBe(
      undefined,
    );
  }
});

test("who has to act after each kind of failure", () => {
  const cases: [SbCloudOutcome, "owner" | "operator" | null][] = [
    [{ kind: "error", message: "" }, null],
    [{ kind: "credentials-expired" }, null],
    [{ kind: "secrets-not-written", message: "" }, null],
    [{ kind: "key-problem", problem: "not-all-tried" }, null],
    [{ kind: "key-problem", problem: "wrong-password" }, "operator"],
    [{ kind: "key-problem", problem: "none-opens" }, "operator"],
    [{ kind: "files-skipped" }, "owner"],
    [{ kind: "empty-folder" }, "owner"],
    [{ kind: "folder-gone" }, "owner"],
    [{ kind: "folder-refused", reason: "other-folder" }, "owner"],
    [{ kind: "stale" }, "operator"],
    [{ kind: "head-problem" }, "operator"],
    [{ kind: "emptied" }, "operator"],
    [{ kind: "bad-arguments", message: "" }, "operator"],
    [{ kind: "no-result" }, "operator"],
  ];
  for (const [outcome, who] of cases) expect(saveWaitsFor(outcome)).toBe(who);
});

test("room to spare: a tenth, and at least 2 GB", () => {
  expect(spareBytes(0)).toBe(2e9);
  expect(spareBytes(20e9)).toBe(2e9);
  expect(spareBytes(100e9)).toBe(10e9);
});

describe("what the owner is told", () => {
  const volume = (fields: Partial<CloudVolume>) =>
    ({
      attempts: 0,
      save_waits_for: null,
      save_failing_since: null,
      last_push_at: at(10),
      last_restore_at: at(0),
      head_generation: 3,
      error: null,
      ...fields,
    }) as CloudVolume;

  test("the first failed save is told, a lasting one is told as such", () => {
    expect(cloudHomeSaveHealth(volume({}))).toEqual({
      last_good_save_at: at(10),
      failing_since: null,
      why: null,
      lasting: false,
      waits_for: null,
    });
    const failing = { save_failing_since: at(20), error: "no network" };
    expect(cloudHomeSaveHealth(volume({ ...failing, attempts: 1 }))).toEqual({
      last_good_save_at: at(10),
      failing_since: at(20),
      why: "no network",
      lasting: false,
      waits_for: null,
    });
    expect(
      cloudHomeSaveHealth(volume({ ...failing, attempts: 4 })).lasting,
    ).toBe(false);
    expect(
      cloudHomeSaveHealth(volume({ ...failing, attempts: 5 })).lasting,
    ).toBe(true);
    expect(
      cloudHomeSaveHealth(
        volume({ ...failing, attempts: 1, save_waits_for: "owner" }),
      ),
    ).toMatchObject({ lasting: true, waits_for: "owner" });
  });

  test("an error that isn't about a save isn't shown as one", () => {
    expect(cloudHomeSaveHealth(volume({ error: "restore" })).why).toBe(null);
  });

  test("when the last good save was", () => {
    const [last_push_at, last_restore_at] = [null, at(3)];
    expect(
      lastGoodSaveAt({ last_push_at, last_restore_at, head_generation: null }),
    ).toBe(null);
    // the hub never recorded it, but it was restored
    expect(
      lastGoodSaveAt({ last_push_at, last_restore_at, head_generation: 4 }),
    ).toEqual(at(3));
  });
});
