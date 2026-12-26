#!/usr/bin/env ts-node
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import type {
  AcpChatContext,
  AcpStreamMessage,
} from "@cocalc/conat/ai/acp/types";
import type { Client as ConatClient } from "@cocalc/conat/core/client";
import {
  CHAT_PRIMARY_KEYS,
  CHAT_STRING_COLS,
  CHAT_THREAD_META_ROW_DATE,
  getLiveResponseBlocks,
  getLiveResponseMarkdown,
  threadConfigSenderId,
} from "@cocalc/chat";
import { immer_from_str } from "@cocalc/sync/editor/immer-db";
import {
  acpTestInternals,
  ChatStreamWriter,
  disposeAllChatWritersForTests,
  getAcpMemoryCounts,
  getAcpWatchdogStats,
  recoverCurrentWorkerStuckAcpTurns,
  recoverOrphanedAcpTurns,
  recoverTerminalStaleAcpTurns,
  repairCompletedAcpTurn,
  repairInterruptedAcpTurn,
} from "../index";
import * as queue from "../../sqlite/acp-queue";
import * as turns from "../../sqlite/acp-turns";
import * as chatServer from "@cocalc/chat/server";
import { rotateChatStore } from "@cocalc/backend/chat-store/sqlite-offload";
import { akv } from "@cocalc/conat/sync/akv";

const callHubMock = jest.fn();

// Mock ACP pieces that pull in ESM deps we don't need for this unit.
jest.mock("@cocalc/ai/acp", () => ({
  CodexAcpAgent: class {},
  EchoAgent: class {},
}));
jest.mock("@cocalc/conat/ai/acp/server", () => ({ init: async () => {} }));
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
  getLogger: () => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
}));
jest.mock("@cocalc/project/logger", () => ({
  __esModule: true,
  default: () => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    extend: () => ({
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      extend: () => ({}),
    }),
  }),
  getLogger: () => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    extend: () => ({
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      extend: () => ({}),
    }),
  }),
}));
jest.mock("../../sqlite/acp-queue", () => ({
  enqueueAcpPayload: jest.fn(),
  listAcpPayloads: jest.fn(() => []),
  clearAcpPayloads: jest.fn(),
}));
jest.mock("../../sqlite/acp-turns", () => ({
  countRunningAcpTurnLeasesForWorker: jest.fn(() => 0),
  startAcpTurnLease: jest.fn(),
  heartbeatAcpTurnLease: jest.fn(),
  finalizeAcpTurnLease: jest.fn(),
  updateAcpTurnLeaseSessionId: jest.fn(),
  getAcpTurnLease: jest.fn(),
  listRunningAcpTurnLeases: jest.fn(() => []),
  listRecentTerminalAcpTurnLeases: jest.fn(() => []),
}));
jest.mock("@cocalc/chat/server", () => ({
  acquireChatSyncDB: jest.fn(),
  releaseChatSyncDB: jest.fn(),
}));
jest.mock("@cocalc/backend/chat-store/sqlite-offload", () => ({
  rotateChatStore: jest.fn(async () => ({ rotated: false })),
}));
jest.mock("@cocalc/conat/sync/akv", () => ({
  akv: jest.fn(() => ({
    set: jest.fn(async () => {}),
    close: jest.fn(),
  })),
}));
jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: (...args: any[]) => callHubMock(...args),
}));

type RecordedSet = {
  event?: string;
  thread_id?: string;
  generating?: boolean;
  content?: string;
  history?: unknown;
  acp_account_id?: string;
  acp_thread_id?: string;
  acp_started_at_ms?: number;
  acp_working_directory?: string;
  acp_guidance_delivered_at_ms?: number;
  acp_log_store?: string;
  acp_log_key?: string;
  acp_log_subject?: string;
  acp_live_log_stream?: string;
  acp_live_preview_stream?: string;
  acp_config?: {
    sessionId?: string;
    notifyOnTurnFinish?: boolean;
  };
  message_id?: string;
};

function makeFakeSyncDB() {
  const sets: RecordedSet[] = [];
  let commits = 0;
  let saves = 0;
  let versions = 0;
  const rows: any[] = [];
  const rowKey = (value: any): string | undefined => {
    if (!value || typeof value !== "object") return undefined;
    if (value.event === "chat" && value.message_id) {
      return `chat:${value.message_id}`;
    }
    if (value.event && value.thread_id) {
      return `${value.event}:${value.thread_id}`;
    }
    if (value.event && value.date && value.sender_id) {
      return `${value.event}:${value.date}:${value.sender_id}`;
    }
    return undefined;
  };
  const matchWhere = (row: any, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, value]) => row?.[key] === value);
  const syncdb: any = {
    metadata: baseMetadata,
    isReady: () => true,
    get_one: (where?: Record<string, unknown>) => {
      if (!where) return rows[rows.length - 1];
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (matchWhere(rows[i], where)) return rows[i];
      }
      return undefined;
    },
    get: (where?: Record<string, unknown>) => {
      if (!where) return rows.slice();
      return rows.filter((row) => matchWhere(row, where));
    },
    set: (val: any) => {
      sets.push(val);
      const key = rowKey(val);
      if (!key) {
        rows.push({ ...val });
        return;
      }
      const index = rows.findIndex((row) => rowKey(row) === key);
      if (index >= 0) {
        rows[index] = { ...rows[index], ...val };
      } else {
        rows.push({ ...val });
      }
    },
    commit: () => {
      commits += 1;
      versions += 1;
    },
    save: async () => {
      saves += 1;
    },
    close: async () => {},
    versions: () => Array.from({ length: versions }, (_, i) => `v${i}`),
  };
  return {
    syncdb,
    sets,
    getCommits: () => commits,
    getSaves: () => saves,
    getVersions: () => versions,
    setCurrent: (val: any) => {
      rows.length = 0;
      if (val != null) {
        rows.push(val);
      }
    },
  };
}

function makeFakeClient(): ConatClient {
  return {
    publish: async () => {},
  } as any;
}

const baseMetadata: AcpChatContext = {
  project_id: "p",
  path: "chat",
  message_date: "123",
  sender_id: "u",
  started_at_ms: 1234,
  message_id: "msg-0",
  thread_id: "thread-0",
} as any;

const originalCompletionNotifications =
  process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS;

beforeEach(() => {
  process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS = "1";
  (queue.listAcpPayloads as any)?.mockReset?.();
  (queue.listAcpPayloads as any)?.mockImplementation?.(() => []);
  (queue.enqueueAcpPayload as any)?.mockReset?.();
  (queue.clearAcpPayloads as any)?.mockReset?.();
  (turns.startAcpTurnLease as any)?.mockReset?.();
  (turns.heartbeatAcpTurnLease as any)?.mockReset?.();
  (turns.finalizeAcpTurnLease as any)?.mockReset?.();
  (turns.updateAcpTurnLeaseSessionId as any)?.mockReset?.();
  (turns.listRunningAcpTurnLeases as any)?.mockReset?.();
  (turns.listRunningAcpTurnLeases as any)?.mockImplementation?.(() => []);
  (turns.listRecentTerminalAcpTurnLeases as any)?.mockReset?.();
  (turns.listRecentTerminalAcpTurnLeases as any)?.mockImplementation?.(
    () => [],
  );
  (chatServer.acquireChatSyncDB as any)?.mockReset?.();
  (chatServer.releaseChatSyncDB as any)?.mockReset?.();
  (chatServer.releaseChatSyncDB as any)?.mockResolvedValue?.(undefined);
  (rotateChatStore as any)?.mockReset?.();
  (rotateChatStore as any)?.mockResolvedValue?.({ rotated: false });
  (akv as any)?.mockReset?.();
  (akv as any)?.mockImplementation?.(() => ({
    set: jest.fn(async () => {}),
    close: jest.fn(),
  }));
  callHubMock.mockReset();
  callHubMock.mockResolvedValue(undefined);
});

afterEach(async () => {
  await disposeAllChatWritersForTests();
});

afterAll(() => {
  if (originalCompletionNotifications == null) {
    delete process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS;
  } else {
    process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS =
      originalCompletionNotifications;
  }
});

async function flush(writer: ChatStreamWriter) {
  (writer as any).commit.flush();
  await delay(0);
}

async function waitForCondition(
  condition: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error("timed out waiting for condition");
    }
    await delay(10);
  }
}

function findLastChatSet(sets: RecordedSet[]): RecordedSet | undefined {
  return [...sets].reverse().find((row) => row.event === "chat");
}

function flattenLivePayloads(
  payloads: Array<AcpStreamMessage | AcpStreamMessage[]>,
): AcpStreamMessage[] {
  return payloads.flatMap((payload) =>
    Array.isArray(payload) ? payload : [payload],
  );
}

