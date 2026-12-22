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

// Opens still in progress, one per key: concurrent acquires of the same chat
// share one open instead of each starting its own (a slow or stuck chat would
// otherwise be opened again by every turn and recovery that touches it).
const pendingOpens = new Map<string, Promise<ImmerDB>>();

// Per project, chat SyncDB opens that failed recently. Chat SyncDBs are served
// by the host's persist service; when it cannot serve a project's chats,
// every open waits for its full timeout. After a few failures in a window,
// opens for that project fail at once for a short backoff, with an error
// that says why. Opens are tried again after the backoff, and a success
// clears the record.
const OPEN_FAILURE_THRESHOLD = 3;
const OPEN_FAILURE_WINDOW_MS = 5 * 60_000;
const OPEN_FAILURE_BACKOFF_MS = 60_000;
const openFailures = new Map<
  string,
  { count: number; firstAt: number; openUntil?: number }
>();

function noteOpenFailure(project_id: string, err: unknown, now = Date.now()) {
  const previous = openFailures.get(project_id);
  const record =
    previous == null || now - previous.firstAt > OPEN_FAILURE_WINDOW_MS
      ? { count: 0, firstAt: now }
      : previous;
  record.count += 1;
  if (record.count >= OPEN_FAILURE_THRESHOLD) {
    (record as { openUntil?: number }).openUntil =
      now + OPEN_FAILURE_BACKOFF_MS;
    logger.warn("chat SyncDB opens keep failing for a project; backing off", {
      project_id,
      failures: record.count,
      backoff_ms: OPEN_FAILURE_BACKOFF_MS,
      err: `${err}`,
    });
  }
  openFailures.set(project_id, record);
}

function noteOpenSuccess(project_id: string) {
  openFailures.delete(project_id);
}

function throwIfOpenBackoff(project_id: string, now = Date.now()) {
  const record = openFailures.get(project_id);
  const openUntil = record?.openUntil;
  if (record == null || openUntil == null || now >= openUntil) return;
  throw new Error(
    `chat SyncDBs of this project failed to open ${record.count} times recently; not trying again for ${Math.ceil((openUntil - now) / 1000)} s`,
  );
}

function openShared(key: string, opts: CreateChatSyncDBOptions) {
  const inFlight = pendingOpens.get(key);
  if (inFlight != null) return inFlight;
  const pending = (async () => {
    logger.debug("acquireChatSyncDB: create new", { key });
    const db = createChatSyncDB(opts);
    try {
      await waitForChatSyncDBReady(db, {
        key,
        timeoutMs: opts.readyTimeoutMs,
      });
    } catch (err) {
      noteOpenFailure(opts.project_id, err);
      await closeQuietly(db, key);
      throw err;
    }
    noteOpenSuccess(opts.project_id);
    if (leases.getCount(key) === 0) {
      // Every acquire gave up before the open finished. Nobody holds a lease
      // that would close it later, so close it now.
      await closeQuietly(db, key);
      throw new Error(`chat SyncDB '${key}' opened after every caller left`);
    }
    openSyncdbs.set(key, db);
    return db;
  })();
  pendingOpens.set(key, pending);
  pending
    .finally(() => {
      if (pendingOpens.get(key) === pending) pendingOpens.delete(key);
    })
    .catch(() => {});
  return pending;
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

// Waits for a shared open, but no longer than this caller's own timeout.
async function withReadyDeadline(
  open: Promise<ImmerDB>,
  { key, timeoutMs }: { key: string; timeoutMs?: number },
): Promise<ImmerDB> {
  if (!(Number.isFinite(timeoutMs) && (timeoutMs ?? 0) > 0)) return await open;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      open,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `timed out waiting for chat SyncDB '${key}' after ${timeoutMs}ms`,
              ),
            ),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer != null) clearTimeout(timer);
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
    if (!pendingOpens.has(key)) throwIfOpenBackoff(opts.project_id);
    const db = await withReadyDeadline(openShared(key, opts), {
      key,
      timeoutMs: opts.readyTimeoutMs,
    });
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
  },
  OPEN_FAILURE_THRESHOLD,
  OPEN_FAILURE_BACKOFF_MS,
};

async function waitForChatSyncDBReady(
  db: ImmerDB,
  { key, timeoutMs }: { key: string; timeoutMs?: number },
): Promise<void> {
  if (db.isReady()) return;
  await new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      db.removeListener("ready", onReady);
      db.removeListener("error", onError);
      if (timer != null) clearTimeout(timer);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = (err: unknown) => {
      cleanup();
      reject(err);
    };
    db.once("ready", onReady);
    db.once("error", onError);
    if (Number.isFinite(timeoutMs) && (timeoutMs ?? 0) > 0) {
      timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `timed out waiting for chat SyncDB '${key}' after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
    }
  });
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
