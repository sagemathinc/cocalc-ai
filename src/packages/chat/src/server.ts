/**
 * Lightweight manager for chat SyncDB instances.
 *
 * - Provides createChatSyncDB with sane defaults for chats.
 * - Maintains a ref-counted pool so a given project/path SyncDB is opened only once
 *   in this process, and reused across turns.
 * - Delays closing for a short interval to keep the connection warm, but cancels
 *   a pending close immediately if a new acquire arrives (avoids long stalls).
 */
import type { Client as ConatClient } from "@cocalc/conat/core/client";
import {
  immerdb,
  type ImmerDBOptions,
  type ImmerDB,
} from "@cocalc/conat/sync-doc/immer-db";
import { RefcountLeaseManager } from "@cocalc/util/refcount/lease";
import { getLogger } from "@cocalc/conat/logger";
import { posix as path } from "node:path";
import {
  CHAT_PRIMARY_KEYS as SHARED_CHAT_PRIMARY_KEYS,
  CHAT_STRING_COLS as SHARED_CHAT_STRING_COLS,
} from "./index";

const logger = getLogger("chat:server");
const PROJECT_HOME = "/home/user";

export type { ImmerDB };

export function canonicalChatPath(chatPath: string): string {
  const value = `${chatPath ?? ""}`.trim();
  if (!value) {
    throw new Error("chat path must be nonempty");
  }
  return path.isAbsolute(value)
    ? path.normalize(value)
    : path.resolve(PROJECT_HOME, value);
}

// Keep legacy keys first, but include v2 identity keys so we can do indexed
// lookups by message_id/thread_id without O(n) scans.
export const CHAT_PRIMARY_KEYS = [...SHARED_CHAT_PRIMARY_KEYS];
export const CHAT_STRING_COLS = [...SHARED_CHAT_STRING_COLS];

export interface CreateChatSyncDBOptions extends Omit<
  ImmerDBOptions,
  "primary_keys" | "path" | "project_id" | "client"
> {
  client: ConatClient;
  project_id: string;
  path: string;
  readyTimeoutMs?: number;
}

export function createChatSyncDB(opts: CreateChatSyncDBOptions): ImmerDB {
  const {
    client,
    project_id,
    path,
    change_throttle,
    patch_interval,
    string_cols,
    cursors,
    persistent,
    readyTimeoutMs: _readyTimeoutMs,
    ...rest
  } = opts;

  const options: ImmerDBOptions = {
    ...rest,
    client,
    project_id,
    path: canonicalChatPath(path),
    primary_keys: CHAT_PRIMARY_KEYS,
    string_cols: string_cols ?? CHAT_STRING_COLS,
    change_throttle: change_throttle ?? 50,
    patch_interval: patch_interval ?? 50,
    cursors: cursors ?? true,
    persistent: persistent ?? true,
  };

  return immerdb(options);
}

// Ref-counted pool using RefcountLeaseManager so a given project/path syncdb is opened once.
// An idle syncdb stays open a while: chats such as agent threads are touched
// every few minutes, and each reopen loads the history since the last
// snapshot again. At most MAX_IDLE_SYNCDBS wait to close; beyond that the
// longest idle one closes right away.
const CLOSE_DELAY_MS = 10 * 60_000;
const MAX_IDLE_SYNCDBS = 64;
const openSyncdbs = new Map<string, ImmerDB>();
const leases = new RefcountLeaseManager<string>({
  delayMs: CLOSE_DELAY_MS,
  maxIdle: MAX_IDLE_SYNCDBS,
  disposer: async (key: string) => {
    const db = openSyncdbs.get(key);
    if (!db) return;
    try {
      await db.close();
      logger.debug("closed syncdb", { key });
    } catch (err) {
      logger.debug("close syncdb failed", { key, err });
    } finally {
      openSyncdbs.delete(key);
    }
  },
});
const leaseReleases: Map<string, Array<() => Promise<void>>> = new Map();

function poolKey(project_id: string, path: string): string {
  return `${project_id}:${canonicalChatPath(path)}`;
}

function pushRelease(key: string, release: () => Promise<void>) {
  const arr = leaseReleases.get(key);
  if (arr) {
    arr.push(release);
  } else {
    leaseReleases.set(key, [release]);
  }
}

function popRelease(key: string): (() => Promise<void>) | undefined {
  const arr = leaseReleases.get(key);
  if (!arr) return undefined;
  const rel = arr.pop();
  if (arr.length === 0) {
    leaseReleases.delete(key);
  }
  return rel;
}

// The longest a caller waits for a chat SyncDB to open when it passes no
// timeout of its own. Chat SyncDBs are served by the host's persist service;
// an open it never answers must not hold its caller forever.
export const CHAT_SYNCDB_DEFAULT_READY_TIMEOUT_MS = 60_000;

