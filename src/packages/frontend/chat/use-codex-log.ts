import { delay } from "awaiting";
import type { SiteFundedTurnUsageWarning } from "@cocalc/util/ai/site-funded-codex";
import { latestUsageWarning } from "./usage-warning";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import LRUCache from "lru-cache";
import { appendStreamMessages } from "@cocalc/chat";
import type {
  AcpStreamMessage,
  AcpTurnPhase,
} from "@cocalc/conat/ai/acp/types";
import type { DStream } from "@cocalc/conat/sync/dstream";
import {
  acquireSharedProjectDStream,
  type SharedProjectDStreamRelease,
} from "@cocalc/frontend/conat/project-dstream";
import type { RegisteredReconnectResource } from "@cocalc/frontend/conat/reconnect-coordinator";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { LiveLogReplay } from "./live-log-replay";
import type { LiveLogRanges } from "./live-log-replay";
import { canCacheActivityLog } from "./log-cache-budget";
import {
  logFetchDelay,
  noteLogFetchFailure,
  noteLogFetchSuccess,
} from "./log-fetch-backoff";

// Backend batches live ACP log pubsub at 100ms and AKV persistence at 250ms in
// lite/hub/acp.ts. We delay the initial AKV fetch to let the first persisted
// batch land, so mid-turn openings still see early events. If the backend
// cadence changes, update this constant too.
const LOG_PERSIST_THROTTLE_MS = 250;
const LIVE_LOG_FLUSH_MS = 1000;
const LIVE_ACTIVITY_STATUS_FLUSH_MS = 1000;
const LIVE_STREAM_STALE_AFTER_MS = 30_000;
const LIVE_STREAM_WATCHDOG_INTERVAL_MS = 10_000;
// A live subscription can stay "connected" yet miss updates (seen right after
// a browser reconnect), and a turn's inline transcript then stays frozen until
// the agent next writes, or the 30s watchdog. The preview stream is small and
// quiet while a tool runs, so while a turn is generating, a quiet spell this
// long cheaply asks for anything after the last received message.
const LIVE_PREVIEW_CATCH_UP_MS = 4_000;
const RECENT_ACTIVITY_LOG_CACHE_SIZE = 5;
const RECENT_PREVIEW_LOG_CACHE_SIZE = 20;

type RecentLogCacheEntry = {
  events: any[];
  // Exact consumed DStream transport ranges, not AcpStreamMessage.seq.
  liveStreamRanges?: LiveLogRanges;
  liveStreamName?: string;
  // the persist instance those ranges came from: an ephemeral stream that
  // has since been recreated numbers its messages anew
  liveStreamInstance?: string | null;
};

const recentActivityLogCache = new LRUCache<string, RecentLogCacheEntry>({
  max: RECENT_ACTIVITY_LOG_CACHE_SIZE,
  ttl: 5 * 60_000,
});
const recentPreviewLogCache = new LRUCache<string, RecentLogCacheEntry>({
  max: RECENT_PREVIEW_LOG_CACHE_SIZE,
  ttl: 5 * 60_000,
});

function getRecentLogCacheEntry(
  cacheKey: string | undefined,
  projection: boolean,
): RecentLogCacheEntry | undefined {
  if (!cacheKey) return undefined;
  return (projection ? recentPreviewLogCache : recentActivityLogCache).get(
    cacheKey,
  );
}

function cachedLiveStreamRanges(
  cached: RecentLogCacheEntry | undefined,
  liveLogStream: string | null | undefined,
): LiveLogRanges | undefined {
  return cached != null && cached.liveStreamName === liveLogStream
    ? cached.liveStreamRanges
    : undefined;
}

export interface CodexLogOptions {
  projectId?: string;
  logStore?: string | null;
  logKey?: string | null;
  logSubject?: string | null;
  liveLogStream?: string | null;
  // The stream is a complete derived view and must not be merged with the
  // differently shaped persisted raw activity log while it is live.
  liveStreamIsProjection?: boolean;
  generating?: boolean;
  enabled?: boolean;
}

export interface CodexLogResult {
  events: any[] | null | undefined;
  hasLogRef: boolean;
  deleteLog: () => Promise<void>;
  liveStatus: CodexLiveLogStatus;
  loadState: CodexPersistedLogLoadState;
  loadError?: string;
}

export interface CodexLiveActivityStatusOptions {
  projectId?: string;
  logSubject?: string | null;
  liveLogStream?: string | null;
  enabled?: boolean;
}

export interface CodexLiveActivityStatusResult {
  lastActivityAtMs?: number;
  liveStatus: CodexLiveLogStatus;
  activeDescendantThreadIds: string[];
  /** The turn's notice that the account is near an included-AI limit. */
  usageWarning?: SiteFundedTurnUsageWarning;
  /** What the turn is doing; undefined if its host does not report it. */
  phase?: AcpTurnPhase;
}

export type CodexLiveLogStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type CodexPersistedLogLoadState =
  | "idle"
  | "loading"
  | "loaded"
  | "error";

function recentLogCacheKey({
  projectId,
  logStore,
  logKey,
}: {
  projectId?: string;
  logStore?: string | null;
  logKey?: string | null;
}): string | undefined {
  if (!projectId || !logStore || !logKey) return undefined;
  return `${projectId}:${logStore}:${logKey}`;
}

function recentLogCachePrefix({
  projectId,
  logStore,
  logKey,
}: {
  projectId?: string;
  logStore?: string | null;
  logKey?: string | null;
}): string | undefined {
  if (!projectId || !logStore || !logKey) return undefined;
  return `${projectId}:${logStore}:${logKey}`;
}

