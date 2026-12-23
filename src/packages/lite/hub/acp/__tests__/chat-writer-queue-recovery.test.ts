/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A test file of its own: it uses the real queue in a database in memory. The
// acp sqlite modules create their tables only once per process, so replacing
// the database in chat-writer.test.ts would break the tests after it.

import { setTimeout as delay } from "node:timers/promises";
import type {
  AcpChatContext,
  AcpStreamMessage,
} from "@cocalc/conat/ai/acp/types";
import type { Client as ConatClient } from "@cocalc/conat/core/client";
import * as chatServer from "@cocalc/chat/server";
import { akv } from "@cocalc/conat/sync/akv";
import {
  ChatStreamWriter,
  disposeAllChatWritersForTests,
  repairInterruptedAcpTurn,
} from "../index";
import { closeAcpDatabase, initAcpDatabase } from "../../sqlite/acp-database";
import { listAcpPayloads } from "../../sqlite/acp-queue";

const callHubMock = jest.fn(async () => undefined);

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
jest.mock("../../sqlite/acp-turns", () => ({
  countRunningAcpTurnLeasesForWorker: jest.fn(() => 0),
  startAcpTurnLease: jest.fn(),
  heartbeatAcpTurnLease: jest.fn(),
  finalizeAcpTurnLease: jest.fn(),
  updateAcpTurnLeaseSessionId: jest.fn(),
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

const baseMetadata: AcpChatContext = {
  project_id: "p",
  path: "chat",
  message_date: "123",
  sender_id: "u",
  started_at_ms: 1234,
  message_id: "msg-0",
  thread_id: "thread-0",
} as any;

// The chat file, as far as the writer and the repair use it.
function makeFakeSyncDB(rows: any[] = []) {
  const same = (a: any, b: any) =>
    a.event === b.event &&
    (a.event === "chat"
      ? a.message_id === b.message_id
      : a.thread_id === b.thread_id);
  const get = (where: Record<string, unknown> = {}) =>
    rows.filter((row) =>
      Object.entries(where).every(([key, value]) => row[key] === value),
    );
  return {
    metadata: baseMetadata,
    isReady: () => true,
    get,
    get_one: (where?: Record<string, unknown>) => get(where).at(-1),
    set: (val: any) => {
      const index = rows.findIndex((row) => same(row, val));
      if (index >= 0) {
        rows[index] = { ...rows[index], ...val };
      } else {
        rows.push({ ...val });
      }
    },
    commit: () => {},
    save: async () => {},
    close: async () => {},
    versions: () => [],
  } as any;
}

function makeFakeClient(): ConatClient {
  return {
    publish: async () => {},
  } as any;
}

const command = (n: number): AcpStreamMessage =>
  ({
    type: "event",
    event: {
      type: "terminal",
      terminalId: "t",
      phase: "data",
      chunk: `${n}:xxxxxxxxxx`,
    },
    seq: n,
  }) as any;
const chunks = (events: any[] | undefined) =>
  (events ?? [])
    .filter((x) => x.type === "event" && x.event.type === "terminal")
    .map((x) => Number(x.event.chunk.split(":")[0]));
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

beforeEach(() => {
  jest.spyOn(Date, "now").mockImplementation(() => 1_800_000_000_000);
  initAcpDatabase({ filename: ":memory:" });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await disposeAllChatWritersForTests();
  closeAcpDatabase();
});

it("keeps every event when the worker dies between two saves", async () => {
  const metadata: AcpChatContext = {
    ...baseMetadata,
    message_date: "2026-03-19T20:00:00.000Z",
    sender_id: "codex-agent",
  };
  // The first event is saved at once; the others arrive too soon after it.
  const saved: any[][] = [];
  const writer: any = new ChatStreamWriter({
    metadata,
    client: makeFakeClient(),
    approverAccountId: "u",
    syncdbOverride: makeFakeSyncDB(),
    logStoreFactory: () =>
      ({
        set: async (_key: string, events: any[]) => {
          saved.push(events);
        },
      }) as any,
  });
  for (let i = 0; i < 20; i++) {
    await writer.handle(command(i));
    await delay(0);
  }
  while (saved.length === 0) {
    await delay(10);
  }
  expect(saved).toHaveLength(1);
  expect(chunks(saved[0]).length).toBeLessThan(20);
  expect(listAcpPayloads(metadata)).toHaveLength(20);
  expect(
    listAcpPayloads({
      ...metadata,
      message_date: "2026-03-19T20:00:00.001Z",
    }),
  ).toEqual([]);
  // The worker is gone; another one repairs the turn from the queue.
  (chatServer.acquireChatSyncDB as any).mockResolvedValue(
    makeFakeSyncDB([
      {
        event: "chat",
        date: metadata.message_date,
        sender_id: metadata.sender_id,
        message_id: "msg-0",
        thread_id: "thread-0",
        generating: true,
        history: [],
      },
    ]),
  );
  const repairedSet = jest.fn(async (_key: string, _events: any[]) => {
    // Still queued while the repaired log is being saved.
    expect(listAcpPayloads(metadata)).toHaveLength(20);
  });
  (akv as any).mockReturnValue({ set: repairedSet, close: jest.fn() });
  await repairInterruptedAcpTurn({
    client: makeFakeClient() as any,
    turn: {
      project_id: "p",
      path: "chat",
      message_date: metadata.message_date,
      sender_id: metadata.sender_id,
      message_id: "msg-0",
      thread_id: "thread-0",
    },
    interruptedNotice: "Conversation interrupted.",
    interruptedReasonId: "interrupt",
    recoveryReason: "Conversation interrupted.",
  });
  expect(repairedSet).toHaveBeenCalledTimes(1);
  expect(repairedSet.mock.calls[0][0]).toBe("thread-0:msg-0");
  expect(chunks(repairedSet.mock.calls[0][1])).toEqual(upTo(20));
  expect(listAcpPayloads(metadata)).toEqual([]);
});