function readyTimeoutOf(opts: CreateChatSyncDBOptions): number {
  const timeoutMs = Number(opts.readyTimeoutMs);
  return Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : CHAT_SYNCDB_DEFAULT_READY_TIMEOUT_MS;
}

// Opens still in progress, one per chat: concurrent acquires of the same chat
// share one open instead of each starting its own. Each caller waits with its
// own deadline. The open fails, and its SyncDB is closed, only when an error
// arrives or when the last waiting caller gives up; a later acquire then
// starts a fresh open.
type OpenWaiter = {
  resolve: (db: ImmerDB) => void;
  reject: (err: unknown) => void;
  timer?: NodeJS.Timeout;
};
type PendingOpen = {
  key: string;
  project_id: string;
  db: ImmerDB;
  waiters: Set<OpenWaiter>;
  // The longest deadline any caller of this open had.
  longestTimeoutMs: number;
  settled: boolean;
  detach: () => void;
};

// A timeout counts toward the backoff only if some caller was willing to wait
// at least this long. A slow but healthy chat must not be backed off because
// a few short (recovery) waits gave up on it. This is the pool's fixed
// default (60 s), not a caller's configured deadline: a turn configured with a
// shorter deadline does not count either.
let minCountedTimeoutMs = CHAT_SYNCDB_DEFAULT_READY_TIMEOUT_MS;
const pendingOpens = new Map<string, PendingOpen>();

function startOpen(key: string, opts: CreateChatSyncDBOptions): PendingOpen {
  logger.debug("acquireChatSyncDB: create new", { key });
  const db = createChatSyncDB(opts);
  const open: PendingOpen = {
    key,
    project_id: opts.project_id,
    db,
    waiters: new Set(),
    longestTimeoutMs: 0,
    settled: false,
    detach: () => {},
  };
  const onReady = () => settleOpen(open, { ready: true });
  const onError = (err: unknown) => settleOpen(open, { err, counted: true });
  db.once("ready", onReady);
  db.once("error", onError);
  open.detach = () => {
    db.removeListener("ready", onReady);
    db.removeListener("error", onError);
  };
  pendingOpens.set(key, open);
  return open;
}

// Settles an open exactly once. Its listeners are removed and it leaves
// pendingOpens, so a late "ready" or "error" changes nothing and a retry
// starts a new open.
function settleOpen(
  open: PendingOpen,
  outcome: { ready: true } | { err: unknown; counted: boolean },
): void {
  if (open.settled) return;
  open.settled = true;
  open.detach();
  if (pendingOpens.get(open.key) === open) pendingOpens.delete(open.key);
  const waiters = [...open.waiters];
  open.waiters.clear();
  for (const waiter of waiters) {
    if (waiter.timer != null) clearTimeout(waiter.timer);
  }
  if ("ready" in outcome) {
    noteOpenSuccess(open.key);
    if (waiters.length === 0) {
      void closeQuietly(open.db, open.key);
      return;
    }
    openSyncdbs.set(open.key, open.db);
    for (const waiter of waiters) waiter.resolve(open.db);
    return;
  }
  if (outcome.counted) {
    noteOpenFailure(open.project_id, open.key, outcome.err);
  }
  void closeQuietly(open.db, open.key);
  for (const waiter of waiters) waiter.reject(outcome.err);
}

function waitForOpen(open: PendingOpen, timeoutMs: number): Promise<ImmerDB> {
  return new Promise<ImmerDB>((resolve, reject) => {
    const waiter: OpenWaiter = { resolve, reject };
    open.waiters.add(waiter);
    open.longestTimeoutMs = Math.max(open.longestTimeoutMs, timeoutMs);
    waiter.timer = setTimeout(() => {
      if (!open.waiters.delete(waiter)) return;
      const err = new Error(
        `timed out waiting for chat SyncDB '${open.key}' after ${timeoutMs}ms`,
      );
      reject(err);
      // The last waiting caller gave up: the open failed. It counts toward
      // the backoff only if a caller had a full-length deadline.
      if (open.waiters.size === 0) {
        settleOpen(open, {
          err,
          counted: open.longestTimeoutMs >= minCountedTimeoutMs,
        });
      }
    }, timeoutMs);
    waiter.timer.unref?.();
    if (open.db.isReady()) settleOpen(open, { ready: true });
  });
}

async function closeQuietly(db: ImmerDB, key: string) {
  try {
    await db.close();
  } catch (closeErr) {
    logger.debug("close failed after syncdb acquisition error", {
      key,
      err: closeErr,
    });
  }
}