describe("ChatStreamWriter", () => {
  it.each([
    [
      "a SyncDB timeout",
      "timed out waiting for chat SyncDB 'p:chat' after 60000ms",
    ],
    [
      "an immediate backoff",
      "chat SyncDB 'p:chat' failed to open 3 times recently; not trying again for 60 s",
    ],
  ])(
    "on %s, bounds the wait and leaves no running lease, heartbeat or registry entry",
    async (_label, message) => {
      jest.useFakeTimers();
      try {
        const acquire = chatServer.acquireChatSyncDB as any;
        acquire.mockRejectedValue(new Error(message));
        (turns.startAcpTurnLease as any).mockClear();
        (turns.heartbeatAcpTurnLease as any).mockClear();
        (turns.finalizeAcpTurnLease as any).mockClear();
        (chatServer.releaseChatSyncDB as any).mockClear();
        const writer = new ChatStreamWriter({
          metadata: baseMetadata,
          client: makeFakeClient(),
          approverAccountId: "u",
          logStoreFactory: () => ({ set: async () => {} }) as any,
        });
        expect(acquire).toHaveBeenCalledWith(
          expect.objectContaining({ readyTimeoutMs: 60_000 }),
        );
        expect(turns.startAcpTurnLease).toHaveBeenCalledTimes(1);
        await writer.waitUntilReady();
        // The turn path then fails the turn ("failed to initialize chat
        // writer") instead of waiting forever.
        expect(writer.isClosed()).toBe(true);
        expect(`${writer.syncdbError}`).toContain(message);
        // The lease is finalized once, as an error, and its heartbeat stops.
        expect(turns.finalizeAcpTurnLease).toHaveBeenCalledTimes(1);
        expect(turns.finalizeAcpTurnLease).toHaveBeenCalledWith(
          expect.objectContaining({ state: "error" }),
        );
        await jest.advanceTimersByTimeAsync(10 * 60_000);
        expect(turns.heartbeatAcpTurnLease).not.toHaveBeenCalled();
        // Unregistered: a new writer for the chat is not a duplicate.
        expect(getAcpWatchdogStats().writersByChatKey).toBe(0);
        // dispose() afterwards does nothing, and releases no pool reference
        // this writer never got.
        writer.dispose(true);
        await writer.waitUntilDisposed();
        expect(chatServer.releaseChatSyncDB).not.toHaveBeenCalled();
        expect(turns.finalizeAcpTurnLease).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("releases its pool reference once when initialization fails after a successful acquire", async () => {
    const { EventEmitter } = await import("node:events");
    const stuck: any = new EventEmitter();
    stuck.isReady = () => false;
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(stuck);
    (chatServer.releaseChatSyncDB as any).mockClear();
    const writer = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    // Wait until initialization waits on the SyncDB, then fail it: the
    // SyncDB closes before it becomes ready.
    for (let i = 0; i < 100 && stuck.listenerCount("closed") === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(stuck.listenerCount("closed")).toBeGreaterThan(0);
    stuck.emit("closed");
    await writer.waitUntilReady();
    expect(writer.isClosed()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chatServer.releaseChatSyncDB).toHaveBeenCalledTimes(1);
    expect(chatServer.releaseChatSyncDB).toHaveBeenCalledWith(
      baseMetadata.project_id,
      baseMetadata.path,
    );
    writer.dispose(true);
    await writer.waitUntilDisposed();
    expect(chatServer.releaseChatSyncDB).toHaveBeenCalledTimes(1);
  });

  it("an early dispose before a failed acquire releases no pool reference", async () => {
    let rejectAcquire!: (err: unknown) => void;
    (chatServer.acquireChatSyncDB as any).mockReturnValue(
      new Promise((_, reject) => {
        rejectAcquire = reject;
      }),
    );
    (chatServer.releaseChatSyncDB as any).mockClear();
    const writer = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    writer.dispose(true);
    rejectAcquire(new Error("timed out waiting for chat SyncDB"));
    await writer.waitUntilDisposed();
    expect(chatServer.releaseChatSyncDB).not.toHaveBeenCalled();
  });

  it("requires thread_id in metadata", async () => {
    const { syncdb } = makeFakeSyncDB();
    expect(
      () =>
        new ChatStreamWriter({
          metadata: {
            ...baseMetadata,
            thread_id: undefined,
          } as any,
          client: makeFakeClient(),
          approverAccountId: "u",
          syncdbOverride: syncdb as any,
          logStoreFactory: () =>
            ({
              set: async () => {},
            }) as any,
        }),
    ).toThrow("missing required thread_id");
  });

  it("requires message_id in metadata", async () => {
    const { syncdb } = makeFakeSyncDB();
    expect(
      () =>
        new ChatStreamWriter({
          metadata: {
            ...baseMetadata,
            message_id: undefined,
          } as any,
          client: makeFakeClient(),
          approverAccountId: "u",
          syncdbOverride: syncdb as any,
          logStoreFactory: () =>
            ({
              set: async () => {},
            }) as any,
        }),
    ).toThrow("missing required message_id");
  });

  it.each(["cancelled", "end_turn", "max_tokens"])(
    "only confirmed generic cancellation terminates as interrupted (%s)",
    async (stopReason) => {
      const { syncdb, sets } = makeFakeSyncDB();
      const writer = new ChatStreamWriter({
        metadata: baseMetadata,
        client: makeFakeClient(),
        approverAccountId: "u",
        runtimeKind: "acp",
        syncdbOverride: syncdb as any,
        logStoreFactory: () => ({ set: async () => {} }) as any,
      });
      await writer.handle({
        type: "event",
        event: { type: "message", text: "partial result", delta: true },
      });
      writer.notifyInterruptRequested("Conversation interrupted.");
      expect(writer.wasInterrupted()).toBe(false);
      await writer.handle({
        type: "event",
        event: {
          type: "harness",
          source: "acp",
          kind: "stop",
          data: { stopReason },
        },
      });
      await flush(writer);
      if (stopReason === "cancelled") {
        expect(writer.getTerminalState()).toBe("interrupted");
        const final = findLastChatSet(sets)!;
        expect(final.generating).toBe(false);
        expect(final.acp_interrupted).toBe(true);
        expect(final.history[0].content).toContain("partial result");
        expect(final.history[0].content).toContain("Conversation interrupted.");
      } else expect(writer.getTerminalState()).toBeUndefined();
      writer.dispose(true);
    },
  );

  it("stores the pieces of a message as they came, in the log and in an interrupted reply", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const stored: any[] = [];
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      runtimeKind: "acp",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async (_key: string, value: any) => {
            stored.push(value);
          },
        }) as any,
    });
    const harness = (kind: string, data: object) => ({
      type: "event",
      event: { type: "harness", source: "acp", kind, data },
    });
    const pieces = [
      "**It is done, and its tests passed.",
      "** It's item 3.",
      ' It said "',
      'busy" before.',
    ];
    const text = pieces.join("");
    let seq = 0;
    for (const payload of [
      ...pieces.slice(0, 3).map((text) => ({
        type: "event",
        event: { type: "message", text, delta: true },
      })),
      harness("update", { sessionUpdate: "usage_update" }),
      {
        type: "event",
        event: { type: "message", text: pieces[3], delta: true },
      },
      harness("stop", { stopReason: "cancelled" }),
    ]) {
      await writer.handle({ ...payload, seq: seq++ } as any);
    }
    await flush(writer);
    await writer.persistLog();
    const messages = stored
      .at(-1)
      .filter((evt: any) => evt.event?.type === "message")
      .map((evt: any) => evt.event.text);
    expect(messages).toEqual([pieces.slice(0, 3).join(""), pieces[3]]);
    expect(findLastChatSet(sets)!.history[0].content).toContain(text);
    writer.dispose(true);
  });

  it("preserves uncertain generic cancellation instead of reporting a confirmed interrupt", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      runtimeKind: "acp",
      syncdbOverride: syncdb as any,
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    await writer.handle({
      type: "event",
      event: { type: "message", text: "partial result", delta: true },
    });
    writer.notifyInterruptRequested("Conversation interrupted.");
    await writer.handle({
      type: "error",
      error:
        "ACP delivery or completion is uncertain; do not automatically resend this turn",
    });
    await writer.handle(null);
    await flush(writer);
    expect(writer.wasInterrupted()).toBe(false);
    expect(writer.getTerminalState()).toBe("error");
    const final = findLastChatSet(sets)!;
    expect(final.generating).toBe(false);
    expect(final.acp_interrupted).not.toBe(true);
    expect(final.history[0].content).toContain("partial result");
    expect(final.history[0].content).toContain("completion is uncertain");
    writer.dispose(true);
  });

  it("retains the existing native interrupt notification behavior", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    await writer.waitUntilReady();
    writer.notifyInterruptRequested("Conversation interrupted.");
    expect(writer.wasInterrupted()).toBe(true);
    writer.dispose(true);
  });

  it("clears generating on summary when live preview is unavailable", async () => {
    const { syncdb, sets, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: baseMetadata.message_date,
      sender_id: baseMetadata.sender_id,
      message_id: baseMetadata.message_id,
      thread_id: baseMetadata.thread_id,
      history: [],
      generating: true,
    });
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "hi" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    const final = findLastChatSet(sets)!;
    expect(final.generating).toBe(false);
    (writer as any).dispose?.(true);
  });

  it("checkpoints activity logs before terminal turn completion", async () => {
    const { syncdb } = makeFakeSyncDB();
    const logSet = jest.fn(async () => {});
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: logSet,
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "manager progress" } as any,
      seq: 0,
    } as AcpStreamMessage);

    await waitForCondition(() => logSet.mock.calls.length > 0);
    expect(logSet).toHaveBeenCalledWith(
      "thread-0:msg-0",
      expect.arrayContaining([
        expect.objectContaining({
          type: "event",
          event: { type: "message", text: "manager progress" },
        }),
      ]),
    );

    (writer as any).dispose?.(true);
  });

  describe("activity log saves", () => {
    const command = (n: number, size = 10): AcpStreamMessage =>
      ({
        type: "event",
        event: {
          type: "terminal",
          terminalId: "t",
          phase: "data",
          chunk: `${n}:${"x".repeat(size)}`,
        },
        seq: n,
      }) as any;
    const chunks = (events: any[] | undefined) =>
      (events ?? [])
        .filter((x) => x.type === "event" && x.event.type === "terminal")
        .map((x) => Number(x.event.chunk.split(":")[0]));
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
    let now: number;
    beforeEach(() => {
      now = 1_800_000_000_000;
      jest.spyOn(Date, "now").mockImplementation(() => now);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    function setup(set?: (key: string, events: any[]) => Promise<void>) {
      const { syncdb, setCurrent } = makeFakeSyncDB();
      const saved: any[][] = [];
      const logSet = jest.fn(async (key: string, events: any[]) => {
        await set?.(key, events);
        saved.push(events);
      });
      const writer: any = new ChatStreamWriter({
        metadata: baseMetadata,
        client: makeFakeClient(),
        approverAccountId: "u",
        syncdbOverride: syncdb as any,
        logStoreFactory: () => ({ set: logSet }) as any,
      });
      return { writer, saved, logSet, syncdb, setCurrent };
    }

    // The first event is saved at once; the others arrive too soon after it.
    async function partlySavedTurn(n: number) {
      const x = setup();
      for (let i = 0; i < n; i++) {
        await x.writer.handle(command(i));
        await delay(0);
      }
      await waitForCondition(() => x.saved.length > 0);
      expect(x.saved).toHaveLength(1);
      expect(chunks(x.saved[0]).length).toBeLessThan(n);
      return x;
    }

    it.each([
      ["ends", { type: "summary", finalResponse: "done" }],
      ["fails", { type: "error", error: "it broke" }],
    ])("keeps every event when the turn %s", async (_, last) => {
      const { writer, saved } = await partlySavedTurn(20);
      await writer.handle({ ...last, seq: 20 } as any);
      expect(chunks(saved.at(-1))).toEqual(upTo(20));
      writer.dispose(true);
      await writer.waitUntilDisposed();
      expect(chunks(saved.at(-1))).toEqual(upTo(20));
    });

    it("keeps every event when the turn is stopped", async () => {
      const { writer, saved } = await partlySavedTurn(20);
      writer.notifyInterrupted("Conversation interrupted.");
      writer.dispose(true);
      await writer.waitUntilDisposed();
      expect(chunks(saved.at(-1))).toEqual(upTo(20));
    });

    // Runs the writer's timers on the simulated clock.
    function useTimers() {
      const timers: { at: number; run: () => void }[] = [];
      const { setTimeout: set, clearTimeout: clear } = global;
      jest.spyOn(global, "setTimeout").mockImplementation(((
        run: () => void,
        ms = 0,
      ) => {
        if (ms < 5_000) return set(run, ms);
        const timer: any = { at: now + ms, run, unref: () => timer };
        timers.push(timer);
        return timer;
      }) as any);
      jest.spyOn(global, "clearTimeout").mockImplementation(((timer: any) => {
        const i = timers.indexOf(timer);
        if (i >= 0) timers.splice(i, 1);
        else if (timer?.at == null) clear(timer);
      }) as any);
      return async (ms: number) => {
        now += ms;
        for (const timer of timers.filter(({ at }) => at <= now)) {
          timers.splice(timers.indexOf(timer), 1);
          timer.run();
        }
        await delay(5);
      };
    }

    const bigCommand = (n: number, megabytes: number) =>
      command(n, megabytes * 1024 * 1024);

    it("saves a log that has gone quiet", async () => {
      const advance = useTimers();
      const { saved } = await partlySavedTurn(20);
      await advance(29_000);
      expect(saved).toHaveLength(1);
      await advance(1_000);
      expect(saved).toHaveLength(2);
      expect(chunks(saved[1])).toEqual(upTo(20));
      // Nothing is unsaved now, so nothing is planned.
      await advance(3_600_000);
      expect(saved).toHaveLength(2);
    });

    it("saves a burst that came during a slow save soon after that ends", async () => {
      const advance = useTimers();
      const finish: (() => void)[] = [];
      const { writer, saved, logSet } = setup(
        () => new Promise<void>((resolve) => finish.push(resolve)),
      );
      await writer.handle(command(0));
      await waitForCondition(() => finish.length === 1);
      await advance(10_000);
      await writer.handle(bigCommand(1, 5));
      await advance(10_000);
      expect(logSet).toHaveBeenCalledTimes(1);
      finish[0]();
      await waitForCondition(() => saved.length === 1);
      // Silence from here on. The save took 20 s, so the next waits that long.
      await advance(19_000);
      expect(logSet).toHaveBeenCalledTimes(1);
      await advance(1_000);
      await waitForCondition(() => finish.length === 2);
      expect(chunks(logSet.mock.calls[1][1])).toEqual([0, 1]);
      await advance(5_000);
      await writer.handle(bigCommand(2, 1));
      finish[1]();
      await delay(5);
      expect(saved).toHaveLength(2);
      expect(logSet).toHaveBeenCalledTimes(2);
      // At most 10 minutes after the last save, although nothing arrives.
      await advance(600_000);
      await waitForCondition(() => finish.length === 3);
      expect(chunks(logSet.mock.calls[2][1])).toEqual([0, 1, 2]);
      finish[2]();
      await delay(5);
    });

    it("saves when delayed live stream messages reach the limit", async () => {
      // The limits are read when the module is loaded.
      const old = process.env.COCALC_ACP_LIVE_LOG_MAX_MSGS;
      process.env.COCALC_ACP_LIVE_LOG_MAX_MSGS = "4";
      let Writer: any;
      try {
        await jest.isolateModulesAsync(async () => {
          Writer = (await import("../index")).ChatStreamWriter;
        });
      } finally {
        if (old == null) delete process.env.COCALC_ACP_LIVE_LOG_MAX_MSGS;
        else process.env.COCALC_ACP_LIVE_LOG_MAX_MSGS = old;
      }
      const saved: any[][] = [];
      let publishedAtSave = -1;
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const publish = jest.fn(async () => {
        if (publish.mock.calls.length === 1) await held;
      });
      const writer: any = new Writer({
        metadata: baseMetadata,
        client: makeFakeClient(),
        approverAccountId: "u",
        syncdbOverride: makeFakeSyncDB().syncdb as any,
        logStoreFactory: () => ({
          set: async (_key: string, events: any[]) => {
            publishedAtSave = publish.mock.calls.length;
            saved.push(events);
          },
        }),
        liveLogStreamFactory: () => ({ publish, close: () => {} }),
      });
      const status = (n: number) =>
        ({ type: "status", state: "running", threadId: `${n}`, seq: n }) as any;
      const seqs = (events: any[]) => events.map(({ seq }) => seq);
      try {
        await writer.handle(status(0));
        await waitForCondition(() => saved.length === 1);
        expect(seqs(saved[0])).toEqual([0]);
        for (let n = 1; n < 5; n++) await writer.handle(status(n));
        await delay(20);
        // All wait behind the first message, so nothing is large yet.
        expect(publish).toHaveBeenCalledTimes(1);
        expect(saved).toHaveLength(1);
        // No more events from here on, and the clock stands still.
        release();
        await waitForCondition(() => publish.mock.calls.length === 5);
        await waitForCondition(() => saved.length === 2);
        expect(seqs(saved[1])).toEqual(upTo(5));
        expect(publishedAtSave).toBeLessThan(4);
        await delay(20);
        expect(saved).toHaveLength(2);
      } finally {
        release();
        writer.dispose(true);
        await writer.waitUntilDisposed();
      }
    });

    it("saves 4 MB at once, also right after a save", async () => {
      useTimers();
      const { writer, saved } = await partlySavedTurn(2);
      now += 1_000;
      await writer.handle(bigCommand(2, 5));
      await waitForCondition(() => saved.length === 2);
      expect(chunks(saved[1])).toEqual([0, 1, 2]);
    });

    it("waits after a failed save, however much is unsaved", async () => {
      const advance = useTimers();
      let fail = false;
      const { writer, saved, logSet } = setup(async () => {
        if (fail) throw Error("no");
      });
      await writer.handle(command(0));
      await waitForCondition(() => saved.length === 1);
      await delay(0);
      fail = true;
      await writer.handle(bigCommand(1, 5));
      await waitForCondition(() => writer.lastLogSaveFailed);
      await waitForCondition(() => !writer.pendingLogCheckpoint);
      const tries = logSet.mock.calls.length;
      fail = false;
      await advance(29_000);
      await writer.handle(command(2));
      await delay(5);
      expect(logSet).toHaveBeenCalledTimes(tries);
      await advance(1_000);
      await waitForCondition(() => saved.length === 2);
      expect(chunks(saved[1])).toEqual([0, 1, 2]);
    });

    it("waits at most 30 s while the queue has no copy of an event", async () => {
      const advance = useTimers();
      const { writer, saved } = await partlySavedTurn(2);
      await writer.handle(bigCommand(2, 5));
      await waitForCondition(() => saved.length === 2);
      await delay(0);
      // This log is large enough to wait 160 s.
      (queue.enqueueAcpPayload as any).mockImplementationOnce(() => {
        throw Error("disk full");
      });
      await writer.handle(command(3));
      await advance(30_000);
      expect(saved).toHaveLength(3);
      await writer.handle(command(4));
      await advance(30_000);
      expect(saved).toHaveLength(3);
      await advance(131_000);
      expect(saved).toHaveLength(4);
    });

    it.each([
      ["a large event", [0, 1, 2]],
      ["a late flush", [0, 1]],
    ])(
      "still saves after 30 s when %s reaches a limit",
      async (how, expected) => {
        const advance = useTimers();
        const finish: (() => void)[] = [];
        const { writer, saved, logSet } = setup(
          () => new Promise<void>((resolve) => finish.push(resolve)),
        );
        await writer.handle(command(0));
        await waitForCondition(() => finish.length === 1);
        await advance(90_000);
        finish[0]();
        await waitForCondition(() => saved.length === 1);
        await delay(5);
        (queue.enqueueAcpPayload as any).mockImplementationOnce(() => {
          throw Error("disk full");
        });
        await writer.handle(command(1));
        await advance(10_000);
        if (how === "a large event") {
          await writer.handle(bigCommand(2, 5));
        } else {
          // One message below the limit; the next is counted when it is flushed.
          writer.liveLogMessages = writer.savedLiveLogMessages + 2_499;
          writer.publishLiveLog(command(1));
          await writer.waitForLiveLogFlush();
          expect(
            writer.liveLogMessages - writer.savedLiveLogMessages,
          ).toBeGreaterThanOrEqual(2_500);
        }
        // Silence from here on.
        await advance(19_000);
        expect(logSet).toHaveBeenCalledTimes(1);
        await advance(1_000);
        await waitForCondition(() => finish.length === 2);
        expect(chunks(logSet.mock.calls[1][1])).toEqual(expected);
        finish[1]();
        await waitForCondition(() => saved.length === 2);
      },
    );

    it("does not save again and again for events the log does not show", async () => {
      const advance = useTimers();
      const { writer, saved } = await partlySavedTurn(2);
      await advance(30_000);
      expect(saved).toHaveLength(2);
      await writer.handle({ type: "usage", usage: {}, seq: 2 } as any);
      expect(writer.logEventCount).toBeGreaterThan(writer.savedLogEventCount);
      await advance(600_000);
      expect(writer.logEventCount).toBe(writer.savedLogEventCount);
      expect(writer.logSaveTimer).toBe(undefined);
      expect(saved).toHaveLength(2);
    });

    it("plans no save once it is disposed", async () => {
      const advance = useTimers();
      const { writer, saved } = await partlySavedTurn(3);
      writer.dispose(true);
      await writer.waitUntilDisposed();
      const n = saved.length;
      expect(writer.logSaveTimer).toBe(undefined);
      await advance(600_000);
      expect(saved).toHaveLength(n);
    });

    it("waits after a slow save, never overlaps saves, and picks up what arrived meanwhile", async () => {
      let running = 0;
      let mostRunning = 0;
      let finish: (() => void) | undefined;
      const { writer, saved, logSet } = setup(async () => {
        mostRunning = Math.max(mostRunning, ++running);
        await new Promise<void>((resolve) => (finish = resolve));
        running -= 1;
      });
      await writer.handle(command(0));
      await waitForCondition(() => finish != null);
      // This save takes 20 s, while events keep arriving.
      now += 20_000;
      await writer.handle(command(1));
      finish!();
      await waitForCondition(() => saved.length === 1);
      await delay(0);
      expect(chunks(saved[0])).toEqual([0]);
      // 30 s after it started, and 30 s after it ended: still waiting.
      for (const ms of [10_000, 25_000, 300_000]) {
        now += ms;
        await writer.handle(command(2));
        await delay(5);
        expect(logSet).toHaveBeenCalledTimes(1);
      }
      now += 100_000; // 435 s since it ended; due after 400 s
      finish = undefined;
      await writer.handle(command(3));
      await waitForCondition(() => finish != null);
      finish!();
      await waitForCondition(() => saved.length === 2);
      expect(chunks(saved[1])).toEqual([0, 1, 2, 2, 2, 3]);
      expect(mostRunning).toBe(1);
      const disposing = (async () => {
        writer.dispose(true);
        await writer.waitUntilDisposed();
      })();
      for (let i = 0; i < 20; i++) {
        finish?.();
        await delay(1);
      }
      await disposing;
    });

    it("saves early once 4 MB of non-ASCII text is unsaved", async () => {
      const { writer, saved } = await partlySavedTurn(2);
      await delay(0);
      now += 31_000;
      // 1.5 million characters, 4.5 MB: too many unsaved bytes to wait.
      await writer.handle({
        ...command(2),
        event: {
          type: "terminal",
          terminalId: "t",
          phase: "data",
          chunk: `2:${"漢".repeat(1_500_000)}`,
        },
      } as any);
      await waitForCondition(() => saved.length === 2);
      expect(chunks(saved[1])).toEqual([0, 1, 2]);
      writer.dispose(true);
      await writer.waitUntilDisposed();
    });

    it("does not write an unchanged log again", async () => {
      const { writer, saved } = await partlySavedTurn(3);
      await writer.handle({
        type: "summary",
        finalResponse: "done",
        seq: 3,
      } as any);
      const n = saved.length;
      writer.dispose(true);
      await writer.waitUntilDisposed();
      expect(saved).toHaveLength(n);
    });
  });

  it("never notifies when a turn completes, whatever the old preferences", async () => {
    delete process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS;
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        completion_notification_enabled: true,
        notify_on_turn_finish: true,
      },
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();

    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);

    expect(callHubMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "notifications.createCodexTurnNotice" }),
    );
    writer.dispose?.(true);
  });

  it("notifies when a turn fails, even with completion notices turned off", async () => {
    delete process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS;
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        completion_notification_enabled: false,
        notify_on_turn_finish: false,
      },
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();

    await writer.handle({ type: "error", error: "model capacity exceeded" });
    await writer.handle(null);
    await flush(writer);

    await waitForCondition(() => callHubMock.mock.calls.length > 0);
    expect(callHubMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "notifications.createCodexTurnNotice" }),
    );
    writer.dispose?.(true);
  });

  it("a usage limit that could not be held gets its error notice, not 'paused'", async () => {
    delete process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS;
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: { ...baseMetadata },
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    await writer.handle({
      type: "error",
      error: "Claude could not run this request.",
      failure: { kind: "limit", scope: "credential" },
    });
    await writer.handle(null);
    await flush(writer);
    // E.g. a delivery report's turn, or one at its retry limit.
    await acpTestInternals.publishLimitNoticeAfterHold(
      baseMetadata.message_id,
      false,
    );
    await waitForCondition(() => callHubMock.mock.calls.length > 0);
    const notice = (
      callHubMock.mock.calls.find(
        ([opts]: any) => opts.name === "notifications.createCodexTurnNotice",
      )![0] as any
    ).args[0];
    expect(notice.paused).toBeUndefined();
    expect(notice.title).not.toMatch(/paused/);
    writer.dispose?.(true);
  });

  it("a slow hold is never decided by the clock", async () => {
    delete process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS;
    const timers: { fn: () => void; ms: number }[] = [];
    const real = global.setTimeout;
    const spy = jest.spyOn(global, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
      ...rest: any[]
    ) => {
      timers.push({ fn, ms: Number(ms ?? 0) });
      return real(fn, ms, ...rest);
    }) as any);
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: { ...baseMetadata, message_id: "msg-slow" },
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    try {
      await writer.waitUntilReady();
      await writer.handle({
        type: "error",
        error: "Claude could not run this request.",
        failure: { kind: "limit", scope: "credential" },
      });
      await writer.handle(null);
      await flush(writer);
    } finally {
      spy.mockRestore();
    }
    // The stash's only timer is hours long, and it forgets: it publishes
    // nothing (no "ended" notice for a hold that is still being queued).
    const forget = timers.filter(({ ms }) => ms >= 60 * 60_000);
    expect(forget.length).toBeGreaterThan(0);
    callHubMock.mockClear();
    for (const { fn } of forget) fn();
    await new Promise((resolve) => real(resolve, 10));
    expect(
      callHubMock.mock.calls.filter(
        ([opts]: any) => opts.name === "notifications.createCodexTurnNotice",
      ),
    ).toHaveLength(0);
    writer.dispose?.(true);
  });

  it("a usage limit gets the shared paused notice, not a turn error", async () => {
    delete process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS;
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: { ...baseMetadata },
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    const resets_at = Date.parse("2026-10-21T08:00:00Z");
    await writer.handle({
      type: "error",
      error: "Claude could not run this request.",
      failure: {
        kind: "limit",
        scope: "credential",
        credential_id: "11111111-1111-4111-8111-111111111111",
        resets_at,
      },
    });
    await writer.handle(null);
    await flush(writer);
    // Nothing yet: it waits until the turn's hold is decided.
    expect(
      callHubMock.mock.calls.filter(
        ([opts]: any) => opts.name === "notifications.createCodexTurnNotice",
      ),
    ).toHaveLength(0);
    await acpTestInternals.publishLimitNoticeAfterHold(
      baseMetadata.message_id,
      true,
    );
    await waitForCondition(() => callHubMock.mock.calls.length > 0);
    const call = callHubMock.mock.calls.find(
      ([opts]: any) => opts.name === "notifications.createCodexTurnNotice",
    )![0] as any;
    const notice = call.args[0];
    expect(notice.title).toMatch(/agents paused: usage limit reached$/);
    expect(notice.severity).toBe("info");
    expect(notice.body_markdown).toMatch(/paused, not lost/);
    expect(notice.body_markdown).toMatch(/2026-10-21 08:00 UTC/);
    // Paused, not finished: notifications must say so.
    expect(notice.paused).toBe(true);
    expect(notice.group_key).toBe(
      `usage-limit:credential:11111111-1111-4111-8111-111111111111:${Math.round(resets_at / 3_600_000)}`,
    );
    writer.dispose?.(true);
  });

  it("can disable completion notification creation without changing history", async () => {
    process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS = "0";
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        completion_notification_enabled: true,
      },
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();

    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);

    expect(callHubMock).not.toHaveBeenCalled();
    writer.dispose?.(true);
  });

  it("preserves a legacy completion notification opt-out", async () => {
    delete process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS;
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        notify_on_turn_finish: false,
      },
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();

    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);

    expect(callHubMock).not.toHaveBeenCalled();
    writer.dispose?.(true);
  });

  it("stamps ACP activity markers on the startup placeholder row", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();

    const placeholder = sets.find((row: any) => row.message_id === "msg-0");
    expect(placeholder?.acp_account_id).toBe("u");
    expect(placeholder?.acp_started_at_ms).toBe(1234);
    expect(placeholder?.acp_log_store).toBeTruthy();
    expect(placeholder?.acp_log_key).toBeTruthy();
    expect(placeholder?.acp_log_subject).toBeTruthy();
    expect(placeholder?.acp_live_log_stream).toBeTruthy();
    expect(placeholder?.acp_live_preview_stream).toBeTruthy();
    (writer as any).dispose?.(true);
  });

  it("updates an existing queued placeholder with actual ACP start time", async () => {
    const { syncdb, sets, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      sender_id: "u",
      date: "123",
      message_id: "msg-0",
      thread_id: "thread-0",
      generating: true,
      history: [
        { author_id: "u", content: ":robot: Thinking...", date: "123" },
      ],
      get(key: string) {
        return (this as any)[key];
      },
    });
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "still working" } as any,
      seq: 0,
    } as AcpStreamMessage);

    const startedAtUpdate = sets.find(
      (row: any) =>
        row.message_id === "msg-0" &&
        row.generating === true &&
        row.acp_started_at_ms === 1234,
    );
    expect(startedAtUpdate).toBeTruthy();
    (writer as any).dispose?.(true);
  });

  it("persists the project-visible turn cwd from placeholder through the final response", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      workspaceRoot: "/home/user",
      hostWorkspaceRoot: "/srv/projects/private-host-directory",
      syncdbOverride: syncdb,
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    await writer.waitUntilReady();
    expect(
      sets.find((row) => row.event === "chat")?.acp_working_directory,
    ).toBe("/home/user");
    await writer.handle({
      type: "summary",
      finalResponse: "[Plot](sin-x-squared.png)",
    });
    expect(
      sets.find((row) => row.generating === false)?.acp_working_directory,
    ).toBe("/home/user");
  });

  it("updates turn cwd metadata from runtime config without rewriting streamed content", async () => {
    const { syncdb, sets, getCommits } = makeFakeSyncDB();
    const writer = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb,
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    await writer.waitUntilReady();
    await writer.handle({
      type: "event",
      event: { type: "config", workingDirectory: "/home/user" } as any,
    });
    await flush(writer);
    const metadata = sets.find(
      (row) => row.acp_working_directory === "/home/user",
    );
    expect(metadata).toBeTruthy();
    expect(metadata?.history).toBeUndefined();
    const commitsBefore = getCommits();
    await writer.handle({
      type: "event",
      event: { type: "message", text: "working" },
    });
    await flush(writer);
    expect(getCommits()).toBe(commitsBefore);
  });

  it("preserves a persisted cwd when a writer is reconstructed without its workspace", async () => {
    const { syncdb, sets, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      message_id: baseMetadata.message_id,
      acp_working_directory: "/home/user/original",
    });
    const writer = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb,
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    await writer.waitUntilReady();
    await writer.handle({
      type: "summary",
      finalResponse: "[Plot](sin-x-squared.png)",
    });
    expect(
      sets.find((row) => row.generating === false)?.acp_working_directory,
    ).toBe("/home/user/original");
  });

  it("does not durably rewrite chat rows for streaming events", async () => {
    const { syncdb, setCurrent, getCommits, getSaves } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => {
        if (key === "generating") return true;
        if (key === "acp_started_at_ms") return 1234;
        return undefined;
      },
    });
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    const commitsBefore = getCommits();
    const savesBefore = getSaves();

    await writer.handle({
      type: "event",
      event: { type: "message", text: "streamed text" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    expect(getCommits()).toBe(commitsBefore);
    expect(getSaves()).toBe(savesBefore);
    (writer as any).dispose?.(true);
  });

  it("keeps the writer-side patchflow version budget bounded", async () => {
    const { syncdb, getVersions } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    const baseline = getVersions();

    await writer.handle({
      type: "status",
      state: "init",
      threadId: "thread-live-1",
      seq: 0,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: { type: "message", text: "hello" } as any,
      seq: 1,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: { type: "message", text: "hello again" } as any,
      seq: 2,
    } as AcpStreamMessage);
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 3,
    } as AcpStreamMessage);
    await flush(writer);

    const snapshot = writer.watchdogSnapshot().patchflow;
    expect(snapshot).toEqual(
      expect.objectContaining({
        deltaVersions: expect.any(Number),
        peakDeltaVersions: expect.any(Number),
        target: 6,
        ceiling: 10,
      }),
    );
    expect(snapshot.deltaVersions).toBeLessThanOrEqual(10);
    expect(snapshot.peakDeltaVersions).toBeLessThanOrEqual(10);
    expect(getVersions() - baseline).toBeLessThanOrEqual(10);
    (writer as any).dispose?.(true);
  });

  it("waits for the terminal syncdb save before resolving summary handling", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    let holdSave = false;
    let releaseSave: (() => void) | undefined;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    syncdb.save = async () => {
      if (holdSave) {
        await saveGate;
      }
    };
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    holdSave = true;
    let resolved = false;
    const pending = writer
      .handle({
        type: "summary",
        finalResponse: "done",
        seq: 0,
      } as AcpStreamMessage)
      .then(() => {
        resolved = true;
      });

    await delay(0);
    expect(resolved).toBe(false);

    releaseSave?.();
    await pending;
    expect(resolved).toBe(true);
    (writer as any).dispose?.(true);
  });

  it("defers autorotate until after the terminal syncdb save settles", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    let holdSave = false;
    let releaseSave: (() => void) | undefined;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    syncdb.save = async () => {
      if (holdSave) {
        await saveGate;
      }
    };
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "acp-autorotate-"));
    const chatPath = path.join(tmp, "live.chat");
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        path: chatPath,
      },
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    holdSave = true;

    let resolved = false;
    const pending = writer
      .handle({
        type: "summary",
        finalResponse: "done",
        seq: 0,
      } as AcpStreamMessage)
      .then(() => {
        resolved = true;
      });

    await delay(0);
    expect(resolved).toBe(false);
    expect(rotateChatStore).not.toHaveBeenCalled();

    releaseSave?.();
    await pending;

    expect(resolved).toBe(true);
    expect(rotateChatStore).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_path: chatPath,
      }),
    );
    (writer as any).dispose?.(true);
  });

  it("waits for dispose-triggered syncdb saves before reporting completion", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    let holdSave = false;
    let releaseSave: (() => void) | undefined;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let saves = 0;
    syncdb.save = async () => {
      saves += 1;
      if (holdSave) {
        await saveGate;
      }
    };
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    holdSave = true;
    writer.dispose(true);
    let disposed = false;
    const pending = writer.waitUntilDisposed().then(() => {
      disposed = true;
    });

    await delay(0);
    expect(disposed).toBe(false);
    expect(saves).toBeGreaterThan(0);

    releaseSave?.();
    await pending;
    expect(disposed).toBe(true);
  });

  it("bounds chat writer disposal so terminal jobs can finalize", async () => {
    expect(
      await acpTestInternals.waitForChatWriterDisposal(
        {
          waitUntilDisposed: async () => {
            await new Promise(() => {});
          },
        },
        5,
      ),
    ).toBe(false);
    expect(
      await acpTestInternals.waitForChatWriterDisposal(
        { waitUntilDisposed: async () => {} },
        5,
      ),
    ).toBe(true);
  });

  it("does not finalize the lease before the terminal chat save settles", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    let holdSave = false;
    let releaseSave: (() => void) | undefined;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    syncdb.save = async () => {
      if (holdSave) {
        await saveGate;
      }
    };
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await writer.waitUntilReady();
    holdSave = true;
    const pending = writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);

    await delay(0);
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toHaveLength(0);

    releaseSave?.();
    await pending;

    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            state: "completed",
          }),
        ],
      ]),
    );
    (writer as any).dispose?.(true);
  });

  it("saves a completed turn's fork point before it finalizes the lease", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    writer.runtimeKind = "acp";
    // The session save is slow: the lease waits for it.
    let releaseSessionSave: (() => void) | undefined;
    const saved: string[] = [];
    writer.persistSessionId = (sessionId: string, messageId?: string) =>
      new Promise<void>((resolve) => {
        releaseSessionSave = () => {
          saved.push(`${sessionId}:${messageId}`);
          resolve();
        };
      });
    const pending = writer.handle({
      type: "summary",
      finalResponse: "done",
      threadId: "session-1",
      lastMessageId: "msg_01",
      seq: 0,
    } as AcpStreamMessage);
    await delay(200);
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toHaveLength(0);
    releaseSessionSave?.();
    await pending;
    expect(saved).toEqual(["session-1:msg_01"]);
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [expect.objectContaining({ state: "completed" })],
      ]),
    );
    (writer as any).dispose?.(true);
  });

  it("a session save that hangs does not hold the lease forever", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    writer.terminalStorageTimeoutMs = 5;
    writer.persistSessionId = () => new Promise<void>(() => {});
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      threadId: "session-1",
      lastMessageId: "msg_01",
      seq: 0,
    } as AcpStreamMessage);
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [expect.objectContaining({ state: "completed" })],
      ]),
    );
    (writer as any).dispose?.(true);
    await writer.waitUntilDisposed();
  });

  it("finalizes the lease as completed when verified terminal summary save times out", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    let hangSave = false;
    syncdb.save = async () => {
      if (hangSave) {
        await new Promise(() => {});
      }
    };
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await writer.waitUntilReady();
    hangSave = true;
    writer.terminalStorageTimeoutMs = 5;
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);

    expect(writer.getTerminalState()).toBe("completed");
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            state: "completed",
          }),
        ],
      ]),
    );
    (writer as any).dispose?.(true);
    await writer.waitUntilDisposed();
  });

  it("retains completion when terminal activity persistence times out before the chat commit", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: baseMetadata.message_date,
      sender_id: baseMetadata.sender_id,
      message_id: baseMetadata.message_id,
      thread_id: baseMetadata.thread_id,
      generating: true,
      history: [{ content: ":robot: Thinking..." }],
    });
    let releaseLog: (() => void) | undefined;
    const logGate = new Promise<void>((resolve) => {
      releaseLog = resolve;
    });
    const summary: AcpStreamMessage = {
      type: "summary",
      finalResponse: "done despite the persistence disconnect",
      seq: 0,
    };
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await writer.waitUntilReady();
    (queue.listAcpPayloads as any).mockReturnValue([summary]);
    writer.waitForLiveLogFlush = async () => await logGate;
    writer.terminalStorageTimeoutMs = 5;
    await writer.handle(summary);

    expect(writer.getTerminalState()).toBe("completed");
    expect(
      syncdb.get_one({ event: "chat", message_id: baseMetadata.message_id })
        ?.generating,
    ).toBe(true);
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            state: "completed",
          }),
        ],
      ]),
    );

    releaseLog?.();
    writer.dispose?.(true);
    await writer.waitUntilDisposed();
  });

  it("does not write a duplicate terminal assistant patch during dispose", async () => {
    const { syncdb, getVersions } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    const versionsAfterSummary = getVersions();
    writer.dispose(true);
    await writer.waitUntilDisposed();

    expect(getVersions()).toBe(versionsAfterSummary);
  });

  it("stamps activity log refs from thread_id and message_id", async () => {
    const { syncdb, sets, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    const metadata: AcpChatContext = {
      ...baseMetadata,
      path: "folder/chat.chat",
      message_id: "assistant-msg-7",
      thread_id: "thread-7",
    } as any;
    const writer: any = new ChatStreamWriter({
      metadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    const final = findLastChatSet(sets) as any;
    expect(final.acp_log_store).toBe("acp-log/folder/chat.chat");
    expect(final.acp_log_key).toBe("thread-7:assistant-msg-7");
    expect(final.acp_log_subject).toBe(
      "project.p.acp-log.thread-7.assistant-msg-7",
    );
    expect(final.acp_live_log_stream).toBeNull();
    expect(final.acp_live_preview_stream).toBeNull();
    (writer as any).dispose?.(true);
  });

  it("clears the live streams so that other replicas drop them too", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    const chatSets = sets.filter(
      (row: any) => row.event === "chat" && row.message_id === "msg-0",
    );
    const placeholder: any = chatSets[0];
    const final: any = chatSets[chatSets.length - 1];
    expect(placeholder?.acp_live_log_stream).toBeTruthy();
    expect(placeholder?.acp_live_preview_stream).toBeTruthy();
    expect(final?.generating).toBe(false);
    // "done" has no inline code links, so the final update clears stale ones.
    expect(final?.inline_code_links).toBeNull();

    // The writer's own document, and a replica that only sees the patch as it
    // travels over the wire (JSON), must end up with the same value. The base
    // row also carries stale inline code links from an earlier write.
    const base = immer_from_str(
      `${JSON.stringify({
        ...placeholder,
        inline_code_links: [{ code: "x.py", path: "x.py" }],
      })}\n`,
      [...CHAT_PRIMARY_KEYS],
      [...CHAT_STRING_COLS],
    );
    const author = base.set(final);
    const wire = JSON.parse(JSON.stringify(base.make_patch(author)));
    const replica = base.apply_patch(wire);
    const replicaRow = replica.get_one({ message_id: "msg-0" });
    expect(replicaRow.acp_live_log_stream).toBeUndefined();
    expect(replicaRow.acp_live_preview_stream).toBeUndefined();
    expect(replicaRow.inline_code_links).toBeUndefined();
    expect(replica.to_str()).toBe(author.to_str());
    expect(replica.hash()).toBe(author.hash());
    (writer as any).dispose?.(true);
  });

  it("publishes live status/events to the ephemeral stream and persists the final log once", async () => {
    const { syncdb } = makeFakeSyncDB();
    const persistedLogs: any[][] = [];
    const livePayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async (_key: string, value: any[]) => {
            persistedLogs.push(value);
          },
        }) as any,
      liveLogStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            livePayloads.push(payload);
            return { seq: livePayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await writer.handle({
      type: "status",
      state: "running",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);
    await (writer as any).waitForLiveLogFlush();

    await writer.handle({
      type: "event",
      event: { type: "message", text: "hi" } as any,
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);
    await (writer as any).waitForLiveLogFlush();

    const liveEvents = flattenLivePayloads(livePayloads);
    expect(liveEvents).toHaveLength(2);
    expect(liveEvents[0].type).toBe("status");
    expect((liveEvents[0] as any).state).toBe("running");
    expect(liveEvents[1].type).toBe("event");
    expect(persistedLogs).toHaveLength(1);
    expect(persistedLogs[0]).toEqual([
      expect.objectContaining({ type: "status", state: "running" }),
    ]);

    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 2,
    } as AcpStreamMessage);
    await flush(writer);

    expect(flattenLivePayloads(livePayloads)).toHaveLength(3);
    expect(persistedLogs).toHaveLength(2);
    expect(persistedLogs[1][0]?.type).toBe("status");
    expect(persistedLogs[1].at(-1)?.type).toBe("summary");
    (writer as any).dispose?.(true);
  });

  it("retries terminal commit verification when generating looks stale", async () => {
    const sets: RecordedSet[] = [];
    let commits = 0;
    let saves = 0;
    let staleReads = 2;
    let current: any = {};
    const syncdb: any = {
      metadata: baseMetadata,
      isReady: () => true,
      get_one: () => {
        if (staleReads > 0) {
          staleReads -= 1;
          return {
            generating: true,
            get: (key: string) => (key === "generating" ? true : undefined),
          };
        }
        return current;
      },
      set: (val: any) => {
        sets.push(val);
        current = { ...(current ?? {}), ...val };
      },
      commit: () => {
        commits += 1;
      },
      save: async () => {
        saves += 1;
      },
      close: async () => {},
    };

    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    const final = findLastChatSet(sets)!;
    expect(final.generating).toBe(false);
    expect(commits).toBeGreaterThanOrEqual(1);
    expect(saves).toBeGreaterThanOrEqual(1);
    (writer as any).dispose?.(true);
  });

  it("keeps usage but commits final state", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "usage",
      usage: { tokens: 1 } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    const final = findLastChatSet(sets)!;
    expect(final.generating).toBe(false);
    expect((writer as any).usage).toBeTruthy();
    (writer as any).dispose?.(true);
  });

  it("replays queued payloads without losing content", async () => {
    (queue.listAcpPayloads as any).mockReturnValue([
      {
        type: "event",
        event: { type: "message", text: "queued" },
        seq: 0,
      },
    ]);
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await (writer as any).handle({
      type: "summary",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);
    expect((queue.enqueueAcpPayload as any).mock.calls.length).toBe(1);
    (writer as any).dispose?.(true);
  });

  it("durably finalizes a queued terminal payload during initialization", async () => {
    (queue.listAcpPayloads as any).mockReturnValue([
      {
        type: "event",
        event: { type: "message", text: "recovered output" },
        seq: 0,
      },
      {
        type: "summary",
        finalResponse: "recovered final response",
        seq: 1,
      },
    ]);
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await writer.ready;
    await flush(writer);

    expect(findLastChatSet(sets)?.generating).toBe(false);
    expect(findLastChatSet(sets)?.history?.[0]?.content).toContain(
      "recovered final response",
    );
    expect(
      sets.find(
        (row) => row.event === "chat-thread-state" && row.state === "running",
      ),
    ).toBeUndefined();
    expect(queue.clearAcpPayloads).toHaveBeenCalledTimes(1);
    writer.dispose?.(true);
  });

  it("retains queued output when an unfinished writer is disposed", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.handle({
      type: "event",
      event: { type: "message", text: "partial output" },
      seq: 0,
    } as AcpStreamMessage);

    writer.dispose?.(true);
    await writer.waitUntilDisposed();

    expect(queue.clearAcpPayloads).not.toHaveBeenCalled();
  });

  it("publishes live logs and persists AKV at terminal", async () => {
    const logSet = jest.fn().mockResolvedValue(undefined);
    const livePublish = jest.fn().mockResolvedValue({
      seq: 1,
      time: Date.now(),
    });
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: logSet,
        }) as any,
      liveLogStreamFactory: () =>
        ({
          publish: livePublish,
          close: () => {},
        }) as any,
    });
    const payload: AcpStreamMessage = {
      type: "event",
      event: { type: "message", text: "hi" } as any,
      seq: 0,
    };
    await (writer as any).handle(payload);
    await flush(writer);
    await (writer as any).waitForLiveLogFlush();
    expect(livePublish).toHaveBeenCalledTimes(1);
    await waitForCondition(() => logSet.mock.calls.length > 0);
    expect(logSet).toHaveBeenCalledTimes(1);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);
    expect(livePublish).toHaveBeenCalledTimes(2);
    expect(logSet).toHaveBeenCalledTimes(2);
    (writer as any).dispose?.(true);
  });

  it("publishes live log events to the ephemeral stream in order", async () => {
    const livePayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      liveLogStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            livePayloads.push(payload);
            return { seq: livePayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "Hel" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);
    await writer.handle({
      type: "event",
      event: { type: "message", text: "lo" } as any,
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);
    await (writer as any).waitForLiveLogFlush();

    const liveEvents = flattenLivePayloads(livePayloads);
    expect(liveEvents).toHaveLength(2);
    expect(liveEvents[0]).toMatchObject({ seq: 0, type: "event" });
    expect(liveEvents[1]).toMatchObject({ seq: 1, type: "event" });
    (writer as any).dispose?.(true);
  });

  it("publishes only preview-relevant payloads to the preview stream", async () => {
    const livePayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      liveLogStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            livePayloads.push(payload);
            return { seq: livePayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await writer.handle({
      type: "status",
      state: "running",
      threadId: "thread-0",
      seq: 0,
      time: 1000,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: { type: "message", text: "Checking the code path." } as any,
      seq: 1,
      time: 1100,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "file",
        path: "src/example.ts",
        operation: "write",
      } as any,
      seq: 2,
      time: 3500,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "thinking",
        text: "The file write completed.",
      } as any,
      seq: 3,
      time: 3550,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: "Checking the code path.\n\nThe file write completed.",
      } as any,
      seq: 4,
      time: 3575,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "subagent",
        operationId: "spawn-1",
        threadId: "child-1",
        state: "running",
      } as any,
      seq: 5,
      time: 3590,
    } as AcpStreamMessage);
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 6,
      time: 3600,
    } as AcpStreamMessage);
    await flush(writer);
    await writer.waitForLiveLogFlush();
    await writer.waitForLivePreviewFlush();

    const liveEvents = flattenLivePayloads(livePayloads);
    const previewEvents = flattenLivePayloads(previewPayloads);
    expect(liveEvents.some((event) => event.type === "event")).toBe(true);
    expect(
      previewEvents.some(
        (event) => event.type === "event" && event.event.type === "file",
      ),
    ).toBe(false);
    expect(previewEvents).toEqual([
      expect.objectContaining({
        type: "status",
        state: "running",
        seq: 0,
      }),
      expect.objectContaining({
        type: "event",
        seq: 1,
        event: expect.objectContaining({
          type: "message",
          text: "Checking the code path.",
        }),
      }),
      // Of the file write only that the turn is active, not the file.
      {
        type: "event",
        seq: 2,
        time: 3500,
        event: { type: "turn_phase", phase: "working" },
      },
      // The agent's reasoning is shown inline too (muted).
      expect.objectContaining({
        type: "event",
        seq: 3,
        event: expect.objectContaining({
          type: "thinking",
          text: "The file write completed.",
        }),
      }),
      expect.objectContaining({
        type: "event",
        seq: 4,
        event: expect.objectContaining({
          type: "message",
          text: "Checking the code path.\n\nThe file write completed.",
        }),
      }),
      expect.objectContaining({
        type: "event",
        seq: 5,
        event: expect.objectContaining({
          type: "subagent",
          threadId: "child-1",
          state: "running",
        }),
      }),
      expect.objectContaining({
        type: "summary",
        seq: 6,
        finalResponse: "done",
      }),
    ]);
    expect(
      getLiveResponseBlocks(previewEvents, [
        { date: 2500, text: "please verify the file write", state: "sent" },
      ]),
    ).toEqual([
      {
        kind: "agent",
        text: "Checking the code path.",
        time: 1100,
        state: undefined,
      },
      {
        kind: "guidance",
        text: "please verify the file write",
        time: 2500,
        state: "sent",
      },
      { kind: "thinking", text: "The file write completed.", time: 3550 },
      {
        kind: "agent",
        text: "The file write completed.",
        time: 3575,
      },
    ]);
    (writer as any).dispose?.(true);
  });

  it("publishes a usage warning in the live preview, without an inline block", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await writer.handle({
      type: "event",
      event: { type: "usage_warning", window: "7d", threshold: 95 },
      seq: 0,
      time: 1000,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: { type: "message", text: "Working on it." } as any,
      seq: 1,
      time: 1100,
    } as AcpStreamMessage);
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 2,
      time: 1200,
    } as AcpStreamMessage);
    await flush(writer);
    await writer.waitForLivePreviewFlush();

    const previewEvents = flattenLivePayloads(previewPayloads);
    expect(previewEvents).toContainEqual(
      expect.objectContaining({
        type: "event",
        seq: 0,
        event: { type: "usage_warning", window: "7d", threshold: 95 },
      }),
    );
    expect(getLiveResponseBlocks(previewEvents, [])).toEqual([
      expect.objectContaining({ kind: "agent", text: "Working on it." }),
    ]);
    (writer as any).dispose?.(true);
  });

  it("reports a summary in the live preview without the tool call itself", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await writer.handle({
      type: "event",
      event: { type: "message", text: "Working on it." } as any,
      seq: 0,
      time: 1000,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "harness",
        source: "acp",
        kind: "update",
        data: {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          title: "Compact conversation",
          status: "in_progress",
          _meta: { claudeCode: { toolName: "compact" } },
        },
      },
      seq: 1,
      time: 1100,
    } as AcpStreamMessage);
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 2,
      time: 1200,
    } as AcpStreamMessage);
    await flush(writer);
    await writer.waitForLivePreviewFlush();

    const previewEvents = flattenLivePayloads(previewPayloads);
    expect(previewEvents).toContainEqual({
      type: "event",
      seq: 1,
      time: 1100,
      event: { type: "turn_phase", phase: "compacting" },
    });
    expect(JSON.stringify(previewEvents)).not.toContain("Compact conversation");
    expect(getLiveResponseBlocks(previewEvents, [])).toEqual([
      expect.objectContaining({ kind: "agent", text: "Working on it." }),
    ]);
    (writer as any).dispose?.(true);
  });

  it("publishes cumulative preview snapshots for raw agent deltas", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await writer.handle({
      type: "status",
      state: "running",
      threadId: "thread-0",
      seq: 0,
      time: 1000,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: "I'm going to inspect ",
        delta: true,
      } as any,
      seq: 1,
      time: 1100,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "thinking",
        text: "Checking implementation details.",
      } as any,
      seq: 2,
      time: 1200,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: "the preview stream path ",
        delta: true,
      } as any,
      seq: 3,
      time: 1300,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "file",
        path: "src/example.ts",
        operation: "read",
      } as any,
      seq: 4,
      time: 1400,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: "and fix it.",
        delta: true,
      } as any,
      seq: 5,
      time: 1500,
    } as AcpStreamMessage);
    await writer.handle({
      type: "summary",
      finalResponse: "I'm going to inspect the preview stream path and fix it.",
      seq: 6,
      time: 1600,
    } as AcpStreamMessage);
    await flush(writer);
    await writer.waitForLivePreviewFlush();

    const previewEvents = flattenLivePayloads(previewPayloads);
    const previewMessages = previewEvents.filter(
      (event) => event.type === "event" && event.event.type === "message",
    );
    expect(previewMessages).toEqual([
      expect.objectContaining({
        type: "event",
        seq: 1,
        event: expect.objectContaining({
          type: "message",
          text: "I'm going to inspect ",
          delta: false,
        }),
      }),
      expect.objectContaining({
        type: "event",
        seq: 3,
        event: expect.objectContaining({
          type: "message",
          text: "I'm going to inspect the preview stream path ",
          delta: false,
        }),
      }),
      expect.objectContaining({
        type: "event",
        seq: 5,
        event: expect.objectContaining({
          type: "message",
          text: "I'm going to inspect the preview stream path and fix it.",
          delta: false,
        }),
      }),
    ]);
    // Reasoning streamed within the message is published, but does not
    // break the message's cumulative text.
    expect(
      previewEvents.filter(
        (event) => event.type === "event" && event.event.type === "thinking",
      ),
    ).toEqual([
      expect.objectContaining({
        seq: 2,
        event: expect.objectContaining({
          text: "Checking implementation details.",
        }),
      }),
    ]);
    expect(
      previewEvents.some(
        (event) => event.type === "event" && event.event.type === "file",
      ),
    ).toBe(false);
    expect(
      previewEvents.some((event) => event.type === "status" && event.seq === 2),
    ).toBe(false);
    expect(getLiveResponseMarkdown(previewEvents)).toBe(
      "I'm going to inspect the preview stream path and fix it.",
    );
    (writer as any).dispose?.(true);
  });

  it("flushes trailing preview text before later activity gets ahead", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: "capability ledger/schema, provider decisions, dependency DAG",
        delta: true,
      },
      seq: 0,
      time: 1000,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: ", and parallelizable priorities.",
        delta: true,
      },
      seq: 1,
      time: 1010,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: {
        type: "terminal",
        terminalId: "tool-1",
        phase: "start",
        command: "rg provider",
      },
      seq: 2,
      time: 1020,
    } as AcpStreamMessage);

    expect(writer.livePreviewBatcher.snapshot().pendingItems).toBe(0);
    await waitForCondition(() => previewPayloads.length >= 1);
    const previewEvents = flattenLivePayloads(previewPayloads);
    expect(
      previewEvents.filter(
        (event) => event.type === "event" && event.event.type === "message",
      ),
    ).toHaveLength(1);
    expect(getLiveResponseMarkdown(previewEvents)).toBe(
      "capability ledger/schema, provider decisions, dependency DAG, and parallelizable priorities.",
    );
    writer.dispose?.(true);
  });

  it("publishes a final preview without requiring a successor after a slow publish", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    let publishCount = 0;
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            publishCount += 1;
            if (publishCount === 1) {
              await delay(600);
            }
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: "Reviewing config objects",
        delta: true,
      },
      seq: 1,
      time: 1000,
    } as AcpStreamMessage);
    await writer.waitForLivePreviewFlush();
    expect(previewPayloads).toHaveLength(1);
    expect(
      writer.livePreviewBatcher.snapshot().nextDelayMs,
    ).toBeLessThanOrEqual(250);

    // There is intentionally no status, tool event, summary, or later token to
    // force a flush. The final delta must publish on its own bounded timer.
    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: " changed.",
        delta: true,
      },
      seq: 2,
      time: 1010,
    } as AcpStreamMessage);
    await waitForCondition(() => previewPayloads.length >= 2, 500);

    expect(previewPayloads).toHaveLength(2);
    expect(getLiveResponseMarkdown(flattenLivePayloads(previewPayloads))).toBe(
      "Reviewing config objects changed.",
    );
    writer.dispose?.(true);
  });

  it("keeps complete agent delta updates in one preview document", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    const first =
      "The production edge is healthy. I am checking the project hosts next.";
    const second =
      "The project-host audit is complete. All remaining containers are healthy.";
    await writer.handle({
      type: "event",
      event: { type: "message", text: first, delta: true } as any,
      seq: 0,
      time: 1000,
    } as AcpStreamMessage);
    await writer.handle({
      type: "status",
      state: "running",
      seq: 10,
      time: 1500,
    } as AcpStreamMessage);
    await writer.handle({
      type: "event",
      event: { type: "message", text: second, delta: true } as any,
      seq: 20,
      time: 2000,
    } as AcpStreamMessage);
    await writer.waitForLivePreviewFlush();

    const previewEvents = flattenLivePayloads(previewPayloads);
    const latestPreview = previewEvents
      .filter(
        (event) => event.type === "event" && event.event.type === "message",
      )
      .at(-1) as any;
    expect(latestPreview.event.text).toBe(`${first}\n\n${second}`);
    expect(getLiveResponseMarkdown(previewEvents)).toBe(
      `${first}\n\n${second}`,
    );
    expect(getLiveResponseBlocks(previewEvents)).toEqual([
      expect.objectContaining({
        kind: "agent",
        text: `${first}\n\n${second}`,
      }),
    ]);
    writer.dispose?.(true);
  });

  it("preserves ACP paragraph boundaries in live previews and saved responses", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      runtimeKind: "acp",
      syncdbOverride: syncdb as any,
      logStoreFactory: () => ({ set: async () => {} }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });
    const expected =
      "I'll restart it detached.\n\nNow wire it into `add-collaborators.tsx`:\n\nNow the tests:";
    const emitText = async (text: string) => {
      await writer.handle({
        type: "event",
        event: { type: "message", text, delta: true },
      });
    };
    await writer.handle({ type: "status", state: "running" });
    await emitText("I'll restart it det");
    await emitText("ached.");
    await writer.handle({
      type: "event",
      event: {
        type: "harness",
        source: "acp",
        kind: "update",
        data: {
          sessionUpdate: "tool_call",
          toolCallId: "inspect",
          title: "Inspect project",
          status: "completed",
        },
      },
    });
    await emitText("\n\nNow wire it into `add-collab");
    await emitText("orators.tsx`:");
    await emitText("\n\nNow the tests:");
    await writer.waitForLivePreviewFlush();

    const previewEvents = flattenLivePayloads(previewPayloads);
    expect(getLiveResponseMarkdown(previewEvents)).toBe(expected);
    expect(getLiveResponseBlocks(previewEvents)).toEqual([
      expect.objectContaining({ kind: "agent", text: expected }),
    ]);

    await writer.handle({ type: "summary", finalResponse: expected });
    await flush(writer);
    await writer.waitForLivePreviewFlush();
    expect(findLastChatSet(sets)?.history?.[0]?.content).toBe(expected);
    expect(getLiveResponseMarkdown(flattenLivePayloads(previewPayloads))).toBe(
      expected,
    );
    writer.dispose(true);
  });

  it("preserves a leading delta that matches the start of an earlier update", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await writer.handle({
      type: "event",
      event: { type: "message", text: "Initial update.", delta: true },
      seq: 0,
      time: 1000,
    } as AcpStreamMessage);
    await writer.handle({
      type: "status",
      state: "running",
      seq: 1,
      time: 2000,
    } as AcpStreamMessage);
    for (const [seq, text] of ["I", " am", " keeping the output."].entries()) {
      await writer.handle({
        type: "event",
        event: { type: "message", text, delta: true },
        seq: seq + 2,
        time: 3000 + seq,
      } as AcpStreamMessage);
    }
    await writer.waitForLivePreviewFlush();

    const previewEvents = flattenLivePayloads(previewPayloads);
    const latestPreview = previewEvents
      .filter(
        (event) => event.type === "event" && event.event.type === "message",
      )
      .at(-1) as any;
    expect(latestPreview.event.text).toBe(
      "Initial update.\n\nI am keeping the output.",
    );
    expect(getLiveResponseBlocks(previewEvents)).toEqual([
      expect.objectContaining({
        kind: "agent",
        text: "Initial update.\n\nI am keeping the output.",
      }),
    ]);
    writer.dispose?.(true);
  });

  it("retries a failed preview publish without waiting for more agent output", async () => {
    const previewPayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    let publishAttempts = 0;
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
      livePreviewStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            publishAttempts += 1;
            if (publishAttempts === 1) {
              throw new Error("transient preview transport failure");
            }
            previewPayloads.push(payload);
            return { seq: previewPayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });
    const replacementStream = {
      publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
        publishAttempts += 1;
        previewPayloads.push(payload);
        return { seq: previewPayloads.length, time: Date.now() };
      },
      close: () => {},
    };
    writer.getLivePreviewStream = async () =>
      publishAttempts === 0 ? writer.livePreviewStream : replacementStream;

    await writer.handle({
      type: "event",
      event: {
        type: "message",
        text: "This snapshot must not be dropped.",
        delta: true,
      },
      seq: 0,
      time: 1000,
    } as AcpStreamMessage);
    await writer.waitForLivePreviewFlush();

    expect(publishAttempts).toBe(2);
    expect(flattenLivePayloads(previewPayloads)).toEqual([
      expect.objectContaining({
        seq: 0,
        event: expect.objectContaining({
          text: "This snapshot must not be dropped.",
          delta: false,
        }),
      }),
    ]);
    writer.dispose?.(true);
  });

  // Streams of a connection that takes a message but does not drain: publishing
  // does not end until release().
  function makeStuckWriter() {
    const preview: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const log: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const stuckStream = (payloads: typeof preview) =>
      ({
        publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
          payloads.push(payload);
          await released;
          return { seq: payloads.length, time: Date.now() };
        },
        close: () => {},
      }) as any;
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () => ({ set: async () => {} }) as any,
      liveLogStreamFactory: () => stuckStream(log),
      livePreviewStreamFactory: () => stuckStream(preview),
    });
    return { writer, preview, log, release };
  }

  it("keeps only the newest text waiting while a preview publish is stuck", async () => {
    const { writer, preview, release } = makeStuckWriter();
    let seq = 0;
    const send = async (event: object) => {
      await writer.handle({
        type: "event",
        event,
        seq,
        time: 1000 + seq,
      } as AcpStreamMessage);
      seq += 1;
    };
    let text = "";
    for (let i = 0; i < 2000; i++) {
      const piece = `${i} ${"word ".repeat(20)}`;
      text += piece;
      await send({ type: "message", text: piece, delta: true });
      if (i % 100 === 50) {
        await send({ type: "thinking", text: `thought ${i}` });
      }
    }
    void writer.livePreviewBatcher.flush();
    await waitForCondition(() => preview.length === 1);

    // Without a limit, 2000 snapshots of up to 200 KB would be waiting.
    const waiting = writer.livePreviewBatcher.snapshot();
    expect(waiting.waitingBatches).toBe(1);
    expect(waiting.waitingItems).toBeLessThan(45);

    release();
    await writer.waitForLivePreviewFlush();
    expect(preview).toHaveLength(2);
    const events = flattenLivePayloads(preview) as any[];
    expect(events.at(-1).event.text).toBe(text);
    expect(
      events
        .filter((x) => x.event.type === "thinking")
        .flatMap((x) => x.event.text.split("\n\n")),
    ).toEqual(Array.from({ length: 20 }, (_, i) => `thought ${100 * i + 50}`));
    expect(events.map((x) => x.seq)).toEqual(
      events.map((x) => x.seq).sort((a, b) => a - b),
    );
    writer.dispose?.(true);
  });

  it("doesn't wait for a stuck preview publish at each activity", async () => {
    const { writer, release } = makeStuckWriter();
    const batcher = writer.livePreviewBatcher;
    const flush = jest.spyOn(batcher, "flush");
    const startFlush = jest.spyOn(batcher, "startFlush");
    let seq = 0;
    const send = async (message: object) => {
      await writer.handle({ ...message, seq, time: 1000 + seq } as any);
      seq += 1;
    };
    await send({ type: "event", event: { type: "message", text: "hello" } });
    for (let i = 0; i < 50; i++) {
      await send({
        type: "event",
        event: { type: "terminal", terminalId: "t", phase: "data", chunk: "x" },
      });
      await send({ type: "status", state: "running" });
    }
    expect(startFlush).toHaveBeenCalledTimes(100);
    expect(flush).not.toHaveBeenCalled();
    release();
    await writer.waitForLivePreviewFlush();
    writer.dispose?.(true);
  });

  it("limits what waits while a live log publish is stuck", async () => {
    const MB = 1024 * 1024;
    const { writer, log, release } = makeStuckWriter();
    const chunk = "x".repeat(MB);
    for (let seq = 0; seq < 30; seq++) {
      await writer.handle({
        type: "event",
        event: { type: "terminal", terminalId: "t", phase: "data", chunk },
        seq,
        time: 1000 + seq,
      } as AcpStreamMessage);
      // each in a batch of its own
      void writer.liveLogBatcher.flush();
    }
    const waiting = writer.liveLogBatcher.snapshot();
    expect(waiting.waitingBytes).toBeLessThanOrEqual(8 * MB);
    expect(waiting.waitingBatches).toBe(7);

    release();
    await writer.waitForLiveLogFlush();
    expect(flattenLivePayloads(log).map((x) => x.seq)).toEqual([
      0, 23, 24, 25, 26, 27, 28, 29,
    ]);
    // The log that is saved has all of it.
    expect(
      writer.events.reduce(
        (sum: number, x: any) => sum + (x.event?.chunk?.length ?? 0),
        0,
      ),
    ).toBe(30 * MB);
    writer.dispose?.(true);
  });

  it("counts events and log bytes of all writers", async () => {
    expect(getAcpMemoryCounts().writers).toBe(0);
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    const chunk = "x".repeat(5000);
    for (const seq of [0, 1]) {
      await writer.handle({
        type: "event",
        event: { type: "terminal", terminalId: "t", phase: "data", chunk },
        seq,
        time: 1000 + seq,
      } as AcpStreamMessage);
    }
    const counts = getAcpMemoryCounts();
    expect(counts).toMatchObject({ writers: 1, finished: 0 });
    expect(counts.events).toBe(writer.events.length);
    expect(counts.logBytes).toBeGreaterThan(10_000);
    expect(counts.logBytes).toBeLessThan(11_000);
    expect(counts.largestLogBytes).toBe(counts.logBytes);
    writer.dispose?.(true);
    expect(getAcpMemoryCounts().writers).toBe(0);
  });

  it("persists durable timestamps on live and terminal log events", async () => {
    const logSet = jest.fn().mockResolvedValue(undefined);
    const livePayloads: Array<AcpStreamMessage | AcpStreamMessage[]> = [];
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: logSet,
        }) as any,
      liveLogStreamFactory: () =>
        ({
          publish: async (payload: AcpStreamMessage | AcpStreamMessage[]) => {
            livePayloads.push(payload);
            return { seq: livePayloads.length, time: Date.now() };
          },
          close: () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "hi" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    const persistedEvents = logSet.mock.calls[0]?.[1];
    const liveEvents = flattenLivePayloads(livePayloads);
    expect(typeof liveEvents?.[0]?.time).toBe("number");
    expect(Array.isArray(persistedEvents)).toBe(true);
    expect(typeof persistedEvents?.[0]?.time).toBe("number");

    (writer as any).dispose?.(true);
  });

  it("clears generating and queue on error", async () => {
    const { syncdb, sets, setCurrent } = makeFakeSyncDB();
    setCurrent({
      get: (key: string) => (key === "generating" ? true : undefined),
    });
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "oops" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "error",
      error: "failed",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    const final = findLastChatSet(sets)!;
    expect(final.generating).toBe(false);
    expect(final.history?.[0]?.content).toContain("oops");
    expect(final.history?.[0]?.content).toContain("failed");
    expect((queue.clearAcpPayloads as any).mock.calls.length).toBe(1);
    (writer as any).dispose?.(true);
  });

  it("retries activity persistence before clearing the recovery queue", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const logSet = jest
      .fn()
      .mockRejectedValueOnce(new Error("temporary activity store failure"))
      .mockResolvedValue(undefined);
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: logSet,
        }) as any,
    });

    await writer.handle({
      type: "event",
      event: { type: "message", text: "work completed" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    // The retry already wrote the whole log, so it is not written again.
    expect(logSet).toHaveBeenCalledTimes(2);
    expect(logSet.mock.calls[1][1].map(({ type }) => type)).toEqual([
      "event",
      "summary",
    ]);
    expect(queue.clearAcpPayloads).toHaveBeenCalledTimes(1);
    expect(findLastChatSet(sets)?.generating).toBe(false);
    writer.dispose?.(true);
  });

  it("does not overwrite error content when summary arrives afterward", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "error",
      error: "failed",
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "duplicate failure text",
      threadId: "thread-after-error",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).content).toContain("failed");
    expect((writer as any).content).not.toContain("duplicate failure text");
    expect((writer as any).getKnownThreadIds()).toContain("thread-after-error");
    expect(sets.some((row) => row.generating === false)).toBe(true);
    (writer as any).dispose?.(true);
  });

  it("sanitizes usage limit errors and strips podman warning noise", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "error",
      error:
        'You have reached your 5-hour AI usage limit. Please try again later or upgrade your membership. time="2026-03-15T19:28:14Z" level=warning msg="The cgroupv2 manager is set to systemd but there is no systemd user session available" time="2026-03-15T19:28:14Z" level=warning msg="For using systemd, you may need to log in using a user session" time="2026-03-15T19:28:14Z" level=warning msg="Alternatively, you can enable lingering with: loginctl enable-linger 1002 (possibly as root)" time="2026-03-15T19:28:14Z" level=warning msg="Falling back to --cgroup-manager=cgroupfs"',
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    const final = findLastChatSet(sets) as any;
    expect(final.generating).toBe(false);
    expect((writer as any).content).toContain("**AI usage limit reached**");
    expect((writer as any).content).toContain(
      "You have reached your 5-hour AI usage limit.",
    );
    expect((writer as any).content).toContain("/settings/membership");
    expect((writer as any).content).toContain("/settings/ai");
    expect((writer as any).content).not.toContain(
      "The cgroupv2 manager is set to systemd",
    );
    expect((writer as any).content).not.toContain(
      "Falling back to --cgroup-manager=cgroupfs",
    );
    (writer as any).dispose?.(true);
  });

  it("keeps streamed final message when error arrives before summary", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "final answer text" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "error",
      error: "connection reset",
      seq: 1,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "final answer text",
      threadId: "thread-after-connection-error",
      seq: 2,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).content).toContain("final answer text");
    expect((writer as any).content).not.toContain("connection reset");
    expect((writer as any).getKnownThreadIds()).toContain(
      "thread-after-connection-error",
    );
    (writer as any).dispose?.(true);
  });

  it("addLocalEvent keeps chat-row writes deferred until terminal state", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    const setCountBefore = sets.length;
    (writer as any).addLocalEvent({
      type: "message",
      text: "local",
    });
    (writer as any).commit.flush();
    await delay(0);

    expect(sets.length).toBe(setCountBefore);
    (writer as any).dispose?.(true);
  });

  it("registers thread ids from summary", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      threadId: "thread-1",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).getKnownThreadIds()).toContain("thread-1");
    (writer as any).dispose?.(true);
  });

  it("registers live thread ids from status payloads", async () => {
    const { syncdb, sets, getVersions } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();
    const versionsBefore = getVersions();

    await (writer as any).handle({
      type: "status",
      state: "init",
      threadId: "thread-live-1",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).getKnownThreadIds()).toContain("thread-live-1");
    expect(getVersions() - versionsBefore).toBe(2);
    const metadataUpdate = sets.find(
      (row: any) =>
        row.message_id === "msg-0" && row.acp_thread_id === "thread-live-1",
    );
    const threadCfgUpdate = sets.find(
      (row: any) =>
        row.event === "chat-thread-config" &&
        row.thread_id === baseMetadata.thread_id,
    );
    expect(metadataUpdate).toBeTruthy();
    expect(threadCfgUpdate?.acp_config?.sessionId).toBe("thread-live-1");
    (writer as any).dispose?.(true);
  });

  it("does not rewrite thread-state for duplicate live running status", async () => {
    const { syncdb, getVersions } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer.waitUntilReady();

    await writer.handle({
      type: "status",
      state: "running",
      threadId: "thread-live-1",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);
    const versionsAfterFirst = getVersions();

    await writer.handle({
      type: "status",
      state: "running",
      threadId: "thread-live-1",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    expect(getVersions()).toBe(versionsAfterFirst);
    (writer as any).dispose?.(true);
  });

  it("replaces an existing writer for the same chat key", async () => {
    const { syncdb: syncdb1 } = makeFakeSyncDB();
    const { syncdb: syncdb2, sets } = makeFakeSyncDB();

    const writer1: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb1 as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer1.waitUntilReady();
    expect(writer1.isClosed()).toBe(false);

    const writer2: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb2 as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    await writer2.waitUntilReady();

    expect(writer1.isClosed()).toBe(true);

    await writer2.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer2);

    const final = findLastChatSet(sets)!;
    expect(final.generating).toBe(false);
    writer1.dispose?.(true);
    writer2.dispose?.(true);
  });

  it("tracks lease lifecycle from running to completed", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      sessionKey: "thread-seed",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "hello" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      threadId: "thread-1",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    expect((turns.startAcpTurnLease as any).mock.calls.length).toBe(1);
    expect(
      (turns.heartbeatAcpTurnLease as any).mock.calls.length,
    ).toBeGreaterThan(0);
    expect(
      (turns.updateAcpTurnLeaseSessionId as any).mock.calls.length,
    ).toBeGreaterThan(0);
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            state: "completed",
          }),
        ],
      ]),
    );
    (writer as any).dispose?.(true);
  });

  it("heartbeats a silent turn lease while the agent is preparing", async () => {
    jest.useFakeTimers();
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      sessionKey: "thread-seed",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    try {
      (turns.heartbeatAcpTurnLease as jest.Mock).mockClear();
      expect(turns.heartbeatAcpTurnLease).not.toHaveBeenCalled();
      jest.advanceTimersByTime(2_000);
      expect(turns.heartbeatAcpTurnLease).toHaveBeenCalledTimes(1);

      writer.dispose(true);
      jest.advanceTimersByTime(10_000);
      expect(turns.heartbeatAcpTurnLease).toHaveBeenCalledTimes(1);
    } finally {
      writer.dispose(true);
      jest.useRealTimers();
    }
  });

  it("marks lease aborted when disposed before terminal payload", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "still running" } as any,
      seq: 0,
    } as AcpStreamMessage);
    (writer as any).dispose?.(true);

    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            state: "aborted",
          }),
        ],
      ]),
    );
  });

  it("uses interrupted text when no final summary text exists", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    (writer as any).notifyInterrupted("Please fix X");
    await (writer as any).handle({
      type: "summary",
      finalResponse: "",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).content).toContain("Please fix X");
    const final = [...sets]
      .reverse()
      .find((row: any) => row.message_id === baseMetadata.message_id) as any;
    expect(final.generating).toBe(false);
    expect(final.acp_interrupted).toBe(true);
    (writer as any).dispose?.(true);
  });

  it("persists interrupted content immediately when a running turn is interrupted", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: {
        type: "message",
        text: "First paragraph.",
      } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "event",
      event: {
        type: "message",
        text: "Second paragraph.",
      } as any,
      seq: 1,
    } as AcpStreamMessage);
    (writer as any).notifyInterrupted("Conversation interrupted.");
    await flush(writer);

    const final = findLastChatSet(sets) as any;
    expect(final.generating).toBe(false);
    expect(final.acp_interrupted).toBe(true);
    expect(final.history?.[0]?.content ?? "").toContain("First paragraph.");
    expect(final.history?.[0]?.content ?? "").toContain("Second paragraph.");
    expect(final.history?.[0]?.content ?? "").toContain(
      "Conversation interrupted.",
    );
    (writer as any).dispose?.(true);
  });

  it("keeps streamed output and appends the interrupt notice when no final summary arrives", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: {
        type: "message",
        text: "I'm still working through this.",
      } as any,
      seq: 0,
    } as AcpStreamMessage);
    (writer as any).notifyInterrupted("Conversation interrupted.");
    await (writer as any).handle({
      type: "summary",
      finalResponse: "",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).content).toContain(
      "I'm still working through this.",
    );
    expect((writer as any).content).toContain("Conversation interrupted.");
    (writer as any).dispose?.(true);
  });

  it("persists interrupted content from normalized streamed message chunks", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    for (const [seq, text] of [
      [0, "I"],
      [1, "'m"],
      [2, " going"],
      [3, " to"],
      [4, " wait"],
      [5, " here."],
    ] as const) {
      await (writer as any).handle({
        type: "event",
        event: {
          type: "message",
          text,
        } as any,
        seq,
      } as AcpStreamMessage);
    }
    (writer as any).notifyInterrupted("Conversation interrupted.");
    await flush(writer);

    const final = findLastChatSet(sets) as any;
    expect(final.generating).toBe(false);
    expect(final.history?.[0]?.content).toBe(
      "I'm going to wait here.\n\nConversation interrupted.",
    );
    (writer as any).dispose?.(true);
  });

  it("keeps the final summary text when interrupt lands during completion", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    (writer as any).notifyInterrupted("Please fix X");
    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "late streamed text" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "late final response",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).content).toContain("late final response");
    expect((writer as any).content).toContain("Please fix X");
    const final = [...sets]
      .reverse()
      .find((row: any) => row.message_id === baseMetadata.message_id) as any;
    expect(final.generating).toBe(false);
    expect(final.acp_interrupted).toBe(true);
    (writer as any).dispose?.(true);
  });

  it("uses summary text as authoritative final content", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "first" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "event",
      event: { type: "message", text: "second" } as any,
      seq: 1,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "final response",
      seq: 2,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).content).toBe("final response");
    (writer as any).dispose?.(true);
  });

  it("does not let late text events after summary replace durable content", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "event",
      event: {
        type: "message",
        text: "substantive final response",
      } as any,
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: "substantive final response",
      seq: 1,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "event",
      event: {
        type: "message",
        text: "Sure.",
      } as any,
      seq: 2,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).content).toBe("substantive final response");
    const final = findLastChatSet(sets) as any;
    expect(final.history?.[0]?.content).toBe("substantive final response");
    (writer as any).dispose?.(true);
  });

  it("aggregates multiple summary payloads", async () => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "summary",
      finalResponse: "Hello",
      seq: 0,
    } as AcpStreamMessage);
    await (writer as any).handle({
      type: "summary",
      finalResponse: " world",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    expect((writer as any).content).toContain("Hello");
    expect((writer as any).content).toContain("world");
    (writer as any).dispose?.(true);
  });

  it("persists message and thread ids on chat updates", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        message_id: "msg-1",
        thread_id: "thread-1",
        parent_message_id: "user-msg-1",
      } as any,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    const final = [...sets]
      .reverse()
      .find(
        (row: any) => row?.message_id === "msg-1" && row?.parent_message_id,
      ) as any;
    expect(final.message_id).toBe("msg-1");
    expect(final.thread_id).toBe("thread-1");
    expect(final.parent_message_id).toBe("user-msg-1");
    expect(final.reply_to_message_id).toBeUndefined();
    expect(final.reply_to).toBeUndefined();
    writer.dispose?.(true);
  });

  it("persists verified inline code links from assistant markdown", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "chat-inline-links-"),
    );
    try {
      const workspaceRoot = path.join(tempRoot, "work");
      await fs.mkdir(path.join(workspaceRoot, "src"), { recursive: true });
      await fs.writeFile(path.join(workspaceRoot, "src", "exists.ts"), "x\n");
      await fs.mkdir(path.join(tempRoot, "rooms"), { recursive: true });
      await fs.writeFile(path.join(tempRoot, "rooms", "chat.chat"), "");

      const { syncdb, sets } = makeFakeSyncDB();
      const writer: any = new ChatStreamWriter({
        metadata: {
          ...baseMetadata,
          path: "rooms/chat.chat",
          message_id: "msg-inline-links",
        } as any,
        client: makeFakeClient(),
        approverAccountId: "u",
        hostWorkspaceRoot: workspaceRoot,
        syncdbOverride: syncdb as any,
        logStoreFactory: () =>
          ({
            set: async () => {},
          }) as any,
      });

      await (writer as any).handle({
        type: "summary",
        finalResponse:
          "Use `src/exists.ts:12` and ignore `a=7` and `src/missing.ts`.",
        seq: 0,
      } as AcpStreamMessage);
      await flush(writer);

      const final = findLastChatSet(sets) as any;
      const expectedWorkspaceRoot = await fs.realpath(workspaceRoot);
      const expectedExistsPath = await fs.realpath(
        path.join(workspaceRoot, "src", "exists.ts"),
      );
      expect(Array.isArray(final.inline_code_links)).toBe(true);
      expect(final.inline_code_links).toHaveLength(1);
      expect(final.inline_code_links[0]).toMatchObject({
        code: "src/exists.ts:12",
        abs_path: expectedExistsPath,
        display_path_at_turn: "src/exists.ts",
        workspace_root_at_turn: expectedWorkspaceRoot,
        line: 12,
      });
      writer.dispose?.(true);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps absolute display paths and ignores links outside workspace root", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "chat-inline-links-abs-"),
    );
    try {
      const workspaceRoot = path.join(tempRoot, "work");
      const insidePath = path.join(workspaceRoot, "src", "inside.ts");
      const outsidePath = path.join(tempRoot, "outside.ts");
      await fs.mkdir(path.dirname(insidePath), { recursive: true });
      await fs.writeFile(insidePath, "inside\n");
      await fs.writeFile(outsidePath, "outside\n");
      await fs.mkdir(path.join(tempRoot, "rooms"), { recursive: true });
      await fs.writeFile(path.join(tempRoot, "rooms", "chat.chat"), "");

      const { syncdb, sets } = makeFakeSyncDB();
      const writer: any = new ChatStreamWriter({
        metadata: {
          ...baseMetadata,
          path: "rooms/chat.chat",
          message_id: "msg-inline-links-abs",
        } as any,
        client: makeFakeClient(),
        approverAccountId: "u",
        hostWorkspaceRoot: workspaceRoot,
        syncdbOverride: syncdb as any,
        logStoreFactory: () =>
          ({
            set: async () => {},
          }) as any,
      });

      await (writer as any).handle({
        type: "summary",
        finalResponse: `Use \`${insidePath}:7\` and ignore \`${outsidePath}:1\`.`,
        seq: 0,
      } as AcpStreamMessage);
      await flush(writer);

      const final = findLastChatSet(sets) as any;
      const expectedWorkspaceRoot = await fs.realpath(workspaceRoot);
      const expectedInsidePath = await fs.realpath(insidePath);
      expect(Array.isArray(final.inline_code_links)).toBe(true);
      expect(final.inline_code_links).toHaveLength(1);
      expect(final.inline_code_links[0]).toMatchObject({
        code: `${insidePath}:7`,
        abs_path: expectedInsidePath,
        display_path_at_turn: insidePath.split(path.sep).join("/"),
        workspace_root_at_turn: expectedWorkspaceRoot,
        line: 7,
      });
      writer.dispose?.(true);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("maps absolute chat paths through the host workspace root", async () => {
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        path: "/root/notes/chat.chat",
        message_id: "msg-host-chat-path",
      } as any,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: makeFakeSyncDB().syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    writer.workspaceRoot = "/root";
    writer.hostWorkspaceRoot = "/mnt/cocalc/project-test";

    expect((writer as any).resolveChatFilePath()).toBe(
      "/mnt/cocalc/project-test/notes/chat.chat",
    );
    writer.dispose?.(true);
  });

  it("maps deep runtime workspace chat paths through the matching host workspace root", async () => {
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        path: "/home/user/cocalc-ai/lite4.chat",
        message_id: "msg-deep-host-chat-path",
      } as any,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: makeFakeSyncDB().syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });
    writer.workspaceRoot = "/home/user/cocalc-ai";
    writer.hostWorkspaceRoot = "/mnt/cocalc/project-test/cocalc-ai";

    expect((writer as any).resolveChatFilePath()).toBe(
      "/mnt/cocalc/project-test/cocalc-ai/lite4.chat",
    );
    writer.dispose?.(true);
  });

  it("maps runtime-home chat paths outside a deep workspace through the project root", async () => {
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        path: "/home/user/.local/share/cocalc/navigator.chat",
        message_id: "msg-project-root-chat-path",
      } as any,
      client: makeFakeClient(),
      approverAccountId: "u",
      workspaceRoot: "/home/user/Notebooks/Exams",
      hostWorkspaceRoot: "/mnt/cocalc/project-test/Notebooks/Exams",
      hostProjectRoot: "/mnt/cocalc/project-test",
      syncdbOverride: makeFakeSyncDB().syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    expect((writer as any).resolveChatFilePath()).toBe(
      "/mnt/cocalc/project-test/.local/share/cocalc/navigator.chat",
    );
    writer.dispose?.(true);
  });

  it("resolves chat row by message_id when sender/date changed", async () => {
    const rowDate = new Date("2026-02-21T10:11:12.000Z").toISOString();
    const rows: any[] = [
      {
        event: "chat",
        date: rowDate,
        sender_id: "legacy-codex",
        history: [],
        generating: true,
        message_id: "msg-lookup-1",
      },
    ];
    const sets: any[] = [];
    const syncdb: any = {
      metadata: baseMetadata,
      isReady: () => true,
      get: (where: any) =>
        rows.filter((row) =>
          Object.entries(where ?? {}).every(([k, v]) => row[k] === v),
        ),
      get_one: (where: any) =>
        rows.find((row) =>
          Object.entries(where ?? {}).every(([k, v]) => row[k] === v),
        ),
      set: (val: any) => {
        sets.push(val);
        const idx = rows.findIndex(
          (row) =>
            row.event === val.event &&
            row.date === val.date &&
            row.sender_id === val.sender_id,
        );
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], ...val };
        } else {
          rows.push({ ...val });
        }
      },
      commit: jest.fn(),
      save: jest.fn(async () => {}),
      close: async () => {},
    };
    const writer: any = new ChatStreamWriter({
      metadata: {
        ...baseMetadata,
        message_date: new Date("2026-02-21T10:11:13.000Z").toISOString(),
        sender_id: "new-codex-sender",
        message_id: "msg-lookup-1",
      } as any,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async () => {},
        }) as any,
    });

    await (writer as any).handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);

    const final = [...sets].reverse().find((x) => x?.event === "chat") as any;
    expect(final.date).toBe(rowDate);
    expect(final.sender_id).toBe("legacy-codex");
    writer.dispose?.(true);
  });

  it("persists goal snapshots and acknowledgements without consuming a newer edit", async () => {
    const { syncdb, getSaves } = makeFakeSyncDB();
    const key = {
      event: "chat-thread-config",
      sender_id: threadConfigSenderId("thread-0"),
      date: CHAT_THREAD_META_ROW_DATE,
      thread_id: "thread-0",
    };
    syncdb.set({ ...key, acp_goal_request: { id: "one", action: "clear" } });
    const log: any[] = [];
    const writer = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () =>
        ({
          set: async (_key: string, value: any) => {
            log.push(value);
          },
        }) as any,
    });
    await writer.waitUntilReady();
    expect(writer.readPendingGoal()?.id).toBe("one");
    await writer.handle({
      type: "event",
      event: {
        type: "goal",
        phase: "command",
        ack: { id: "one", state: "applying" },
      },
    });
    expect(writer.readPendingGoal()).toBeUndefined();
    syncdb.set({
      ...key,
      acp_goal_request: { id: "two", action: "set", objective: "New goal" },
    });
    await writer.handle({
      type: "event",
      event: {
        type: "goal",
        phase: "command",
        ack: { id: "one", state: "applied" },
      },
    });
    expect(writer.readPendingGoal()?.id).toBe("two");
    const snapshot = { sessionId: "session", observedAt: 10, goal: null };
    await writer.handle({
      type: "event",
      event: { type: "goal", phase: "end", snapshot },
    });
    expect(syncdb.get_one(key)?.acp_goal).toEqual(snapshot);
    expect(getSaves()).toBeGreaterThanOrEqual(3);
    await flush(writer);
    await (writer as any).persistLog();
    expect(
      log
        .flat()
        .some((entry) => entry.event?.snapshot?.sessionId === "session"),
    ).toBe(true);
    writer.dispose(true);
    await expect(
      writer.handle({
        type: "event",
        event: {
          type: "goal",
          phase: "command",
          ack: { id: "two", state: "applying" },
        },
      }),
    ).rejects.toThrow("Chat closed");
  });

  it.each(["codex", "acp"] as const)(
    "persists %s session id without mutating root rows or another runtime",
    async (runtimeKind) => {
      const rootIso = new Date(100).toISOString();
      const turnIso = new Date(200).toISOString();
      const metadata = {
        ...baseMetadata,
        message_date: turnIso,
        sender_id: "codex-agent",
        reply_to: rootIso,
        thread_id: "legacy-thread-100",
      } as AcpChatContext;
      const rows: any[] = [
        {
          event: "chat",
          date: rootIso,
          sender_id: "user-1",
          history: [],
          acp_config: { model: "gpt-5.3-codex" },
        },
        {
          event: "chat",
          date: rootIso,
          sender_id: "codex-agent",
          history: [],
          reply_to: rootIso,
        },
        {
          event: "chat-thread-config",
          sender_id: threadConfigSenderId("legacy-thread-100"),
          date: CHAT_THREAD_META_ROW_DATE,
          thread_id: "legacy-thread-100",
          acp_config: { model: "gpt-5.3-codex" },
        },
      ];
      const sets: any[] = [];
      const syncdb: any = {
        metadata,
        isReady: () => true,
        get: () => rows,
        get_one: (where: any) =>
          rows.find((row) =>
            Object.entries(where).every(([k, v]) => row[k] === v),
          ),
        set: (val: any) => {
          sets.push(val);
          const idx = rows.findIndex(
            (row) =>
              row.event === val.event &&
              row.date === val.date &&
              row.sender_id === val.sender_id,
          );
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...val };
          } else {
            rows.push({ ...val });
          }
        },
        commit: jest.fn(),
        save: jest.fn(async () => {}),
        close: async () => {},
      };

      const writer: any = new ChatStreamWriter({
        metadata,
        client: makeFakeClient(),
        approverAccountId: "u",
        syncdbOverride: syncdb,
        runtimeKind,
        logStoreFactory: () =>
          ({
            set: async () => {},
          }) as any,
      });
      await writer.waitUntilReady();
      await writer.persistSessionId("session-123");
      expect(writer.buildChatUpdate(true).acp_runtime_kind).toBe(runtimeKind);
      expect(writer.buildChatUpdate(false).acp_runtime_kind).toBe(runtimeKind);
      expect(writer.buildChatMetadataUpdate(true).acp_runtime_kind).toBe(
        runtimeKind,
      );
      expect(writer.buildChatMetadataUpdate(false).acp_runtime_kind).toBe(
        runtimeKind,
      );
      expect(sets.some((row) => row.acp_runtime_kind === runtimeKind)).toBe(
        true,
      );
      await delay(0);
      const controls = {
        profile: { id: "fixture" },
        controls: { configOptions: [] },
      };
      await writer.handle({
        type: "event",
        event: {
          type: "harness",
          source: "acp",
          kind: "controls",
          data: controls,
        },
      });
      expect(sets.some((row) => row.agent_runtime_controls === controls)).toBe(
        runtimeKind === "acp",
      );

      const threadCfgUpdate = sets.find(
        (x) =>
          x.event === "chat-thread-config" &&
          x.sender_id === threadConfigSenderId("legacy-thread-100") &&
          x.date === CHAT_THREAD_META_ROW_DATE,
      );
      expect(
        sets.find(
          (x) => x.event === "chat" && x.date === rootIso && x.acp_config,
        ),
      ).toBeUndefined();
      // Tagged with the context it belongs to (never cleared here).
      expect(threadCfgUpdate?.agent_session_generation).toBe("");
      if (runtimeKind === "acp") {
        expect(threadCfgUpdate?.agent_session_id).toBe("session-123");
        expect(threadCfgUpdate?.acp_config).toEqual({ model: "gpt-5.3-codex" });
      } else
        expect(threadCfgUpdate?.acp_config).toEqual({
          model: "gpt-5.3-codex",
          sessionId: "session-123",
        });
      writer.dispose?.(true);
    },
  );

  it.each(["acp", "codex"] as const)(
    "does not save a %s session back after the context was cleared",
    async (runtimeKind) => {
      const metadata = {
        ...baseMetadata,
        message_date: new Date(200).toISOString(),
        sender_id: "codex-agent",
        thread_id: "cleared-thread",
        context_generation: "",
      } as AcpChatContext;
      const config = {
        event: "chat-thread-config",
        sender_id: threadConfigSenderId("cleared-thread"),
        date: CHAT_THREAD_META_ROW_DATE,
        thread_id: "cleared-thread",
        acp_config: { model: "gpt-5.3-codex" },
      };
      const rows: any[] = [config];
      const sets: any[] = [];
      const syncdb: any = {
        isReady: () => true,
        get: () => rows,
        get_one: (where: any) =>
          rows.find((row) =>
            Object.entries(where).every(([k, v]) => row[k] === v),
          ),
        set: (val: any) => {
          sets.push(val);
          rows.push({ ...val });
        },
        commit: jest.fn(),
        save: jest.fn(async () => {}),
        close: async () => {},
      };
      const writer: any = new ChatStreamWriter({
        metadata,
        client: makeFakeClient(),
        approverAccountId: "u",
        syncdbOverride: syncdb,
        runtimeKind,
        logStoreFactory: () => ({ set: async () => {} }) as any,
      });
      await writer.waitUntilReady();
      expect(writer.contextClearedSinceStart()).toBe(false);
      // Someone clears the context while this turn is still running.
      rows.push({
        event: "chat",
        thread_id: "cleared-thread",
        message_id: "cleared-1",
        date: new Date(300).toISOString(),
        sender_id: "u",
        acp_context_cleared: true,
      });
      expect(writer.contextClearedSinceStart()).toBe(true);
      await writer.persistSessionId("old-context-session");
      expect(
        sets.filter((row) => row.event === "chat-thread-config"),
      ).toHaveLength(0);
      writer.dispose?.(true);
    },
  );
});

