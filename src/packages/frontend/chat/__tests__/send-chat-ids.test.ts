/** @jest-environment jsdom */

import { hostCompatibleHarnessRuntime } from "@cocalc/util/ai/runtime";
import { CHAT_THREAD_META_ROW_DATE, threadConfigRecordKey } from "@cocalc/chat";
import { from_str } from "@cocalc/sync/editor/immer-db/doc";
import * as readStateModule from "@cocalc/conat/project/read-state";
import { ChatActions } from "../actions";
import {
  markItemRead,
  markItemUnread,
  readerItems,
  withItemStarred,
} from "../reader-model";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { alert_message } from "@cocalc/frontend/alerts";
import {
  readCodexSubscriptionSelection,
  writeCodexSubscriptionSelection,
} from "../codex-subscription-selection";
import {
  readClaudePoolSelection,
  readHarnessCredentialSelection,
  writeClaudePoolSelection,
  writeHarnessCredentialSelection,
} from "../harness-credential-selection";
import {
  createMemoryPaymentApiForTests,
  fetchPaymentSelectionForSend,
  holdSavesForTests,
  resetPaymentSelectionStoreForTests,
} from "../payment-selection-store";

jest.mock("@cocalc/frontend/alerts", () => ({
  alert_message: jest.fn(),
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    server_time: jest.fn(() => new Date("2026-02-21T18:00:00.000Z")),
    mark_file: jest.fn(),
    conat_client: {},
  },
}));

function makeActions(messages: Map<string, any> = new Map()): any {
  const actions: any = new (ChatActions as any)("proj-1", "x.chat");
  const syncdb = {
    set: jest.fn(),
    commit: jest.fn(),
    get_one: jest.fn().mockReturnValue(undefined),
    delete: jest.fn(),
    save: jest.fn(),
    save_to_disk: jest.fn(),
    isClosed: jest.fn(() => false),
  };
  actions.syncdb = syncdb;
  actions.store = {
    setState: jest.fn(),
    get: (key: string) =>
      key === "project_id" ? "proj-1" : key === "path" ? "x.chat" : undefined,
  };
  actions.redux = {
    getStore: (name: string) =>
      name === "account"
        ? {
            get_account_id: () => "00000000-1000-4000-8000-000000000001",
          }
        : undefined,
  };
  actions.messageCache = {
    upsertLocalMessage: jest.fn(),
    getMessages: () => messages,
    getThreadIndex: () => new Map(),
    getByMessageId: (messageId: string) => {
      const trimmed = `${messageId ?? ""}`.trim();
      if (!trimmed) return undefined;
      for (const msg of messages.values()) {
        if (`${msg?.message_id ?? ""}`.trim() === trimmed) {
          return msg;
        }
      }
      return undefined;
    },
    getMessageIdIndex: () => {
      const index = new Map<string, string>();
      for (const [key, msg] of messages) {
        const messageId = `${msg?.message_id ?? ""}`.trim();
        if (messageId) {
          index.set(messageId, key);
        }
      }
      return index;
    },
    getByDateKey: (key: string) => messages.get(key),
    getThreadKeyByThreadId: (threadId: string) => {
      const trimmed = `${threadId ?? ""}`.trim();
      if (!trimmed) return undefined;
      let fallbackKey: string | undefined;
      for (const [key, msg] of messages) {
        if (`${msg?.thread_id ?? ""}`.trim() !== trimmed) continue;
        if (msg?.reply_to == null) return key;
        if (!fallbackKey) fallbackKey = key;
      }
      return fallbackKey;
    },
  };
  actions.deleteDraft = jest.fn();
  actions.clearAllFilters = jest.fn();
  actions.setSelectedThread = jest.fn();
  actions.renameThread = jest.fn().mockReturnValue(true);
  actions.processAI = jest.fn().mockResolvedValue(undefined);
  actions.isLanguageModelThread = jest.fn().mockReturnValue(false);
  return actions;
}

function bindRealDeleteDraft(actions: any): void {
  actions.deleteDraft = new (ChatActions as any)(
    "proj-1",
    "x.chat",
  ).deleteDraft.bind(actions);
}

