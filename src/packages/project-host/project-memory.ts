/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// How much memory stopping each project would give back, and whether the host
// is stalling on memory (PSI). Both are read from the kernel at decision time.

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const PROJECT_POOL = "/sys/fs/cgroup/cocalc-project-pool";
const HOST_MEMORY_PRESSURE = "/proc/pressure/memory";

/**
 * The memory a stop returns: anonymous memory, shared memory (tmpfs and
 * /dev/shm count here) and zswap's compressed pool. Page cache is left out:
 * the kernel reclaims it anyway, and MemAvailable already counts it.
 */
export function parseReclaimableBytes(memoryStat: string): number | undefined {
  const values = new Map<string, number>();
  for (const line of memoryStat.split(/\r?\n/u)) {
    const [key, text] = line.trim().split(/\s+/u, 2);
    const value = Number(text);
    if (key && Number.isFinite(value) && value >= 0) values.set(key, value);
  }
  const anon = values.get("anon");
  if (anon == null) return undefined;
  return anon + (values.get("shmem") ?? 0) + (values.get("zswap") ?? 0);
}

/**
 * Reclaimable bytes of every project cgroup that could be read. A project
 * missing from the map was not measured; `ok` is false when the pool itself
 * could not be listed.
 */
export async function sampleProjectMemory({
  projectPool = PROJECT_POOL,
}: { projectPool?: string } = {}): Promise<{
  ok: boolean;
  bytes: Map<string, number>;
}> {
  const bytes = new Map<string, number>();
  let entries;
  try {
    entries = (await readdir(projectPool, { withFileTypes: true })).filter(
      (entry) =>
        entry.isDirectory() && /^project-[0-9a-f-]{36}$/u.test(entry.name),
    );
  } catch {
    return { ok: false, bytes };
  }
  await Promise.all(
    entries.map(async (entry) => {
      try {
        const value = parseReclaimableBytes(
          await readFile(join(projectPool, entry.name, "memory.stat"), "utf8"),
        );
        if (value != null) {
          bytes.set(entry.name.slice("project-".length), value);
        }
      } catch {
        // not measured
      }
    }),
  );
  return { ok: true, bytes };
}

export type MemoryPressureStall = {
  some_avg10: number;
  some_avg60: number;
  full_avg10: number;
  full_avg60: number;
};

export function parseMemoryPressure(
  raw: string,
): MemoryPressureStall | undefined {
  const read = (kind: "some" | "full", key: "avg10" | "avg60") => {
    const line = raw.split(/\r?\n/u).find((l) => l.startsWith(`${kind} `));
    const value = Number(line?.match(new RegExp(`\\b${key}=([0-9.]+)`))?.[1]);
    return Number.isFinite(value) ? value : undefined;
  };
  const some_avg10 = read("some", "avg10");
  const some_avg60 = read("some", "avg60");
  const full_avg10 = read("full", "avg10");
  const full_avg60 = read("full", "avg60");
  if (
    some_avg10 == null ||
    some_avg60 == null ||
    full_avg10 == null ||
    full_avg60 == null
  ) {
    return undefined;
  }
  return { some_avg10, some_avg60, full_avg10, full_avg60 };
}

export async function readHostMemoryPressure(
  path = HOST_MEMORY_PRESSURE,
): Promise<MemoryPressureStall | undefined> {
  try {
    return parseMemoryPressure(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}