describe("async attention answers", () => {
  it("preserves completion notification opt-outs", () => {
    expect(
      acpTestInternals.asyncAttentionNotificationMetadata({
        chat: {
          notify_on_turn_finish: false,
          completion_notification_enabled: false,
        },
      } as any),
    ).toEqual({
      notify_on_turn_finish: false,
      completion_notification_enabled: false,
    });
  });
});

describe("recoverOrphanedAcpTurns", () => {
  it("marks stale generating turn as interrupted with restart notice", async () => {
    const { syncdb, sets, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: "123",
      sender_id: "codex-agent",
      message_id: "msg-recover-1",
      thread_id: "thread-recover-1",
      generating: true,
      history: [
        {
          author_id: "codex-agent",
          content: "partial answer",
          date: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        message_date: "123",
        sender_id: "codex-agent",
        reply_to: null,
        message_id: "msg-recover-1",
        thread_id: "thread-recover-1",
        owner_instance_id: "orphaned-worker",
      },
    ]);

    const recovered = await recoverOrphanedAcpTurns(makeFakeClient() as any);

    expect(recovered).toBe(1);
    const final = sets.find(
      (row: any) => row.event === "chat" && row.generating === false,
    ) as any;
    const threadState = sets.find(
      (row: any) =>
        row.event === "chat-thread-state" && row.state === "interrupted",
    ) as any;
    expect(final.generating).toBe(false);
    expect(final.sender_id).toBe("codex-agent");
    expect(final.acp_interrupted).toBe(true);
    expect(final.acp_interrupted_reason).toBe("server_restart");
    expect(final.history?.[0]?.content).toContain(
      "Conversation interrupted because CoCalc had to recover the live agent turn.",
    );
    expect(threadState).toBeTruthy();
    expect((queue.clearAcpPayloads as any).mock.calls.length).toBe(1);
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            state: "aborted",
            reason: "server restart recovery",
            owner_instance_id: "orphaned-worker",
          }),
        ],
      ]),
    );
  });

  it("recovers by message_id when lease sender/date are stale", async () => {
    const rowDate = new Date("2026-02-21T11:00:00.000Z").toISOString();
    const rows: any[] = [
      {
        event: "chat",
        date: rowDate,
        sender_id: "legacy-codex",
        generating: true,
        message_id: "msg-stale-1",
        history: [
          {
            author_id: "codex-agent",
            content: "partial answer",
            date: rowDate,
          },
        ],
      },
    ];
    const sets: any[] = [];
    const syncdb: any = {
      metadata: baseMetadata,
      isReady: () => true,
      get: (where: any) =>
        rows.filter((row) =>
          Object.entries(where ?? {}).every(([k, v]) => row[k] === v),
        ),
      get_one: (where: any) =>
        rows.find((row) =>
          Object.entries(where ?? {}).every(([k, v]) => row[k] === v),
        ),
      set: (val: any) => {
        sets.push(val);
        const idx = rows.findIndex(
          (row) =>
            row.event === val.event &&
            row.date === val.date &&
            row.sender_id === val.sender_id,
        );
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], ...val };
        } else {
          rows.push({ ...val });
        }
      },
      commit: jest.fn(),
      save: jest.fn(async () => {}),
      close: async () => {},
    };
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        // intentionally stale identity:
        message_date: new Date("2026-02-21T11:00:10.000Z").toISOString(),
        sender_id: "new-codex",
        message_id: "msg-stale-1",
      },
    ]);

    const recovered = await recoverOrphanedAcpTurns(makeFakeClient() as any);
    expect(recovered).toBe(1);
    const final = sets.find(
      (row: any) => row.event === "chat" && row.generating === false,
    ) as any;
    expect(final.date).toBe(rowDate);
    expect(final.sender_id).toBe("legacy-codex");
    expect(final.acp_interrupted).toBe(true);
  });

  it("does not mutate thread-config session metadata during restart recovery", async () => {
    const rootIso = new Date("2026-01-01T00:00:00.000Z").toISOString();
    const turnIso = new Date("2026-01-01T00:01:00.000Z").toISOString();
    const rows: any[] = [
      {
        event: "chat",
        date: turnIso,
        sender_id: "codex-agent",
        generating: true,
        history: [
          {
            author_id: "codex-agent",
            content: "partial output",
            date: turnIso,
          },
        ],
        message_id: "msg-1",
        thread_id: "thread-1",
      },
      {
        event: "chat-thread-config",
        sender_id: threadConfigSenderId("thread-1"),
        date: CHAT_THREAD_META_ROW_DATE,
        thread_id: "thread-1",
        acp_config: {
          model: "gpt-5.3-codex",
          sessionId: "session-keep",
        },
      },
    ];
    const sets: any[] = [];
    const syncdb: any = {
      metadata: baseMetadata,
      isReady: () => true,
      get: () => rows,
      get_one: (where: any) =>
        rows.find((row) =>
          Object.entries(where).every(([k, v]) => row[k] === v),
        ),
      set: (val: any) => {
        sets.push(val);
        const idx = rows.findIndex(
          (row) =>
            row.event === val.event &&
            row.date === val.date &&
            row.sender_id === val.sender_id,
        );
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], ...val };
        } else {
          rows.push({ ...val });
        }
      },
      commit: jest.fn(),
      save: jest.fn(async () => {}),
      close: async () => {},
    };

    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        message_date: turnIso,
        sender_id: "codex-agent",
        reply_to: rootIso,
        message_id: "msg-1",
        thread_id: "thread-1",
      },
    ]);

    const recovered = await recoverOrphanedAcpTurns(makeFakeClient() as any);

    expect(recovered).toBe(1);
    expect(
      sets.find((row) => row.event === "chat-thread-config"),
    ).toBeUndefined();
    const cfg = rows.find(
      (row) =>
        row.event === "chat-thread-config" &&
        row.sender_id === threadConfigSenderId("thread-1") &&
        row.date === CHAT_THREAD_META_ROW_DATE,
    );
    expect(cfg?.acp_config).toEqual({
      model: "gpt-5.3-codex",
      sessionId: "session-keep",
    });
  });
});

