/*
Process-local async locks keyed by absolute host path.

Every controlled mutation of a path (the patch write's check, then write; plain
writeFile; rename; unlink; link) holds the lock for each path it touches, so two
compare-and-swap writes on the same base can't both pass. The map is module
level, not per SandboxedFilesystem, because several sandbox instances can serve
the same project in one process.

Limitation: processes inside a running project (a terminal, a kernel) write
outside these locks.
*/

const tails = new Map<string, Promise<void>>();

export function pathLockCount(): number {
  return tails.size;
}

async function acquire(key: string): Promise<() => void> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  tails.set(key, tail);
  await previous;
  return () => {
    release();
    if (tails.get(key) === tail) {
      tails.delete(key);
    }
  };
}

// Runs fn while holding the locks for all keys. Keys are deduplicated and taken
// in sorted order, so two renames over the same pair can't deadlock.
export async function withPathLocks<T>(
  keys: string[],
  fn: () => Promise<T>,
): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  const releases: (() => void)[] = [];
  try {
    for (const key of sorted) {
      releases.push(await acquire(key));
    }
    return await fn();
  } finally {
    for (const release of releases.reverse()) {
      release();
    }
  }
}