function getEventTime(evt: any): number | undefined {
  const value = evt?.time;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeIncomingLogPayload(payload: any): any[] {
  if (Array.isArray(payload)) {
    return payload.filter(Boolean);
  }
  return payload ? [payload] : [];
}

function normalizeLiveStreamEvent(event: AcpStreamMessage): AcpStreamMessage {
  if (getEventTime(event) != null) {
    return event;
  }
  return {
    ...event,
    time: Date.now(),
  };
}

function normalizeLiveStreamPayload(
  payload: AcpStreamMessage | AcpStreamMessage[] | null | undefined,
): AcpStreamMessage[] {
  return normalizeIncomingLogPayload(payload).map(normalizeLiveStreamEvent);
}

function updateActiveSubagentThreads(
  active: Map<string, boolean>,
  events: readonly AcpStreamMessage[],
): boolean {
  let changed = false;
  for (const message of events) {
    if (message.type !== "event" || message.event.type !== "subagent") {
      continue;
    }
    const isActive =
      message.event.state === "pending" || message.event.state === "running";
    if (isActive) {
      if (active.get(message.event.threadId) !== true) {
        active.set(message.event.threadId, true);
        changed = true;
      }
    } else if (active.delete(message.event.threadId)) {
      changed = true;
    }
  }
  return changed;
}

function latestTurnPhase(
  events: readonly AcpStreamMessage[],
): AcpTurnPhase | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const message = events[i];
    if (message.type !== "event" || message.event.type !== "turn_phase")
      continue;
    const { phase } = message.event;
    // A newer host may report a phase this page does not know.
    return phase === "tool" || phase === "compacting" ? phase : "working";
  }
}

function activeSubagentThreadIds(active: Map<string, boolean>): string[] {
  return [...active]
    .filter(([, isActive]) => isActive)
    .map(([threadId]) => threadId)
    .sort();
}

export function getLatestEventTimeFromEvents(
  events: Array<{ time?: number } | null | undefined>,
): number | undefined {
  let latest: number | undefined;
  for (const evt of events) {
    const time = getEventTime(evt);
    if (time == null) continue;
    if (latest == null || time > latest) {
      latest = time;
    }
  }
  return latest;
}

function isDStreamLiveConnected(stream: DStream<any>): boolean {
  return (
    typeof stream.getRecoveryState !== "function" ||
    stream.getRecoveryState() === "ready"
  );
}

