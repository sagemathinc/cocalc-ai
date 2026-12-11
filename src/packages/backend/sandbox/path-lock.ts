/*
Process-local async locks keyed by absolute host path.

Every mutation of a path's content or name through the sandbox's single-path
API holds the lock for each path it touches, so a compare-and-swap write's
check-then-write can't be interleaved with another write to the same file and
lose it.  Locked:
writeFile (plain and patch), appendFile, truncate, copyFile (its destination),
rename and move (both paths), unlink, rm and rmdir (the paths given), link and
symlink.  The map is module level, not per SandboxedFilesystem, because several
sandbox instances can serve the same project in one process.

Not locked, since they change no file's content: mkdir, chmod and utimes.

Not covered (they still write outside these locks):
- processes inside a running project (a terminal, a kernel);
- streamed writes (createWriteStream) and tree operations: cp of a directory,
  archive extraction, the files under a directory that rm/rmdir/move act on.

A waiter gives up after PATH_LOCK_WAIT_MS with EBUSY rather than waiting
forever behind a stuck write (each waiter also holds a per-project fs
admission slot).
*/

export const PATH_LOCK_WAIT_MS = Math.max(
  1,
  Number(process.env.COCALC_FS_PATH_LOCK_WAIT_MS) || 30_000,
);

const tails = new Map<string, Promise<void>>();

export function pathLockCount(): number {
  return tails.size;
}

// Queues behind the current holder.  release() may be called before the lock
// was granted (a waiter that gave up): successors then wait only for the
// holder ahead of it.
function enqueue(key: string): { granted: Promise<void>; release: () => void } {
  const previous = tails.get(key) ?? Promise.resolve();
  let resolve!: () => void;
  const current = new Promise<void>((r) => {
    resolve = r;
  });
  const tail = previous.then(() => current);
  tails.set(key, tail);
  return {
    granted: previous,
    release: () => {
      resolve();
      // Forget the key only once every holder ahead has released too: a
      // waiter that gave up must not let the next one past a live holder.
      void tail.then(() => {
        if (tails.get(key) === tail) {
          tails.delete(key);
        }
      });
    },
  };
}

export class PathLockTimeoutError extends Error {
  code = "EBUSY";
  constructor(wait_ms: number) {
    super(
      `another write to this file is still in progress (waited ${wait_ms} ms); try again`,
    );
  }
}

// Runs fn while holding the locks for all keys. Keys are deduplicated and taken
// in sorted order, so two renames over the same pair can't deadlock.
export async function withPathLocks<T>(
  keys: string[],
  fn: () => Promise<T>,
  { wait_ms = PATH_LOCK_WAIT_MS }: { wait_ms?: number } = {},
): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  const releases: (() => void)[] = [];
  const deadline = Date.now() + wait_ms;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (const key of sorted) {
      const { granted, release } = enqueue(key);
      releases.push(release);
      await Promise.race([
        granted,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new PathLockTimeoutError(wait_ms)),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
      clearTimeout(timer);
      timer = undefined;
    }
    return await fn();
  } finally {
    if (timer != null) clearTimeout(timer);
    for (const release of releases.reverse()) {
      release();
    }
  }
}