describe("repairCompletedAcpTurn", () => {
  it("replays a queued summary as a durable completed chat turn", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    const messageDate = "2026-07-31T19:33:55.502Z";
    const payloads: AcpStreamMessage[] = [
      {
        type: "event",
        event: {
          type: "message",
          text: "intermediate response",
        },
        seq: 0,
      },
      {
        type: "summary",
        finalResponse: "The completed answer must survive reconnect.",
        threadId: "019fa190-3b85-79b2-bbf0-ed06dec7b570",
        usage: {
          inputTokens: 10,
          outputTokens: 20,
        } as any,
        seq: 1,
      },
    ];
    setCurrent({
      event: "chat",
      date: messageDate,
      sender_id: "codex-agent",
      message_id: "msg-completed-replay",
      thread_id: "thread-completed-replay",
      generating: true,
      history: [
        {
          author_id: "codex-agent",
          content: ":robot: Thinking...",
          date: messageDate,
        },
      ],
    });
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (queue.listAcpPayloads as any).mockReturnValue(payloads);
    const logSet = jest.fn(async () => {});
    (akv as any).mockReturnValue({ set: logSet });

    const repaired = await repairCompletedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: messageDate,
        sender_id: "codex-agent",
        message_id: "msg-completed-replay",
        thread_id: "thread-completed-replay",
        account_id: "account-1",
        started_at_ms: 1234,
      },
    });

    const finalChat = syncdb.get_one({
      event: "chat",
      message_id: "msg-completed-replay",
    });
    const threadState = syncdb.get_one({
      event: "chat-thread-state",
      thread_id: "thread-completed-replay",
    });
    expect(repaired).toBe(true);
    expect(finalChat?.generating).toBe(false);
    expect(finalChat?.history?.[0]?.content).toBe(
      "The completed answer must survive reconnect.",
    );
    expect(finalChat?.acp_thread_id).toBe(
      "019fa190-3b85-79b2-bbf0-ed06dec7b570",
    );
    expect(finalChat?.acp_account_id).toBe("account-1");
    expect(finalChat?.acp_interrupted).toBe(false);
    expect(threadState?.state).toBe("complete");
    expect(logSet).toHaveBeenCalledWith(
      "thread-completed-replay:msg-completed-replay",
      payloads,
    );
    expect(queue.clearAcpPayloads).toHaveBeenCalled();
  });

  it("retains the summary queue when completed chat replay cannot save", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: "2026-07-31T19:33:55.502Z",
      sender_id: "codex-agent",
      message_id: "msg-completed-retry",
      thread_id: "thread-completed-retry",
      generating: true,
      history: [],
    });
    syncdb.save = async () => {
      throw new Error("disconnected");
    };
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (queue.listAcpPayloads as any).mockReturnValue([
      {
        type: "summary",
        finalResponse: "retained final answer",
        seq: 0,
      },
    ]);

    const repaired = await repairCompletedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: "2026-07-31T19:33:55.502Z",
        sender_id: "codex-agent",
        message_id: "msg-completed-retry",
        thread_id: "thread-completed-retry",
      },
    });

    expect(repaired).toBe(false);
    expect(queue.clearAcpPayloads).not.toHaveBeenCalled();
  });

  it("replays queued completion instead of interrupting it during restart recovery", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    const messageDate = "2026-07-31T19:33:55.502Z";
    setCurrent({
      event: "chat",
      date: messageDate,
      sender_id: "codex-agent",
      message_id: "msg-restart-completed",
      thread_id: "thread-restart-completed",
      generating: true,
      history: [{ content: ":robot: Thinking..." }],
    });
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (queue.listAcpPayloads as any).mockReturnValue([
      {
        type: "summary",
        finalResponse: "completed before the worker restarted",
        seq: 0,
      },
    ]);
    (turns.listRecentTerminalAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        message_date: messageDate,
        sender_id: "codex-agent",
        message_id: "msg-restart-completed",
        thread_id: "thread-restart-completed",
        state: "completed",
        owner_instance_id: "old-worker",
        started_at: Date.now() - 60_000,
        heartbeat_at: Date.now() - 20_000,
        ended_at: Date.now() - 15_000,
      },
    ]);

    const recovered = await recoverTerminalStaleAcpTurns(
      makeFakeClient() as any,
    );

    const finalChat = syncdb.get_one({
      event: "chat",
      message_id: "msg-restart-completed",
    });
    const threadState = syncdb.get_one({
      event: "chat-thread-state",
      thread_id: "thread-restart-completed",
    });
    expect(recovered).toBe(1);
    expect(finalChat?.generating).toBe(false);
    expect(finalChat?.history?.[0]?.content).toBe(
      "completed before the worker restarted",
    );
    expect(finalChat?.acp_interrupted).toBe(false);
    expect(threadState?.state).toBe("complete");
  });

  it("does not overwrite a newer active turn's thread state", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    const messageDate = "2026-07-31T19:33:55.502Z";
    setCurrent({
      event: "chat",
      date: messageDate,
      sender_id: "codex-agent",
      message_id: "msg-older-completed",
      thread_id: "thread-shared",
      generating: true,
      history: [],
    });
    syncdb.set({
      event: "chat-thread-state",
      thread_id: "thread-shared",
      state: "running",
      active_message_id: "msg-newer-running",
    });
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (queue.listAcpPayloads as any).mockReturnValue([
      {
        type: "summary",
        finalResponse: "older turn completed",
        seq: 0,
      },
    ]);

    expect(
      await repairCompletedAcpTurn({
        client: makeFakeClient() as any,
        turn: {
          project_id: "p",
          path: "chat",
          message_date: messageDate,
          sender_id: "codex-agent",
          message_id: "msg-older-completed",
          thread_id: "thread-shared",
        },
      }),
    ).toBe(true);

    expect(
      syncdb.get_one({
        event: "chat-thread-state",
        thread_id: "thread-shared",
      }),
    ).toEqual(
      expect.objectContaining({
        state: "running",
        active_message_id: "msg-newer-running",
      }),
    );
    expect(
      syncdb.get_one({ event: "chat", message_id: "msg-older-completed" })
        ?.generating,
    ).toBe(false);
  });
});