// Chat SyncDB opens that failed recently, per chat. After a few failures of
// one chat in a window, new opens of that chat fail at once for a short
// backoff, with an error that says why. When at least two chats of one
// project are backing off, new opens of every chat in that project do too:
// one broken chat alone does not stop the healthy ones. A success clears the
// chat's record; expired records are pruned.
const OPEN_FAILURE_THRESHOLD = 3;
const OPEN_FAILURE_WINDOW_MS = 5 * 60_000;
const OPEN_FAILURE_BACKOFF_MS = 60_000;
const PROJECT_BACKOFF_MIN_CHATS = 2;
type ChatOpenFailures = {
  project_id: string;
  count: number;
  firstAt: number;
  openUntil?: number;
};
const openFailures = new Map<string, ChatOpenFailures>();

function backingOff(record: ChatOpenFailures, now: number): boolean {
  return record.openUntil != null && now < record.openUntil;
}

function pruneOpenFailures(now: number) {
  for (const [key, record] of openFailures) {
    if (
      !backingOff(record, now) &&
      now - record.firstAt > OPEN_FAILURE_WINDOW_MS
    ) {
      openFailures.delete(key);
    }
  }
}

function noteOpenFailure(
  project_id: string,
  key: string,
  err: unknown,
  now = Date.now(),
) {
  pruneOpenFailures(now);
  const record = openFailures.get(key) ?? {
    project_id,
    count: 0,
    firstAt: now,
  };
  record.count += 1;
  if (record.count >= OPEN_FAILURE_THRESHOLD) {
    record.openUntil = now + OPEN_FAILURE_BACKOFF_MS;
    logger.warn("a chat SyncDB keeps failing to open; backing off", {
      key,
      failures: record.count,
      backoff_ms: OPEN_FAILURE_BACKOFF_MS,
      err: `${err}`,
    });
  }
  openFailures.set(key, record);
}

function noteOpenSuccess(key: string) {
  openFailures.delete(key);
}

function throwIfOpenBackoff(project_id: string, key: string, now = Date.now()) {
  pruneOpenFailures(now);
  const own = openFailures.get(key);
  if (own != null && backingOff(own, now)) {
    throw new Error(
      `chat SyncDB '${key}' failed to open ${own.count} times recently; not trying again for ${Math.ceil((own.openUntil! - now) / 1000)} s`,
    );
  }
  let failing = 0;
  let until = 0;
  for (const record of openFailures.values()) {
    if (record.project_id !== project_id || !backingOff(record, now)) continue;
    failing += 1;
    until = Math.max(until, record.openUntil!);
  }
  if (failing >= PROJECT_BACKOFF_MIN_CHATS) {
    throw new Error(
      `chat SyncDBs of this project keep failing to open (${failing} chats); not trying again for ${Math.ceil((until - now) / 1000)} s`,
    );
  }
}

export async function acquireChatSyncDB(
  opts: CreateChatSyncDBOptions,
): Promise<ImmerDB> {
  const key = poolKey(opts.project_id, opts.path);
  const release = await leases.acquire(key);
  const existing = openSyncdbs.get(key);
  if (existing) {
    pushRelease(key, release);
    return existing;
  }
  try {
    let open = pendingOpens.get(key);
    if (open == null) {
      throwIfOpenBackoff(opts.project_id, key);
      open = startOpen(key, opts);
    }
    const db = await waitForOpen(open, readyTimeoutOf(opts));
    pushRelease(key, release);
    return db;
  } catch (err) {
    await release();
    throw err;
  }
}

export const __test__ = {
  reset: () => {
    openFailures.clear();
    pendingOpens.clear();
    minCountedTimeoutMs = CHAT_SYNCDB_DEFAULT_READY_TIMEOUT_MS;
  },
  // Lets tests count short timeouts toward the backoff.
  setMinCountedTimeoutMs: (ms: number) => {
    minCountedTimeoutMs = ms;
  },
  failures: (project_id: string, path: string) =>
    openFailures.get(poolKey(project_id, path))?.count ?? 0,
  pendingOpens: () => pendingOpens.size,
  OPEN_FAILURE_THRESHOLD,
  OPEN_FAILURE_WINDOW_MS,
  OPEN_FAILURE_BACKOFF_MS,
};

// How many chats are open in this process, and how many of them are in use;
// the others wait to be closed.
export function getChatSyncDBCounts(): { open: number; inUse: number } {
  return { open: openSyncdbs.size, inUse: leaseReleases.size };
}

export async function releaseChatSyncDB(
  project_id: string,
  path: string,
): Promise<void> {
  const key = poolKey(project_id, path);
  const release = popRelease(key);
  if (!release) return;
  await release();
}
