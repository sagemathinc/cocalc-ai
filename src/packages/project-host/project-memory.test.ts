/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseMemoryPressure,
  parseReclaimableBytes,
  sampleProjectMemory,
} from "./project-memory";

const ID = "6adb0c79-a1d8-4ba3-b5cd-f0320bfedda8";

describe("project memory readings", () => {
  it("counts anon, shmem and zswap, never page cache", () => {
    expect(
      parseReclaimableBytes(
        "anon 1000\nfile 99999\nshmem 20\nzswap 3\nfile_mapped 5\n",
      ),
    ).toBe(1023);
    expect(parseReclaimableBytes("anon 7\n")).toBe(7);
    expect(parseReclaimableBytes("file 5\n")).toBeUndefined();
  });

  it("reads host memory PSI", () => {
    expect(
      parseMemoryPressure(
        "some avg10=1.50 avg60=0.75 avg300=0.10 total=123\nfull avg10=0.20 avg60=0.05 avg300=0.00 total=45\n",
      ),
    ).toEqual({
      some_avg10: 1.5,
      some_avg60: 0.75,
      full_avg10: 0.2,
      full_avg60: 0.05,
    });
    expect(parseMemoryPressure("some avg10=1.5\n")).toBeUndefined();
  });

  it("samples each project cgroup, and says when the pool can't be read", async () => {
    const pool = await mkdtemp(join(tmpdir(), "pool-"));
    try {
      await mkdir(join(pool, `project-${ID}`));
      await writeFile(
        join(pool, `project-${ID}`, "memory.stat"),
        "anon 4096\nshmem 1024\n",
      );
      await mkdir(join(pool, "not-a-project"));
      const sample = await sampleProjectMemory({ projectPool: pool });
      expect(sample.ok).toBe(true);
      expect([...sample.bytes]).toEqual([[ID, 5120]]);
      expect(
        (await sampleProjectMemory({ projectPool: join(pool, "missing") })).ok,
      ).toBe(false);
    } finally {
      await rm(pool, { recursive: true, force: true });
    }
  });
});