describe("repairInterruptedAcpTurn", () => {
  it("persists queued stream payloads as the activity log before clearing them", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    const logSet = jest.fn(async () => {});
    const queuedPayloads: AcpStreamMessage[] = [
      {
        type: "event",
        event: {
          type: "message",
          text: "I found the problem before the restart.",
        } as any,
        seq: 0,
        time: 1000,
      },
    ];
    setCurrent({
      event: "chat",
      date: "2026-03-19T20:00:00.000Z",
      sender_id: "codex-agent",
      message_id: "msg-interrupt-activity",
      thread_id: "thread-interrupt-activity",
      generating: true,
      history: [
        {
          author_id: "codex-agent",
          content: ":robot: Thinking...",
          date: "2026-03-19T20:00:00.000Z",
        },
      ],
    });
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (queue.listAcpPayloads as any).mockReturnValue(queuedPayloads);
    (akv as any).mockReturnValue({ set: logSet });

    const repaired = await repairInterruptedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: "2026-03-19T20:00:00.000Z",
        sender_id: "codex-agent",
        message_id: "msg-interrupt-activity",
        thread_id: "thread-interrupt-activity",
        account_id: "account-1",
      },
      interruptedNotice: "Conversation interrupted.",
      interruptedReasonId: "interrupt",
      recoveryReason: "Conversation interrupted.",
    });

    const finalChat = syncdb.get_one({
      event: "chat",
      message_id: "msg-interrupt-activity",
    });
    expect(repaired).toBe(true);
    expect(logSet).toHaveBeenCalledWith(
      "thread-interrupt-activity:msg-interrupt-activity",
      queuedPayloads,
    );
    expect(queue.clearAcpPayloads).toHaveBeenCalled();
    expect(finalChat?.acp_log_store).toBe("acp-log/chat");
    expect(finalChat?.acp_log_key).toBe(
      "thread-interrupt-activity:msg-interrupt-activity",
    );
    expect(finalChat?.acp_account_id).toBe("account-1");
  });

  it("restores queued output over an already-interrupted placeholder", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: "2026-03-19T20:00:00.000Z",
      sender_id: "codex-agent",
      message_id: "msg-interrupt-retry",
      thread_id: "thread-interrupt-retry",
      generating: false,
      acp_interrupted: true,
      history: [
        {
          author_id: "codex-agent",
          content: ":robot: Thinking...",
          date: "2026-03-19T20:00:00.000Z",
        },
      ],
    });
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (queue.listAcpPayloads as any).mockReturnValue([
      {
        type: "event",
        event: {
          type: "message",
          text: "This streamed answer must remain visible.",
        },
        seq: 0,
      },
    ]);

    const repaired = await repairInterruptedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: "2026-03-19T20:00:00.000Z",
        sender_id: "codex-agent",
        message_id: "msg-interrupt-retry",
        thread_id: "thread-interrupt-retry",
      },
    });

    const finalChat = syncdb.get_one({
      event: "chat",
      message_id: "msg-interrupt-retry",
    });
    expect(repaired).toBe(true);
    expect(finalChat?.history?.[0]?.content).toContain(
      "This streamed answer must remain visible.",
    );
    expect(finalChat?.history?.[0]?.content).toContain(
      "Conversation interrupted",
    );
    expect(queue.clearAcpPayloads).toHaveBeenCalled();
  });

  it("retains queued output when activity-log persistence fails", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: "2026-03-19T20:00:00.000Z",
      sender_id: "codex-agent",
      message_id: "msg-interrupt-log-failure",
      thread_id: "thread-interrupt-log-failure",
      generating: true,
      history: [],
    });
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (queue.listAcpPayloads as any).mockReturnValue([
      {
        type: "event",
        event: { type: "message", text: "valuable streamed output" },
        seq: 0,
      },
    ]);
    (akv as any).mockReturnValue({
      set: jest.fn(async () => {
        throw new Error("persist service unavailable");
      }),
    });

    const repaired = await repairInterruptedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: "2026-03-19T20:00:00.000Z",
        sender_id: "codex-agent",
        message_id: "msg-interrupt-log-failure",
        thread_id: "thread-interrupt-log-failure",
      },
    });

    expect(repaired).toBe(true);
    expect(queue.clearAcpPayloads).not.toHaveBeenCalled();
  });

  it("retains queued output when the visible chat repair cannot save", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: "2026-03-19T20:00:00.000Z",
      sender_id: "codex-agent",
      message_id: "msg-interrupt-chat-failure",
      thread_id: "thread-interrupt-chat-failure",
      generating: true,
      history: [],
    });
    syncdb.save = async () => {
      throw new Error("persist service unavailable");
    };
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (queue.listAcpPayloads as any).mockReturnValue([
      {
        type: "event",
        event: { type: "message", text: "valuable streamed output" },
        seq: 0,
      },
    ]);

    const repaired = await repairInterruptedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: "2026-03-19T20:00:00.000Z",
        sender_id: "codex-agent",
        message_id: "msg-interrupt-chat-failure",
        thread_id: "thread-interrupt-chat-failure",
      },
    });

    expect(repaired).toBe(false);
    expect(queue.clearAcpPayloads).not.toHaveBeenCalled();
  });

  it("repairs a stale running chat thread with no live backend turn", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: "2026-03-19T20:00:00.000Z",
      sender_id: "codex-agent",
      message_id: "msg-interrupt-1",
      thread_id: "thread-interrupt-1",
      generating: true,
      history: [
        {
          author_id: "codex-agent",
          content: "partial answer",
          date: "2026-03-19T20:00:00.000Z",
        },
      ],
    });
    syncdb.set({
      event: "chat-thread-state",
      sender_id: "system",
      date: "2026-03-19T20:00:00.001Z",
      thread_id: "thread-interrupt-1",
      state: "running",
      active_message_id: "msg-interrupt-1",
    });
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);

    const repaired = await repairInterruptedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: "2026-03-19T20:00:00.000Z",
        sender_id: "codex-agent",
        message_id: "msg-interrupt-1",
        thread_id: "thread-interrupt-1",
      },
      interruptedNotice: "Conversation interrupted.",
      interruptedReasonId: "interrupt",
      recoveryReason: "Conversation interrupted.",
    });

    const finalChat = syncdb.get_one({
      event: "chat",
      message_id: "msg-interrupt-1",
    });
    const finalThreadState = syncdb.get_one({
      event: "chat-thread-state",
      thread_id: "thread-interrupt-1",
    });
    expect(repaired).toBe(true);
    expect(finalChat?.generating).toBe(false);
    expect(finalChat?.acp_interrupted).toBe(true);
    expect(finalThreadState?.state).toBe("interrupted");
  });

  it("finalizes backend state even when visible interrupted repair cannot save", async () => {
    const { syncdb, setCurrent } = makeFakeSyncDB();
    setCurrent({
      event: "chat",
      date: "2026-03-19T20:00:00.000Z",
      sender_id: "codex-agent",
      message_id: "msg-interrupt-storage",
      thread_id: "thread-interrupt-storage",
      generating: true,
      history: [
        {
          author_id: "codex-agent",
          content: "partial answer",
          date: "2026-03-19T20:00:00.000Z",
        },
      ],
    });
    syncdb.save = async () => {
      throw Object.assign(new Error("disk I/O error"), {
        code: "SQLITE_IOERR",
      });
    };
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        message_date: "2026-03-19T20:00:00.000Z",
        sender_id: "codex-agent",
        message_id: "msg-interrupt-storage",
        thread_id: "thread-interrupt-storage",
        owner_instance_id: "worker-1",
      },
    ]);

    const repaired = await repairInterruptedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: "2026-03-19T20:00:00.000Z",
        sender_id: "codex-agent",
        message_id: "msg-interrupt-storage",
        thread_id: "thread-interrupt-storage",
      },
      interruptedNotice: "Conversation interrupted.",
      interruptedReasonId: "interrupt",
      recoveryReason: "Conversation interrupted.",
    });

    expect(repaired).toBe(true);
    expect(turns.finalizeAcpTurnLease).toHaveBeenCalledWith(
      expect.objectContaining({
        state: "aborted",
        reason: "Conversation interrupted.",
      }),
    );
  });
});