describe("sendChat identity fields", () => {
  it("persists posts without dispatching and excludes them from agent history", () => {
    const actions = makeActions();
    actions.sendChat({
      input: "note for people",
      postOnly: true,
      chatIdentity: {
        date: "2025-01-01T00:00:00.000Z",
        message_id: "post",
        thread_id: "post-thread",
      },
    });
    const row = actions.syncdb.set.mock.calls
      .map(([row]) => row)
      .find((row) => row.event === "chat");
    expect(row.post_only).toBe(true);
    expect(actions.processAI).not.toHaveBeenCalled();
    actions.getMessagesInThread = () => [row];
    expect(actions.getLLMHistory(row.thread_id)).toEqual([]);
  });
  it("reads and updates the model from live ImmerDB thread rows without losing session settings", () => {
    const threadId = "37333333-3333-4333-8333-333333333333";
    const config = {
      model: "gpt-5.4-mini",
      paymentSource: "subscription",
      sessionMode: "workspace-write",
      workingDirectory: "/home/user",
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      reasoning: "high",
      serviceTier: "standard",
    };
    const row = {
      ...threadConfigRecordKey(threadId),
      acp_config: config,
      name: "Saved conversation",
      pin: true,
      "read-reader": 3,
      codex_completion_notification: "off",
    };
    const otherRow = {
      ...threadConfigRecordKey("other-thread"),
      acp_config: { model: "other-model" },
    };
    let doc = from_str(
      "",
      ["date", "sender_id", "event", "message_id", "thread_id"],
      ["input"],
    )
      .set({
        ...row,
        sender_id: "__thread_config__",
        date: "2026-02-21T18:00:00.000Z",
        updated_at: "2026-09-16T18:00:00.000Z",
        acp_config: { model: "stale-model" },
      })
      .set(row)
      .set(otherRow);
    const actions = makeActions();
    actions.syncdb.get_state = () => "ready";
    // Exercise the real document filtering and frozen plain rows used by ImmerDB.
    actions.syncdb.get = jest.fn((where) => doc.get(where));
    actions.syncdb.get_one.mockImplementation((where) => doc.get_one(where));
    actions.syncdb.set.mockImplementation((next) => {
      doc = doc.set(next);
    });
    actions.syncdb.delete.mockImplementation((where) => {
      doc = doc.delete(where);
    });
    actions.ensureProjectReadState = () => undefined;

    const savedConfig = actions.getCodexConfig(threadId);
    expect(savedConfig).toEqual(config);
    expect(actions.getThreadMetadata(threadId)).toMatchObject({
      name: row.name,
      pin: true,
      acp_config: config,
      agent_model: config.model,
    });
    expect(actions.getThreadReadCount(threadId, "reader")).toBe(3);
    actions.setCodexConfig(threadId, { model: "gpt-5.6-luna" });
    expect(actions.getCodexConfig(threadId)).toMatchObject({
      ...config,
      model: "gpt-5.6-luna",
    });
    expect(doc.get({ thread_id: threadId })).toEqual([
      expect.objectContaining({
        ...row,
        acp_config: { ...config, model: "gpt-5.6-luna" },
        agent_model: "gpt-5.6-luna",
      }),
    ]);
    expect(doc.get_one({ thread_id: "other-thread" })).toEqual(otherRow);
    expect(actions.syncdb.get_one).not.toHaveBeenCalled();
    expect(actions.syncdb.commit).toHaveBeenCalledTimes(1);
    expect(savedConfig.model).toBe("gpt-5.4-mini");
  });

  it("retains pinned artifact feedback on the sent message and refuses a different thread", () => {
    const feedback = {
      schema_version: 1,
      artifact_id: "artifact",
      thread_id: "thread",
      title: "Draft",
      markdown: "Hello",
      rendered_text: "Hello",
      start: 0,
      end: 5,
      quote: "Hello",
    };
    const actions = makeActions();
    actions.sendChat({
      input: "Shorten this",
      chatIdentity: {
        date: "2026-02-21T17:00:00.000Z",
        thread_id: "thread",
        message_id: "feedback-message",
      },
      reply_thread_id: "thread",
      artifact_feedback: feedback,
    });
    expect(actions.syncdb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        artifact_feedback: feedback,
        thread_id: "thread",
      }),
    );
    actions.syncdb.set.mockClear();
    expect(
      actions.sendChat({
        input: "Wrong thread",
        chatIdentity: {
          date: "2026-02-21T17:00:00.000Z",
          thread_id: "other",
          message_id: "rejected-message",
        },
        reply_thread_id: "other",
        artifact_feedback: feedback,
      }),
    ).toBe("");
    expect(actions.syncdb.set).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .spyOn(webapp_client as any, "server_time")
      .mockReturnValue(new Date("2026-02-21T18:00:00.000Z"));
    jest
      .spyOn(webapp_client as any, "mark_file")
      .mockImplementation(async () => {});
  });

  it("writes root messages with message_id/thread_id and thread-config with same thread_id", async () => {
    const actions = makeActions();
    actions.sendChat({ input: "hello world" });
    await Promise.resolve();

    const chatSet = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (row: any) =>
          row?.event === "chat" && row?.history?.[0]?.content === "hello world",
      );
    expect(chatSet).toBeTruthy();
    expect(typeof chatSet.message_id).toBe("string");
    expect(chatSet.message_id.length).toBeGreaterThan(0);
    expect(typeof chatSet.thread_id).toBe("string");
    expect(chatSet.thread_id.length).toBeGreaterThan(0);

    const cfgSet = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find((row: any) => row?.event === "chat-thread-config");
    expect(cfgSet).toBeTruthy();
    expect(cfgSet.thread_id).toBe(chatSet.thread_id);
  });

  it("honors reserved chat identity", async () => {
    const actions = makeActions();
    const sent = actions.sendChat({
      input: "reserved message",
      chatIdentity: {
        date: "2026-02-21T18:02:00.000Z",
        message_id: "message-reserved",
        thread_id: "thread-reserved",
      },
      skipModelDispatch: true,
    });
    await Promise.resolve();

    expect(sent).toBe("2026-02-21T18:02:00.000Z");
    const chatSet = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find((row: any) => row?.event === "chat");
    expect(chatSet.message_id).toBe("message-reserved");
    expect(chatSet.thread_id).toBe("thread-reserved");
    expect(chatSet.date).toBe("2026-02-21T18:02:00.000Z");
    expect(actions.processAI).not.toHaveBeenCalled();
  });

  it("marks recovered agent messages as not sent", () => {
    const actions = makeActions();
    actions.store.get = (key: string) =>
      key === "project_id"
        ? "proj-1"
        : key === "path"
          ? "x.chat"
          : key === "acpState"
            ? new Map()
            : undefined;

    actions.sendChat({
      input: "recovered codex message",
      chatIdentity: {
        date: "2026-02-21T18:03:00.000Z",
        message_id: "message-not-sent",
        thread_id: "thread-not-sent",
      },
      skipModelDispatch: true,
      recoveredNotSent: true,
    });

    const chatSet = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find((row: any) => row?.event === "chat");
    expect(chatSet.acp_state).toBe("not-sent");
    expect(actions.store.setState).toHaveBeenCalledWith({
      acpState: expect.anything(),
    });
  });

  it("publishes immediate guidance as sending before ACP dispatch", () => {
    const actions = makeActions(
      new Map([
        [
          "1000",
          {
            event: "chat",
            date: 1000,
            sender_id: "acct-codex",
            message_id: "assistant-1",
            thread_id: "thread-1",
            acp_account_id: "acct-codex",
            generating: true,
            history: [{ content: "working" }],
          },
        ],
      ]),
    );
    const identity = {
      date: "2026-02-21T18:04:00.000Z",
      message_id: "guidance-1",
      thread_id: "thread-1",
    };

    actions.sendChat({
      input: "use the indexed implementation",
      reply_thread_id: "thread-1",
      parent_message_id: "assistant-1",
      send_mode: "immediate",
      chatIdentity: identity,
    });

    const guidance = actions.syncdb.set.mock.calls
      .map((call) => call[0])
      .find((row: any) => row?.message_id === identity.message_id);
    expect(guidance).toEqual(
      expect.objectContaining({
        acp_send_mode: "immediate",
        acp_state: "sending",
        parent_message_id: "assistant-1",
      }),
    );
    expect(actions.messageCache.upsertLocalMessage).toHaveBeenCalledWith(
      guidance,
    );
    const stateUpdate = actions.store.setState.mock.calls.find(
      ([state]: any[]) => state?.acpState != null,
    )?.[0];
    expect(stateUpdate.acpState.get("message:guidance-1")).toBe("sending");
    expect(actions.processAI).toHaveBeenCalledWith(
      expect.objectContaining({
        message: guidance,
        acpSendMode: "immediate",
      }),
    );
  });

  it("bumps send timestamp when the proposed millisecond already exists", async () => {
    const baseDate = new Date("2026-02-21T18:00:00.000Z");
    const baseMs = baseDate.valueOf();
    const messages = new Map<string, any>([
      [
        `${baseMs}`,
        {
          event: "chat",
          sender_id: "00000000-1000-4000-8000-000000000001",
          date: baseDate.toISOString(),
          message_id: "existing-msg",
          thread_id: "existing-thread",
          history: [],
        },
      ],
    ]);
    (webapp_client.server_time as any).mockReturnValue(baseDate);
    const actions = makeActions(messages);

    actions.sendChat({ input: "collision check" });
    await Promise.resolve();

    const chatSet = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (row: any) =>
          row?.event === "chat" &&
          row?.history?.[0]?.content === "collision check",
      );
    expect(chatSet).toBeTruthy();
    const writtenMs = new Date(chatSet.date).valueOf();
    expect(writtenMs).toBe(baseMs + 1);
  });

  it("writes new-thread codex config and appearance in the initial thread-config row", async () => {
    const actions = makeActions();

    actions.sendChat({
      input: "launch codex",
      name: "Configured thread",
      threadAgent: {
        mode: "codex",
        model: "gpt-5.4",
        codexConfig: {
          model: "gpt-5.4",
          sessionMode: "workspace-write",
          reasoning: "high",
        } as any,
      },
      threadAppearance: {
        color: "#123456",
        accentColor: "#abcdef",
        icon: "rocket",
        image: "https://example.com/thread.png",
      },
    });
    await Promise.resolve();

    const rows = actions.syncdb.set.mock.calls.map((x) => x[0]);
    const chatSet = rows.find(
      (row: any) =>
        row?.event === "chat" && row?.history?.[0]?.content === "launch codex",
    );
    const cfgSet = rows.find(
      (row: any) =>
        row?.event === "chat-thread-config" &&
        row?.thread_id === chatSet?.thread_id,
    );

    expect(chatSet).toBeTruthy();
    expect(cfgSet).toBeTruthy();
    expect(cfgSet.name).toBe("Configured thread");
    expect(cfgSet.thread_color).toBe("#123456");
    expect(cfgSet.thread_accent_color).toBe("#abcdef");
    expect(cfgSet.thread_icon).toBe("rocket");
    expect(cfgSet.thread_image).toBe("https://example.com/thread.png");
    expect(cfgSet.agent_kind).toBe("acp");
    expect(cfgSet.agent_mode).toBe("interactive");
    expect(cfgSet.agent_model).toBe("gpt-5.4");
    expect(cfgSet.acp_config).toEqual(
      expect.objectContaining({
        model: "gpt-5.4",
        sessionMode: "workspace-write",
        reasoning: "high",
        allowWrite: true,
      }),
    );
  });

  it("creates config-only threads without requiring an initial message", async () => {
    const actions = makeActions();

    const threadId = actions.createEmptyThread({
      name: "Automation thread",
      threadAgent: {
        mode: "codex",
        model: "gpt-5.4",
        codexConfig: {
          model: "gpt-5.4",
          sessionMode: "workspace-write",
          reasoning: "high",
        } as any,
      },
      threadAppearance: {
        color: "#123456",
        accentColor: "#abcdef",
        icon: "robot",
        image: "https://example.com/thread.png",
      },
    });
    await Promise.resolve();

    expect(threadId).toBeTruthy();
    const rows = actions.syncdb.set.mock.calls.map((x) => x[0]);
    expect(rows.find((row: any) => row?.event === "chat")).toBeUndefined();

    const cfgSet = rows.find(
      (row: any) =>
        row?.event === "chat-thread-config" && row?.thread_id === threadId,
    );
    expect(cfgSet).toBeTruthy();
    expect(cfgSet.name).toBe("Automation thread");
    expect(cfgSet.thread_color).toBe("#123456");
    expect(cfgSet.thread_accent_color).toBe("#abcdef");
    expect(cfgSet.thread_icon).toBe("robot");
    expect(cfgSet.thread_image).toBe("https://example.com/thread.png");
    expect(cfgSet.agent_kind).toBe("acp");
    expect(cfgSet.agent_mode).toBe("interactive");
    expect(cfgSet.agent_model).toBe("gpt-5.4");
    expect(cfgSet.acp_config).toEqual(
      expect.objectContaining({
        model: "gpt-5.4",
        sessionMode: "workspace-write",
        reasoning: "high",
        allowWrite: true,
      }),
    );
    expect(actions.clearAllFilters).toHaveBeenCalled();
    expect(actions.setSelectedThread).toHaveBeenCalledWith(threadId);
    expect(actions.syncdb.commit).toHaveBeenCalled();
  });

  it("a new thread can start with followers, so its first message notifies them", () => {
    const actions = makeActions();
    const alice = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const bob = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const threadId = actions.createEmptyThread({
      name: "With Bob",
      threadAgent: { mode: "human" },
      followers: [bob, alice, bob, "not-an-account"],
    });
    const cfgSet = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (row: any) =>
          row?.event === "chat-thread-config" && row?.thread_id === threadId,
      );
    expect(cfgSet.notification_followers).toEqual([alice, bob]);
  });

  it("resets a thread by creating a fresh empty thread with copied codex settings", async () => {
    const actions = makeActions();
    actions.getThreadMetadata = jest.fn().mockReturnValue({
      name: "Codex",
      thread_color: "#123456",
      thread_accent_color: "#abcdef",
      thread_icon: "robot",
      thread_image: "https://example.com/thread.png",
      agent_kind: "acp",
      agent_model: "gpt-5.4",
    });
    actions.getCodexConfig = jest.fn().mockReturnValue({
      model: "gpt-5.4",
      sessionMode: "workspace-write",
      reasoning: "high",
    });
    actions.setThreadPin = jest.fn().mockImplementation(() => true);
    actions.renameThread = jest.fn().mockImplementation(() => true);

    const threadId = actions.resetThread("thread-old", {
      renameSourceTo: "Previous Codex",
      pinNewThread: true,
      unpinSourceThread: true,
    });

    expect(threadId).toBeTruthy();
    const cfgSet = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (row: any) =>
          row?.event === "chat-thread-config" && row?.thread_id === threadId,
      );
    expect(cfgSet).toBeTruthy();
    expect(cfgSet.name).toBe("Codex");
    expect(cfgSet.thread_color).toBe("#123456");
    expect(cfgSet.thread_accent_color).toBe("#abcdef");
    expect(cfgSet.thread_icon).toBe("robot");
    expect(cfgSet.thread_image).toBe("https://example.com/thread.png");
    expect(cfgSet.agent_kind).toBe("acp");
    expect(cfgSet.agent_mode).toBe("interactive");
    expect(cfgSet.agent_model).toBe("gpt-5.4");
    expect(cfgSet.acp_config).toEqual(
      expect.objectContaining({
        model: "gpt-5.4",
        sessionMode: "workspace-write",
        reasoning: "high",
      }),
    );
    expect(actions.renameThread).toHaveBeenCalledWith(
      "thread-old",
      "Previous Codex",
    );
    expect(actions.setThreadPin).toHaveBeenNthCalledWith(
      1,
      "thread-old",
      false,
    );
    expect(actions.setThreadPin).toHaveBeenNthCalledWith(2, threadId, true);
    expect(actions.setSelectedThread).toHaveBeenCalledWith(threadId);
  });

  it("passes normalized new-thread codex config directly to ACP dispatch", async () => {
    const actions = makeActions();

    actions.sendChat({
      input: "launch codex",
      threadAgent: {
        mode: "codex",
        model: "gpt-5.3-codex-spark",
        codexConfig: {
          model: "gpt-5.3-codex-spark",
          sessionMode: "full-access",
          reasoning: "extra_high",
        } as any,
      },
    });
    await Promise.resolve();

    expect(actions.processAI).toHaveBeenCalledWith(
      expect.objectContaining({
        acpConfigOverride: expect.objectContaining({
          model: "gpt-5.3-codex-spark",
          sessionMode: "full-access",
          reasoning: "extra_high",
          allowWrite: true,
        }),
      }),
    );
  });

  it("writes reply messages with inherited thread_id and parent_message_id", async () => {
    const rootDate = new Date("2026-02-21T17:59:00.000Z");
    const rootIso = rootDate.toISOString();
    const rootMs = rootDate.valueOf();
    const messages = new Map<string, any>([
      [
        `${rootMs}`,
        {
          event: "chat",
          sender_id: "00000000-1000-4000-8000-000000000001",
          date: rootDate,
          message_id: "root-msg-1",
          thread_id: "thread-abc-1",
          history: [
            {
              author_id: "00000000-1000-4000-8000-000000000001",
              content: "root",
              date: rootIso,
            },
          ],
        },
      ],
    ]);
    (webapp_client.server_time as any).mockReturnValue(
      new Date("2026-02-21T18:01:00.000Z"),
    );
    const actions = makeActions(messages);

    actions.sendChat({
      input: "reply content",
      reply_to: rootDate,
      reply_thread_id: "thread-abc-1",
    });
    await Promise.resolve();

    const replySet = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (row: any) =>
          row?.event === "chat" &&
          row?.history?.[0]?.content === "reply content",
      );
    expect(replySet).toBeTruthy();
    expect(replySet.thread_id).toBe("thread-abc-1");
    expect(replySet.parent_message_id).toBe("root-msg-1");
    expect(replySet.reply_to_message_id).toBeUndefined();
    expect(replySet.reply_to).toBeUndefined();
    expect(typeof replySet.message_id).toBe("string");
    expect(replySet.message_id.length).toBeGreaterThan(0);
  });

  it("replies to the latest conversation rather than an old side branch", () => {
    const rows = [
      ["root", 0, undefined],
      ["main", 1, "root"],
      ["old-side-prompt", 2, "root"],
      ["old-interrupted-reply", 3, "old-side-prompt"],
      ["latest-prompt", 4, "main"],
      ["latest-reply", 5, "latest-prompt"],
    ].map(([id, offset, parent]) => ({
      event: "chat",
      sender_id: "00000000-1000-4000-8000-000000000001",
      date: new Date(Date.parse("2026-02-21T17:00:00Z") + Number(offset)),
      message_id: id,
      thread_id: "thread-branched",
      parent_message_id: parent,
      history: [],
    }));
    const actions = makeActions(
      new Map(rows.map((row) => [`${row.date.valueOf()}`, row])),
    );
    // The composer uses this same list's last row as its explicit parent.
    expect(
      actions.getMessagesInThread("thread-branched").at(-1).message_id,
    ).toBe("latest-reply");
    actions.sendChat({
      input: "follow up",
      reply_thread_id: "thread-branched",
      skipModelDispatch: true,
    });
    const sent = actions.syncdb.set.mock.calls
      .map(([row]) => row)
      .find((row) => row.event === "chat");
    expect(sent.parent_message_id).toBe("latest-reply");
  });

  it("treats legacy reply_to-only sends as new threads", async () => {
    const rootDate = new Date("2026-02-21T17:59:00.000Z");
    const rootMs = rootDate.valueOf();
    const messages = new Map<string, any>([
      [
        `${rootMs}`,
        {
          event: "chat",
          sender_id: "00000000-1000-4000-8000-000000000001",
          date: rootDate,
          history: [
            {
              author_id: "00000000-1000-4000-8000-000000000001",
              content: "legacy root",
              date: rootDate.toISOString(),
            },
          ],
        },
      ],
    ]);
    const actions = makeActions(messages);

    const sent = actions.sendChat({
      input: "reply content",
      reply_thread_id: undefined,
    });
    await Promise.resolve();

    expect(sent).toBeTruthy();
    expect(actions.syncdb.set).toHaveBeenCalled();
    const newMessage = actions.syncdb.set.mock.calls[0]?.[0];
    expect(newMessage?.thread_id).toBeTruthy();
    expect(newMessage?.parent_message_id).toBeUndefined();
  });
});

