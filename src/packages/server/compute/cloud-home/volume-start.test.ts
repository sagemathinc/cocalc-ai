/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { decideCloudVolumeStart, type CloudVolumeRecord } from "./volume-start";

const A = "aa".repeat(32);
const B = "bb".repeat(32);
const created: CloudVolumeRecord = {
  id: "vol-1",
  state: "new",
  head_generation: null,
  head_snapshot: null,
  key_file: null,
  push_started_at: null,
  last_push_at: null,
  emptied_at: null,
};
const initialized: CloudVolumeRecord = { ...created, state: "ready" };
const saved: CloudVolumeRecord = {
  ...initialized,
  head_generation: 4,
  head_snapshot: A,
  key_file: "cc".repeat(32),
  last_push_at: new Date(),
};
const none = { kind: "none" } as const;
const head = (generation: number, snapshot: string) =>
  ({ kind: "head", generation, snapshot }) as const;

/** what a server starts from, or why a person must look */
function decide(...args: Parameters<typeof decideCloudVolumeStart>) {
  const start = decideCloudVolumeStart(...args);
  if (start.kind === "problem") return start.problem;
  return start.kind === "restore" ? start.head : start.kind;
}

test("record says new, no HEAD in R2: create the repository", () => {
  expect(decide(created, none)).toBe("init");
});

test("a field that is missing isn't taken for 'nothing there'", () => {
  for (const volume of [created, initialized, saved]) {
    for (const field of Object.keys(volume)) {
      for (const r2 of [none, head(4, A)]) {
        const { [field]: _, ...rest } = volume as any;
        for (const partial of [rest, { ...rest, [field]: undefined }]) {
          expect(() => decide(partial, r2)).toThrow(
            `its record lacks ${field}`,
          );
        }
      }
    }
  }
});

test("record says saved, no HEAD in R2: never a new repository, never an empty folder", () => {
  expect(decide(saved, none)).toBe("no-head");
  // any single trace of a save is enough, whatever the state says
  const traces: Partial<CloudVolumeRecord>[] = [
    { head_generation: 0 },
    { head_snapshot: A },
    { key_file: "cc".repeat(32) },
    { push_started_at: new Date() },
    { last_push_at: new Date() },
    { emptied_at: new Date() },
  ];
  for (const trace of traces) {
    expect(decide({ ...created, ...trace }, none)).toBe("no-head");
    expect(decide({ ...initialized, ...trace }, none)).toBe("no-head");
  }
});

test("record says new, but R2 has a HEAD: neither created nor restored", () => {
  expect(decide(created, head(1, A))).toBe("unexpected-head");
});

test("a repository without any save starts empty, without creating it again", () => {
  expect(decide(initialized, none)).toBe("empty");
  // pushed, but not confirmed by the hub before the server went
  expect(decide(initialized, head(1, A))).toEqual({
    generation: 1,
    snapshot: A,
  });
});

test("a saved volume restores its last save or a newer one, never less", () => {
  expect(decide(saved, head(4, A))).toEqual({ generation: 4, snapshot: A });
  expect(decide(saved, head(5, B))).toEqual({ generation: 5, snapshot: B });
  expect(decide(saved, head(4, B))).toBe("head-behind");
  expect(decide(saved, head(3, A))).toBe("head-behind");
  // an empty folder was pushed over it: not the newer HEAD
  const emptied = { ...saved, emptied_at: new Date() };
  expect(decide(emptied, head(5, B))).toBe("emptied");
  expect(decide(emptied, head(4, A))).toEqual({ generation: 4, snapshot: A });
});

test("an unread HEAD decides nothing; a volume being deleted isn't used", () => {
  for (const reason of [
    "opening",
    "paused",
    "busy",
    "key-problem",
    "head-problem",
    "no-result",
    "failed",
  ] as const) {
    for (const volume of [created, initialized, saved]) {
      expect(
        decideCloudVolumeStart(volume, { kind: "unknown", reason }),
      ).toEqual({ kind: "unknown", reason });
    }
  }
  for (const state of ["deleting", "error"] as const) {
    for (const r2 of [none, head(4, A)]) {
      expect(decide({ ...created, state }, r2)).toBe("not-usable");
      expect(decide({ ...saved, state }, r2)).toBe("not-usable");
    }
  }
});