function useLiveStreamWatchdog({
  enabled,
  identity,
  lastReceiptAtRef,
  reconnectResourceRef,
  reason,
}: {
  enabled: boolean;
  identity?: string | null;
  lastReceiptAtRef: MutableRefObject<number>;
  reconnectResourceRef: MutableRefObject<RegisteredReconnectResource | null>;
  reason: string;
}) {
  const lastProbeAtRef = useRef(0);

  useEffect(() => {
    lastReceiptAtRef.current = Date.now();
    lastProbeAtRef.current = 0;
    if (!enabled || !identity) return;

    const timer = setInterval(() => {
      const now = Date.now();
      if (now - lastReceiptAtRef.current < LIVE_STREAM_STALE_AFTER_MS) {
        return;
      }
      if (now - lastProbeAtRef.current < LIVE_STREAM_STALE_AFTER_MS) {
        return;
      }
      lastProbeAtRef.current = now;
      reconnectResourceRef.current?.requestReconnect({
        force: true,
        reason,
        resetBackoff: true,
      });
    }, LIVE_STREAM_WATCHDOG_INTERVAL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [enabled, identity, lastReceiptAtRef, reason, reconnectResourceRef]);
}

function getSeqKey(evt: any): number | string | undefined {
  return typeof evt?.seq === "number" || typeof evt?.seq === "string"
    ? evt.seq
    : undefined;
}

function isSeqStrictlyIncreasing(
  previous: number | string,
  next: number | string,
): boolean {
  if (typeof previous === "number" && typeof next === "number") {
    return next > previous;
  }
  if (typeof previous === "string" && typeof next === "string") {
    return next.localeCompare(previous) > 0;
  }
  return false;
}

function canAppendWithoutDedup(existing: any[] | null, batch: any[]): boolean {
  if (!batch.length) return true;
  let previous = existing?.length
    ? getSeqKey(existing[existing.length - 1])
    : undefined;
  for (const evt of batch) {
    const seq = getSeqKey(evt);
    if (seq == null) return false;
    if (previous != null && !isSeqStrictlyIncreasing(previous, seq)) {
      return false;
    }
    previous = seq;
  }
  return true;
}

/**
 * Fetch Codex/ACP logs from AKV and live stream from conat during generation.
 * Resets state when the log key changes so logs don't bleed across turns.
 */
export function useCodexLog({
  projectId,
  logStore,
  logKey,
  logSubject,
  liveLogStream,
  liveStreamIsProjection = false,
  generating,
  enabled = true,
}: CodexLogOptions): CodexLogResult {
  const hasLogRef = Boolean(logStore && logKey);
  const cacheKey = recentLogCacheKey({
    projectId,
    logStore,
    logKey,
  });
  const cachePrefix = recentLogCachePrefix({
    projectId,
    logStore,
    logKey,
  });

  const [fetchedLog, setFetchedLog] = useState<any[] | null>(() => {
    return (
      getRecentLogCacheEntry(cacheKey, liveStreamIsProjection)?.events ?? null
    );
  });
  const [akvLoaded, setAkvLoaded] = useState<boolean>(false);
  const [loadState, setLoadState] = useState<CodexPersistedLogLoadState>(() =>
    getRecentLogCacheEntry(cacheKey, liveStreamIsProjection)?.events.length
      ? "loaded"
      : "idle",
  );
  const [loadError, setLoadError] = useState<string | undefined>();
  const [{ events: liveLog, ranges: appliedLiveRanges }, setLiveLogState] =
    useState<{
      events: any[];
      ranges?: LiveLogRanges;
    }>(() => {
      const cached = getRecentLogCacheEntry(cacheKey, liveStreamIsProjection);
      return {
        events: cached?.events ?? [],
        ranges: cachedLiveStreamRanges(cached, liveLogStream),
      };
    });
  // Keep consumed ranges paired with the exact log version they describe.
  // A buffered receipt must not be cached as applied before its text is flushed.
  const setLiveLog = useCallback(
    (events: any[] | ((previous: any[]) => any[]), ranges?: LiveLogRanges) => {
      setLiveLogState((previous) => ({
        events: typeof events === "function" ? events(previous.events) : events,
        ranges,
      }));
    },
    [],
  );
  const [liveStatus, setLiveStatus] = useState<CodexLiveLogStatus>("idle");
  const [liveReconnectToken, setLiveReconnectToken] = useState(0);
  const liveBufferRef = useRef<any[]>([]);
  const liveFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveConnectedRef = useRef<boolean>(false);
  const liveStreamRef = useRef<DStream<
    AcpStreamMessage | AcpStreamMessage[]
  > | null>(null);
  const liveReplayRef = useRef(new LiveLogReplay(appliedLiveRanges));
  const reconnectResourceRef = useRef<RegisteredReconnectResource | null>(null);
  const lastLiveReceiptAtRef = useRef(Date.now());
  const mountedRef = useRef<boolean>(true);
  const hasLiveSource =
    generating === true && Boolean(projectId && (liveLogStream || logSubject));
  const canReconnectLive =
    enabled === true &&
    Boolean(projectId) &&
    Boolean(liveLogStream || logSubject);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLiveStreamWatchdog({
    enabled: hasLiveSource && Boolean(liveLogStream),
    identity: liveLogStream,
    lastReceiptAtRef: lastLiveReceiptAtRef,
    reconnectResourceRef,
    reason: "codex_log_stale_watchdog",
  });

  const setLiveConnectionState = useCallback(
    (connected: boolean, status: CodexLiveLogStatus) => {
      liveConnectedRef.current = connected;
      if (mountedRef.current) {
        setLiveStatus(status);
      }
    },
    [],
  );

  const mergeLogs = useMemo(() => {
    return (a: any[] | null, b: any[]): any[] => {
      if (!a?.length && !b.length) return [];
      if (canAppendWithoutDedup(a, b)) {
        return appendStreamMessages((a ?? []) as any, b as any);
      }
      const combined = [...(a ?? []), ...b];
      const seen = new Map<number | string, any>();
      const withoutSeq: any[] = [];
      for (const evt of combined) {
        const key = getSeqKey(evt);
        if (key === undefined) {
          withoutSeq.push(evt);
          continue;
        }
        const prev = seen.get(key);
        if (prev == null) {
          seen.set(key, evt);
        } else if (getEventTime(prev) == null && getEventTime(evt) != null) {
          seen.set(key, { ...prev, time: getEventTime(evt) });
        } else {
          seen.set(key, evt);
        }
      }
      const ordered = Array.from(seen.values());
      ordered.sort((x, y) => {
        const sx = x?.seq;
        const sy = y?.seq;
        if (typeof sx === "number" && typeof sy === "number") return sx - sy;
        if (typeof sx === "string" && typeof sy === "string")
          return sx.localeCompare(sy);
        return 0;
      });
      return appendStreamMessages(withoutSeq as any, ordered as any);
    };
  }, []);

  const flushBufferedLiveLog = useCallback(() => {
    if (liveFlushTimerRef.current != null) {
      clearTimeout(liveFlushTimerRef.current);
      liveFlushTimerRef.current = null;
    }
    const pending = liveBufferRef.current;
    if (!pending.length) return;
    liveBufferRef.current = [];
    if (mountedRef.current) {
      setLiveLog(
        (prev) => mergeLogs(prev ?? [], pending),
        liveReplayRef.current.snapshot(),
      );
    }
  }, [mergeLogs, setLiveLog]);

  // Reset when log ref changes.
  useEffect(() => {
    if (cacheKey) {
      const cached = getRecentLogCacheEntry(cacheKey, liveStreamIsProjection);
      setFetchedLog(cached?.events ?? null);
      const ranges = cachedLiveStreamRanges(cached, liveLogStream);
      setLiveLog(cached?.events ?? [], ranges);
      liveReplayRef.current = new LiveLogReplay(ranges);
      setLoadState(cached?.events.length ? "loaded" : "idle");
      setLoadError(undefined);
      liveBufferRef.current = [];
      if (liveFlushTimerRef.current != null) {
        clearTimeout(liveFlushTimerRef.current);
        liveFlushTimerRef.current = null;
      }
      // Cached data may be partial (e.g., captured mid-turn before AKV persist).
      // Force at least one AKV fetch for each key to backfill missing early events.
      setAkvLoaded(false);
    } else {
      setFetchedLog(null);
      setLiveLog([]);
      setLoadState("idle");
      setLoadError(undefined);
      liveReplayRef.current = new LiveLogReplay();
      liveBufferRef.current = [];
      if (liveFlushTimerRef.current != null) {
        clearTimeout(liveFlushTimerRef.current);
        liveFlushTimerRef.current = null;
      }
      setAkvLoaded(false);
    }
  }, [cacheKey, liveLogStream, liveStreamIsProjection, logSubject, setLiveLog]);

  const fetchPersistedLog = useCallback(
    async ({
      allowDuringGeneration = false,
    }: { allowDuringGeneration?: boolean } = {}): Promise<
      any[] | null | undefined
    > => {
      if (!enabled || !hasLogRef || !projectId || !logStore || !logKey) {
        return undefined;
      }
      if (
        generating &&
        liveLogStream &&
        (liveStreamIsProjection || !allowDuringGeneration)
      ) {
        return undefined;
      }
      const cn = await webapp_client.conat_client.projectConat({
        project_id: projectId,
        caller: "useCodexLog.fetchPersistedLog",
      });
      const kv = cn.sync.akv<any[]>({
        project_id: projectId,
        name: logStore,
      });
      return await kv.get(logKey);
    },
    [
      enabled,
      generating,
      hasLogRef,
      liveLogStream,
      liveStreamIsProjection,
      logKey,
      logStore,
      projectId,
    ],
  );

  // Load from AKV once per key.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const backoffKey = `${projectId}\0${logStore}\0${logKey}`;
    const retryLater = () => {
      if (cancelled) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(
        () => fetchLog({ retry: true }),
        logFetchDelay(backoffKey),
      );
    };
    async function fetchLog({ retry = false }: { retry?: boolean } = {}) {
      if (cancelled || !enabled || !hasLogRef || !projectId || akvLoaded) {
        return;
      }
      if (logFetchDelay(backoffKey) > 0) {
        retryLater();
        return;
      }
      // An automatic retry keeps the current error, so the row neither flickers
      // nor reports the same failure again (see the toast in message.tsx).
      if (!retry) {
        setLoadState("loading");
        setLoadError(undefined);
      }
      try {
        const data = await fetchPersistedLog();
        noteLogFetchSuccess(backoffKey);
        if (!cancelled) {
          setLoadError(undefined);
          // If the log has not yet been persisted, leave fetchedLog as null so
          // we will retry (immediately below and on the delayed retry).
          if (data == null) {
            if (!generating) {
              setAkvLoaded(true);
            }
            setLoadState("loaded");
            return;
          }
          setFetchedLog(data);
          setAkvLoaded(true);
          setLoadState("loaded");
        }
        // console.log(data);
      } catch (err) {
        noteLogFetchFailure(backoffKey, err);
        if (!cancelled) {
          setLoadState("error");
          setLoadError(`${(err as any)?.message ?? err ?? "Unknown error"}`);
        }
        retryLater();
      }
    }
    void fetchLog();
    if (generating && !liveLogStream) {
      // Also delay and call again to let the throttled writer persist the first batch.
      timer = setTimeout(() => fetchLog(), LOG_PERSIST_THROTTLE_MS + 500);
    }
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [
    hasLogRef,
    projectId,
    logStore,
    logKey,
    enabled,
    fetchPersistedLog,
    akvLoaded,
    generating,
    liveLogStream,
  ]);

  const waitForLiveReconnect = useCallback(async () => {
    if (!canReconnectLive || !hasLiveSource) {
      return;
    }
    const started = Date.now();
    while (mountedRef.current && canReconnectLive && hasLiveSource) {
      if (liveConnectedRef.current) {
        return;
      }
      if (Date.now() - started > 30_000) {
        setLiveConnectionState(false, "error");
        throw Error("timed out waiting for codex log reconnect");
      }
      await delay(100);
    }
  }, [canReconnectLive, hasLiveSource, setLiveConnectionState]);

  useEffect(() => {
    if (!canReconnectLive) {
      reconnectResourceRef.current?.close();
      reconnectResourceRef.current = null;
      setLiveConnectionState(false, "idle");
      return;
    }
    reconnectResourceRef.current?.close();
    reconnectResourceRef.current =
      webapp_client.conat_client.registerReconnectResource({
        project_id: projectId,
        canReconnect: () => canReconnectLive,
        isConnected: () => !hasLiveSource || liveConnectedRef.current,
        probeOnForeground: () => hasLiveSource,
        priority: () => "foreground",
        reconnect: async () => {
          setLiveConnectionState(false, "reconnecting");
          if (!liveStreamIsProjection) {
            void fetchPersistedLog({
              allowDuringGeneration: true,
            })
              .then((persisted) => {
                if (mountedRef.current && persisted != null) {
                  setFetchedLog(persisted);
                  setAkvLoaded(true);
                }
              })
              .catch((err) => {
                console.warn(
                  `codex log reconnect fetch failed: ${(err as any)?.message ?? err}`,
                );
              });
          }
          if (!mountedRef.current || !hasLiveSource) {
            return;
          }
          const liveStream = liveStreamRef.current;
          const replayTracker = liveReplayRef.current;
          if (liveStream != null) {
            try {
              await liveStream.recoverNow({
                force: true,
                priority: "foreground",
                reason: "codex_log_reconnect",
              });
              if (
                !mountedRef.current ||
                liveReplayRef.current !== replayTracker ||
                liveStreamRef.current !== liveStream
              )
                return;
              flushBufferedLiveLog();
              const unseen = replayTracker.read(liveStream);
              const replay = unseen.payloads.flatMap((payload) =>
                normalizeLiveStreamPayload(payload as any),
              );
              if (replay.length > 0) {
                setLiveLog(
                  (prev) => mergeLogs(prev ?? [], replay),
                  replayTracker.snapshot(),
                );
              }
              if (isDStreamLiveConnected(liveStream)) {
                setLiveConnectionState(true, "connected");
                return;
              }
            } catch (err) {
              console.warn("codex log stream recovery failed", err);
            }
          }
          if (liveConnectedRef.current) {
            return;
          }
          setLiveReconnectToken((n) => n + 1);
          await waitForLiveReconnect();
        },
      });
    return () => {
      reconnectResourceRef.current?.close();
      reconnectResourceRef.current = null;
    };
  }, [
    canReconnectLive,
    fetchPersistedLog,
    flushBufferedLiveLog,
    hasLiveSource,
    liveStreamIsProjection,
    mergeLogs,
    projectId,
    setLiveConnectionState,
    setLiveLog,
    waitForLiveReconnect,
  ]);

  useEffect(() => {
    if (!canReconnectLive) {
      setLiveConnectionState(false, "idle");
      return;
    }
    const handleDisconnected = () => {
      setLiveConnectionState(false, "reconnecting");
      reconnectResourceRef.current?.requestReconnect({
        reason: "codex_log_disconnected",
      });
    };
    webapp_client.conat_client.on("disconnected", handleDisconnected);
    return () => {
      webapp_client.conat_client.off("disconnected", handleDisconnected);
    };
  }, [canReconnectLive, setLiveConnectionState]);

  // Subscribe to live events while generating.
  useEffect(() => {
    let sub: any;
    let liveStream: DStream<AcpStreamMessage | AcpStreamMessage[]> | undefined;
    let releaseLiveStream: SharedProjectDStreamRelease | undefined;
    let liveStreamListener:
      | ((event: AcpStreamMessage | AcpStreamMessage[], seq?: number) => void)
      | undefined;
    let liveStreamDisconnected: (() => void) | undefined;
    let liveStreamRecovered: (() => void) | undefined;
    let liveStreamInstanceReset: (() => void) | undefined;
    let catchUpTimer: ReturnType<typeof setInterval> | undefined;
    let stopped = false;
    const scheduleBufferedFlush = (immediate: boolean = false) => {
      if (immediate) {
        flushBufferedLiveLog();
        return;
      }
      if (liveFlushTimerRef.current != null) return;
      liveFlushTimerRef.current = setTimeout(
        flushBufferedLiveLog,
        LIVE_LOG_FLUSH_MS,
      );
    };
    async function subscribe() {
      if (!enabled || !generating || !projectId) {
        setLiveConnectionState(false, "idle");
        return;
      }
      setLiveConnectionState(false, "connecting");
      try {
        if (liveLogStream) {
          const cached =
            liveStreamIsProjection && cacheKey
              ? getRecentLogCacheEntry(cacheKey, true)
              : undefined;
          const startSeq = cached?.events.length
            ? new LiveLogReplay(
                cachedLiveStreamRanges(cached, liveLogStream),
              ).startSeq()
            : undefined;
          const lease = await acquireSharedProjectDStream<AcpStreamMessage>({
            project_id: projectId,
            name: liveLogStream,
            ephemeral: true,
            maxListeners: 50,
            ...(startSeq != null
              ? {
                  start_seq: startSeq,
                  ...(cached?.liveStreamInstance !== undefined
                    ? { start_instance: cached.liveStreamInstance }
                    : {}),
                }
              : {}),
          });
          liveStream = lease.stream;
          liveStreamRef.current = liveStream;
          releaseLiveStream = lease.release;
          // The consumed ranges are transport seqs of one persist instance; a
          // recreated ephemeral stream numbers from 1 again.  Rendered events
          // are kept and merged.
          const instance = liveStream.getPersistInstance?.();
          if (
            cached?.liveStreamInstance !== undefined &&
            instance !== undefined &&
            instance !== cached.liveStreamInstance
          ) {
            liveReplayRef.current = new LiveLogReplay();
            // and the stored ranges, so the cache never pairs the old
            // instance's ranges with the new instance
            setLiveLog((prev) => prev ?? [], []);
          }
          lastLiveReceiptAtRef.current = Date.now();
          if (stopped) {
            await releaseLiveStream({ immediate: true });
            return;
          }
          const streamConnected = isDStreamLiveConnected(liveStream);
          setLiveConnectionState(
            streamConnected,
            streamConnected ? "connected" : "reconnecting",
          );
          if (!streamConnected) {
            reconnectResourceRef.current?.requestReconnect({
              reason: "codex_log_stream_not_ready",
            });
          }
          liveStreamDisconnected = () => {
            if (stopped) return;
            setLiveConnectionState(false, "reconnecting");
            reconnectResourceRef.current?.requestReconnect({
              reason: "codex_log_stream_disconnected",
            });
          };
          liveStreamRecovered = () => {
            if (stopped) return;
            setLiveConnectionState(true, "connected");
          };
          liveStream.on("disconnected", liveStreamDisconnected);
          liveStream.on("recovering", liveStreamDisconnected);
          liveStream.on("paused", liveStreamDisconnected);
          liveStream.on("recovered", liveStreamRecovered);
          liveStreamInstanceReset = () => {
            if (stopped) return;
            liveReplayRef.current = new LiveLogReplay();
            setLiveLog((prev) => prev ?? [], []);
          };
          liveStream.on("instance-reset", liveStreamInstanceReset);
          liveStream.setMaxListeners(
            Math.max(liveStream.getMaxListeners(), 50),
          );
          liveStreamListener = (
            payload: AcpStreamMessage | AcpStreamMessage[],
            seq?: number,
          ) => {
            if (stopped) return;
            lastLiveReceiptAtRef.current = Date.now();
            if (!liveReplayRef.current.accept(seq)) return;
            const events = normalizeLiveStreamPayload(payload);
            if (events.length === 0) return;
            let immediate = false;
            for (const evt of events) {
              liveBufferRef.current.push(evt);
              if (
                evt.type === "summary" ||
                evt.type === "error" ||
                evt.type === "status" ||
                (liveStreamIsProjection &&
                  evt.type === "event" &&
                  evt.event.type === "message" &&
                  evt.event.delta !== true)
              ) {
                immediate = true;
              }
            }
            scheduleBufferedFlush(immediate);
          };
          // DStream already bridges the backlog/live-update race internally.
          // Register the listener before reading the snapshot so local hook state
          // can't miss a late event that arrives between these two steps.
          liveStream.on("change", liveStreamListener);
          if (liveStreamIsProjection) {
            let catchingUp = false;
            let lastCatchUpAt = 0;
            catchUpTimer = setInterval(() => {
              const stream = liveStream;
              if (stopped || catchingUp || stream == null) return;
              const now = Date.now();
              // Quiet is normal while a tool runs: at most one check per interval.
              if (
                now - lastLiveReceiptAtRef.current < LIVE_PREVIEW_CATCH_UP_MS ||
                now - lastCatchUpAt < LIVE_PREVIEW_CATCH_UP_MS
              )
                return;
              catchingUp = true;
              lastCatchUpAt = now;
              // Fetches anything after the last received message over the
              // existing connection; normally finds nothing. Never a forced
              // recovery: that re-subscribed every few seconds and showed
              // "Stream reconnecting" whenever the agent was quiet.
              void stream
                .catchUp()
                .then(() => {
                  if (stopped || liveStreamRef.current !== stream) return;
                  flushBufferedLiveLog();
                  const missed = liveReplayRef.current
                    .read(stream)
                    .payloads.flatMap((payload) =>
                      normalizeLiveStreamPayload(payload as any),
                    );
                  if (missed.length > 0) {
                    setLiveLog(
                      (prev) => mergeLogs(prev ?? [], missed),
                      liveReplayRef.current.snapshot(),
                    );
                  }
                })
                .catch(() => {
                  // The reconnect resource and watchdog handle real failures.
                })
                .finally(() => {
                  catchingUp = false;
                });
            }, LIVE_PREVIEW_CATCH_UP_MS / 2);
          }
          flushBufferedLiveLog();
          const unseen = liveReplayRef.current.read(liveStream);
          const initial = unseen.payloads.flatMap((payload) =>
            normalizeLiveStreamPayload(payload as any),
          );
          if (!stopped && initial.length > 0) {
            setLiveLog(
              (prev) => mergeLogs(prev ?? [], initial),
              liveReplayRef.current.snapshot(),
            );
          }
          return;
        }
        if (!logSubject) {
          setLiveConnectionState(false, "idle");
          return;
        }
        const cn = await webapp_client.conat_client.projectConat({
          project_id: projectId,
          caller: "useCodexLog.subscribe",
        });
        sub = await cn.subscribe(logSubject);
        setLiveConnectionState(true, "connected");
        for await (const mesg of sub) {
          if (stopped) break;
          const payload = normalizeIncomingLogPayload(mesg?.data);
          if (payload.length === 0) continue;
          let immediate = false;
          for (const evt of payload) {
            const withTime =
              getEventTime(evt) == null ? { ...evt, time: Date.now() } : evt;
            liveBufferRef.current.push(withTime);
            if (withTime.type === "summary" || withTime.type === "error") {
              immediate = true;
            }
          }
          scheduleBufferedFlush(immediate);
        }
        if (!stopped) {
          setLiveConnectionState(false, "reconnecting");
          reconnectResourceRef.current?.requestReconnect({
            reason: "codex_log_subscription_closed",
          });
        }
      } catch (err) {
        setLiveConnectionState(false, "reconnecting");
        try {
          if (liveStream && liveStreamListener) {
            liveStream.off("change", liveStreamListener);
          }
        } catch {
          // ignore
        }
        void releaseLiveStream?.({ immediate: true });
        console.warn("live log subscribe failed", err);
        if (!stopped) {
          reconnectResourceRef.current?.requestReconnect({
            reason: "codex_log_subscribe_failed",
          });
        }
      }
    }
    void subscribe();
    return () => {
      flushBufferedLiveLog();
      stopped = true;
      if (catchUpTimer != null) clearInterval(catchUpTimer);
      liveConnectedRef.current = false;
      if (liveStreamRef.current === liveStream) {
        liveStreamRef.current = null;
      }
      try {
        sub?.close?.();
      } catch {
        // ignore
      }
      try {
        if (liveStream && liveStreamListener) {
          liveStream.off("change", liveStreamListener);
        }
        if (liveStream && liveStreamDisconnected) {
          liveStream.off("disconnected", liveStreamDisconnected);
          liveStream.off("recovering", liveStreamDisconnected);
          liveStream.off("paused", liveStreamDisconnected);
        }
        if (liveStream && liveStreamRecovered) {
          liveStream.off("recovered", liveStreamRecovered);
        }
        if (liveStream && liveStreamInstanceReset) {
          liveStream.off("instance-reset", liveStreamInstanceReset);
        }
      } catch {
        // ignore
      }
      void releaseLiveStream?.();
    };
  }, [
    enabled,
    generating,
    liveReconnectToken,
    projectId,
    cacheKey,
    liveLogStream,
    liveStreamIsProjection,
    logSubject,
    flushBufferedLiveLog,
    mergeLogs,
    setLiveConnectionState,
    setLiveLog,
  ]);

  const events = useMemo(() => {
    if (generating && liveStreamIsProjection) return liveLog;
    if (!hasLogRef) return generating ? liveLog : undefined;
    // Merge fetched + live, preserving order by seq and de-duplicating.
    const merged = mergeLogs(fetchedLog, liveLog);
    if (merged.length > 0) return merged;
    return generating ? liveLog : fetchedLog;
  }, [
    hasLogRef,
    fetchedLog,
    liveLog,
    generating,
    liveStreamIsProjection,
    mergeLogs,
  ]);

  useEffect(() => {
    if (!cacheKey || !events || !events.length) return;
    const cache = liveStreamIsProjection
      ? recentPreviewLogCache
      : recentActivityLogCache;
    if (!canCacheActivityLog(events)) {
      cache.del(cacheKey);
      return;
    }
    cache.set(cacheKey, {
      events,
      liveStreamRanges: liveStreamIsProjection ? appliedLiveRanges : undefined,
      liveStreamName: liveStreamIsProjection
        ? (liveLogStream ?? undefined)
        : undefined,
      // While the stream is still being acquired, keep the instance the
      // cached ranges belong to.
      liveStreamInstance: liveStreamIsProjection
        ? liveStreamRef.current != null
          ? liveStreamRef.current.getPersistInstance?.()
          : cache.get(cacheKey)?.liveStreamInstance
        : undefined,
    });
  }, [
    cacheKey,
    events,
    appliedLiveRanges,
    liveLogStream,
    liveStreamIsProjection,
  ]);

  const deleteLog = async () => {
    if (!hasLogRef || !projectId || !logStore || !logKey) return;
    try {
      const cn = await webapp_client.conat_client.projectConat({
        project_id: projectId,
        caller: "useCodexLog.deleteLog",
      });
      const kv = cn.sync.akv({ project_id: projectId, name: logStore });
      await kv.delete(logKey);
    } catch (err) {
      console.warn("failed to delete acp log", err);
    }
    if (cachePrefix) {
      for (const cache of [recentActivityLogCache, recentPreviewLogCache]) {
        for (const key of cache.keys()) {
          if (key === cachePrefix || key.startsWith(`${cachePrefix}:`)) {
            cache.delete(key);
          }
        }
      }
    }
    setFetchedLog(null);
    setLiveLog([]);
  };

  return { events, hasLogRef, deleteLog, liveStatus, loadState, loadError };
}

export function useCodexLiveActivityStatus({
  projectId,
  logSubject,
  liveLogStream,
  enabled = true,
}: CodexLiveActivityStatusOptions): CodexLiveActivityStatusResult {
  const [lastActivityAtMs, setLastActivityAtMs] = useState<number>();
  const [liveStatus, setLiveStatus] = useState<CodexLiveLogStatus>("idle");
  const [activeDescendantThreadIds, setActiveDescendantThreadIds] = useState<
    string[]
  >([]);
  const [usageWarning, setUsageWarning] =
    useState<SiteFundedTurnUsageWarning>();
  const [phase, setPhase] = useState<AcpTurnPhase>();
  const [liveReconnectToken, setLiveReconnectToken] = useState(0);
  const mountedRef = useRef<boolean>(true);
  const liveConnectedRef = useRef<boolean>(false);
  const liveStreamRef = useRef<DStream<
    AcpStreamMessage | AcpStreamMessage[]
  > | null>(null);
  const reconnectResourceRef = useRef<RegisteredReconnectResource | null>(null);
  const lastLiveReceiptAtRef = useRef(Date.now());
  const latestPendingActivityAtMsRef = useRef<number | undefined>(undefined);
  const activeSubagentThreadsRef = useRef(new Map<string, boolean>());
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasLiveSource = Boolean(projectId && (liveLogStream || logSubject));
  const canReconnectLive = enabled === true && hasLiveSource;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLiveStreamWatchdog({
    enabled: canReconnectLive && Boolean(liveLogStream),
    identity: liveLogStream,
    lastReceiptAtRef: lastLiveReceiptAtRef,
    reconnectResourceRef,
    reason: "codex_activity_stale_watchdog",
  });

  const setLiveConnectionState = useCallback(
    (connected: boolean, status: CodexLiveLogStatus) => {
      liveConnectedRef.current = connected;
      if (mountedRef.current) {
        setLiveStatus(status);
      }
    },
    [],
  );

  const flushPendingActivity = useCallback(() => {
    if (flushTimerRef.current != null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const latest = latestPendingActivityAtMsRef.current;
    latestPendingActivityAtMsRef.current = undefined;
    if (latest == null || !mountedRef.current) return;
    setLastActivityAtMs((prev) => {
      if (prev == null || latest > prev) return latest;
      return prev;
    });
  }, []);

  const schedulePendingActivityFlush = useCallback(
    (immediate: boolean = false) => {
      if (immediate) {
        flushPendingActivity();
        return;
      }
      if (flushTimerRef.current != null) return;
      flushTimerRef.current = setTimeout(
        flushPendingActivity,
        LIVE_ACTIVITY_STATUS_FLUSH_MS,
      );
    },
    [flushPendingActivity],
  );

  const recordLiveActivity = useCallback(
    (
      payload: AcpStreamMessage | AcpStreamMessage[] | null | undefined,
      immediate: boolean = false,
    ) => {
      const events = normalizeLiveStreamPayload(payload);
      const warning = latestUsageWarning(events);
      if (warning) setUsageWarning(warning);
      const nextPhase = latestTurnPhase(events);
      if (nextPhase) setPhase(nextPhase);
      if (
        updateActiveSubagentThreads(activeSubagentThreadsRef.current, events)
      ) {
        setActiveDescendantThreadIds(
          activeSubagentThreadIds(activeSubagentThreadsRef.current),
        );
      }
      const latest = getLatestEventTimeFromEvents(events);
      if (latest == null) return;
      latestPendingActivityAtMsRef.current =
        latestPendingActivityAtMsRef.current == null
          ? latest
          : Math.max(latestPendingActivityAtMsRef.current, latest);
      // A phase is shown with its own time, not with that of the last text.
      schedulePendingActivityFlush(immediate || nextPhase != null);
    },
    [schedulePendingActivityFlush],
  );

  useEffect(() => {
    setLastActivityAtMs(undefined);
    activeSubagentThreadsRef.current.clear();
    setActiveDescendantThreadIds([]);
    setUsageWarning(undefined);
    setPhase(undefined);
    latestPendingActivityAtMsRef.current = undefined;
    if (flushTimerRef.current != null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, [enabled, projectId, logSubject, liveLogStream]);

  const waitForLiveReconnect = useCallback(async () => {
    if (!canReconnectLive) {
      return;
    }
    const started = Date.now();
    while (mountedRef.current && canReconnectLive) {
      if (liveConnectedRef.current) {
        return;
      }
      if (Date.now() - started > 30_000) {
        setLiveConnectionState(false, "error");
        throw Error("timed out waiting for codex activity reconnect");
      }
      await delay(100);
    }
  }, [canReconnectLive, setLiveConnectionState]);

  useEffect(() => {
    if (!canReconnectLive) {
      reconnectResourceRef.current?.close();
      reconnectResourceRef.current = null;
      setLiveConnectionState(false, "idle");
      return;
    }
    reconnectResourceRef.current?.close();
    reconnectResourceRef.current =
      webapp_client.conat_client.registerReconnectResource({
        project_id: projectId,
        canReconnect: () => canReconnectLive,
        isConnected: () => liveConnectedRef.current,
        probeOnForeground: () => canReconnectLive,
        priority: () => "foreground",
        reconnect: async () => {
          setLiveConnectionState(false, "reconnecting");
          if (!mountedRef.current) {
            return;
          }
          const liveStream = liveStreamRef.current;
          if (liveStream != null) {
            try {
              await liveStream.recoverNow({
                force: true,
                priority: "foreground",
                reason: "codex_activity_reconnect",
              });
              if (!mountedRef.current) return;
              const replay = liveStream
                .getAll()
                .flatMap((payload) =>
                  normalizeLiveStreamPayload(payload as any),
                );
              activeSubagentThreadsRef.current.clear();
              updateActiveSubagentThreads(
                activeSubagentThreadsRef.current,
                replay,
              );
              const replayWarning = latestUsageWarning(replay);
              if (replayWarning) setUsageWarning(replayWarning);
              setActiveDescendantThreadIds(
                activeSubagentThreadIds(activeSubagentThreadsRef.current),
              );
              const latest = getLatestEventTimeFromEvents(replay);
              if (latest != null) {
                setLastActivityAtMs((prev) =>
                  prev == null || latest > prev ? latest : prev,
                );
              }
              if (isDStreamLiveConnected(liveStream)) {
                setLiveConnectionState(true, "connected");
                return;
              }
            } catch (err) {
              console.warn("codex activity stream recovery failed", err);
            }
          }
          if (liveConnectedRef.current) {
            return;
          }
          setLiveReconnectToken((n) => n + 1);
          await waitForLiveReconnect();
        },
      });
    return () => {
      reconnectResourceRef.current?.close();
      reconnectResourceRef.current = null;
    };
  }, [
    canReconnectLive,
    projectId,
    setLiveConnectionState,
    waitForLiveReconnect,
  ]);

  useEffect(() => {
    if (!canReconnectLive) {
      setLiveConnectionState(false, "idle");
      return;
    }
    const handleDisconnected = () => {
      setLiveConnectionState(false, "reconnecting");
      reconnectResourceRef.current?.requestReconnect({
        reason: "codex_activity_disconnected",
      });
    };
    webapp_client.conat_client.on("disconnected", handleDisconnected);
    return () => {
      webapp_client.conat_client.off("disconnected", handleDisconnected);
    };
  }, [canReconnectLive, setLiveConnectionState]);

  useEffect(() => {
    let sub: any;
    let liveStream: DStream<AcpStreamMessage | AcpStreamMessage[]> | undefined;
    let releaseLiveStream: SharedProjectDStreamRelease | undefined;
    let liveStreamListener:
      | ((event: AcpStreamMessage | AcpStreamMessage[], seq?: number) => void)
      | undefined;
    let liveStreamDisconnected: (() => void) | undefined;
    let liveStreamRecovered: (() => void) | undefined;
    let stopped = false;

    async function subscribe() {
      if (!enabled || !projectId) {
        setLiveConnectionState(false, "idle");
        return;
      }
      if (!liveLogStream && !logSubject) {
        setLiveConnectionState(false, "idle");
        return;
      }
      setLiveConnectionState(false, "connecting");
      try {
        if (liveLogStream) {
          const lease = await acquireSharedProjectDStream<AcpStreamMessage>({
            project_id: projectId,
            name: liveLogStream,
            ephemeral: true,
            maxListeners: 50,
          });
          liveStream = lease.stream;
          liveStreamRef.current = liveStream;
          releaseLiveStream = lease.release;
          lastLiveReceiptAtRef.current = Date.now();
          if (stopped) {
            await releaseLiveStream({ immediate: true });
            return;
          }
          const streamConnected = isDStreamLiveConnected(liveStream);
          setLiveConnectionState(
            streamConnected,
            streamConnected ? "connected" : "reconnecting",
          );
          if (!streamConnected) {
            reconnectResourceRef.current?.requestReconnect({
              reason: "codex_activity_stream_not_ready",
            });
          }
          liveStreamDisconnected = () => {
            if (stopped) return;
            setLiveConnectionState(false, "reconnecting");
            reconnectResourceRef.current?.requestReconnect({
              reason: "codex_activity_stream_disconnected",
            });
          };
          liveStreamRecovered = () => {
            if (stopped) return;
            setLiveConnectionState(true, "connected");
          };
          liveStream.on("disconnected", liveStreamDisconnected);
          liveStream.on("recovering", liveStreamDisconnected);
          liveStream.on("paused", liveStreamDisconnected);
          liveStream.on("recovered", liveStreamRecovered);
          liveStream.setMaxListeners(
            Math.max(liveStream.getMaxListeners(), 50),
          );
          liveStreamListener = (
            payload: AcpStreamMessage | AcpStreamMessage[],
          ) => {
            if (stopped) return;
            lastLiveReceiptAtRef.current = Date.now();
            recordLiveActivity(payload);
          };
          liveStream.on("change", liveStreamListener);
          const initial = liveStream
            .getAll()
            .flatMap((payload) => normalizeLiveStreamPayload(payload as any));
          if (!stopped) {
            activeSubagentThreadsRef.current.clear();
            updateActiveSubagentThreads(
              activeSubagentThreadsRef.current,
              initial,
            );
            const initialWarning = latestUsageWarning(initial);
            if (initialWarning) setUsageWarning(initialWarning);
            // A page opened during a long command or summary shows it at once.
            const initialPhase = latestTurnPhase(initial);
            if (initialPhase) setPhase(initialPhase);
            setActiveDescendantThreadIds(
              activeSubagentThreadIds(activeSubagentThreadsRef.current),
            );
          }
          if (!stopped && initial.length > 0) {
            const latest = getLatestEventTimeFromEvents(initial);
            if (latest != null) {
              setLastActivityAtMs(latest);
            }
          }
          return;
        }
        const cn = await webapp_client.conat_client.projectConat({
          project_id: projectId,
          caller: "useCodexLiveActivityStatus.subscribe",
        });
        sub = await cn.subscribe(logSubject!);
        setLiveConnectionState(true, "connected");
        for await (const mesg of sub) {
          if (stopped) break;
          recordLiveActivity(mesg?.data);
        }
        if (!stopped) {
          setLiveConnectionState(false, "reconnecting");
          reconnectResourceRef.current?.requestReconnect({
            reason: "codex_activity_subscription_closed",
          });
        }
      } catch (err) {
        setLiveConnectionState(false, "reconnecting");
        try {
          if (liveStream && liveStreamListener) {
            liveStream.off("change", liveStreamListener);
          }
        } catch {
          // ignore
        }
        void releaseLiveStream?.({ immediate: true });
        console.warn("live activity subscribe failed", err);
        if (!stopped) {
          reconnectResourceRef.current?.requestReconnect({
            reason: "codex_activity_subscribe_failed",
          });
        }
      }
    }

    void subscribe();
    return () => {
      stopped = true;
      liveConnectedRef.current = false;
      if (liveStreamRef.current === liveStream) {
        liveStreamRef.current = null;
      }
      if (flushTimerRef.current != null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      latestPendingActivityAtMsRef.current = undefined;
      try {
        sub?.close?.();
      } catch {
        // ignore
      }
      try {
        if (liveStream && liveStreamListener) {
          liveStream.off("change", liveStreamListener);
        }
        if (liveStream && liveStreamDisconnected) {
          liveStream.off("disconnected", liveStreamDisconnected);
          liveStream.off("recovering", liveStreamDisconnected);
          liveStream.off("paused", liveStreamDisconnected);
        }
        if (liveStream && liveStreamRecovered) {
          liveStream.off("recovered", liveStreamRecovered);
        }
      } catch {
        // ignore
      }
      void releaseLiveStream?.();
    };
  }, [
    enabled,
    liveReconnectToken,
    liveLogStream,
    logSubject,
    projectId,
    recordLiveActivity,
    setLiveConnectionState,
  ]);

  return {
    activeDescendantThreadIds,
    lastActivityAtMs,
    liveStatus,
    usageWarning,
    phase,
  };
}