describe("queued ACP user message projection", () => {
  it("records when queued guidance is actually delivered", async () => {
    const { syncdb } = makeFakeSyncDB();
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    syncdb.set({
      event: "chat",
      date: "2026-03-19T20:19:00.000Z",
      sender_id: "user",
      message_id: "user-guidance-1",
      thread_id: "thread-1",
      parent_message_id: "assistant-running",
      acp_state: "queued",
      history: [{ content: "change direction" }],
    });

    await expect(
      acpTestInternals.persistAcpGuidanceDeliveryProjection({
        client: makeFakeClient() as any,
        request: {
          project_id: "p",
          account_id: "account-1",
          prompt: "change direction",
          chat: {
            project_id: "p",
            path: "chat",
            sender_id: "codex-agent",
            message_date: "2026-03-19T20:19:01.000Z",
            message_id: "assistant-next",
            thread_id: "thread-1",
            parent_message_id: "user-guidance-1",
          },
        },
        deliveredAtMs: 12_345,
      }),
    ).resolves.toBe(true);

    expect(
      syncdb.get_one({ event: "chat", message_id: "user-guidance-1" }),
    ).toMatchObject({
      acp_send_mode: "immediate",
      acp_state: "sent",
      acp_guidance_delivered_at_ms: 12_345,
    });

    await acpTestInternals.persistQueuedUserMessageProjection({
      client: makeFakeClient() as any,
      project_id: "p",
      path: "chat",
      thread_id: "thread-1",
      user_message_id: "user-guidance-1",
      queued: false,
    });
    expect(
      syncdb.get_one({ event: "chat", message_id: "user-guidance-1" }),
    ).toMatchObject({
      acp_state: "sent",
      acp_guidance_delivered_at_ms: 12_345,
    });
  });

  it("persists per-message queued state for every queued followup", async () => {
    const { syncdb } = makeFakeSyncDB();
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        thread_id: "thread-1",
        state: "running",
      },
    ]);
    syncdb.set({
      event: "chat",
      date: "2026-03-19T20:20:00.000Z",
      sender_id: "user",
      message_id: "user-queued-1",
      thread_id: "thread-1",
      history: [{ content: "first queued followup" }],
    });
    syncdb.set({
      event: "chat",
      date: "2026-03-19T20:20:01.000Z",
      sender_id: "user",
      message_id: "user-queued-2",
      thread_id: "thread-1",
      history: [{ content: "second queued followup" }],
    });

    const firstState =
      await acpTestInternals.persistQueuedUserMessageProjection({
        client: makeFakeClient() as any,
        project_id: "p",
        path: "chat",
        thread_id: "thread-1",
        user_message_id: "user-queued-1",
        queued: true,
      });
    const secondState =
      await acpTestInternals.persistQueuedUserMessageProjection({
        client: makeFakeClient() as any,
        project_id: "p",
        path: "chat",
        thread_id: "thread-1",
        user_message_id: "user-queued-2",
        queued: true,
      });

    expect(firstState).toBe("queued");
    expect(secondState).toBe("queued");
    expect(
      syncdb.get_one({ event: "chat", message_id: "user-queued-1" })?.acp_state,
    ).toBe("queued");
    expect(
      syncdb.get_one({ event: "chat", message_id: "user-queued-2" })?.acp_state,
    ).toBe("queued");
    expect(
      syncdb.get_one({
        event: "chat-thread-state",
        thread_id: "thread-1",
      })?.active_message_id,
    ).toBe("user-queued-2");
  });

  it("never shows a message withdrawn meanwhile as queued again", async () => {
    const { syncdb } = makeFakeSyncDB();
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        thread_id: "thread-1",
        state: "running",
      },
    ]);
    syncdb.set({
      event: "chat",
      date: "2026-03-19T20:20:00.000Z",
      sender_id: "user",
      message_id: "user-withdrawn-1",
      thread_id: "thread-1",
      history: [{ content: "withdrawn followup" }],
    });
    // Its admission's "queued" write arrives after the sender withdrew it.
    const jobs = require("../../sqlite/acp-jobs");
    const spy = jest
      .spyOn(jobs, "getAcpJob")
      .mockReturnValue({ state: "canceled" } as any);
    try {
      await acpTestInternals.persistQueuedUserMessageProjection({
        client: makeFakeClient() as any,
        project_id: "p",
        path: "chat",
        thread_id: "thread-1",
        user_message_id: "user-withdrawn-1",
        queued: true,
      });
    } finally {
      spy.mockRestore();
    }
    expect(
      syncdb.get_one({ event: "chat", message_id: "user-withdrawn-1" })
        ?.acp_state ?? null,
    ).toBeNull();
  });

  it("corrects a queued write that a withdrawal overtook while it was written", async () => {
    const { syncdb } = makeFakeSyncDB();
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        thread_id: "thread-1",
        state: "running",
      },
    ]);
    syncdb.set({
      event: "chat",
      date: "2026-03-19T20:20:00.000Z",
      sender_id: "user",
      message_id: "user-withdrawn-2",
      thread_id: "thread-1",
      history: [{ content: "withdrawn while written" }],
    });
    // Still queued when this write starts; withdrawn (in another process)
    // before it is saved.
    const jobs = require("../../sqlite/acp-jobs");
    const spy = jest
      .spyOn(jobs, "getAcpJob")
      .mockReturnValueOnce({ state: "queued" } as any)
      .mockReturnValue({ state: "canceled" } as any);
    try {
      await acpTestInternals.persistQueuedUserMessageProjection({
        client: makeFakeClient() as any,
        project_id: "p",
        path: "chat",
        thread_id: "thread-1",
        user_message_id: "user-withdrawn-2",
        queued: true,
      });
    } finally {
      spy.mockRestore();
    }
    expect(
      syncdb.get_one({ event: "chat", message_id: "user-withdrawn-2" })
        ?.acp_state ?? null,
    ).toBeNull();
  });

  it("does not mark an idle submitted message as queued", async () => {
    const { syncdb } = makeFakeSyncDB();
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    syncdb.set({
      event: "chat",
      date: "2026-03-19T20:20:02.000Z",
      sender_id: "user",
      message_id: "user-active",
      thread_id: "thread-1",
      history: [{ content: "start working" }],
    });

    const state = await acpTestInternals.persistQueuedUserMessageProjection({
      client: makeFakeClient() as any,
      project_id: "p",
      path: "chat",
      thread_id: "thread-1",
      user_message_id: "user-active",
      queued: true,
    });

    expect(state).toBe("running");
    expect(
      syncdb.get_one({ event: "chat", message_id: "user-active" })?.acp_state,
    ).toBeUndefined();
  });

  it("clears queued state when a queued user message starts executing", async () => {
    const { syncdb } = makeFakeSyncDB();
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    syncdb.set({
      event: "chat",
      date: "2026-03-19T20:21:00.000Z",
      sender_id: "user",
      message_id: "user-queued",
      thread_id: "thread-1",
      parent_message_id: "assistant-previous",
      acp_state: "queued",
      history: [{ content: "queued followup" }],
    });

    await acpTestInternals.prepareQueuedUserMessageForExecution({
      client: makeFakeClient() as any,
      project_id: "p",
      path: "chat",
      thread_id: "thread-1",
      user_message_id: "user-queued",
    });

    expect(
      syncdb.get_one({ event: "chat", message_id: "user-queued" })?.acp_state,
    ).toBeNull();
  });
});