describe("chat autosave", () => {
  it("ignores empty initial SyncDoc change payloads", () => {
    const actions = makeActions();
    actions.save_to_disk = jest.fn();

    actions.autosave([]);
    actions.autosave(new Set());
    actions.autosave(undefined);

    expect(actions.save_to_disk).not.toHaveBeenCalled();
  });

  it("saves on non-empty change payloads", () => {
    const actions = makeActions();
    actions.save_to_disk = jest.fn();

    actions.autosave([{ op: "set" }]);

    expect(actions.save_to_disk).toHaveBeenCalledTimes(1);
  });

  it("contains rejected fire-and-forget disk saves", async () => {
    const actions = makeActions();
    actions.syncdb.save_to_disk.mockRejectedValue(
      new Error("collaborative history is not up to date"),
    );

    await expect(actions.autosaveToDisk()).resolves.toBeUndefined();
    expect(actions.syncdb.save_to_disk).toHaveBeenCalledTimes(1);
  });
});

describe("thread-config by thread_id", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    jest
      .spyOn(webapp_client as any, "server_time")
      .mockReturnValue(new Date("2026-02-21T18:00:00.000Z"));
    jest
      .spyOn(webapp_client as any, "mark_file")
      .mockImplementation(async () => {});
  });

  it.each(["missing", "empty", "throwing"])(
    "reads and preserves saved config through get_one when get is %s",
    (getBehavior) => {
      const threadId = "saved-thread";
      const config = {
        model: "gpt-5.4-mini",
        paymentSource: "subscription",
        workingDirectory: "/home/user",
      };
      let row = {
        ...threadConfigRecordKey(threadId),
        date: "2026-02-21T18:00:00.000Z",
        acp_config: config,
      };
      const actions = makeActions();
      if (getBehavior !== "missing") {
        actions.syncdb.get = jest.fn(() => {
          if (getBehavior === "throwing") throw Error("get unavailable");
          return [];
        });
      }
      actions.syncdb.get_one.mockImplementation((where) =>
        where.thread_id === threadId ? row : undefined,
      );
      actions.syncdb.set.mockImplementation((next) => {
        row = next;
      });
      expect(actions.getCodexConfig(threadId)).toEqual(config);
      expect(actions.getThreadMetadata(threadId).thread_date).toBe(row.date);
      actions.setCodexConfig(threadId, { model: "gpt-5.6-luna" });
      expect(actions.getCodexConfig(threadId)).toMatchObject({
        ...config,
        model: "gpt-5.6-luna",
      });
      expect(actions.getCodexConfig("missing-thread")).toBeUndefined();
    },
  );

  it("reads thread metadata from thread-config using explicit thread_id", () => {
    const threadId = "11111111-1111-4111-8111-111111111111";
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === threadId
      ) {
        return {
          event: "chat-thread-config",
          sender_id: "__thread_config__",
          date: "2026-02-21T18:00:00.000Z",
          thread_id: threadId,
          name: "  Thread Name  ",
          thread_color: "#ff9800",
          thread_accent_color: "#fff3e0",
          thread_icon: "thumbs-up",
          thread_image: "https://example.com/x.png",
          pin: "true",
          archived: 1,
          agent_session_id: "",
          acp_config: { model: "gpt-5.3-codex" },
        };
      }
      return undefined;
    });

    const meta = actions.getThreadMetadata("not-a-date-key", { threadId });
    expect(meta.name).toBe("Thread Name");
    expect(meta.thread_color).toBe("#ff9800");
    expect(meta.thread_accent_color).toBe("#fff3e0");
    expect(meta.thread_icon).toBe("thumbs-up");
    expect(meta.thread_image).toBe("https://example.com/x.png");
    expect(meta.pin).toBe(true);
    expect(meta.archived).toBe(true);
    expect(meta.agent_session_id).toBe("");
    expect(meta.agent_kind).toBe("acp");
    expect(meta.agent_mode).toBe("interactive");
    expect(meta.agent_model).toBe("gpt-5.3-codex");
  });

  it("reads thread metadata from preview cache while syncdb is loading", () => {
    const threadId = "aaaaaaaa-1111-4111-8111-111111111111";
    const actions = makeActions();
    actions.syncdb.get_state = () => "loading";
    actions.messageCache.getThreadConfigPreviewById = (id: string) =>
      id === threadId
        ? ({
            event: "chat-thread-config",
            sender_id: "__thread_config__",
            date: "2026-02-21T18:00:00.000Z",
            thread_id: threadId,
            name: "Archived thread",
            archived: true,
            acp_config: { model: "gpt-5.4-mini" },
          } as any)
        : undefined;
    const meta = actions.getThreadMetadata(threadId, { threadId });
    expect(meta.name).toBe("Archived thread");
    expect(meta.archived).toBe(true);
    expect(actions.getCodexConfig(threadId)).toEqual({ model: "gpt-5.4-mini" });
    actions.setCodexConfig(threadId, { model: "gpt-5.6-luna" });
    expect(actions.syncdb.get_one).not.toHaveBeenCalled();
    expect(actions.syncdb.set).not.toHaveBeenCalled();
    expect(actions.syncdb.delete).not.toHaveBeenCalled();
    expect(actions.syncdb.commit).not.toHaveBeenCalled();
    actions.syncdb.get_state = () => "ready";
    expect(actions.getCodexConfig(threadId)).toBeUndefined();
  });

  it("does not mutate thread config before syncdb is ready", () => {
    const actions = makeActions();
    actions.syncdb.get_state = () => "loading";
    actions.syncdb.delete.mockImplementation(() => {
      throw Error("must be ready -- delete");
    });

    expect(() => {
      actions.setThreadAgentMode("thread-1", "codex", {
        model: "gpt-5.3-codex-spark",
        workingDirectory: "/root",
      });
    }).not.toThrow();

    expect(actions.syncdb.delete).not.toHaveBeenCalled();
    expect(actions.syncdb.set).not.toHaveBeenCalled();
    expect(actions.syncdb.commit).not.toHaveBeenCalled();
  });

  it("does not delete drafts before syncdb is ready", () => {
    const actions = makeActions();
    bindRealDeleteDraft(actions);
    actions.syncdb.get_state = () => "loading";
    actions.syncdb.delete.mockImplementation(() => {
      throw Error("must be ready -- delete");
    });

    expect(() => {
      actions.deleteDraft(0);
    }).not.toThrow();

    expect(actions.syncdb.delete).not.toHaveBeenCalled();
    expect(actions.syncdb.commit).not.toHaveBeenCalled();
  });

  it("does not crash sendChat while syncdb is still loading", async () => {
    const actions = makeActions();
    bindRealDeleteDraft(actions);
    actions.syncdb.get_state = () => "loading";
    actions.syncdb.set.mockImplementation(() => {
      throw Error("must be ready -- set");
    });
    actions.syncdb.delete.mockImplementation(() => {
      throw Error("must be ready -- delete");
    });

    expect(actions.sendChat({ input: "hello after restart" })).toBe("");

    await Promise.resolve();
    expect(actions.syncdb.set).not.toHaveBeenCalled();
    expect(actions.syncdb.commit).not.toHaveBeenCalled();
    expect(actions.syncdb.delete).not.toHaveBeenCalled();
    expect(alert_message).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
      }),
    );
  });

  it("does not clear a reply draft when sendReply happens before syncdb is ready", () => {
    const actions = makeActions();
    actions.syncdb.get_state = () => "loading";
    actions.syncdb.set.mockImplementation(() => {
      throw Error("must be ready -- set");
    });
    actions.deleteDraft = jest.fn();

    const sent = actions.sendReply({
      message: {
        date: "2026-02-21T18:00:00.000Z",
        thread_id: "thread-1",
        message_id: "message-1",
      },
      reply: "hello reply",
    });

    expect(sent).toBe("");
    expect(actions.syncdb.set).not.toHaveBeenCalled();
    expect(actions.deleteDraft).not.toHaveBeenCalled();
  });

  it("updates thread-config by UUID thread key with a canonical thread row key", () => {
    const threadId = "22222222-2222-4222-8222-222222222222";
    const existing = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: "2026-02-21T18:30:00.000Z",
      thread_id: threadId,
      name: "Before",
    };
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === threadId
      ) {
        return existing;
      }
      return undefined;
    });

    const ok = actions.setThreadAppearance(threadId, { name: "After" });
    expect(ok).toBe(true);
    expect(actions.syncdb.commit).toHaveBeenCalled();
    const setRow = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (row: any) =>
          row?.event === "chat-thread-config" && row?.thread_id === threadId,
      );
    expect(setRow).toBeTruthy();
    expect(setRow.date).toBe(CHAT_THREAD_META_ROW_DATE);
    expect(setRow.name).toBe("After");
  });

  it("persists appearance and pin settings for UUID thread keys", () => {
    const threadId = "33333333-3333-4333-8333-333333333333";
    const existing = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: "2026-02-21T18:40:00.000Z",
      thread_id: threadId,
      name: "Thread",
    };
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === threadId
      ) {
        return existing;
      }
      return undefined;
    });

    expect(
      actions.setThreadAppearance(threadId, {
        color: "#ff9800",
        accentColor: "#fff3e0",
        icon: "thumbs-up",
        image: "https://example.com/img.png",
      }),
    ).toBe(true);
    expect(actions.setThreadPin(threadId, true)).toBe(true);

    const rows = actions.syncdb.set.mock.calls.map((x) => x[0]);
    const appearance = rows.find(
      (row: any) =>
        row?.event === "chat-thread-config" &&
        row?.thread_id === threadId &&
        row?.thread_color === "#ff9800",
    );
    const pin = rows.find(
      (row: any) =>
        row?.event === "chat-thread-config" &&
        row?.thread_id === threadId &&
        row?.pin === true,
    );
    expect(appearance?.thread_accent_color).toBe("#fff3e0");
    expect(appearance?.thread_icon).toBe("thumbs-up");
    expect(appearance?.thread_image).toBe("https://example.com/img.png");
    expect(pin).toBeTruthy();
  });

  it("updates archived state for UUID thread keys", () => {
    const threadId = "34333333-3333-4333-8333-333333333333";
    const existing = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: "2026-02-21T18:40:00.000Z",
      thread_id: threadId,
      name: "Thread",
    };
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === threadId
      ) {
        return existing;
      }
      return undefined;
    });
    expect(actions.setThreadArchived(threadId, true)).toBe(true);
    const row = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (x: any) =>
          x?.event === "chat-thread-config" &&
          x?.thread_id === threadId &&
          x?.archived === true,
      );
    expect(row).toBeTruthy();
  });

  it("updates thread-config for migrated legacy thread ids", () => {
    const threadId = "legacy-thread-1769012000306";
    const existing = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: "2026-01-21T16:13:20.306Z",
      thread_id: threadId,
      archived: true,
      name: "Before",
    };
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === threadId
      ) {
        return existing;
      }
      return undefined;
    });
    expect(actions.setThreadArchived(threadId, false)).toBe(true);
    expect(actions.setThreadAppearance(threadId, { name: "After" })).toBe(true);
    const rows = actions.syncdb.set.mock.calls.map((x) => x[0]);
    const archivedPatch = rows.find(
      (x: any) =>
        x?.event === "chat-thread-config" &&
        x?.thread_id === threadId &&
        x?.archived === false,
    );
    const namePatch = rows.find(
      (x: any) =>
        x?.event === "chat-thread-config" &&
        x?.thread_id === threadId &&
        x?.name === "After",
    );
    expect(archivedPatch).toBeTruthy();
    expect(namePatch).toBeTruthy();
  });

  it("updates Codex agent model for UUID thread keys", () => {
    const threadId = "35333333-3333-4333-8333-333333333333";
    const existing = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: "2026-02-21T18:40:00.000Z",
      thread_id: threadId,
      name: "Thread",
    };
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === threadId
      ) {
        return existing;
      }
      return undefined;
    });
    actions.recordThreadAgentModel(threadId, "gpt-5.4" as any);
    const row = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (x: any) =>
          x?.event === "chat-thread-config" &&
          x?.thread_id === threadId &&
          x?.agent_model === "gpt-5.4",
      );
    expect(row?.agent_kind).toBe("acp");
    expect(row?.agent_mode).toBe("interactive");
  });

  it("updates dynamically advertised models for explicit ACP threads", () => {
    const threadId = "36333333-3333-4333-8333-333333333333";
    const existing = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: "2026-02-21T18:40:00.000Z",
      thread_id: threadId,
      agent_kind: "acp",
      agent_model: "gpt-daybreak-blue-latest",
      acp_config: { model: "gpt-daybreak-blue-latest" },
    };
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === threadId
      ) {
        return existing;
      }
      return undefined;
    });

    actions.recordThreadAgentModel(threadId, "gpt-daybreak-blue-latest");

    const row = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (x: any) =>
          x?.event === "chat-thread-config" &&
          x?.thread_id === threadId &&
          x?.agent_model === "gpt-daybreak-blue-latest",
      );
    expect(row?.agent_kind).toBe("acp");
    expect(row?.agent_mode).toBe("interactive");
  });

  it("migrates the legacy Codex notify setting when saving partial config", () => {
    const threadId = "37333333-3333-4333-8333-333333333333";
    const existing = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: "2026-02-21T18:40:00.000Z",
      thread_id: threadId,
      agent_kind: "acp",
      agent_model: "gpt-5.4",
      agent_mode: "interactive",
      acp_config: {
        model: "gpt-5.4",
        sessionMode: "workspace-write",
        notifyOnTurnFinish: true,
      },
    };
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === threadId
      ) {
        return existing;
      }
      return undefined;
    });

    actions.setCodexConfig(threadId, {
      model: "gpt-5.4",
      sessionMode: "full-access",
    });

    const row = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (x: any) =>
          x?.event === "chat-thread-config" && x?.thread_id === threadId,
      );
    expect(row?.acp_config).toMatchObject({
      model: "gpt-5.4",
      sessionMode: "full-access",
    });
    expect(row?.acp_config).not.toHaveProperty("notifyOnTurnFinish");
    expect(row?.codex_completion_notification).toBe("on");
  });

  it("never saves a subscription in shared thread config, and drops a saved one", () => {
    const threadId = "37333333-3333-4333-8333-333333333334";
    const existing = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: "2026-02-21T18:40:00.000Z",
      thread_id: threadId,
      agent_kind: "acp",
      agent_model: "gpt-5.4",
      agent_mode: "interactive",
      acp_config: {
        model: "gpt-5.4",
        paymentSource: "subscription",
        credentialId: "removed-subscription",
      },
    };
    const actions = makeActions();
    actions.syncdb.get_one.mockImplementation((where: any) =>
      where?.event === "chat-thread-config" && where?.thread_id === threadId
        ? existing
        : undefined,
    );

    actions.setCodexConfig(threadId, {
      model: "gpt-5.4",
      credentialId: "newer-subscription",
    } as any);

    const row = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (x: any) =>
          x?.event === "chat-thread-config" && x?.thread_id === threadId,
      );
    expect(row?.acp_config).toMatchObject({ paymentSource: "subscription" });
    expect(row?.acp_config).not.toHaveProperty("credentialId");
  });

  it("creates a canonical thread-config row when updating by thread_id", () => {
    const threadId = "44444444-4444-4444-8444-444444444444";
    const actions = makeActions();

    const ok = actions.setThreadAppearance(threadId, { name: "Thread title" });
    expect(ok).toBe(true);
    const setRow = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (row: any) =>
          row?.event === "chat-thread-config" && row?.thread_id === threadId,
      );
    expect(setRow).toBeTruthy();
    expect(setRow.date).toBe(CHAT_THREAD_META_ROW_DATE);
    expect(setRow.name).toBe("Thread title");
  });
});

