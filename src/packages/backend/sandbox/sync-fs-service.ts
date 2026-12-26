import { watch as chokidarWatch, type FSWatcher } from "chokidar";
import { lstat } from "node:fs/promises";
import { readWatchedFile, readWatchedFileUtf8 } from "./safe-read";
import { EventEmitter } from "events";
import { dirname } from "path";
import { createHash } from "node:crypto";
import {
  SyncFsWatchStore,
  hasNonEmptyPatch,
  type ExternalChange,
} from "./sync-fs-watch";
import {
  DELETED,
  FILE_TIME_TOLERANCE_MS,
  isTextOf,
  newerSavedFile,
  sha256,
  TextHistory,
  type HistoryMessage,
  type SavedFile,
  type WrittenFile,
} from "./saved-file";
import { AStream } from "@cocalc/conat/sync/astream";
import "@cocalc/conat/sync-doc/install";
import { patchesStreamName } from "@cocalc/conat/sync/synctable-stream";
import { conat } from "@cocalc/backend/conat/conat";
import { client_db } from "@cocalc/util/db-schema/client-db";
import {
  createDbCodec,
  createImmerDbCodec,
  type DocCodec,
} from "@cocalc/sync/patchflow";
import { type SyncDoc } from "@cocalc/sync";
import {
  readFileProof,
  SAVED_FILE_CHECKPOINT,
} from "@cocalc/sync/editor/generic/file-proof";
import {
  comparePatchId,
  decodePatchId,
  encodePatchId,
  legacyPatchId,
  makeClientId,
  type PatchId,
} from "patchflow";
import { trackBackendWatcher } from "../watcher-debug";
import getLogger from "@cocalc/backend/logger";
import { compressPatch, DiffMatchPatch } from "@cocalc/util/dmp";
import { isEqual } from "lodash";
import LRU from "lru-cache";

const dmp = new DiffMatchPatch({ diffTimeout: 0.5 });

interface TakeInOptions {
  // the file was deleted (if it is still missing)
  deleted?: boolean;
  // for a page that is waiting to save
  forPage?: boolean;
  // no page saved in time (see leaveToPage)
  noPage?: boolean;
  // Do nothing if it isn't known what was in the file before.
  opening?: boolean;
}

export type TakeInResult =
  // there is no file, or no document for it, or nothing is known (opening)
  | { status: "none" }
  // the history has what is in the file
  | { status: "known" }
  // the history has it now, as this entry
  | { status: "taken"; sha256: string; entry: PatchId; seq: number }
  // It isn't known which version of the document was in the file before.
  // Nothing was done; a page gets some time to keep both texts.
  | { status: "unproven"; sha256: string }
  | { status: "failed" };

export interface WatchEvent {
  path: string;
  type: "change" | "delete";
  change?: ExternalChange;
}

export interface WatchMeta {
  project_id?: string;
  syncPath?: string;
  // Resolved sandbox base this path must stay inside when re-read after an
  // inotify event; set by the sandbox in safe mode, undefined in unsafe mode.
  containmentBase?: string;
  string_id?: string;
  history_epoch?: number;
  watchDebounce?: number;
  owner_id?: string;
  turn_id?: string;
  doctype?: {
    type?: string;
    patch_format?: number;
    opts?: Record<string, unknown>;
  };
}

interface WatchEntry {
  watcher: FSWatcher;
  paths: Set<string>;
  stopTrackingWatcher?: () => void;
}

type PathState = {
  dir: string;
  lastHeartbeat: number;
  createdAt: number;
  meta?: WatchMeta;
  string_id?: string;
};

type ReleaseRecord = {
  at: number;
  path: string;
  reason: string;
  string_id?: string;
  ageMs: number;
};

export type SyncFsServiceOptions = {
  heartbeatTtlMs?: number;
  pruneIntervalMs?: number;
  maxActivePaths?: number;
  docReadyTimeoutMs?: number;
  // Snapshots of paths nobody watches are deleted after this long.
  snapshotTtlMs?: number;
  snapshotPruneIntervalMs?: number;
  // See leaveToPage.
  leftToPageMs?: number;
};

const logger = getLogger("sandbox:sync-fs-service");

const DEFAULT_HEARTBEAT_TTL_MS = 60_000;
const DEFAULT_MAX_ACTIVE_PATHS = 256;
const DEFAULT_DOC_READY_TIMEOUT_MS = 15_000;
const DEFAULT_SNAPSHOT_TTL_MS = 10 * 60_000;
// Deleting a snapshot frees its overflow pages synchronously, so delete a few
// at a time and let other work run in between.
const SNAPSHOT_PRUNE_BATCH = 25;
const SNAPSHOT_PRUNE_BATCH_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_PRUNE_PAUSE_MS = 100;
const STREAM_HEAD_FORMAT_VERSION = 2;
const MAX_RECENT_RELEASES = 32;
const DEBOUNCE_MS = 250; // coalesce rapid events
const SUPPRESS_TTL_MS = 5_000; // suppress self-inflicted fs events briefly
const SAVED_FILE_TTL_MS = 90 * 24 * 60 * 60_000;
const HISTORY_TIMEOUT_MS = 15_000;
const LEFT_TO_PAGE_MS = 30_000;
// How long the save of an older page can be on its way.
const OLD_PAGE_SAVE_MS = 60_000;

type StreamInfo = {
  heads: Set<PatchId>;
  maxVersion: number;
  maxTimeMs: number;
  lastSeq?: number;
};

type SuppressWriteMarker = {
  timer: NodeJS.Timeout;
  hash: string;
  until: number;
};

type SyncFsReasonCounters = {
  [reason: string]: number;
};