describe("cross-worker ACP guidance routing", () => {
  it("detects a matching live turn owned by another worker", () => {
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        thread_id: "thread-other-worker",
        session_id: "session-other-worker",
        state: "running",
        owner_instance_id: "other-worker",
      },
    ]);

    expect(
      acpTestInternals.hasOtherWorkerRunningAcpTurn({
        project_id: "p",
        path: "chat",
        thread_id: "thread-other-worker",
        candidateIds: ["session-other-worker"],
      }),
    ).toBe(true);
    expect(turns.listRunningAcpTurnLeases).toHaveBeenCalledWith({
      exclude_owner_instance_id: expect.any(String),
    });
  });

  it("does not route guidance to an unrelated live turn", () => {
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "other-project",
        path: "chat",
        thread_id: "thread-other-worker",
        session_id: "session-other-worker",
        state: "running",
        owner_instance_id: "other-worker",
      },
    ]);

    expect(
      acpTestInternals.hasOtherWorkerRunningAcpTurn({
        project_id: "p",
        path: "chat",
        thread_id: "thread-other-worker",
        candidateIds: ["session-other-worker"],
      }),
    ).toBe(false);
  });
});

describe("recoverCurrentWorkerStuckAcpTurns", () => {
  it("repairs a running lease owned by the current worker when no live writer remains", async () => {
    const { syncdb, sets, setCurrent } = makeFakeSyncDB();
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(syncdb);
    const metadata = {
      ...baseMetadata,
      message_date: "2026-03-19T20:10:00.000Z",
      sender_id: "codex-agent",
      message_id: "msg-stuck-1",
      thread_id: "thread-stuck-1",
    } as any;
    const writer: any = new ChatStreamWriter({
      metadata,
      client: makeFakeClient() as any,
      approverAccountId: "acct-1",
      syncdbOverride: syncdb,
    });
    await writer.waitUntilReady();
    const ownerInstanceId = (turns.startAcpTurnLease as any).mock.calls[0][0]
      .owner_instance_id;
    writer.dispose?.(true);

    setCurrent({
      event: "chat",
      date: metadata.message_date,
      sender_id: metadata.sender_id,
      message_id: metadata.message_id,
      thread_id: metadata.thread_id,
      generating: true,
      history: [
        {
          author_id: "codex-agent",
          content: "still running",
          date: metadata.message_date,
        },
      ],
    });
    syncdb.set({
      event: "chat-thread-state",
      sender_id: "system",
      date: "2026-03-19T20:10:00.001Z",
      thread_id: metadata.thread_id,
      state: "running",
      active_message_id: metadata.message_id,
    });
    (turns.finalizeAcpTurnLease as any).mockReset();
    (turns.listRunningAcpTurnLeases as any).mockReturnValue([
      {
        project_id: "p",
        path: "chat",
        message_date: metadata.message_date,
        sender_id: metadata.sender_id,
        message_id: metadata.message_id,
        thread_id: metadata.thread_id,
        owner_instance_id: ownerInstanceId,
        heartbeat_at: 0,
        started_at: 0,
      },
    ]);

    const recovered = await recoverCurrentWorkerStuckAcpTurns(
      makeFakeClient() as any,
      { graceMs: 0 },
    );

    expect(recovered).toBe(1);
    expect(
      sets.find(
        (row: any) =>
          row.event === "chat-thread-state" &&
          row.thread_id === metadata.thread_id &&
          row.state === "interrupted",
      ),
    ).toBeTruthy();
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            state: "aborted",
            reason: "backend lost live Codex turn",
          }),
        ],
      ]),
    );
  });
});

