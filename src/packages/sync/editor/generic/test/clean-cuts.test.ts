/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { legacyPatchId, PatchGraph, StringCodec } from "patchflow";
import { cleanCuts } from "../sync-doc";

const t = (i: number) => legacyPatchId(1000 + i);
type Entry = { time: string; parents: string[] };

function viaPatchflow(history: Entry[]): string[] {
  const graph = new PatchGraph({ codec: StringCodec as any });
  graph.add(history.map((x) => ({ ...x, patch: [] })) as any);
  return history.map(({ time }) => time).filter((x) => graph.isCut(x));
}

// Always the same numbers.
function randomNumbers(seed: number): (n: number) => number {
  return (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * n);
  };
}

describe("cleanCuts", () => {
  it("is every patch of a history with one writer", () => {
    const history = [0, 1, 2, 3].map((i) => ({
      time: t(i),
      parents: i ? [t(i - 1)] : [],
    }));
    expect([...(cleanCuts(history) ?? [])].sort()).toEqual([0, 1, 2, 3].map(t));
  });

  it("leaves out patches made at the same time, but not their merge", () => {
    const history = [
      { time: t(0), parents: [] },
      { time: t(1), parents: [t(0)] },
      { time: t(2), parents: [t(0)] },
      { time: t(3), parents: [t(1), t(2)] },
    ];
    expect([...(cleanCuts(history) ?? [])].sort()).toEqual([t(0), t(3)]);
  });

  it("says what patchflow's isCut says, for random histories", () => {
    const random = randomNumbers(7);
    let cuts = 0;
    for (let run = 0; run < 400; run++) {
      const n = 1 + random(25);
      const concurrency = 1 + random(4);
      const history: Entry[] = [];
      for (let i = 0; i < n; i++) {
        const parents = new Set<string>();
        for (let k = 0; i > 0 && k < 1 + random(3); k++) {
          parents.add(t(Math.max(0, i - 1 - random(concurrency))));
        }
        // a parent that isn't loaded
        if (random(12) === 0) parents.add(legacyPatchId(1));
        // a patch without any, e.g. a snapshot's record
        history.push({
          time: t(i),
          parents: random(15) === 0 ? [] : [...parents],
        });
      }
      const expected = viaPatchflow(history);
      cuts += expected.length;
      expect([...cleanCuts(history)!].sort()).toEqual(expected.sort());
    }
    expect(cuts).toBeGreaterThan(400);
  });

  it("doesn't answer if a patch is before its parent", () => {
    expect(
      cleanCuts([
        { time: t(0), parents: [t(1)] },
        { time: t(1), parents: [] },
      ]),
    ).toBeUndefined();
  });

  it("needs one pass for a long history without a cut", () => {
    const n = 50_000;
    const history = Array.from({ length: n }, (_, i) => ({
      time: t(i),
      parents: i < 2 ? [] : [t(i - 2)],
    }));
    const start = performance.now();
    expect(cleanCuts(history)?.size).toBe(0);
    // Well above what a pass takes; a walk for each patch takes minutes.
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