describe("deleteThread identity targeting", () => {
  it("deletes by UUID thread_id and removes thread config/state rows", () => {
    const threadA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const threadB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const d1 = new Date("2026-02-21T19:00:00.000Z");
    const d2 = new Date("2026-02-21T19:01:00.000Z");
    const d3 = new Date("2026-02-21T19:02:00.000Z");
    const messages = new Map<string, any>([
      [
        `${d1.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d1,
          thread_id: threadA,
          message_id: "m1",
          history: [],
        },
      ],
      [
        `${d2.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d2,
          thread_id: threadA,
          message_id: "m2",
          reply_to: d1.toISOString(),
          history: [],
        },
      ],
      [
        `${d3.valueOf()}`,
        {
          event: "chat",
          sender_id: "u2",
          date: d3,
          thread_id: threadB,
          message_id: "m3",
          history: [],
        },
      ],
    ]);
    const actions = makeActions(messages);
    const deleted = actions.deleteThread(threadA);
    expect(deleted).toBe(2);
    expect(actions.syncdb.commit).toHaveBeenCalled();

    const deletes = actions.syncdb.delete.mock.calls.map((x) => x[0]);
    const chatDeletes = deletes.filter((row: any) => row?.event === "chat");
    expect(chatDeletes).toHaveLength(2);
    expect(chatDeletes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "chat",
          sender_id: "u1",
          date: d1.toISOString(),
          message_id: "m1",
          thread_id: threadA,
        }),
        expect.objectContaining({
          event: "chat",
          sender_id: "u1",
          date: d2.toISOString(),
          message_id: "m2",
          thread_id: threadA,
        }),
      ]),
    );
    expect(
      deletes.find(
        (row: any) =>
          row?.event === "chat-thread-config" && row?.thread_id === threadA,
      ),
    ).toBeTruthy();
    expect(
      deletes.find(
        (row: any) =>
          row?.event === "chat-thread-state" && row?.thread_id === threadA,
      ),
    ).toBeTruthy();
  });

  it("forkThread copies Claude native context, settings and private payment choice without calling Codex", async () => {
    const accountId = "00000000-1000-4000-8000-000000000001";
    const runtime = {
      version: 1,
      kind: "acp",
      profile: {
        version: 2,
        kind: "acp",
        id: "claude-code",
        revision: "0.119.0",
        cwd: "/home/user/work",
        executionPolicy: "full-access",
        credentialMode: "project-managed",
      },
      settings: {
        configOptions: [
          { id: "model", value: "opus" },
          { id: "effort", value: "high" },
        ],
      },
    };
    const credential = {
      version: 1,
      provider: "anthropic",
      mode: "account-subscription",
      credentialId: "00000000-1000-4000-8000-000000000002",
      claudeAiConnectors: false,
    } as const;
    writeHarnessCredentialSelection({
      accountId,
      projectId: "proj-1",
      threadKey: "source",
      credential,
    });
    const actions = makeActions();
    actions.getThreadMetadata = jest.fn().mockReturnValue({
      agent_kind: "acp",
      agent_runtime: runtime,
      agent_session_id: "claude-source",
      agent_runtime_controls: { configOptions: [] },
    });
    const controlAcp = jest
      .fn()
      .mockResolvedValue({ ok: true, forked_session_id: "claude-copy" });
    const forkAcpSession = jest.fn();
    (webapp_client as any).conat_client = { controlAcp, forkAcpSession };
    const copied = await actions.forkThread({
      threadKey: "source",
      title: "copy",
      sourceTitle: "original",
      isAI: true,
    });
    expect(controlAcp).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "fork_harness_v1",
        expected_session_id: "claude-source",
        // Sent and stored for hosts that may run an older release.
        expected_runtime: hostCompatibleHarnessRuntime(runtime),
        harness_credential: credential,
        project_id: "proj-1",
        path: "x.chat",
        thread_id: "source",
      }),
    );
    expect(forkAcpSession).not.toHaveBeenCalled();
    const rows = actions.syncdb.set.mock.calls.map(([row]) => row);
    const config = rows.find((row) => row.event === "chat-thread-config");
    expect(config).toMatchObject({
      thread_id: copied,
      agent_runtime: hostCompatibleHarnessRuntime(runtime),
      agent_session_id: "claude-copy",
      acp_config: null,
    });
    expect(JSON.stringify(rows)).not.toContain(credential.credentialId);
    expect(
      readHarnessCredentialSelection({
        accountId,
        projectId: "proj-1",
        threadKey: copied,
      }),
    ).toEqual(credential);
  });

  describe("forking a Claude chat whose payment choice is being saved", () => {
    const accountId = "00000000-1000-4000-8000-000000000001";
    const target = { accountId, projectId: "proj-1", threadKey: "source" };
    const claude = { ...target, provider: "claude-code" as const };
    const credential = (n: number) =>
      ({
        version: 1,
        provider: "anthropic",
        mode: "account-subscription",
        credentialId: `00000000-1000-4000-8000-00000000000${n}`,
      }) as const;
    const pick = (what: number | "auto") =>
      what === "auto"
        ? writeClaudePoolSelection(target)
        : writeHarnessCredentialSelection({
            ...target,
            credential: credential(what),
          });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    let server: ReturnType<typeof createMemoryPaymentApiForTests>;
    let held: ReturnType<typeof holdSavesForTests>;
    let controlAcp: jest.Mock;
    let actions: any;
    beforeEach(() => {
      server = createMemoryPaymentApiForTests();
      resetPaymentSelectionStoreForTests(server);
      held = holdSavesForTests(server);
      actions = makeActions();
      actions.getThreadMetadata = jest.fn().mockReturnValue({
        agent_kind: "acp",
        agent_session_id: "claude-source",
        agent_runtime: {
          version: 1,
          kind: "acp",
          profile: {
            version: 2,
            kind: "acp",
            id: "claude-code",
            revision: "0.119.0",
            cwd: "/home/user",
            executionPolicy: "full-access",
            credentialMode: "project-managed",
          },
        },
      });
      controlAcp = jest
        .fn()
        .mockResolvedValue({ ok: true, forked_session_id: "claude-copy" });
      (webapp_client as any).conat_client = { controlAcp };
    });
    afterEach(() => resetPaymentSelectionStoreForTests());
    const fork = () =>
      actions.forkThread({ threadKey: "source", title: "copy", isAI: true });

    it.each([2, "auto"] as const)(
      "waits, and forks nothing if the first default (%s) is refused",
      async (what) => {
        pick(what);
        const forked = fork();
        forked.catch(() => {});
        await settle();
        expect(controlAcp).not.toHaveBeenCalled();
        held.forEach(({ refuse }) => refuse());
        await expect(forked).rejects.toThrow("Nothing was copied");
        expect(controlAcp).not.toHaveBeenCalled();
        expect(actions.syncdb.set).not.toHaveBeenCalled();
        // Told: the next one is a copy of what the page shows now.
        await fork();
        expect(controlAcp).toHaveBeenCalledTimes(1);
        expect(controlAcp.mock.calls[0][0].harness_credential?.mode).toBe(
          "project-secret",
        );
        // That is what follows from no choice, and not made one by the fork.
        expect(server.rows.size).toBe(0);
      },
    );

    it("a choice refused before, that nobody was told about, blocks it too", async () => {
      pick(2);
      held.forEach(({ save }) => save());
      await settle();
      held.length = 0;
      pick(3);
      held.forEach(({ refuse }) => refuse());
      await settle();
      await expect(fork()).rejects.toThrow("Nothing was copied");
      expect(controlAcp).not.toHaveBeenCalled();
      await fork();
      expect(controlAcp.mock.calls[0][0].harness_credential).toEqual(
        credential(2),
      );
    });

    it("the fork has the choice once it is saved, also Auto", async () => {
      // The account's default is another one.
      pick(2);
      held.forEach(({ save }) => save());
      await settle();
      for (const what of [3, "auto"] as const) {
        held.length = 0;
        controlAcp.mockClear();
        pick(what);
        const forked = fork();
        await settle();
        expect(controlAcp).not.toHaveBeenCalled();
        held.forEach(({ save }) => save());
        await settle();
        // The fork's own save.
        held.forEach(({ save }) => save());
        const copy = { ...claude, threadKey: await forked };
        await fetchPaymentSelectionForSend(copy);
        if (what === "auto") {
          expect(readClaudePoolSelection(copy)).toMatchObject({
            mode: "subscription-pool",
          });
        } else {
          expect(controlAcp.mock.calls[0][0].harness_credential).toEqual(
            credential(what),
          );
          expect(readHarnessCredentialSelection(copy)).toEqual(
            credential(what),
          );
        }
      }
    });
  });

  it("a rejected or ambiguous Claude fork creates no empty replacement conversation", async () => {
    const actions = makeActions();
    actions.getThreadMetadata = jest.fn().mockReturnValue({
      agent_kind: "acp",
      agent_session_id: "claude-source",
      agent_runtime: {
        version: 1,
        kind: "acp",
        profile: {
          version: 2,
          kind: "acp",
          id: "claude-code",
          revision: "0.119.0",
          cwd: "/home/user",
          executionPolicy: "full-access",
          credentialMode: "project-managed",
        },
      },
    });
    const controlAcp = jest
      .fn()
      .mockRejectedValue(Error("copy outcome unknown"));
    const forkAcpSession = jest.fn();
    (webapp_client as any).conat_client = { controlAcp, forkAcpSession };
    await expect(
      actions.forkThread({
        threadKey: "source",
        title: "copy",
        sourceTitle: "original",
        isAI: true,
      }),
    ).rejects.toThrow("copy outcome unknown");
    expect(controlAcp).toHaveBeenCalledTimes(1);
    expect(forkAcpSession).not.toHaveBeenCalled();
    expect(actions.syncdb.set).not.toHaveBeenCalled();
    actions.getThreadMetadata = jest.fn().mockReturnValue({
      ...actions.getThreadMetadata("source"),
      agent_session_id: "",
    });
    actions.getMessagesInThread = jest
      .fn()
      .mockReturnValue([{ acp_thread_id: "claude-source" }]);
    controlAcp.mockClear();
    await expect(
      actions.forkThread({ threadKey: "source", title: "copy", isAI: true }),
    ).rejects.toThrow("no saved context");
    expect(controlAcp).not.toHaveBeenCalled();
  });

  it("forkThread writes a canonical thread-config row and preserves codex metadata", async () => {
    const credentialId = "00000000-1000-4000-8000-000000000002";
    writeCodexSubscriptionSelection({
      accountId: "00000000-1000-4000-8000-000000000001",
      projectId: "proj-1",
      threadKey: "thread-source-1",
      credentialId,
    });
    const rootDate = new Date("2026-02-21T17:59:00.000Z");
    const rootIso = rootDate.toISOString();
    const rootMs = rootDate.valueOf();
    const messages = new Map<string, any>([
      [
        `${rootMs}`,
        {
          event: "chat",
          sender_id: "00000000-1000-4000-8000-000000000001",
          date: rootDate,
          message_id: "root-msg-1",
          thread_id: "thread-source-1",
          history: [
            {
              author_id: "00000000-1000-4000-8000-000000000001",
              content: "root",
              date: rootIso,
            },
          ],
        },
      ],
    ]);
    const actions = makeActions(messages);
    const sourceConfig = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: rootIso,
      thread_id: "thread-source-1",
      name: "Original chat",
      thread_color: "#123456",
      thread_accent_color: "#abcdef",
      thread_icon: "rocket",
      agent_kind: "acp",
      agent_mode: "interactive",
      agent_model: "gpt-5.3-codex",
      acp_config: {
        model: "gpt-5.3-codex",
        sessionId: "session-source-1",
        approvalPolicy: "full-auto",
      },
    };
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === "thread-source-1"
      ) {
        return sourceConfig;
      }
      return undefined;
    });
    (webapp_client as any).conat_client = {
      ...(webapp_client as any).conat_client,
      forkAcpSession: jest
        .fn()
        .mockResolvedValue({ sessionId: "session-fork-1" }),
    };

    const newThreadId = await actions.forkThread({
      threadKey: "thread-source-1",
      title: "Forked chat",
      sourceTitle: "Original chat",
      isAI: true,
    });

    expect(newThreadId).toBeTruthy();
    expect(
      readCodexSubscriptionSelection({
        accountId: "00000000-1000-4000-8000-000000000001",
        projectId: "proj-1",
        threadKey: newThreadId,
      }),
    ).toBe(credentialId);
    expect(
      readCodexSubscriptionSelection({
        accountId: "00000000-1000-4000-8000-000000000003",
        projectId: "proj-1",
        threadKey: newThreadId,
      }),
    ).toBeUndefined();
    const rows = actions.syncdb.set.mock.calls.map((x) => x[0]);
    const chatRow = rows.find(
      (row: any) => row?.event === "chat" && row?.thread_id === newThreadId,
    );
    expect(chatRow).toBeTruthy();
    const cfgRow = rows.find(
      (row: any) =>
        row?.event === "chat-thread-config" && row?.thread_id === newThreadId,
    );
    expect(cfgRow).toBeTruthy();
    expect(cfgRow.date).toBe(CHAT_THREAD_META_ROW_DATE);
    expect(cfgRow.name).toBe("Forked chat");
    expect(cfgRow.thread_color).toBe("#123456");
    expect(cfgRow.thread_accent_color).toBe("#abcdef");
    expect(cfgRow.thread_icon).toBe("rocket");
    expect(cfgRow.agent_kind).toBe("acp");
    expect(cfgRow.agent_mode).toBe("interactive");
    expect(cfgRow.agent_model).toBe("gpt-5.3-codex");
    expect(cfgRow.acp_config).toEqual(
      expect.objectContaining({
        model: "gpt-5.3-codex",
        sessionId: "session-fork-1",
        approvalPolicy: "full-auto",
      }),
    );
    expect(actions.setSelectedThread).toHaveBeenCalledWith(newThreadId);
    expect(
      (webapp_client as any).conat_client.forkAcpSession,
    ).toHaveBeenCalledWith({
      project_id: "proj-1",
      sessionId: "session-source-1",
    });
  });

  it("forkThread reuses the latest acp_thread_id when thread-config sessionId is not yet persisted", async () => {
    const rootDate = new Date("2026-02-21T17:59:00.000Z");
    const rootIso = rootDate.toISOString();
    const rootMs = rootDate.valueOf();
    const messages = new Map<string, any>([
      [
        `${rootMs}`,
        {
          event: "chat",
          sender_id: "00000000-1000-4000-8000-000000000001",
          date: rootDate,
          message_id: "root-msg-2",
          thread_id: "thread-source-2",
          history: [
            {
              author_id: "00000000-1000-4000-8000-000000000001",
              content: "root",
              date: rootIso,
            },
          ],
        },
      ],
      [
        `${rootMs + 1}`,
        {
          event: "chat",
          sender_id: "openai-codex-agent",
          date: new Date(rootMs + 1),
          message_id: "assistant-msg-2",
          thread_id: "thread-source-2",
          acp_thread_id: "codex-session-live-2",
          history: [
            {
              author_id: "openai-codex-agent",
              content: "working",
              date: new Date(rootMs + 1).toISOString(),
            },
          ],
        },
      ],
      [
        `${rootMs + 2}`,
        {
          event: "chat",
          sender_id: "openai-codex-agent",
          date: new Date(rootMs + 2),
          message_id: "automation-msg-2",
          thread_id: "thread-source-2",
          acp_thread_id: "codex-automation-session-2",
          acp_automation_id: "automation-2",
          history: [
            {
              author_id: "openai-codex-agent",
              content: "scheduled work",
              date: new Date(rootMs + 2).toISOString(),
            },
          ],
        },
      ],
    ]);
    const actions = makeActions(messages);
    const sourceConfig = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: rootIso,
      thread_id: "thread-source-2",
      name: "Original chat",
      agent_kind: "acp",
      agent_mode: "interactive",
      agent_model: "gpt-5.3-codex",
      acp_config: {
        model: "gpt-5.3-codex",
        approvalPolicy: "full-auto",
      },
    };
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === "thread-source-2"
      ) {
        return sourceConfig;
      }
      return undefined;
    });
    (webapp_client as any).conat_client = {
      ...(webapp_client as any).conat_client,
      forkAcpSession: jest
        .fn()
        .mockResolvedValue({ sessionId: "session-fork-2" }),
    };

    const newThreadId = await actions.forkThread({
      threadKey: "thread-source-2",
      title: "Forked chat",
      sourceTitle: "Original chat",
      isAI: true,
    });

    expect(newThreadId).toBeTruthy();
    const rows = actions.syncdb.set.mock.calls.map((x) => x[0]);
    const cfgRow = rows.find(
      (row: any) =>
        row?.event === "chat-thread-config" && row?.thread_id === newThreadId,
    );
    expect(cfgRow).toBeTruthy();
    expect(cfgRow.acp_config).toEqual(
      expect.objectContaining({
        model: "gpt-5.3-codex",
        sessionId: "session-fork-2",
        approvalPolicy: "full-auto",
      }),
    );
    expect(
      (webapp_client as any).conat_client.forkAcpSession,
    ).toHaveBeenCalledWith({
      project_id: "proj-1",
      sessionId: "codex-session-live-2",
    });
  });

  it("can fork without auto-selecting the new thread", async () => {
    const rootDate = new Date("2026-02-21T17:59:00.000Z");
    const rootIso = rootDate.toISOString();
    const rootMs = rootDate.valueOf();
    const messages = new Map<string, any>([
      [
        `${rootMs}`,
        {
          event: "chat",
          sender_id: "00000000-1000-4000-8000-000000000001",
          date: rootDate,
          message_id: "root-msg-3",
          thread_id: "thread-source-3",
          history: [
            {
              author_id: "00000000-1000-4000-8000-000000000001",
              content: "root",
              date: rootIso,
            },
          ],
        },
      ],
    ]);
    const actions = makeActions(messages);

    const newThreadId = await actions.forkThread({
      threadKey: "thread-source-3",
      title: "Fork without selecting",
      sourceTitle: "Original chat",
      isAI: false,
      selectNewThread: false,
    });

    expect(newThreadId).toBeTruthy();
    expect(actions.setSelectedThread).not.toHaveBeenCalled();
    const cfgRow = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find(
        (row: any) =>
          row?.event === "chat-thread-config" && row?.thread_id === newThreadId,
      );
    expect(cfgRow?.name).toBe("Fork without selecting");
  });

  it("can fork a thread from thread metadata even when chat rows are not loaded", async () => {
    const rootDate = new Date("2026-02-21T17:59:00.000Z");
    const rootIso = rootDate.toISOString();
    const actions = makeActions(new Map());
    const sourceConfig = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: rootIso,
      thread_id: "thread-config-only",
      name: "Config-only thread",
      latest_chat_date_ms: rootDate.valueOf(),
      agent_kind: "none",
    };
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === "thread-config-only"
      ) {
        return sourceConfig;
      }
      return undefined;
    });

    const newThreadId = await actions.forkThread({
      threadKey: "thread-config-only",
      title: "Forked from metadata",
      sourceTitle: "Config-only thread",
      isAI: false,
    });

    expect(newThreadId).toBeTruthy();
    const rows = actions.syncdb.set.mock.calls.map((x) => x[0]);
    const chatRow = rows.find(
      (row: any) => row?.event === "chat" && row?.thread_id === newThreadId,
    );
    expect(chatRow).toBeTruthy();
    expect(chatRow.forked_from_root_date).toBe(rootIso);
    expect(chatRow.forked_from_title).toBe("Config-only thread");
  });

  it("can fork a truly empty thread without a root timestamp", async () => {
    const actions = makeActions(new Map());
    const sourceConfig = {
      event: "chat-thread-config",
      sender_id: "__thread_config__",
      date: CHAT_THREAD_META_ROW_DATE,
      thread_id: "thread-empty",
      name: "Empty thread",
      agent_kind: "none",
    };
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === "thread-empty"
      ) {
        return sourceConfig;
      }
      return undefined;
    });

    const newThreadId = await actions.forkThread({
      threadKey: "thread-empty",
      title: "Forked empty thread",
      sourceTitle: "Empty thread",
      isAI: false,
    });

    expect(newThreadId).toBeTruthy();
    const rows = actions.syncdb.set.mock.calls.map((x) => x[0]);
    const chatRow = rows.find(
      (row: any) => row?.event === "chat" && row?.thread_id === newThreadId,
    );
    expect(chatRow).toBeTruthy();
    expect(chatRow.forked_from_root_date).toBeUndefined();
    expect(chatRow.forked_from_title).toBe("Empty thread");
  });

  it("does not delete by timestamp keys anymore", () => {
    const thread = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const root = new Date("2026-02-21T20:00:00.000Z");
    const reply = new Date("2026-02-21T20:01:00.000Z");
    const other = new Date("2026-02-21T20:02:00.000Z");
    const messages = new Map<string, any>([
      [
        `${root.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: root,
          thread_id: thread,
          message_id: "root",
          history: [],
        },
      ],
      [
        `${reply.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: reply,
          thread_id: thread,
          message_id: "reply",
          reply_to: root.toISOString(),
          history: [],
        },
      ],
      [
        `${other.valueOf()}`,
        {
          event: "chat",
          sender_id: "u2",
          date: other,
          thread_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          message_id: "other",
          history: [],
        },
      ],
    ]);
    const actions = makeActions(messages);
    const deleted = actions.deleteThread(`${root.valueOf()}`);
    expect(deleted).toBe(0);
    const chatDeletes = actions.syncdb.delete.mock.calls
      .map((x) => x[0])
      .filter((row: any) => row?.event === "chat");
    expect(chatDeletes).toHaveLength(0);
  });

  it("deletes config-only migrated legacy threads", () => {
    const thread = "legacy-thread-1769012000306";
    const actions = makeActions(new Map());
    actions.syncdb.get_one.mockImplementation((where: any) => {
      if (
        where?.event === "chat-thread-config" &&
        where?.thread_id === thread
      ) {
        return {
          event: "chat-thread-config",
          sender_id: "__thread_config__",
          date: "2026-01-21T16:13:20.306Z",
          thread_id: thread,
        };
      }
      return undefined;
    });
    const deleted = actions.deleteThread(thread);
    expect(deleted).toBe(1);
    expect(actions.syncdb.commit).toHaveBeenCalled();
    const deletes = actions.syncdb.delete.mock.calls.map((x) => x[0]);
    expect(
      deletes.find(
        (row: any) =>
          row?.event === "chat-thread-config" && row?.thread_id === thread,
      ),
    ).toBeTruthy();
    expect(
      deletes.find(
        (row: any) =>
          row?.event === "chat-thread-state" && row?.thread_id === thread,
      ),
    ).toBeTruthy();
  });
});