describe("terminal storage recovery candidates", () => {
  it.each([
    ["SQLITE_FULL", "ran out of storage"],
    ["SQLITE_READONLY", "storage became read-only"],
    ["SQLITE_CORRUPT", "synchronization database is damaged"],
    ["EIO", "storage was temporarily unavailable"],
  ])("explains %s without promising harness replay", async (code, cause) => {
    const { syncdb } = makeFakeSyncDB();
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      runtimeKind: "acp",
      logStoreFactory: () => ({ set: async () => {} }) as any,
    });
    try {
      await writer.waitUntilReady();
      await writer.markTerminalStorageFailure(
        Object.assign(new Error("storage fault"), { code }),
        "terminal-error",
      );
      expect(writer.lastErrorText).toContain(cause);
      expect(writer.lastErrorText).toContain("ACP harness turn");
      expect(writer.lastErrorText).not.toContain("Codex");
      expect(writer.lastErrorText).toContain("inspect the workspace");
      expect(writer.lastErrorText).toContain("does not automatically resubmit");
      expect(
        acpTestInternals.terminalTurnNeedsPeriodicRepair({
          state: "error",
          reason: writer.lastErrorText,
        } as any),
      ).toBe(true);
    } finally {
      writer.dispose(true);
    }
  });

  it("retries explicit storage failures without polling ordinary errors", () => {
    expect(
      acpTestInternals.terminalTurnNeedsPeriodicRepair({
        state: "error",
        reason:
          "This project ran out of storage while saving the Codex turn. Free project disk space and retry.",
      } as any),
    ).toBe(true);
    expect(
      acpTestInternals.terminalTurnNeedsPeriodicRepair({
        state: "error",
        reason: "model request failed",
      } as any),
    ).toBe(false);
  });
});

describe("ChatStreamWriter activity log storage failures", () => {
  it("completes a turn whose reply was saved even if the activity log cannot be", async () => {
    const { syncdb, sets } = makeFakeSyncDB();
    const ioError = Object.assign(new Error("Error: disk I/O error"), {
      code: "ERR_SQLITE_ERROR",
    });
    const logSet = jest.fn(async () => {
      throw ioError;
    });
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () => ({ set: logSet }) as any,
    });

    await writer.handle({
      type: "event",
      event: { type: "message", text: "the answer" } as any,
      seq: 0,
    } as AcpStreamMessage);
    await writer.handle({
      type: "summary",
      finalResponse: "the answer",
      seq: 1,
    } as AcpStreamMessage);
    await flush(writer);

    expect(logSet).toHaveBeenCalled();
    // The activity log store is separate from the chat document, so its
    // failure must not stop chat writes or relabel the turn.
    expect(writer.syncdbError).toBeUndefined();
    expect(writer.getTerminalState()).toBe("completed");
    const final = findLastChatSet(sets)!;
    expect(final.generating).toBe(false);
    expect(final.acp_interrupted).not.toBe(true);
    expect(final.history[0].content).toContain("the answer");
    expect((turns.finalizeAcpTurnLease as any).mock.calls).toEqual(
      expect.arrayContaining([
        [expect.objectContaining({ state: "completed" })],
      ]),
    );
    // Keep the queued payloads so a replay can rebuild the activity log.
    expect(queue.clearAcpPayloads).not.toHaveBeenCalled();
    writer.dispose(true);
  });

  it("releases the activity log store it opened when disposed", async () => {
    const { syncdb } = makeFakeSyncDB();
    const close = jest.fn();
    (akv as any).mockImplementationOnce(() => ({
      set: async () => {},
      close,
    }));
    const writer: any = new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
    });
    await writer.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    await flush(writer);
    writer.dispose(true);
    await writer.waitUntilDisposed();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// #1694: the live document reaches the .chat file when a turn finishes, even
// with no browser client to save it.
describe("chat file saved to disk at turn end", () => {
  function withDisk(fake: ReturnType<typeof makeFakeSyncDB>) {
    const disk: { rows: any[] | undefined } = { rows: undefined };
    const snapshot = () => JSON.parse(JSON.stringify(fake.syncdb.get()));
    fake.syncdb.save_to_disk = jest.fn(async () => {
      disk.rows = snapshot();
    });
    fake.syncdb.has_unsaved_changes = () =>
      JSON.stringify(snapshot()) !== JSON.stringify(disk.rows);
    const diskChatRow = () =>
      disk.rows?.find(
        (row) =>
          row.event === "chat" && row.message_id === baseMetadata.message_id,
      );
    return { disk, diskChatRow };
  }

  function placeholder() {
    return {
      event: "chat",
      date: baseMetadata.message_date,
      sender_id: baseMetadata.sender_id,
      message_id: baseMetadata.message_id,
      thread_id: baseMetadata.thread_id,
      history: [],
      generating: true,
    };
  }

  function makeWriter(syncdb: any, extra: Record<string, unknown> = {}) {
    return new ChatStreamWriter({
      metadata: baseMetadata,
      client: makeFakeClient(),
      approverAccountId: "u",
      syncdbOverride: syncdb as any,
      logStoreFactory: () => ({ set: async () => {} }) as any,
      ...extra,
    } as any);
  }

  it("a successful turn leaves the reply in the file", async () => {
    const fake = makeFakeSyncDB();
    fake.setCurrent(placeholder());
    const { diskChatRow } = withDisk(fake);
    const writer = makeWriter(fake.syncdb);
    await writer.handle({
      type: "event",
      event: { type: "message", text: "hi" },
      seq: 0,
    } as AcpStreamMessage);
    await writer.handle({
      type: "summary",
      finalResponse: "the final answer",
      seq: 1,
    } as AcpStreamMessage);
    // written by the turn itself, before any dispose or browser close
    expect(fake.syncdb.save_to_disk).toHaveBeenCalled();
    expect(diskChatRow()?.generating).toBe(false);
    expect(diskChatRow()?.history?.[0]?.content).toContain("the final answer");
    writer.dispose(true);
  });

  it("a failed turn leaves the error reply in the file", async () => {
    const fake = makeFakeSyncDB();
    fake.setCurrent(placeholder());
    const { diskChatRow } = withDisk(fake);
    const writer = makeWriter(fake.syncdb);
    await writer.handle({
      type: "event",
      event: { type: "message", text: "partial" },
      seq: 0,
    } as AcpStreamMessage);
    await writer.handle({
      type: "error",
      error: "the turn failed",
      seq: 1,
    } as AcpStreamMessage);
    expect(writer.getTerminalState()).toBe("error");
    expect(diskChatRow()?.generating).toBe(false);
    expect(diskChatRow()?.history?.[0]?.content).toContain("the turn failed");
    writer.dispose(true);
  });

  it("an interrupted turn leaves the interrupted reply in the file", async () => {
    const fake = makeFakeSyncDB();
    fake.setCurrent(placeholder());
    const { diskChatRow } = withDisk(fake);
    const writer = makeWriter(fake.syncdb, { runtimeKind: "acp" });
    await writer.handle({
      type: "event",
      event: { type: "message", text: "partial result", delta: true },
    } as any);
    writer.notifyInterruptRequested("Conversation interrupted.");
    await writer.handle({
      type: "event",
      event: {
        type: "harness",
        source: "acp",
        kind: "stop",
        data: { stopReason: "cancelled" },
      },
    } as any);
    expect(writer.getTerminalState()).toBe("interrupted");
    expect(diskChatRow()?.generating).toBe(false);
    expect(diskChatRow()?.acp_interrupted).toBe(true);
    expect(diskChatRow()?.history?.[0]?.content).toContain("partial result");
    writer.dispose(true);
  });

  it("a failing save to disk does not fail the turn", async () => {
    const fake = makeFakeSyncDB();
    fake.setCurrent(placeholder());
    fake.syncdb.save_to_disk = jest.fn(async () => {
      throw new Error("EACCES: permission denied");
    });
    const writer = makeWriter(fake.syncdb);
    await writer.handle({
      type: "event",
      event: { type: "message", text: "hi" },
      seq: 0,
    } as AcpStreamMessage);
    await expect(
      writer.handle({
        type: "summary",
        finalResponse: "done anyway",
        seq: 1,
      } as AcpStreamMessage),
    ).resolves.toBeUndefined();
    expect(fake.syncdb.save_to_disk).toHaveBeenCalled();
    expect(writer.getTerminalState()).toBe("completed");
    expect(findLastChatSet(fake.sets)?.generating).toBe(false);
    expect(turns.finalizeAcpTurnLease).toHaveBeenCalledWith(
      expect.objectContaining({ state: "completed" }),
    );
    expect(queue.clearAcpPayloads).toHaveBeenCalledTimes(1);
    writer.dispose(true);
    await writer.waitUntilDisposed();
  });

  it("dispose saves a writer that never got a terminal payload, and does not rewrite an up-to-date file", async () => {
    const fake = makeFakeSyncDB();
    fake.setCurrent(placeholder());
    const { diskChatRow } = withDisk(fake);
    const aborted = makeWriter(fake.syncdb);
    await aborted.handle({
      type: "event",
      event: { type: "message", text: "partial output" },
      seq: 0,
    } as AcpStreamMessage);
    aborted.dispose(true);
    await aborted.waitUntilDisposed();
    expect(fake.syncdb.save_to_disk).toHaveBeenCalledTimes(1);
    expect(diskChatRow()?.generating).toBe(false);

    const fake2 = makeFakeSyncDB();
    fake2.setCurrent(placeholder());
    withDisk(fake2);
    const finished = makeWriter(fake2.syncdb);
    await finished.handle({
      type: "summary",
      finalResponse: "done",
      seq: 0,
    } as AcpStreamMessage);
    expect(fake2.syncdb.save_to_disk).toHaveBeenCalledTimes(1);
    finished.dispose(true);
    await finished.waitUntilDisposed();
    expect(fake2.syncdb.save_to_disk).toHaveBeenCalledTimes(1);
  });

  it("completed-turn repair writes the repaired reply to the file", async () => {
    const fake = makeFakeSyncDB();
    const messageDate = "2026-07-31T19:33:55.502Z";
    fake.setCurrent({
      event: "chat",
      date: messageDate,
      sender_id: "codex-agent",
      message_id: "msg-repair-disk",
      thread_id: "thread-repair-disk",
      generating: true,
      history: [{ content: ":robot: Thinking..." }],
    });
    const { disk } = withDisk(fake);
    (chatServer.acquireChatSyncDB as any).mockResolvedValue(fake.syncdb);
    (queue.listAcpPayloads as any).mockReturnValue([
      { type: "summary", finalResponse: "repaired answer", seq: 0 },
    ]);
    const repaired = await repairCompletedAcpTurn({
      client: makeFakeClient() as any,
      turn: {
        project_id: "p",
        path: "chat",
        message_date: messageDate,
        sender_id: "codex-agent",
        message_id: "msg-repair-disk",
        thread_id: "thread-repair-disk",
      },
    });
    expect(repaired).toBe(true);
    const row = disk.rows?.find(
      (r) => r.event === "chat" && r.message_id === "msg-repair-disk",
    );
    expect(row?.generating).toBe(false);
    expect(row?.history?.[0]?.content).toBe("repaired answer");
  });
});