function envNumber(name: string, fallback: number): number {
  const value = process.env[name];
  if (value == null || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function getWatchDebounceMs(meta?: WatchMeta): number {
  const value = meta?.watchDebounce;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : DEBOUNCE_MS;
}

const activeServices = new Set<SyncFsService>();

function topEntries<T>(
  items: Iterable<T>,
  limit: number,
  getValue: (item: T) => number,
): T[] {
  return [...items]
    .sort((left, right) => getValue(right) - getValue(left))
    .slice(0, Math.max(1, limit));
}

export function getSyncFsDebugStats({
  topN = 8,
}: {
  topN?: number;
} = {}) {
  const services = [...activeServices];
  if (services.length === 0) {
    return {
      services: 0,
      activeDirs: 0,
      activePaths: 0,
      patchWriters: 0,
      streamInfoEntries: 0,
      debounceTimers: 0,
      suppressMarkers: 0,
      heartbeatTtlMs: 0,
      pruneIntervalMs: 0,
      maxActivePaths: 0,
      maxActivePathsObserved: 0,
      counters: {
        heartbeatActive: 0,
        heartbeatInactive: 0,
        watcherStarts: 0,
        watcherStops: 0,
        pathReleases: 0,
        stalePrunes: 0,
        capEvictions: 0,
        exactHashNoops: 0,
        emptyPatchNoops: 0,
      },
      releasesByReasonTop: [] as Array<{ reason: string; count: number }>,
      activePathsTop: [] as Array<{
        path: string;
        ageMs: number;
        idleMs: number;
        string_id?: string;
      }>,
      activeDirsTop: [] as Array<{ dir: string; paths: number }>,
      recentReleases: [] as ReleaseRecord[],
    };
  }
  if (services.length === 1) {
    return {
      services: 1,
      ...services[0].getDebugStats({ topN }),
    };
  }
  const reasonCounts = new Map<string, number>();
  const activePaths: Array<{
    path: string;
    ageMs: number;
    idleMs: number;
    string_id?: string;
  }> = [];
  const activeDirs = new Map<string, number>();
  const recentReleases: ReleaseRecord[] = [];
  let activePathCount = 0;
  let activeDirCount = 0;
  let patchWriters = 0;
  let streamInfoEntries = 0;
  let debounceTimers = 0;
  let suppressMarkers = 0;
  let heartbeatTtlMs = 0;
  let pruneIntervalMs = 0;
  let maxActivePaths = 0;
  let maxActivePathsObserved = 0;
  const counters = {
    heartbeatActive: 0,
    heartbeatInactive: 0,
    watcherStarts: 0,
    watcherStops: 0,
    pathReleases: 0,
    stalePrunes: 0,
    capEvictions: 0,
    exactHashNoops: 0,
    emptyPatchNoops: 0,
  };
  for (const service of services) {
    const stats = service.getDebugStats({ topN });
    activePathCount += stats.activePaths;
    activeDirCount += stats.activeDirs;
    patchWriters += stats.patchWriters;
    streamInfoEntries += stats.streamInfoEntries;
    debounceTimers += stats.debounceTimers;
    suppressMarkers += stats.suppressMarkers;
    heartbeatTtlMs = Math.max(heartbeatTtlMs, stats.heartbeatTtlMs);
    pruneIntervalMs = Math.max(pruneIntervalMs, stats.pruneIntervalMs);
    maxActivePaths = Math.max(maxActivePaths, stats.maxActivePaths);
    maxActivePathsObserved = Math.max(
      maxActivePathsObserved,
      stats.maxActivePathsObserved,
    );
    counters.heartbeatActive += stats.counters.heartbeatActive;
    counters.heartbeatInactive += stats.counters.heartbeatInactive;
    counters.watcherStarts += stats.counters.watcherStarts;
    counters.watcherStops += stats.counters.watcherStops;
    counters.pathReleases += stats.counters.pathReleases;
    counters.stalePrunes += stats.counters.stalePrunes;
    counters.capEvictions += stats.counters.capEvictions;
    counters.exactHashNoops += stats.counters.exactHashNoops;
    counters.emptyPatchNoops += stats.counters.emptyPatchNoops;
    for (const item of stats.releasesByReasonTop) {
      reasonCounts.set(
        item.reason,
        (reasonCounts.get(item.reason) ?? 0) + item.count,
      );
    }
    for (const item of stats.activePathsTop) {
      activePaths.push(item);
    }
    for (const item of stats.activeDirsTop) {
      activeDirs.set(item.dir, (activeDirs.get(item.dir) ?? 0) + item.paths);
    }
    recentReleases.push(...stats.recentReleases);
  }
  return {
    services: services.length,
    activeDirs: activeDirCount,
    activePaths: activePathCount,
    patchWriters,
    streamInfoEntries,
    debounceTimers,
    suppressMarkers,
    heartbeatTtlMs,
    pruneIntervalMs,
    maxActivePaths,
    maxActivePathsObserved,
    counters,
    releasesByReasonTop: Array.from(reasonCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(1, topN))
      .map(([reason, count]) => ({ reason, count })),
    activePathsTop: topEntries(activePaths, topN, (item) => item.ageMs),
    activeDirsTop: Array.from(activeDirs.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(1, topN))
      .map(([dir, paths]) => ({ dir, paths })),
    recentReleases: recentReleases
      .sort((left, right) => right.at - left.at)
      .slice(0, Math.max(1, topN)),
  };
}

export function cleanupSyncFsServicesForTests(): void {
  if (!process.env.COCALC_TEST_MODE) {
    return;
  }
  for (const service of Array.from(activeServices)) {
    try {
      service.close();
    } catch {
      // best-effort test cleanup only
    }
  }
}

/**
 * Centralized filesystem watcher that:
 * - Maintains a durable snapshot of last-on-disk content (via SyncFsWatchStore).
 * - Watches directories (not per-client) and emits a single normalized event per
 *   filesystem change.
 * - Heartbeats keep a watch alive; if nobody is interested, the watch is torn down.
 *
 * Consumers can subscribe to "event" and append resulting patches to patchflow.
 */
export class SyncFsService extends EventEmitter {
  private store: SyncFsWatchStore;
  private closed = false;
  private watchers: Map<string, WatchEntry> = new Map();
  private watcherInFlight: Map<string, Promise<WatchEntry>> = new Map();
  private initInFlight: Map<string, Promise<boolean>> = new Map();
  private debounceTimers: Map<string, NodeJS.Timeout> = new Map();
  private pathStates: Map<string, PathState> = new Map();
  private patchWriters: Map<string, AStream<any>> = new Map();
  private streamInfo: Map<string, StreamInfo> = new Map();
  private takingIn = new Map<string, Promise<unknown>>();
  private leftToPage = new Map<string, NodeJS.Timeout>();
  // the records that this process wrote (their hashes)
  private recorded = new LRU<string, string>({ max: 1000 });
  // Files that were opened with a text that the history doesn't have: its hash
  // (it isn't a change made since then), and the last entry before opening.
  private openedUnknown = new LRU<string, { sha256: string; seq: number }>({
    max: 1000,
  });
  private readonly leftToPageMs: number;
  private suppressOnce: Map<string, SuppressWriteMarker> = new Map();
  private conatClient?: any;
  private readonly clientId: string;
  private readonly heartbeatTtlMs: number;
  private readonly pruneIntervalMs: number;
  private readonly maxActivePaths: number;
  private readonly docReadyTimeoutMs: number;
  private pruneTimer?: NodeJS.Timeout;
  private readonly snapshotTtlMs: number;
  private readonly snapshotPruneIntervalMs: number;
  private snapshotPruneTimer?: NodeJS.Timeout;
  private snapshotPruneRunning = false;
  // Paths with a diff against their snapshot in progress: it may have been
  // released meanwhile, but its snapshot must survive until the diff is done.
  private busyPaths: Map<string, number> = new Map();
  private readonly counters = {
    heartbeatActive: 0,
    heartbeatInactive: 0,
    watcherStarts: 0,
    watcherStops: 0,
    pathReleases: 0,
    stalePrunes: 0,
    capEvictions: 0,
  };
  private readonly releasesByReason: SyncFsReasonCounters = {};
  private readonly recentReleases: ReleaseRecord[] = [];
  private maxActivePathsObserved = 0;

  constructor(store?: SyncFsWatchStore, opts?: SyncFsServiceOptions) {
    super();
    this.store = store ?? new SyncFsWatchStore();
    this.clientId = makeClientId();
    this.heartbeatTtlMs = Math.max(
      1_000,
      opts?.heartbeatTtlMs ??
        envNumber("COCALC_SYNC_FS_HEARTBEAT_TTL_MS", DEFAULT_HEARTBEAT_TTL_MS),
    );
    this.pruneIntervalMs = Math.max(
      1_000,
      opts?.pruneIntervalMs ??
        envNumber("COCALC_SYNC_FS_PRUNE_INTERVAL_MS", this.heartbeatTtlMs),
    );
    this.maxActivePaths = Math.max(
      1,
      opts?.maxActivePaths ??
        envNumber("COCALC_SYNC_FS_MAX_ACTIVE_PATHS", DEFAULT_MAX_ACTIVE_PATHS),
    );
    this.docReadyTimeoutMs = Math.max(
      1,
      opts?.docReadyTimeoutMs ??
        envNumber(
          "COCALC_SYNC_FS_DOC_READY_TIMEOUT_MS",
          DEFAULT_DOC_READY_TIMEOUT_MS,
        ),
    );
    this.pruneTimer = setInterval(this.pruneStale, this.pruneIntervalMs);
    this.pruneTimer.unref?.();
    this.snapshotTtlMs = Math.max(
      1_000,
      opts?.snapshotTtlMs ??
        envNumber("COCALC_SYNC_FS_SNAPSHOT_TTL_MS", DEFAULT_SNAPSHOT_TTL_MS),
    );
    this.leftToPageMs = opts?.leftToPageMs ?? LEFT_TO_PAGE_MS;
    this.snapshotPruneIntervalMs = Math.max(
      1_000,
      opts?.snapshotPruneIntervalMs ?? this.snapshotTtlMs,
    );
    this.snapshotPruneTimer = setInterval(
      () => void this.pruneSnapshots(),
      this.snapshotPruneIntervalMs,
    );
    this.snapshotPruneTimer.unref?.();
    activeServices.add(this);
  }

  private sha256 = (content: string): string => {
    return createHash("sha256").update(content, "utf8").digest("hex");
  };

  private clearSuppress = (path: string): void => {
    const marker = this.suppressOnce.get(path);
    if (!marker) return;
    clearTimeout(marker.timer);
    this.suppressOnce.delete(path);
  };

  private normalizeMeta(path: string, meta?: WatchMeta): WatchMeta | undefined {
    if (meta == null) {
      return this.pathStates.get(path)?.meta;
    }
    const syncPath =
      typeof meta.syncPath === "string" && meta.syncPath.length > 0
        ? meta.syncPath
        : path;
    if (!meta.project_id) {
      return {
        ...meta,
        syncPath,
      };
    }
    return {
      ...meta,
      syncPath,
      // Canonical sync identity is derived from the canonical filesystem path,
      // never from caller-supplied ids.
      string_id: client_db.sha1(meta.project_id, syncPath),
    };
  }

  private canInitMeta(meta?: WatchMeta): meta is WatchMeta & {
    project_id: string;
    syncPath: string;
  } {
    return (
      typeof meta?.project_id === "string" &&
      meta.project_id.length > 0 &&
      typeof meta?.syncPath === "string" &&
      meta.syncPath.length > 0
    );
  }

  private syncStringId(meta: { project_id: string; syncPath: string }): string {
    return client_db.sha1(meta.project_id, meta.syncPath);
  }

  private shouldReinitializePath(
    existingState: PathState | undefined,
    nextMeta?: WatchMeta,
  ): boolean {
    if (!this.canInitMeta(nextMeta)) {
      return false;
    }
    const prevMeta = existingState?.meta;
    if (!this.canInitMeta(prevMeta)) {
      return true;
    }
    if (existingState?.string_id !== nextMeta.string_id) {
      return true;
    }
    if (prevMeta.project_id !== nextMeta.project_id) {
      return true;
    }
    if (prevMeta.syncPath !== nextMeta.syncPath) {
      return true;
    }
    if (prevMeta.doctype?.type !== nextMeta.doctype?.type) {
      return true;
    }
    if (prevMeta.doctype?.patch_format !== nextMeta.doctype?.patch_format) {
      return true;
    }
    return (
      JSON.stringify(prevMeta.doctype?.opts ?? null) !==
      JSON.stringify(nextMeta.doctype?.opts ?? null)
    );
  }

  private rememberRelease(record: ReleaseRecord): void {
    this.counters.pathReleases += 1;
    this.releasesByReason[record.reason] =
      (this.releasesByReason[record.reason] ?? 0) + 1;
    this.recentReleases.unshift(record);
    if (this.recentReleases.length > MAX_RECENT_RELEASES) {
      this.recentReleases.length = MAX_RECENT_RELEASES;
    }
  }

  private closeStreamState(string_id: string | undefined): void {
    if (!string_id) return;
    const writer = this.patchWriters.get(string_id);
    if (writer != null) {
      writer.close();
      this.patchWriters.delete(string_id);
    }
    this.streamInfo.delete(string_id);
  }

  private hasActivePathForStringId(
    string_id: string | undefined,
    excludePath?: string,
  ): boolean {
    if (!string_id) return false;
    for (const [path, state] of this.pathStates.entries()) {
      if (path === excludePath) continue;
      if (state.string_id === string_id) return true;
    }
    return false;
  }

  private closeWatcher(dir: string, reason: string): void {
    const entry = this.watchers.get(dir);
    if (!entry) return;
    entry.stopTrackingWatcher?.();
    const close = entry.watcher.close();
    // Chokidar removes every listener synchronously in close(), but filesystem
    // work already queued by its NodeFsHandler can still emit an error. Keep a
    // terminal sink on the closed watcher so that a late error cannot become an
    // uncaught EventEmitter "error" and terminate the project-host process.
    entry.watcher.on("error", () => undefined);
    void close.catch((err) => this.emit("error", err));
    this.watchers.delete(dir);
    this.counters.watcherStops += 1;
    if (process.env.SYNC_FS_DEBUG) {
      logger.debug("sync-fs close watcher", {
        dir,
        reason,
        activeDirs: this.watchers.size,
        activePaths: this.pathStates.size,
      });
    }
  }

  private releasePath(path: string, reason: string): void {
    const state = this.pathStates.get(path);
    const dir = state?.dir ?? dirname(path);
    const existingEntry = this.watchers.get(dir);
    if (state == null && !existingEntry?.paths.has(path)) {
      return;
    }
    const string_id = state?.string_id;
    const createdAt = state?.createdAt ?? Date.now();
    this.pathStates.delete(path);
    if (!this.busyPaths.has(path)) {
      // otherwise when the diff in progress is done (externalChange)
      this.unmarkWatching(path);
    }
    this.clearSuppress(path);
    const timer = this.debounceTimers.get(path);
    if (timer != null) {
      clearTimeout(timer);
      this.debounceTimers.delete(path);
    }
    const entry = existingEntry ?? this.watchers.get(dir);
    if (entry != null) {
      entry.paths.delete(path);
      if (entry.paths.size === 0) {
        this.closeWatcher(dir, reason);
      }
    }
    if (!this.hasActivePathForStringId(string_id, path)) {
      this.closeStreamState(string_id);
    }
    this.rememberRelease({
      at: Date.now(),
      path,
      reason,
      string_id,
      ageMs: Math.max(0, Date.now() - createdAt),
    });
  }

  private enforceActivePathCap(preferredPath?: string): void {
    this.maxActivePathsObserved = Math.max(
      this.maxActivePathsObserved,
      this.pathStates.size,
    );
    if (this.pathStates.size <= this.maxActivePaths) return;
    const evicted: string[] = [];
    const candidates = [...this.pathStates.entries()]
      .filter(([path]) => path !== preferredPath)
      .sort((left, right) => left[1].lastHeartbeat - right[1].lastHeartbeat);
    for (const [path] of candidates) {
      if (this.pathStates.size <= this.maxActivePaths) break;
      this.counters.capEvictions += 1;
      evicted.push(path);
      this.releasePath(path, "cap");
    }
    if (evicted.length > 0) {
      logger.warn("sync-fs active path cap reached", {
        maxActivePaths: this.maxActivePaths,
        activePaths: this.pathStates.size,
        evicted: evicted.slice(0, 8),
      });
    }
  }

  private async initPath(path: string, meta?: WatchMeta): Promise<boolean> {
    if (!this.canInitMeta(meta)) return true;
    const string_id = this.syncStringId(meta);
    const codec = this.resolveCodec(meta);
    this.openedUnknown.delete(path);
    try {
      // Always reconcile local snapshot state against the actual patch stream.
      // A cached filesystem snapshot may exist even when history is empty
      // (e.g. file written via backend API before watcher starts). In that
      // case we MUST force an empty baseline so opening the file publishes the
      // first patch; otherwise clients see an empty live document.
      const { heads, maxVersion, maxTimeMs } = await this.getStreamHeads({
        project_id: meta.project_id,
        string_id,
        path: meta.syncPath,
        requireComplete: true,
      });
      const hasHistory = heads.length > 0 || maxVersion > 0;
      const isText = this.isTextMeta(meta);
      const lastSeq = this.streamInfo.get(string_id)?.lastSeq ?? 0;
      if (hasHistory && isText) {
        const { status } = await this.takeIn(path, meta, { opening: true });
        if (status === "failed") return false;
        if (status !== "none") return true;
      }
      // What is in the file now, for the next time.
      let headsFit = true;
      const written = this.store.getWrittenFile(path);
      const recordOpened = (
        bytes: Buffer,
        entry?: { entry: PatchId; seq: number },
      ) => {
        if (!isText) return;
        // the value of the history at heads, or the file after the difference
        const value = this.store.get(path)?.content ?? "";
        if (
          !Buffer.from(value, "utf8").equals(bytes) ||
          (!entry && !headsFit)
        ) {
          // The history doesn't have these bytes, or it isn't known at which
          // version: the file has another text and an older time than the
          // history, or it isn't valid UTF-8. That it was opened doesn't make
          // it a save, so the next save has to ask. Until then a late event
          // about the same bytes is no news (see takeInNow).
          this.openedUnknown.set(path, {
            sha256: sha256(bytes),
            seq: lastSeq,
          });
          return;
        }
        this.setSavedFile(
          path,
          {
            sha256: sha256(bytes),
            epoch: meta.history_epoch ?? 0,
            seq: entry ? entry.seq : lastSeq,
            time: Date.now(),
            ...(entry
              ? { version: "entry" as const, heads: [entry.entry] }
              : { version: "seq" as const, heads }),
          },
          written,
        );
      };
      if (hasHistory) {
        // Reconstruct the current document from the patch stream (respecting
        // snapshots) to avoid emitting orphaned/incorrect patches when the
        // local fs snapshot cache is stale.
        const current = await this.loadDocViaSyncDoc({
          project_id: meta.project_id,
          string_id,
          syncPath: meta.syncPath,
          doctype: meta.doctype,
        });
        if (current == null) {
          logger.warn(
            "sync-fs refusing disk reconciliation without stream baseline",
            {
              path: meta.syncPath,
              string_id,
            },
          );
          return false;
        } else {
          this.store.setContent(path, current);
          if (isText) {
            // Somebody can have typed between reading the heads and the text.
            const now = await this.getStreamHeads({
              project_id: meta.project_id,
              string_id,
              path: meta.syncPath,
            });
            headsFit = isEqual([...now.heads].sort(), [...heads].sort());
          }
        }
      } else {
        // Explicitly reset to an empty baseline when stream history is empty.
        // This prevents cached snapshots from suppressing the initial patch.
        this.store.setContent(path, "");
      }

      if (
        hasHistory &&
        !(await this.shouldReconcileDiskOnInit(path, maxTimeMs))
      ) {
        if (process.env.SYNC_FS_DEBUG) {
          console.log("sync-fs initPath: skip stale disk reconciliation", {
            path: meta.syncPath,
            string_id,
            maxTimeMs,
          });
        }
        if (isText) {
          const bytes = await readWatchedFile(path, meta.containmentBase);
          recordOpened(bytes);
        }
        return true;
      }

      let bytes: Buffer | undefined;
      let diskContent: string;
      let forceDiff = false;
      try {
        bytes = await readWatchedFile(path, meta.containmentBase);
        diskContent = bytes.toString("utf8");
      } catch (err: any) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
          throw err;
        }
        if (hasHistory) {
          // A missing path during startup may be a temporarily unavailable
          // project volume. Keep the Patchflow baseline and arm the watcher.
          return true;
        }
        diskContent = "";
        forceDiff = true;
      }
      const change = await this.externalChange(
        path,
        async () => diskContent,
        false,
        codec,
        forceDiff,
      );
      if (hasNonEmptyPatch(change.patch)) {
        const payload: ExternalChange = { ...change, deleted: false };
        const entry = await this.appendPatch(
          { ...meta, string_id },
          "change",
          payload,
          { expectedHeads: heads },
        );
        if (!entry) return false;
        if (bytes != null) recordOpened(bytes, entry);
      } else if (bytes != null) {
        recordOpened(bytes);
      }
      return true;
    } catch (err) {
      this.emit("error", err);
      return false;
    }
  }

  private async initPathOnce(path: string, meta?: WatchMeta): Promise<boolean> {
    const existing = this.initInFlight.get(path);
    if (existing != null) {
      return await existing;
    }
    // Busy from rebuilding the baseline through reading the disk and diffing.
    const run = this.withBusyPath(path, () =>
      this.initPath(path, meta),
    ).finally(() => {
      if (this.initInFlight.get(path) === run) {
        this.initInFlight.delete(path);
      }
    });
    this.initInFlight.set(path, run);
    return await run;
  }

  close(): void {
    for (const timer of this.leftToPage.values()) clearTimeout(timer);
    this.leftToPage.clear();
    this.closed = true;
    activeServices.delete(this);
    if (this.pruneTimer != null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    if (this.snapshotPruneTimer != null) {
      clearInterval(this.snapshotPruneTimer);
      this.snapshotPruneTimer = undefined;
    }
    this.watcherInFlight.clear();
    this.initInFlight.clear();
    for (const dir of [...this.watchers.keys()]) {
      this.closeWatcher(dir, "service-close");
    }
    this.watchers.clear();
    this.pathStates.clear();
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const writer of this.patchWriters.values()) {
      writer.close();
    }
    this.patchWriters.clear();
    for (const marker of this.suppressOnce.values()) {
      clearTimeout(marker.timer);
    }
    this.suppressOnce.clear();
    this.streamInfo.clear();
    this.unmarkWatching();
    this.store.close();
    this.removeAllListeners();
  }

  cleanupForTests(): void {
    if (this.closed) {
      return;
    }
    for (const path of [...this.pathStates.keys()]) {
      this.releasePath(path, "test-cleanup");
    }
    for (const dir of [...this.watchers.keys()]) {
      this.closeWatcher(dir, "test-cleanup");
    }
    this.watchers.clear();
    this.pathStates.clear();
    this.watcherInFlight.clear();
    this.initInFlight.clear();
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const writer of this.patchWriters.values()) {
      writer.close();
    }
    this.patchWriters.clear();
    this.streamInfo.clear();
    for (const marker of this.suppressOnce.values()) {
      clearTimeout(marker.timer);
    }
    this.suppressOnce.clear();
  }

  // Update the persisted snapshot when we know a local write/delete happened
  // via our own filesystem API. This prevents echo patches on the next fs event.
  recordLocalWrite(
    path: string,
    content: string,
    suppress: boolean = false,
  ): void {
    this.store.setContent(path, content);
    if (!suppress) return;
    this.clearSuppress(path);
    const hash = this.sha256(content);
    this.store.setWrittenFile(path, { sha256: hash, time: Date.now() });
    const until = Date.now() + SUPPRESS_TTL_MS;
    const timer = setTimeout(() => {
      this.suppressOnce.delete(path);
    }, SUPPRESS_TTL_MS);
    this.suppressOnce.set(path, { timer, hash, until });
  }

  getSavedFile(path: string): SavedFile | undefined {
    return this.store.getSavedFile(path);
  }

  forgetWrittenFile(path: string): void {
    const written = this.store.getWrittenFile(path);
    if (written != null) this.store.deleteWrittenFile(path, written);
  }

  // written = what the store had as written when the file had these bytes
  setSavedFile(path: string, saved: SavedFile, written?: WrittenFile): void {
    this.store.setSavedFile(path, saved);
    // What was written before is of no interest anymore.
    if (written != null) this.store.deleteWrittenFile(path, written);
    this.recorded.set(path, saved.sha256);
    this.openedUnknown.delete(path);
    const left = this.leftToPage.get(path);
    if (left != null) {
      clearTimeout(left);
      this.leftToPage.delete(path);
    }
  }

  /**
   * Take what is in the file into the history, if it isn't there yet.
   *
   * This is the one way for the text of a file on disk into the history of a
   * document: for the watcher, for opening, for a deleted file, and for a save
   * that finds other bytes than the last save left. The difference is made
   * from the last version of the document that is known to have been in the
   * file, and the new entry has that version as its parent. So patchflow
   * merges it with what was typed since, and the same change can't come in
   * twice.
   */
  async takeIn(
    path: string,
    meta: WatchMeta,
    opts: TakeInOptions = {},
  ): Promise<TakeInResult> {
    const previous = this.takingIn.get(path) ?? Promise.resolve();
    const run = previous
      .catch(() => {})
      .then(() =>
        this.withBusyPath(path, () => this.takeInNow(path, meta, opts)),
      );
    this.takingIn.set(path, run);
    try {
      return await run;
    } finally {
      if (this.takingIn.get(path) === run) this.takingIn.delete(path);
    }
  }

  private async takeInNow(
    path: string,
    meta0: WatchMeta,
    { deleted, forPage, noPage, opening }: TakeInOptions,
  ): Promise<TakeInResult> {
    const meta = this.normalizeMeta(path, meta0);
    if (!this.canInitMeta(meta)) return { status: "none" };
    const epoch = meta.history_epoch ?? 0;

    // Whatever is written after this was not read below. (The time of a file
    // can be a few ms behind the clock.)
    const time = Date.now() - 10;
    let bytes: Buffer = Buffer.alloc(0);
    let mtimeMs = Date.now();
    const deletedEvent = deleted;
    let written = this.store.getWrittenFile(path);
    for (let i = 0; ; i++) {
      try {
        mtimeMs = Number((await lstat(path)).mtimeMs);
        bytes = await readWatchedFile(path, meta.containmentBase);
        deleted = false; // or it is back already
      } catch (err: any) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
        // Only an explicit event means that the file was deleted.
        if (!deletedEvent) return { status: "none" };
        bytes = Buffer.alloc(0);
        deleted = true;
      }
      // The two must belong together: read again if a page wrote meanwhile.
      const now = this.store.getWrittenFile(path);
      if (now?.sha256 === written?.sha256 && now?.time === written?.time) break;
      if (i >= 5) return { status: "failed" };
      written = now;
    }
    const hash = deleted ? DELETED : sha256(bytes);
    const record = this.store.getSavedFile(path);
    let saved = record?.epoch === epoch ? record : undefined;
    if (saved?.sha256 === hash) {
      if (written != null) this.store.deleteWrittenFile(path, written);
      return { status: "known" };
    }
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) {
      logger.warn("sync-fs not taking in a file that isn't valid UTF-8", {
        path: meta.syncPath,
      });
      return { status: "unproven", sha256: hash };
    }

    // The host itself wrote these bytes for a page, and nothing has come into
    // the history from the file since. That it was a save is only certain if
    // the history has this text, since an agent can write in the same way.
    const writtenNow = !deleted && written?.sha256 === hash;
    // Or it wrote others after the last known save, and then a program changed
    // the file.
    const writtenBefore =
      written != null &&
      written.sha256 !== hash &&
      written.sha256 !== saved?.sha256
        ? written
        : undefined;

    // The text of the last known version, without reading the history: only
    // if this process recorded it, so that no entry can be missing.
    const snapshot = this.store.get(path)?.content;
    let base =
      writtenBefore == null &&
      saved?.version != null &&
      saved.heads != null &&
      this.recorded.get(path) === saved.sha256 &&
      snapshot != null &&
      isTextOf(snapshot, saved)
        ? { text: snapshot, heads: saved.heads }
        : undefined;
    let unproven = false;
    if (base == null) {
      const lastProof = await this.readSavedFileProof(meta);
      const proof = lastProof?.epoch === epoch ? lastProof : undefined;
      if (writtenNow && proof?.sha256 === hash) {
        // The save of an older page, whatever else was saved meanwhile.
        saved = { ...proof, time };
        this.setSavedFile(path, saved, written);
        this.store.setContent(path, text);
        return { status: "known" };
      }
      saved = newerSavedFile(saved, proof);
      if (saved?.sha256 === hash) {
        this.setSavedFile(path, saved, written);
        this.store.setContent(path, text);
        return { status: "known" };
      }
      const history = await this.readTextHistory(meta);
      const lastSaveAt =
        saved != null ? history.timeOfSeq(saved.seq) : undefined;
      if (
        writtenBefore != null &&
        // not if the last save has something newer, e.g. since the project was
        // on another host in between
        (lastSaveAt == null ||
          lastSaveAt <= writtenBefore.time + FILE_TIME_TOLERANCE_MS)
      ) {
        // If that was the save of an older page, it is what was in the file.
        const { sha256, time } = writtenBefore;
        if (proof?.sha256 === sha256) {
          saved = { ...proof, time };
        } else {
          const state = history.hadAt(sha256, time, {
            toleranceMs: OLD_PAGE_SAVE_MS,
          });
          if (state != null) saved = { sha256, epoch, time, ...state };
        }
      }
      // From a save after all, by a page that doesn't tell the host its
      // version? Such a save leaves a proof, but only a moment later. A file
      // with an older time than the last known save was put back with its old
      // time (a restored snapshot): its text was in the history then too.
      const savedAt =
        saved != null && saved === proof
          ? (history.timeOfSeq(saved.seq) ?? Infinity)
          : saved?.time;
      if (writtenNow || (!deleted && (savedAt == null || mtimeMs > savedAt))) {
        const state = history.hadAt(
          hash,
          mtimeMs,
          writtenNow
            ? // An older page can save an older version than somebody else did
              // just before, and later than it was typed.
              { toleranceMs: OLD_PAGE_SAVE_MS }
            : {
                afterSeq:
                  saved != null ? history.seqOfLastSave(saved) : undefined,
              },
        );
        if (state != null) {
          this.setSavedFile(
            path,
            { sha256: hash, epoch, time: Date.now(), ...state },
            written,
          );
          this.store.setContent(path, text);
          return { status: "known" };
        }
      }
      const found = history.findTakenIn(hash, saved);
      if (found != null) {
        this.recordTakenIn(path, {
          hash,
          text,
          epoch,
          time,
          written,
          ...found,
        });
        return { status: "taken", sha256: hash, ...found };
      }
      if (saved == null && opening) return { status: "none" };
      base = saved != null ? history.textOf(saved) : undefined;
      if (base == null) {
        const opened = this.openedUnknown.get(path);
        if (forPage) {
          // from now on it is up to this page, or to the timer of leaveToPage
          this.openedUnknown.delete(path);
        } else if (
          opened != null &&
          // The watcher can report a write from just before the file was
          // opened.
          (opened.sha256 === hash ||
            // A new change would replace what somebody typed meanwhile.
            (!deleted && history.typedAfter(opened.seq)))
        ) {
          // The next save keeps both texts.
          return { status: "unproven", sha256: hash };
        } else if (
          !noPage &&
          !deleted &&
          saved != null &&
          history.typedSince(saved)
        ) {
          // The same after a save of which the version isn't known.
          return { status: "unproven", sha256: hash };
        }
        if (this.leaveToPage(path, meta, forPage)) {
          return { status: "unproven", sha256: hash };
        }
        // Nobody can say which version was in the file. Then the text of the
        // file becomes the newest version; what was typed stays in the
        // history.
        unproven = true;
        base = history.current();
        if (base == null) return { status: "failed" };
      }
    }

    const change: ExternalChange = {
      patch: compressPatch(dmp.patch_make(base.text, text)),
      content: text,
      hash,
      deleted: !!deleted,
    };
    const entry = await this.appendPatch(
      meta,
      deleted ? "delete" : "change",
      change,
      {
        parents: base.heads,
        disk: {
          sha256: hash,
          ...(unproven || saved == null ? {} : { base: saved.sha256 }),
        },
      },
    );
    if (!entry) return { status: "failed" };
    this.recordTakenIn(path, {
      hash,
      text,
      epoch,
      time,
      written,
      ...entry,
    });
    this.emitEvent({ path, type: deleted ? "delete" : "change", change });
    return { status: "taken", sha256: hash, ...entry };
  }

  private recordTakenIn(
    path: string,
    {
      hash,
      text,
      epoch,
      time,
      written,
      entry,
      seq,
    }: {
      hash: string;
      text: string;
      epoch: number;
      time: number;
      written: WrittenFile | undefined;
      entry: PatchId;
      seq: number;
    },
  ): void {
    this.setSavedFile(
      path,
      { sha256: hash, epoch, seq, version: "entry", heads: [entry], time },
      written,
    );
    if (hash === DELETED) {
      this.store.markDeleted(path);
    } else {
      this.store.setContent(path, text);
    }
  }

  /**
   * Without a proven version only the page can keep both the text of the file
   * and that of the person who saves: it adds the one and then the other to
   * the history, in one step. Meanwhile nobody else may add the text of the
   * file, also if it changes again. If no page does it in time, e.g. since the
   * tab was closed, the file is taken in after all.
   */
  private leaveToPage(
    path: string,
    meta: WatchMeta,
    forPage: boolean | undefined,
  ): boolean {
    const left = this.leftToPage.get(path);
    if (!forPage) return left != null;
    if (left != null) clearTimeout(left);
    const timer = setTimeout(() => {
      this.leftToPage.delete(path);
      if (this.closed) return;
      this.takeIn(path, meta, { noPage: true }).catch((err) =>
        this.emit("error", err),
      );
    }, this.leftToPageMs);
    timer.unref?.();
    this.leftToPage.set(path, timer);
    return true;
  }

  // Text documents only: for structured ones the watcher works as before.
  private isTextMeta(meta?: WatchMeta): boolean {
    return (
      this.canInitMeta(meta) &&
      meta.doctype?.type === "string" &&
      !meta.doctype.patch_format
    );
  }

  private async withStream<T>(
    meta: { project_id: string; syncPath: string },
    fn: (stream: AStream<any>) => Promise<T>,
  ): Promise<T> {
    const string_id = this.syncStringId(meta);
    const stream = await this.getPatchWriter({
      project_id: meta.project_id,
      string_id,
      path: meta.syncPath,
    });
    try {
      return await fn(stream);
    } finally {
      if (!this.hasActivePathForStringId(string_id)) {
        this.closeStreamState(string_id);
      }
    }
  }

  // What the page that saved last says about its save (see file-proof.ts).
  private async readSavedFileProof(meta: {
    project_id: string;
    syncPath: string;
  }): Promise<SavedFile | undefined> {
    const checkpoints = await this.withStream(
      meta,
      async (stream) => await stream.getCheckpoints(),
    );
    const proof = readFileProof(checkpoints?.[SAVED_FILE_CHECKPOINT]);
    if (proof == null) return;
    const { sha256, epoch, seq } = proof;
    return { sha256, epoch, seq, version: "seq", time: 0 };
  }

  private async readTextHistory(meta: {
    project_id: string;
    syncPath: string;
  }): Promise<TextHistory> {
    return await this.withStream(meta, async (stream) => {
      const messages: HistoryMessage[] = [];
      for await (const { mesg, seq } of stream.getAll({
        timeout: HISTORY_TIMEOUT_MS,
      })) {
        messages.push({ mesg, seq });
      }
      return new TextHistory(messages);
    });
  }

  async recordLocalDelete(path: string): Promise<void> {
    let change: ExternalChange = { deleted: true, content: "", hash: "" };
    const meta = this.pathStates.get(path)?.meta;
    if (meta != null && this.isTextMeta(meta)) {
      try {
        await this.takeIn(path, meta, { deleted: true });
      } catch (err) {
        this.emit("error", err);
      }
      return;
    }
    const codec = this.resolveCodec(meta);
    try {
      const computed = await this.externalChange(
        path,
        async () => "",
        true,
        codec,
      );
      change = { ...computed, deleted: true };
    } catch {
      // at least do this:
      this.store.markDeleted(path);
    }
    // If we already know the meta for this path, append a delete patch immediately
    // so clients see the deletion even if the watcher event is delayed.
    if (process.env.SYNC_FS_DEBUG) {
      console.log("sync-fs recordLocalDelete", {
        path,
        hasMeta: meta != null,
      });
    }
    if (meta) {
      try {
        await this.appendPatch(meta, "delete", change);
      } catch (err) {
        this.emit("error", err);
      }
    }
  }

  /**
   * Indicate interest in a file. Ensures a directory watcher exists and is fresh.
   * If active is false, drops interest immediately. Resolves once a newly
   * created watcher has emitted "ready" so callers know the watch is armed.
   */
  async heartbeat(
    path: string,
    active: boolean = true,
    meta?: WatchMeta,
  ): Promise<void> {
    const dir = dirname(path);
    if (active) {
      this.counters.heartbeatActive += 1;
      const normalizedMeta = this.normalizeMeta(path, meta);
      const now = Date.now();
      const existingState = this.pathStates.get(path);
      const shouldReinitialize = this.shouldReinitializePath(
        existingState,
        normalizedMeta,
      );
      const previousStringId = existingState?.string_id;
      this.pathStates.set(path, {
        dir,
        lastHeartbeat: now,
        createdAt: existingState?.createdAt ?? now,
        meta: normalizedMeta,
        string_id: normalizedMeta?.string_id,
      });
      if (existingState == null) {
        this.markWatching(path, now);
      }
      if (
        previousStringId != null &&
        previousStringId !== normalizedMeta?.string_id &&
        !this.hasActivePathForStringId(previousStringId, path)
      ) {
        this.closeStreamState(previousStringId);
      }
      this.maxActivePathsObserved = Math.max(
        this.maxActivePathsObserved,
        this.pathStates.size,
      );
      this.enforceActivePathCap(path);
      let entry = this.watchers.get(dir);

      if (!entry?.paths.has(path) || shouldReinitialize) {
        const initialized = await this.initPathOnce(path, normalizedMeta);
        if (!initialized) {
          // A watcher without an authoritative Patchflow baseline can turn a
          // full disk file into an insertion and duplicate the document.
          // Leave the path unarmed; a later heartbeat will retry initialization.
          this.releasePath(path, "init-failed");
          return;
        }
      }

      if (!entry) {
        entry = await this.ensureWatcher(dir, path);
      }

      const currentState = this.pathStates.get(path);
      if (currentState == null) {
        if (entry.paths.size === 0) {
          this.closeWatcher(dir, "released-during-init");
        }
        if (!this.hasActivePathForStringId(normalizedMeta?.string_id, path)) {
          this.closeStreamState(normalizedMeta?.string_id);
        }
        return;
      }
      entry.paths.add(path);
    } else {
      this.counters.heartbeatInactive += 1;
      this.releasePath(path, "inactive");
    }
  }

  async reconcile(path: string, meta?: WatchMeta): Promise<void> {
    const normalizedMeta = this.normalizeMeta(path, meta);
    await this.initPathOnce(path, normalizedMeta);
  }

  private onFsEvent(
    dir: string,
    path: string,
    event: "add" | "change" | "unlink",
  ): void {
    const entry = this.watchers.get(dir);
    if (!entry || !entry.paths.has(path)) return;
    // Debounce per path to avoid rapid duplicate events
    if (this.debounceTimers.has(path)) {
      clearTimeout(this.debounceTimers.get(path)!);
    }
    const timer = setTimeout(
      async () => {
        this.debounceTimers.delete(path);
        const meta = this.pathStates.get(path)?.meta;
        if (meta != null && this.isTextMeta(meta)) {
          this.clearSuppress(path);
          try {
            await this.takeIn(path, meta, { deleted: event === "unlink" });
          } catch (err) {
            this.emit("error", err);
          }
          return;
        }
        const codec = this.resolveCodec(meta);
        if (event === "unlink") {
          try {
            const change = await this.externalChange(
              path,
              async () => "",
              true,
              codec,
            );
            const payload = { ...change, deleted: true };
            this.emitEvent({ path, type: "delete", change: payload });
            if (meta) {
              await this.appendPatch(meta, "delete", payload);
            }
          } catch (err) {
            this.emit("error", err);
          }
          return;
        }
        // add/change
        try {
          let preloaded: string | undefined;
          const marker = this.suppressOnce.get(path);
          if (marker != null) {
            if (Date.now() <= marker.until) {
              try {
                preloaded = await readWatchedFileUtf8(
                  path,
                  meta?.containmentBase,
                );
              } catch {
                preloaded = undefined;
              }
              if (preloaded != null && this.sha256(preloaded) === marker.hash) {
                // Exact-content echo from our own recent write.
                return;
              }
            }
            // Different content arrived while suppression marker was active:
            // treat this as an external mutation.
            this.clearSuppress(path);
          }
          const change = await this.externalChange(
            path,
            async () => {
              return (
                preloaded ??
                (await readWatchedFileUtf8(path, meta?.containmentBase))
              );
            },
            false,
            codec,
          );
          if (!change.deleted && !hasNonEmptyPatch(change.patch)) {
            return;
          }
          this.emitEvent({ path, type: "change", change });
          if (meta) {
            await this.appendPatch(meta, "change", change);
          }
        } catch (err) {
          this.emit("error", err);
        }
      },
      getWatchDebounceMs(this.pathStates.get(path)?.meta),
    );
    this.debounceTimers.set(path, timer);
  }

  private emitEvent(evt: WatchEvent): void {
    this.emit("event", evt);
  }

  // Reconstruct the current document value from the patch stream to seed the
  // snapshot store without emitting a bogus "initial" patch.
  private async shouldReconcileDiskOnInit(
    path: string,
    maxTimeMs: number,
  ): Promise<boolean> {
    if (!(maxTimeMs > 0)) {
      return true;
    }
    try {
      // lstat, not stat: a watched path swapped to a symlink must be treated
      // as "reconcile" and then refused by the no-follow read, never followed.
      const stats = await lstat(path);
      if (!stats.isFile()) {
        return true;
      }
      return Number(stats.mtimeMs) > maxTimeMs;
    } catch (err: any) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        return true;
      }
      this.emit("error", err);
      return true;
    }
  }

  private async loadDocViaSyncDoc({
    project_id,
    string_id,
    syncPath,
    doctype,
  }: {
    project_id: string;
    string_id: string;
    syncPath: string;
    doctype?: WatchMeta["doctype"];
  }): Promise<string | undefined> {
    const client = this.getConatClient();

    const commonOpts = {
      project_id,
      path: syncPath,
      string_id,
      // important to avoid any possible feedback loop
      noSaveToDisk: true,
      noAutosave: true,
      firstReadLockTimeout: 1,
    };

    const toArray = (val: unknown): string[] | undefined => {
      if (Array.isArray(val)) return val;
      if (val instanceof Set) return Array.from(val);
      return undefined;
    };

    const format = doctype?.patch_format;
    const opts = (doctype?.opts ?? {}) as Record<string, unknown>;
    const primaryKeys =
      toArray(
        (opts as { primary_keys?: unknown; primaryKeys?: unknown })
          .primary_keys,
      ) ??
      toArray(
        (opts as { primary_keys?: unknown; primaryKeys?: unknown }).primaryKeys,
      ) ??
      [];
    const stringCols =
      toArray(
        (opts as { string_cols?: unknown; stringCols?: unknown }).string_cols,
      ) ??
      toArray(
        (opts as { string_cols?: unknown; stringCols?: unknown }).stringCols,
      ) ??
      [];

    let doc: SyncDoc | undefined;
    try {
      if (format === 1 && primaryKeys.length > 0) {
        doc = client.sync.db({
          ...commonOpts,
          primary_keys: primaryKeys,
          string_cols: stringCols,
        });
      } else {
        doc = client.sync.string(commonOpts);
      }
      await new Promise<void>((resolve, reject) => {
        const onReady = () => {
          cleanup();
          resolve();
        };
        const onError = (err: unknown) => {
          cleanup();
          reject(err);
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `sync-fs document baseline timed out after ${this.docReadyTimeoutMs}ms: ${syncPath}`,
            ),
          );
        }, this.docReadyTimeoutMs);
        timer.unref?.();
        const cleanup = () => {
          clearTimeout(timer);
          doc?.removeListener("ready", onReady);
          doc?.removeListener("error", onError);
        };
        doc!.once("ready", onReady);
        doc!.once("error", onError);
      });
      const value = doc?.to_str();
      doc?.close?.();
      return value;
    } catch (err) {
      try {
        doc?.close?.();
      } catch {
        // ignore close errors
      }
      this.emit("error", err as Error);
    }

    return;
  }

  // Choose an appropriate codec for structured documents so we can compute
  // patches without falling back to text diffing.
  private resolveCodec(meta?: WatchMeta): DocCodec | undefined {
    const toArray = (val: unknown): string[] | undefined => {
      if (Array.isArray(val)) return val;
      if (val instanceof Set) return Array.from(val);
      return undefined;
    };
    const format = meta?.doctype?.patch_format;
    if (format !== 1) return;
    const opts = (meta?.doctype?.opts ?? {}) as Record<string, unknown>;
    const primaryKeys = toArray(
      (opts as any).primary_keys ?? (opts as any).primaryKeys,
    );
    const stringCols =
      toArray((opts as any).string_cols ?? (opts as any).stringCols) ?? [];
    if (!primaryKeys || primaryKeys.length === 0) {
      return;
    }
    const type = meta?.doctype?.type ?? "";
    if (typeof type === "string" && type.toLowerCase().includes("immer")) {
      return createImmerDbCodec({
        primaryKeys,
        stringCols,
      });
    }
    return createDbCodec({
      primaryKeys,
      stringCols,
    });
  }

  // Run fn with `path` busy: its snapshot is in use (being rebuilt, read
  // or diffed), so no process may prune it, even if the path is released
  // meanwhile. Shared with other processes through `watching`.
  private async withBusyPath<T>(
    path: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const n = this.busyPaths.get(path) ?? 0;
    this.busyPaths.set(path, n + 1);
    if (n === 0 && !this.pathStates.has(path)) {
      this.markWatching(path, Date.now());
    }
    try {
      return await fn();
    } finally {
      const left = (this.busyPaths.get(path) ?? 1) - 1;
      if (left > 0) {
        this.busyPaths.set(path, left);
      } else {
        this.busyPaths.delete(path);
        if (!this.pathStates.has(path)) {
          this.unmarkWatching(path);
        }
      }
    }
  }

  // store.handleExternalChange, with the path busy meanwhile.
  private async externalChange(
    path: string,
    loader: () => Promise<string>,
    deleted?: boolean,
    codec?: DocCodec,
    forceDiff?: boolean,
  ): Promise<ExternalChange> {
    return await this.withBusyPath(path, () =>
      this.store.handleExternalChange(path, loader, deleted, codec, forceDiff),
    );
  }

  // Shared with other processes through the store, so that their snapshot
  // pruning leaves our watched paths alone. Failures only delay that sharing
  // until the next refresh; they must not break watching.
  private markWatching(path: string, now: number): void {
    try {
      this.store.markWatching(this.clientId, path, now);
    } catch (err) {
      logger.warn("sync-fs unable to record watched path", {
        path,
        err: `${err}`,
      });
    }
  }

  private unmarkWatching(path?: string): void {
    try {
      this.store.unmarkWatching(this.clientId, path);
    } catch (err) {
      logger.debug("sync-fs unable to forget watched path", {
        path,
        err: `${err}`,
      });
    }
  }

  /**
   * Delete the stored snapshots of paths that are not watched and have not
   * been updated for snapshotTtlMs. Every new watch replaces the snapshot from
   * the patch stream first (initPath), so they would never be read again;
   * without this the store kept every file ever opened on the host.
   */
  pruneSnapshots = async (): Promise<number> => {
    if (this.snapshotPruneRunning || this.closed) return 0;
    this.snapshotPruneRunning = true;
    let total = 0;
    try {
      this.store.pruneSavedFiles(Date.now() - SAVED_FILE_TTL_MS);
      // Other processes using the same store (the ACP worker) refresh their
      // watches on the same schedule; one not seen for three intervals died.
      const watchedSince = Date.now() - 3 * this.snapshotPruneIntervalMs;
      this.store.refreshWatching({
        owner: this.clientId,
        paths: new Set([...this.pathStates.keys(), ...this.busyPaths.keys()]),
        expireBefore: watchedSince,
      });
      while (!this.closed) {
        const keep = new Set([
          ...this.pathStates.keys(),
          ...this.initInFlight.keys(),
          ...this.busyPaths.keys(),
        ]);
        const { deleted, more } = this.store.pruneSnapshots({
          olderThan: Date.now() - this.snapshotTtlMs,
          keep,
          watchedSince,
          maxRows: SNAPSHOT_PRUNE_BATCH,
          maxBytes: SNAPSHOT_PRUNE_BATCH_BYTES,
        });
        total += deleted;
        if (!more || deleted === 0) break;
        await new Promise((resolve) =>
          setTimeout(resolve, SNAPSHOT_PRUNE_PAUSE_MS),
        );
      }
    } catch (err) {
      logger.warn("sync-fs snapshot prune failed", { err: `${err}` });
    } finally {
      this.snapshotPruneRunning = false;
    }
    if (total > 0) {
      logger.debug("sync-fs pruned unwatched snapshots", { deleted: total });
    }
    return total;
  };

  private pruneStale = (): void => {
    const now = Date.now();
    let staleReleased = 0;
    for (const [path, state] of [...this.pathStates.entries()]) {
      if (now - state.lastHeartbeat <= this.heartbeatTtlMs) continue;
      staleReleased += 1;
      this.counters.stalePrunes += 1;
      this.releasePath(path, "stale");
    }
    for (const [dir, entry] of [...this.watchers.entries()]) {
      if (entry.paths.size === 0) {
        this.closeWatcher(dir, "empty");
      }
    }
    if (staleReleased > 0) {
      logger.debug("sync-fs pruned stale paths", {
        staleReleased,
        activePaths: this.pathStates.size,
        activeDirs: this.watchers.size,
        patchWriters: this.patchWriters.size,
      });
    }
  };

  private async ensureWatcher(dir: string, path: string): Promise<WatchEntry> {
    const existing = this.watchers.get(dir);
    if (existing) {
      return existing;
    }
    const inflight = this.watcherInFlight.get(dir);
    if (inflight) {
      return await inflight;
    }

    const create = (async () => {
      const watcher = chokidarWatch(dir, {
        depth: 0,
        ignoreInitial: true,
        followSymlinks: false,
        ignorePermissionErrors: true,
        awaitWriteFinish: {
          stabilityThreshold: 200,
          pollInterval: 100,
        },
      });
      const stopTrackingWatcher = trackBackendWatcher({
        source: "backend:sandbox/sync-fs-service",
        type: "chokidar",
        path: dir,
        info: {
          depth: 0,
          ignoreInitial: true,
          stabilityThreshold: 200,
          pollInterval: 100,
        },
      });
      const entry: WatchEntry = {
        watcher,
        paths: new Set(),
        stopTrackingWatcher,
      };
      this.watchers.set(dir, entry);
      this.counters.watcherStarts += 1;

      const ready = new Promise<void>((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          fn();
        };
        watcher.once("ready", () => settle(resolve));
        watcher.once("error", (err) => settle(() => reject(err)));
      });

      if (process.env.SYNC_FS_DEBUG) {
        console.log("sync-fs heartbeat: start watcher", { dir, path });
      }

      watcher.on("add", (p) => this.onFsEvent(dir, p, "add"));
      watcher.on("change", (p) => this.onFsEvent(dir, p, "change"));
      watcher.on("unlink", (p) => this.onFsEvent(dir, p, "unlink"));
      watcher.on("error", (err) => {
        this.emit("error", err);
      });

      try {
        await ready;
        return entry;
      } catch (err) {
        // Ensure partially-created entries are not leaked on startup errors.
        if (this.watchers.get(dir) === entry) {
          this.closeWatcher(dir, "startup-error");
        } else {
          stopTrackingWatcher?.();
          watcher.close();
        }
        throw err;
      }
    })();

    this.watcherInFlight.set(dir, create);
    try {
      return await create;
    } finally {
      if (this.watcherInFlight.get(dir) === create) {
        this.watcherInFlight.delete(dir);
      }
    }
  }

  getDebugStats({ topN = 8 }: { topN?: number } = {}) {
    const top = Math.max(1, topN);
    const now = Date.now();
    const dirCounts = new Map<string, number>();
    for (const state of this.pathStates.values()) {
      dirCounts.set(state.dir, (dirCounts.get(state.dir) ?? 0) + 1);
    }
    return {
      activeDirs: this.watchers.size,
      activePaths: this.pathStates.size,
      patchWriters: this.patchWriters.size,
      streamInfoEntries: this.streamInfo.size,
      debounceTimers: this.debounceTimers.size,
      suppressMarkers: this.suppressOnce.size,
      heartbeatTtlMs: this.heartbeatTtlMs,
      pruneIntervalMs: this.pruneIntervalMs,
      maxActivePaths: this.maxActivePaths,
      maxActivePathsObserved: this.maxActivePathsObserved,
      counters: {
        ...this.counters,
        ...this.store.getDebugStats(),
      },
      releasesByReasonTop: Object.entries(this.releasesByReason)
        .sort((a, b) => b[1] - a[1])
        .slice(0, top)
        .map(([reason, count]) => ({ reason, count })),
      activePathsTop: [...this.pathStates.entries()]
        .map(([path, state]) => ({
          path,
          string_id: state.string_id,
          ageMs: Math.max(0, now - state.createdAt),
          idleMs: Math.max(0, now - state.lastHeartbeat),
        }))
        .sort((a, b) => b.idleMs - a.idleMs)
        .slice(0, top),
      activeDirsTop: Array.from(dirCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, top)
        .map(([dir, paths]) => ({ dir, paths })),
      recentReleases: this.recentReleases.slice(0, top),
    };
  }

  private async appendPatch(
    meta: WatchMeta,
    type: "change" | "delete",
    change: ExternalChange,
    {
      expectedHeads,
      parents: givenParents,
      disk,
    }: {
      expectedHeads?: PatchId[];
      // the version that the change was made from, if not the newest one
      parents?: PatchId[];
      // what was in the file, see TextHistory.findTakenIn
      disk?: { sha256: string; base?: string };
    } = {},
  ): Promise<{ entry: PatchId; seq: number } | false> {
    if (this.closed) {
      return false;
    }
    if (!this.canInitMeta(meta)) return false;
    const syncPath = meta.syncPath;
    if (process.env.SYNC_FS_DEBUG) {
      console.log("sync-fs appendPatch start", {
        syncPath,
        type,
      });
    }
    const string_id = this.syncStringId(meta);
    const { heads, maxVersion, maxTimeMs } = await this.getStreamHeads({
      project_id: meta.project_id,
      string_id,
      path: syncPath,
      requireComplete: expectedHeads != null,
    });
    if (expectedHeads != null && !this.samePatchIds(expectedHeads, heads)) {
      // The patch was computed against a filesystem baseline established from
      // different stream heads. Applying it now can duplicate the entire file.
      return false;
    }
    const parents = givenParents ?? heads;
    const parentMaxMs = Math.max(
      ...(parents.length > 0
        ? parents.map((t) => this.timeMs(t))
        : [maxTimeMs]),
      // later than everything it is merged with
      ...(givenParents != null ? [maxTimeMs] : []),
    );
    const timeMs = Math.max(Date.now(), parentMaxMs + 1);
    const time = encodePatchId(timeMs, this.clientId);
    const version = Math.max(maxVersion, 0) + 1;
    const obj: any = {
      string_id,
      project_id: meta.project_id,
      path: syncPath,
      time,
      wall: timeMs,
      user_id: 0,
      is_snapshot: false,
      parents,
      version,
      file: true,
    };
    if (type === "delete") {
      obj.meta = { deleted: true };
      obj.patch = JSON.stringify(change.patch ?? []);
    } else {
      obj.meta = change.deleted ? { deleted: true } : undefined;
      obj.patch = JSON.stringify(change.patch ?? []);
    }
    if (disk != null) {
      obj.meta = { ...obj.meta, disk };
    }
    if (meta.doctype?.patch_format) {
      obj.format = meta.doctype.patch_format;
    }
    try {
      const writer = await this.getPatchWriter({
        project_id: meta.project_id,
        string_id,
        path: syncPath,
      });
      if (process.env.SYNC_FS_DEBUG) {
        console.log("sync-fs appendPatch publish", {
          type,
          parents,
          time,
          version,
        });
      }
      const headers =
        typeof meta.history_epoch === "number" &&
        Number.isFinite(meta.history_epoch)
          ? { history_epoch: meta.history_epoch }
          : undefined;
      const { seq } = await writer.publish(
        obj,
        headers != null ? { headers } : undefined,
      );
      if (this.closed) {
        return false;
      }
      this.store.setFsHead({
        string_id,
        time,
        version,
        formatVersion: STREAM_HEAD_FORMAT_VERSION,
      });
      this.updateStreamInfo(string_id, obj, seq);
      if (process.env.SYNC_FS_DEBUG) {
        console.log("sync-fs appendPatch", {
          path: meta.syncPath,
          type,
          time,
          version,
          parents,
        });
      }
      return { entry: time, seq };
    } catch (err) {
      if (process.env.SYNC_FS_DEBUG) {
        console.log("sync-fs appendPatch error", err);
      }
      this.emit("error", err);
      return false;
    }
  }

  private samePatchIds(left: PatchId[], right: PatchId[]): boolean {
    if (left.length !== right.length) return false;
    const a = [...left].sort(comparePatchId);
    const b = [...right].sort(comparePatchId);
    return a.every((value, index) => value === b[index]);
  }

  private async getPatchWriter({
    project_id,
    string_id,
    path,
  }: {
    project_id: string;
    string_id: string;
    path: string;
  }): Promise<AStream<any>> {
    const cached = this.patchWriters.get(string_id);
    if (cached) return cached;
    const writer = new AStream({
      name: patchesStreamName({ path }),
      project_id,
      client: this.getConatClient(),
      noInventory: true,
      noAutosave: true,
    });
    this.patchWriters.set(string_id, writer);
    return writer;
  }

  private updateStreamInfo(string_id: string, patch: any, seq: number): void {
    const cached = this.store.getFsHead(string_id);
    const persisted =
      cached?.formatVersion === STREAM_HEAD_FORMAT_VERSION ? cached : undefined;
    let info: StreamInfo = this.streamInfo.get(string_id) ?? {
      heads: new Set<PatchId>(
        (persisted?.heads ?? [])
          .map((h) => this.normalizePatchId(h))
          .filter((h): h is PatchId => !!h),
      ),
      maxVersion: persisted?.version ?? 0,
      maxTimeMs: (() => {
        const t = this.normalizePatchId((persisted as any)?.time);
        return t ? this.timeMs(t) : 0;
      })(),
      lastSeq: persisted?.lastSeq,
    };
    info = {
      heads: new Set<PatchId>(
        [...info.heads]
          .map((h) => this.normalizePatchId(h))
          .filter((h): h is PatchId => !!h),
      ),
      maxVersion: info.maxVersion ?? 0,
      maxTimeMs:
        info.maxTimeMs ??
        this.timeMs(this.normalizePatchId((persisted as any)?.time)),
      lastSeq: info.lastSeq,
    };
    info.lastSeq = seq;
    // A snapshot is another representation of an existing patch. It is not a
    // new causal patch and must not resurrect that old patch as a stream head.
    if (patch.is_snapshot) {
      this.streamInfo.set(string_id, info);
      this.persistStreamInfo(string_id, info);
      return;
    }
    const parentIds = Array.isArray(patch.parents)
      ? patch.parents
          .map((t: any) => this.normalizePatchId(t))
          .filter((t): t is PatchId => !!t)
      : [];
    for (const t of parentIds) info.heads.delete(t);
    const tId = this.normalizePatchId(patch.time);
    if (tId) {
      info.heads.add(tId);
      info.maxTimeMs = Math.max(info.maxTimeMs, this.timeMs(tId));
    }
    if (typeof patch.version === "number") {
      info.maxVersion = Math.max(info.maxVersion, patch.version);
    }
    this.streamInfo.set(string_id, info);
    this.persistStreamInfo(string_id, info);
  }

  private persistStreamInfo(string_id: string, info: StreamInfo): void {
    const latest =
      [...info.heads].sort(comparePatchId).pop() ??
      encodePatchId(info.maxTimeMs || Date.now(), this.clientId);
    this.store.setFsHead({
      string_id,
      time: latest,
      version: info.maxVersion,
      heads: [...info.heads],
      lastSeq: info.lastSeq,
      formatVersion: STREAM_HEAD_FORMAT_VERSION,
    });
  }

  private getConatClient() {
    if (!this.conatClient) {
      this.conatClient = conat();
    }
    return this.conatClient;
  }

  private normalizePatchId(id: any): PatchId | undefined {
    if (typeof id === "string") return id;
    if (typeof id === "number" && Number.isFinite(id)) {
      return legacyPatchId(id);
    }
    return undefined;
  }

  private timeMs(id?: PatchId): number {
    if (!id) return 0;
    try {
      return decodePatchId(id).timeMs;
    } catch {
      return 0;
    }
  }

  private async getStreamHeads({
    project_id,
    string_id,
    path,
    requireComplete = false,
  }: {
    project_id: string;
    string_id: string;
    path: string;
    requireComplete?: boolean;
  }): Promise<{
    heads: PatchId[];
    maxVersion: number;
    maxTimeMs: number;
  }> {
    const writer = await this.getPatchWriter({ project_id, string_id, path });
    const cached = this.store.getFsHead(string_id);
    const persisted =
      cached?.formatVersion === STREAM_HEAD_FORMAT_VERSION ? cached : undefined;
    let info: StreamInfo = this.streamInfo.get(string_id) ?? {
      heads: new Set<PatchId>(
        (persisted?.heads ?? [])
          .map((h) => this.normalizePatchId(h))
          .filter((h): h is PatchId => !!h),
      ),
      maxVersion: persisted?.version ?? 0,
      maxTimeMs: (() => {
        const t = this.normalizePatchId((persisted as any)?.time);
        return t ? this.timeMs(t) : 0;
      })(),
      lastSeq: persisted?.lastSeq,
    };
    // Normalize legacy entries that may still be in-memory.
    info = {
      heads: new Set<PatchId>(
        [...info.heads]
          .map((h) => this.normalizePatchId(h))
          .filter((h): h is PatchId => !!h),
      ),
      maxVersion: info.maxVersion ?? 0,
      maxTimeMs:
        info.maxTimeMs ??
        this.timeMs(this.normalizePatchId((persisted as any)?.time)),
      lastSeq: info.lastSeq,
    };
    const infoBeforeRead: StreamInfo = {
      heads: new Set(info.heads),
      maxVersion: info.maxVersion,
      maxTimeMs: info.maxTimeMs,
      lastSeq: info.lastSeq,
    };
    // If we don't have any heads persisted yet, rebuild from the beginning so
    // we don't publish an orphaned head with empty parents.
    const start_seq =
      info.heads.size === 0 || info.lastSeq == null
        ? undefined
        : info.lastSeq + 1;
    let sawUpdatesSinceLastSeq = false;
    const snapshotCandidates = new Set<PatchId>();
    const nonSnapshotPatchIds = new Set<PatchId>();
    const nonSnapshotParentIds = new Set<PatchId>();
    if (process.env.SYNC_FS_DEBUG) {
      console.log("sync-fs getStreamHeads start", { string_id, start_seq });
    }
    try {
      for await (const { mesg, seq } of writer.getAll({
        timeout: 15000,
        start_seq,
      })) {
        sawUpdatesSinceLastSeq = true;
        const p: any = mesg;
        if (typeof seq === "number") info.lastSeq = seq;
        const tId = this.normalizePatchId(p.time);
        if (p.is_snapshot) {
          if (tId) snapshotCandidates.add(tId);
          continue;
        }
        const parentIds = Array.isArray(p.parents)
          ? p.parents
              .map((t: any) => this.normalizePatchId(t))
              .filter((t): t is PatchId => !!t)
          : [];
        for (const t of parentIds) {
          nonSnapshotParentIds.add(t);
          info.heads.delete(t);
        }
        if (tId) {
          nonSnapshotPatchIds.add(tId);
          info.heads.add(tId);
          info.maxTimeMs = Math.max(info.maxTimeMs, this.timeMs(tId));
        }
        if (typeof p.version === "number") {
          info.maxVersion = Math.max(info.maxVersion, p.version);
        }
      }
    } catch (err) {
      if (process.env.SYNC_FS_DEBUG) {
        console.log("sync-fs getStreamHeads error", err);
      }
      if (requireComplete) {
        // AStream.getAll() throws rather than returning incomplete history.
        // During initialization, do not reinterpret a failed authoritative
        // read as an empty stream: that can turn the entire disk file into an
        // insertion against live history.
        throw err;
      }
      // Established watchers retain their last known causal state on a
      // transient incremental refresh failure.
      this.streamInfo.set(string_id, infoBeforeRead);
      return {
        heads: [...infoBeforeRead.heads],
        maxVersion: infoBeforeRead.maxVersion,
        maxTimeMs: infoBeforeRead.maxTimeMs,
      };
    }
    // A full read can begin at a Patchflow snapshot checkpoint. In that case
    // the snapshot stands in for omitted history and is a head only when no
    // loaded patch replaces it or descends directly from it. During an
    // incremental read the existing state already accounts for the original
    // patch, so snapshots never alter causal heads.
    if (start_seq === undefined) {
      for (const snapshotId of snapshotCandidates) {
        if (
          !nonSnapshotPatchIds.has(snapshotId) &&
          !nonSnapshotParentIds.has(snapshotId)
        ) {
          info.heads.add(snapshotId);
          info.maxTimeMs = Math.max(info.maxTimeMs, this.timeMs(snapshotId));
        }
      }
    }
    // If we resumed from a persisted lastSeq, saw no newer updates, and can no
    // longer load that persisted seq, then the underlying persist stream was
    // reset (e.g. sqlite deleted). Drop stale heads/version so the next write
    // starts a fresh lineage instead of appending orphan patches.
    if (
      start_seq !== undefined &&
      !sawUpdatesSinceLastSeq &&
      info.lastSeq != null
    ) {
      const hasPersistedSeq = await this.streamHasSeq(writer, info.lastSeq);
      if (!hasPersistedSeq) {
        if (process.env.SYNC_FS_DEBUG) {
          console.log("sync-fs getStreamHeads reset-detected", {
            string_id,
            lastSeq: info.lastSeq,
          });
        }
        info = {
          heads: new Set<PatchId>(),
          maxVersion: 0,
          maxTimeMs: 0,
          lastSeq: undefined,
        };
      }
    }
    // If we still have no heads but saw versions, fallback to full replay once.
    if (
      info.heads.size === 0 &&
      info.maxVersion > 0 &&
      start_seq !== undefined
    ) {
      if (process.env.SYNC_FS_DEBUG) {
        console.log("sync-fs getStreamHeads retry from start", { string_id });
      }
      return this.getStreamHeads({
        project_id,
        string_id,
        path,
        requireComplete,
      });
    }
    if (process.env.SYNC_FS_DEBUG) {
      console.log("sync-fs getStreamHeads done", {
        string_id,
        heads: info.heads.size,
        maxVersion: info.maxVersion,
      });
    }
    this.streamInfo.set(string_id, info);
    this.persistStreamInfo(string_id, info);
    return {
      heads: [...info.heads],
      maxVersion: info.maxVersion,
      maxTimeMs: info.maxTimeMs,
    };
  }

  private async streamHasSeq(
    writer: AStream<any>,
    seq: number,
  ): Promise<boolean> {
    try {
      return (await writer.get(seq, { timeout: 2000 })) != null;
    } catch {
      return false;
    }
  }
}