describe("deleteMessage rewiring", () => {
  it("rewires direct children to the deleted message parent", () => {
    const threadId = "12121212-1212-4212-8212-121212121212";
    const d1 = new Date("2026-02-21T22:00:00.000Z");
    const d2 = new Date("2026-02-21T22:01:00.000Z");
    const d3 = new Date("2026-02-21T22:02:00.000Z");
    const d4 = new Date("2026-02-21T22:03:00.000Z");
    const messages = new Map<string, any>([
      [
        `${d1.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d1,
          thread_id: threadId,
          message_id: "root",
          history: [],
        },
      ],
      [
        `${d2.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d2,
          thread_id: threadId,
          message_id: "middle",
          parent_message_id: "root",
          reply_to: d1.toISOString(),
          reply_to_message_id: "root",
          history: [],
        },
      ],
      [
        `${d3.valueOf()}`,
        {
          event: "chat",
          sender_id: "u2",
          date: d3,
          thread_id: threadId,
          message_id: "leaf",
          parent_message_id: "middle",
          reply_to: d2.toISOString(),
          reply_to_message_id: "middle",
          history: [],
        },
      ],
      [
        `${d4.valueOf()}`,
        {
          event: "chat",
          sender_id: "u3",
          date: d4,
          thread_id: "34343434-3434-4343-8343-343434343434",
          message_id: "other",
          history: [],
        },
      ],
    ]);
    const actions = makeActions(messages);

    const deleted = actions.deleteMessage(messages.get(`${d2.valueOf()}`));

    expect(deleted).toBe(true);
    expect(actions.syncdb.commit).toHaveBeenCalled();
    expect(actions.syncdb.delete).toHaveBeenCalledWith({
      event: "chat",
      date: d2.toISOString(),
      sender_id: "u1",
      message_id: "middle",
      thread_id: threadId,
    });
    const rewired = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find((row: any) => row?.event === "chat" && row?.message_id === "leaf");
    expect(rewired).toBeTruthy();
    expect(rewired.parent_message_id).toBe("root");
    expect(rewired.reply_to_message_id).toBe("root");
    expect(rewired.reply_to).toBe(d1.toISOString());
  });

  it("clears child reply links when deleting the root message", () => {
    const threadId = "56565656-5656-4565-8565-565656565656";
    const d1 = new Date("2026-02-21T23:00:00.000Z");
    const d2 = new Date("2026-02-21T23:01:00.000Z");
    const messages = new Map<string, any>([
      [
        `${d1.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d1,
          thread_id: threadId,
          message_id: "root",
          history: [],
        },
      ],
      [
        `${d2.valueOf()}`,
        {
          event: "chat",
          sender_id: "u2",
          date: d2,
          thread_id: threadId,
          message_id: "child",
          parent_message_id: "root",
          reply_to: d1.toISOString(),
          reply_to_message_id: "root",
          history: [],
        },
      ],
    ]);
    const actions = makeActions(messages);

    const deleted = actions.deleteMessage(messages.get(`${d1.valueOf()}`));

    expect(deleted).toBe(true);
    const rewired = actions.syncdb.set.mock.calls
      .map((x) => x[0])
      .find((row: any) => row?.event === "chat" && row?.message_id === "child");
    expect(rewired).toBeTruthy();
    expect(rewired.parent_message_id).toBeNull();
    expect(rewired.reply_to_message_id).toBeNull();
    expect(rewired.reply_to).toBeNull();
    expect(actions.syncdb.delete).toHaveBeenCalledWith({
      event: "chat",
      date: d1.toISOString(),
      sender_id: "u1",
      message_id: "root",
      thread_id: threadId,
    });
    expect(
      actions.syncdb.delete.mock.calls
        .map((x) => x[0])
        .filter((row: any) => row?.event === "chat-thread-config"),
    ).toHaveLength(0);
  });

  it("removes thread metadata when deleting the only remaining message", () => {
    const threadId = "78787878-7878-4787-8787-787878787878";
    const d1 = new Date("2026-02-22T00:00:00.000Z");
    const messages = new Map<string, any>([
      [
        `${d1.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d1,
          thread_id: threadId,
          message_id: "solo",
          history: [],
        },
      ],
    ]);
    const actions = makeActions(messages);

    const deleted = actions.deleteMessage(messages.get(`${d1.valueOf()}`));

    expect(deleted).toBe(true);
    const deletes = actions.syncdb.delete.mock.calls.map((x) => x[0]);
    expect(
      deletes.find(
        (row: any) =>
          row?.event === "chat-thread-config" && row?.thread_id === threadId,
      ),
    ).toBeTruthy();
    expect(
      deletes.find(
        (row: any) =>
          row?.event === "chat-thread-state" && row?.thread_id === threadId,
      ),
    ).toBeTruthy();
  });
});

describe("reader state", () => {
  it("changes made before the read state opens are applied to what it holds", async () => {
    const actions = makeActions();
    let resolveClient!: (client: unknown) => void;
    (webapp_client.conat_client as any).projectConat = jest.fn(
      () => new Promise((resolve) => (resolveClient = resolve)),
    );
    // Saved earlier, on another device: an archive.
    const store: any = {
      set: jest.fn(),
      get: jest.fn(() => ({
        kind: "chat-reader",
        t: new Date(1),
        a: { old: "old" },
      })),
      getChatThread: jest.fn(() => undefined),
      onChange: () => () => {},
      markChatThreadRead: jest.fn(),
      isClosed: () => false,
      close: jest.fn(),
    };
    const open = jest
      .spyOn(readStateModule, "openProjectReadState")
      .mockResolvedValue(store);
    try {
      const markUnread = (state: any) => ({
        state: { ...state, u: [...(state.u ?? []), "m1"] },
      });
      expect(actions.updateReaderState("thread-1", markUnread)).toBe(true);
      // Not open yet: nothing saved, but the reader sees the change.
      expect(store.set).not.toHaveBeenCalled();
      expect(actions.getReaderState("thread-1")).toEqual({ u: ["m1"] });
      resolveClient({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(open).toHaveBeenCalled();
      // The earlier archive survives.
      expect(store.set).toHaveBeenCalledWith(
        "chat-reader:thread-1:x.chat",
        expect.objectContaining({
          kind: "chat-reader",
          a: { old: "old" },
          u: ["m1"],
        }),
      );
      // Open: later changes apply to the store directly.
      store.get.mockReturnValue({
        kind: "chat-reader",
        t: new Date(),
        u: ["x"],
      });
      expect(actions.getReaderState("thread-1")).toEqual({ u: ["x"] });
      actions.updateReaderState("thread-1", markUnread);
      expect(store.set).toHaveBeenLastCalledWith(
        "chat-reader:thread-1:x.chat",
        expect.objectContaining({ u: ["x", "m1"] }),
      );
    } finally {
      open.mockRestore();
    }
  });
});

describe("reader state when the watermark cannot move", () => {
  it("keeps the reader's record that the item was read", () => {
    const actions = makeActions();
    const store: any = {
      set: jest.fn(),
      get: jest.fn(() => undefined),
      getChatThread: jest.fn(() => undefined),
      isClosed: () => false,
    };
    actions.projectReadStateKey = "proj-1:00000000-1000-4000-8000-000000000001";
    actions.projectReadState = store;
    actions.getThreadReadCount = jest.fn(() => 0);
    // E.g. the last message has no message_id, so no watermark is written.
    actions.markThreadRead = jest.fn(() => false);
    const items = readerItems([{ message_id: "p1", sender_id: "u" }] as any);
    actions.updateReaderState("thread-1", (state: any, watermark: number) =>
      markItemRead(items, items[0], watermark, state),
    );
    expect(actions.markThreadRead).toHaveBeenCalledWith("thread-1", 1);
    expect(store.set).toHaveBeenCalledWith(
      "chat-reader:thread-1:x.chat",
      expect.objectContaining({ r: { p1: "p1" } }),
    );
  });
});

describe("reading a whole thread in the log", () => {
  it("drops the reader's read and unread exceptions, keeping archives", () => {
    const actions = makeActions();
    actions.getReaderState = jest.fn(() => ({
      r: { p3: "p3" },
      u: ["p1"],
      a: { p2: "p2" },
    }));
    actions.isProjectReadStateReady = jest.fn(() => true);
    actions.updateReaderState = jest.fn();
    actions.clearReaderReadExceptions("thread-1");
    const change = actions.updateReaderState.mock.calls[0][1];
    expect(change({ r: { x: "x" }, u: ["y"], a: { p2: "p2" } }, 5)).toEqual({
      state: { a: { p2: "p2" } },
    });
    // Archive all too, with what was moved back out of it.
    expect(change({ u: ["y"], aw: 7, ax: ["p1"] }, 5)).toEqual({
      state: { aw: 7, ax: ["p1"] },
    });
    // Nothing to clear: nothing is written.
    actions.isProjectReadStateReady = jest.fn(() => true);
    actions.updateReaderState.mockClear();
    actions.getReaderState = jest.fn(() => ({ a: { p2: "p2" } }));
    actions.clearReaderReadExceptions("thread-1");
    expect(actions.updateReaderState).not.toHaveBeenCalled();
    // Not loaded yet: the saved exceptions are unknown, so the clear waits.
    actions.isProjectReadStateReady = jest.fn(() => false);
    actions.getReaderState = jest.fn(() => ({}));
    actions.clearReaderReadExceptions("thread-1");
    expect(actions.updateReaderState).toHaveBeenCalledTimes(1);
  });
});

describe("reader stars", () => {
  // The project's read state, as a key-value store.
  const openStore = (actions: any) => {
    const entries = new Map<string, any>();
    const store: any = {
      entries,
      set: jest.fn((key: string, value: any) => entries.set(key, value)),
      get: jest.fn((key: string) => entries.get(key)),
      getChatThread: jest.fn(() => undefined),
      isClosed: () => false,
    };
    actions.projectReadStateKey = "proj-1:00000000-1000-4000-8000-000000000001";
    actions.projectReadState = store;
    actions.getThreadReadCount = jest.fn(() => 0);
    return store;
  };
  const items = readerItems([
    { message_id: "p1", sender_id: "u" },
    { message_id: "p2", sender_id: "u" },
  ] as any);

  it("are kept apart from the reader state, and survive reading the thread in the log", () => {
    const actions = makeActions();
    const store = openStore(actions);
    expect(actions.getReaderStars("thread-1")).toEqual([]);
    actions.updateReaderStars("thread-1", (starred: string[]) =>
      withItemStarred(starred, items[0], true),
    );
    expect(store.set).toHaveBeenLastCalledWith(
      "chat-reader-stars:thread-1:x.chat",
      expect.objectContaining({ kind: "chat-reader-stars", s: ["p1"] }),
    );
    actions.updateReaderState("thread-1", (state: any) => ({
      state: markItemUnread(items[1], state),
    }));
    expect(actions.getReaderState("thread-1").u).toEqual(["p2"]);
    // Read in the log: the reader's read and unread marks go, stars stay.
    actions.clearReaderReadExceptions("thread-1");
    expect(actions.getReaderState("thread-1").u).toBeUndefined();
    expect(actions.getReaderStars("thread-1")).toEqual(["p1"]);
  });

  it("survive a client that predates them rewriting the reader state", () => {
    const actions = makeActions();
    const store = openStore(actions);
    actions.updateReaderStars("thread-1", (starred: string[]) =>
      withItemStarred(starred, items[1], true),
    );
    // An older client saves its whole reader entry, knowing nothing of stars.
    store.set("chat-reader:thread-1:x.chat", {
      kind: "chat-reader",
      t: new Date(),
      a: { p1: "p1" },
    });
    expect(actions.getReaderStars("thread-1")).toEqual(["p2"]);
    expect(actions.getReaderState("thread-1")).toEqual({ a: { p1: "p1" } });
  });

  it("made before the read state opens are applied to what it holds", async () => {
    const actions = makeActions();
    let resolveClient!: (client: unknown) => void;
    (webapp_client.conat_client as any).projectConat = jest.fn(
      () => new Promise((resolve) => (resolveClient = resolve)),
    );
    // Starred earlier, on another device.
    const store: any = {
      set: jest.fn(),
      get: jest.fn((key: string) =>
        key === "chat-reader-stars:thread-1:x.chat"
          ? { kind: "chat-reader-stars", t: new Date(1), s: ["old"] }
          : undefined,
      ),
      getChatThread: jest.fn(() => undefined),
      onChange: () => () => {},
      markChatThreadRead: jest.fn(),
      isClosed: () => false,
      close: jest.fn(),
    };
    const open = jest
      .spyOn(readStateModule, "openProjectReadState")
      .mockResolvedValue(store);
    try {
      actions.updateReaderStars("thread-1", (starred: string[]) =>
        withItemStarred(starred, items[0], true),
      );
      expect(store.set).not.toHaveBeenCalled();
      expect(actions.getReaderStars("thread-1")).toEqual(["p1"]);
      resolveClient({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(open).toHaveBeenCalled();
      expect(store.set).toHaveBeenCalledWith(
        "chat-reader-stars:thread-1:x.chat",
        expect.objectContaining({ s: ["old", "p1"] }),
      );
    } finally {
      open.mockRestore();
    }
  });
});

describe("unread totals and the reader", () => {
  it("count items marked unread again at or before the watermark", () => {
    const actions = makeActions();
    const messages = ["p1", "p2", "p3"].map((id) => ({
      message_id: id,
      sender_id: "u",
    }));
    actions.getMessagesInThread = jest.fn(() => messages);
    // Read in order through p2; p1 and p3 marked unread.
    actions.getThreadReadCount = jest.fn(() => 2);
    actions.getReaderState = jest.fn(() => ({ u: ["p1", "p3"] }));
    // p3 is past the watermark, so already counted: only p1 is added.
    expect(actions.getReaderUnreadBeforeWatermark("thread-1", "acct")).toBe(1);
    actions.getReaderState = jest.fn(() => ({}));
    expect(actions.getReaderUnreadBeforeWatermark("thread-1", "acct")).toBe(0);
  });

  it("use the reader's items: a running turn takes what arrives while it runs", () => {
    const actions = makeActions();
    const messages = [
      { message_id: "p1", sender_id: "u", date: new Date(1000) },
      {
        message_id: "a1",
        sender_id: "codex",
        acp_thread_id: "t",
        parent_message_id: "p1",
        date: new Date(1100),
      },
      { message_id: "steer", sender_id: "u", date: new Date(2000) },
    ];
    actions.getMessagesInThread = jest.fn(() => messages);
    // Read in order through a1; the turn marked unread again.
    actions.getThreadReadCount = jest.fn(() => 2);
    actions.getReaderState = jest.fn(() => ({ u: ["p1"] }));
    // Running only by the live state: the steer joins the turn's item, which
    // is then past the watermark (counted there), not before it.
    const get = actions.store.get.bind(actions.store);
    actions.store.get = (key: string) =>
      key === "acpState" ? new Map([["message:a1", "running"]]) : get(key);
    expect(actions.getReaderUnreadBeforeWatermark("thread-1", "acct")).toBe(0);
  });
});

describe("reader state and the watermark", () => {
  it("a queued open moves the watermark over what the stored state had read", async () => {
    const actions = makeActions();
    let resolveClient!: (client: unknown) => void;
    (webapp_client.conat_client as any).projectConat = jest.fn(
      () => new Promise((resolve) => (resolveClient = resolve)),
    );
    // p3 was read out of order on another device; p1 is read in order.
    const store: any = {
      set: jest.fn(),
      get: jest.fn(() => ({
        kind: "chat-reader",
        t: new Date(1),
        r: { p3: "p3" },
      })),
      onChange: () => () => {},
      markChatThreadRead: jest.fn(),
      isClosed: () => false,
      close: jest.fn(),
    };
    const open = jest
      .spyOn(readStateModule, "openProjectReadState")
      .mockResolvedValue(store);
    actions.getThreadReadCount = jest.fn(() => 1);
    actions.markThreadRead = jest.fn(() => true);
    const items = readerItems(
      ["p1", "p2", "p3"].map((id) => ({
        message_id: id,
        sender_id: "u",
      })) as any,
    );
    try {
      // Opening p2 before the read state opens.
      actions.updateReaderState("thread-1", (state: any, watermark: number) =>
        markItemRead(items, items[1], watermark, state),
      );
      expect(actions.markThreadRead).not.toHaveBeenCalled();
      resolveClient({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(open).toHaveBeenCalled();
      // Read in order through p3 now: the watermark covers it, r is empty.
      expect(actions.markThreadRead).toHaveBeenCalledWith("thread-1", 3);
      expect(store.set).toHaveBeenCalledWith(
        "chat-reader:thread-1:x.chat",
        expect.not.objectContaining({ r: expect.anything() }),
      );
    } finally {
      open.mockRestore();
    }
  });
});

describe("markThreadRead with UUID keys", () => {
  it("discards a closed project read-state store before reading it", () => {
    const actions = makeActions();
    const close = jest.fn();
    actions.projectReadStateKey = "proj-1:00000000-1000-4000-8000-000000000001";
    actions.projectReadState = {
      close,
      isClosed: jest.fn(() => true),
    };
    (webapp_client.conat_client as any).projectConat = jest.fn(
      () => new Promise(() => {}),
    );

    expect(actions.isProjectReadStateReady()).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(webapp_client.conat_client.projectConat).toHaveBeenCalledWith({
      project_id: "proj-1",
      caller: "ChatActions.ensureProjectReadState",
    });
  });

  it("stores read watermarks outside patchflow for UUID-thread roots", () => {
    const threadId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const d1 = new Date("2026-02-21T21:00:00.000Z");
    const d2 = new Date("2026-02-21T21:01:00.000Z");
    const messages = new Map<string, any>([
      [
        `${d1.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d1,
          thread_id: threadId,
          message_id: "root",
          history: [],
        },
      ],
      [
        `${d2.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d2,
          thread_id: threadId,
          message_id: "reply",
          reply_to: d1.toISOString(),
          history: [],
        },
      ],
    ]);
    const actions = makeActions(messages);
    const markChatThreadRead = jest.fn();
    actions.projectReadStateKey = "proj-1:00000000-1000-4000-8000-000000000001";
    actions.projectReadState = {
      markChatThreadRead,
      getChatThread: jest.fn().mockReturnValue({ m: "reply", t: d2 }),
    };
    const ok = actions.markThreadRead(threadId, 2);
    expect(ok).toBe(true);
    expect(actions.syncdb.commit).not.toHaveBeenCalled();
    expect(actions.syncdb.set).not.toHaveBeenCalledWith(
      expect.objectContaining({
        event: "chat-thread-config",
        thread_id: threadId,
      }),
    );
    expect(markChatThreadRead).toHaveBeenCalledWith("x.chat", threadId, {
      message_id: "reply",
      at: d2,
    });
    expect(
      actions.getThreadReadCount(
        threadId,
        "00000000-1000-4000-8000-000000000001",
      ),
    ).toBe(2);
  });

  it("uses an optimistic local read watermark until the store catches up", () => {
    const threadId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const d1 = new Date("2026-02-21T21:00:00.000Z");
    const d2 = new Date("2026-02-21T21:01:00.000Z");
    const d3 = new Date("2026-02-21T21:02:00.000Z");
    const messages = new Map<string, any>([
      [
        `${d1.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d1,
          thread_id: threadId,
          message_id: "root",
          history: [],
        },
      ],
      [
        `${d2.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d2,
          thread_id: threadId,
          message_id: "reply-1",
          reply_to: d1.toISOString(),
          history: [],
        },
      ],
      [
        `${d3.valueOf()}`,
        {
          event: "chat",
          sender_id: "u1",
          date: d3,
          thread_id: threadId,
          message_id: "reply-2",
          reply_to: d2.toISOString(),
          history: [],
        },
      ],
    ]);
    const actions = makeActions(messages);
    const markChatThreadRead = jest.fn();
    const getChatThread = jest
      .fn()
      .mockReturnValueOnce({ m: "reply-1", t: d2 })
      .mockReturnValueOnce({ m: "reply-1", t: d2 })
      .mockReturnValueOnce({ m: "reply-2", t: d3 });
    actions.projectReadStateKey = "proj-1:00000000-1000-4000-8000-000000000001";
    actions.projectReadState = {
      markChatThreadRead,
      getChatThread,
    };

    expect(actions.markThreadRead(threadId, 3)).toBe(true);

    expect(
      actions.getThreadReadCount(
        threadId,
        "00000000-1000-4000-8000-000000000001",
      ),
    ).toBe(3);

    expect(
      actions.getThreadReadCount(
        threadId,
        "00000000-1000-4000-8000-000000000001",
      ),
    ).toBe(3);
  });
});
