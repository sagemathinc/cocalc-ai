/** @jest-environment jsdom */

import {
  cancelQueuedAcpTurn,
  processAcpLLM,
  resendCanceledAcpTurn,
  resetAcpApiStateForTests,
  resubmitAcpTurnAsNew,
  sanitizeSharedCodexConfig,
  sendQueuedAcpTurnImmediately,
} from "../acp-api";
import { redux } from "@cocalc/frontend/app-framework";
import type { AgentPaymentSelection } from "@cocalc/util/ai/agent-payment-selection";
import * as sharing from "../claude-subscription-sharing";
import { claudeTurnCredential } from "../claude-turn-credential";
import { qualifiedHarnessRuntime } from "../harness-profile";
import {
  createMemoryPaymentApiForTests,
  resetPaymentSelectionStoreForTests,
} from "../payment-selection-store";

const mockStreamAcp = jest.fn();
const mockSteerAcp = jest.fn();
const mockControlAcp = jest.fn();
const mockInterruptAcp = jest.fn();

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      streamAcp: (...args: any[]) => mockStreamAcp(...args),
      steerAcp: (...args: any[]) => mockSteerAcp(...args),
      controlAcp: (...args: any[]) => mockControlAcp(...args),
      interruptAcp: (...args: any[]) => mockInterruptAcp(...args),
      getProjectHostAcpBearer: async () => "",
    },
  },
}));

function queuedAckStream(state: "queued" | "running" = "queued") {
  return (async function* () {
    yield { seq: 0, type: "status", state };
  })();
}

class FakeAcpState {
  private readonly map = new Map<string, string>();

  set(key: string, value: string) {
    this.map.set(key, value);
    return this;
  }

  delete(key: string) {
    this.map.delete(key);
    return this;
  }

  get(key: string) {
    return this.map.get(key);
  }
}

describe("processAcpLLM", () => {
  it.each([
    [false, "harness-session", "harness-session"],
    [true, "harness-session", "harness-session"],
    [false, "", undefined],
    [false, undefined, "historical-session"],
  ])(
    "submits generic runtime without native config or unsafe ack retry (failure=%s, persisted=%s)",
    async (failure, persisted, expected) => {
      const runtime = {
        version: 1,
        kind: "acp",
        profile: {
          version: 1,
          kind: "acp",
          id: "fixture",
          revision: "1",
          executable: "/home/user/fixture",
          args: [],
          cwd: "/home/user",
          executionPolicy: "full-access",
          credentialMode: "project-managed",
        },
      };
      if (failure)
        mockStreamAcp.mockRejectedValue(
          Error("ACP queue submission ended without acknowledgement"),
        );
      else mockStreamAcp.mockResolvedValue(queuedAckStream());
      const state = new FakeAcpState();
      const actions: any = {
        syncdb: { commit: jest.fn(), save: jest.fn(async () => {}) },
        store: {
          get: (key) =>
            ({ project_id: "proj", path: "x.chat", acpState: state })[key],
          setState: jest.fn(),
        },
        chatStreams: new Set(),
        getAllMessages: () => new Map(),
        getThreadMetadata: () => ({
          agent_runtime: runtime,
          agent_session_id: persisted,
        }),
        getMessagesInThread: () => [{ acp_thread_id: "historical-session" }],
        getCodexConfig: jest.fn(() => ({
          sessionId: "wrong-session",
          model: "codex",
          credentialId: "wrong-credential",
        })),
        sendReply: jest.fn(),
      };
      await processAcpLLM({
        actions,
        model: "codex-agent",
        input: "hello",
        message: {
          event: "chat",
          sender_id: "user-1",
          date: new Date(12345),
          message_id: "user-msg",
          thread_id: "thread-harness",
          history: [
            {
              author_id: "user-1",
              content: "hello",
              date: new Date(12345).toISOString(),
            },
          ],
        } as any,
      });
      expect(mockStreamAcp).toHaveBeenCalledTimes(1);
      expect(mockStreamAcp.mock.calls[0][0]).toMatchObject({
        runtime,
        session_id: expected,
        config: undefined,
        chat: { sender_id: "acp-harness" },
      });
      expect(actions.getCodexConfig).not.toHaveBeenCalled();
      expect(mockInterruptAcp).not.toHaveBeenCalled();
    },
  );

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    resetAcpApiStateForTests();
  });

  it("sends nothing when the collaborator warning is not accepted", async () => {
    const sharing = require("../claude-subscription-sharing");
    const needs = jest
      .spyOn(sharing, "needsClaudeSubscriptionSharingConfirm")
      .mockReturnValue(true);
    const confirm = jest
      .spyOn(sharing, "confirmClaudeSubscriptionSharing")
      .mockResolvedValue(false);
    const state = new FakeAcpState();
    const actions: any = {
      syncdb: { commit: jest.fn(), save: jest.fn(async () => {}) },
      store: {
        get: (key) =>
          ({ project_id: "proj", path: "x.chat", acpState: state })[key],
        setState: jest.fn(),
      },
      chatStreams: new Set(),
      getAllMessages: () => new Map(),
      getThreadMetadata: () => ({}),
      getMessagesInThread: () => [],
      getCodexConfig: jest.fn(() => ({})),
      sendReply: jest.fn(),
    };
    await expect(
      processAcpLLM({
        actions,
        model: "codex-agent",
        input: "hello",
        message: {
          event: "chat",
          sender_id: "user-1",
          date: new Date(12345),
          message_id: "user-msg",
          thread_id: "thread-1",
          history: [{ author_id: "user-1", content: "hello" }],
        } as any,
      }),
    ).rejects.toThrow(/Not sent/);
    expect(needs).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj" }),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(mockStreamAcp).not.toHaveBeenCalled();
    expect(actions.syncdb.save).not.toHaveBeenCalled();
  });

  it("resubmits a failed request with the current payment choice", async () => {
    mockControlAcp.mockResolvedValue({ ok: true, state: "queued" });
    const acpState = new FakeAcpState();
    const actions: any = {
      store: {
        get: (key: string) =>
          ({ project_id: "proj", path: "x.chat", acpState })[key],
        setState: jest.fn(),
      },
      syncdb: { set: jest.fn(), commit: jest.fn() },
      getCodexConfig: jest.fn(() => ({ paymentSource: "account-api-key" })),
      getMessagesInThread: jest.fn(() => []),
    };
    const message: any = {
      message_id: "failed-user-message",
      thread_id: "thread-1",
      history: [{ content: "retry this" }],
    };
    await expect(
      resendCanceledAcpTurn({ actions, message, useCurrentPayment: true }),
    ).resolves.toBe(true);
    expect(mockControlAcp).toHaveBeenCalledWith({
      project_id: "proj",
      path: "x.chat",
      thread_id: "thread-1",
      user_message_id: "failed-user-message",
      action: "resend_with_payment",
      payment_recovery: {
        payment_source: "account-api-key",
        credential_id: undefined,
      },
    });
    expect(mockStreamAcp).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, true],
    [true, true],
    [false, false],
  ])("uses steer with surface=%s (workbench=%s)", async (surface, enabled) => {
    jest.spyOn(Date, "now").mockReturnValue(4700);
    mockSteerAcp.mockResolvedValue({
      ok: true,
      state: "steered",
      threadId: "thr-running-47",
    });

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const actions: any = {
      workbenchEnabled: surface,
      syncdb: {
        save: jest.fn().mockResolvedValue(undefined),
        set: jest.fn(),
        commit: jest.fn(),
      },
      store,
      chatStreams: new Set<string>(),
      getAllMessages: () =>
        new Map<string, any>([
          [
            "4700",
            {
              date: new Date(4700),
              message_id: "root-msg-47",
              thread_id: "thread-47",
            },
          ],
        ]),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => []),
      getCodexConfig: jest.fn(() => ({})),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: new Date(4700),
      message_id: "user-msg-47",
      thread_id: "thread-47",
      history: [
        {
          author_id: "user-1",
          content: "please focus on tests",
          date: new Date(4700).toISOString(),
        },
      ],
    };

    await processAcpLLM({
      message,
      model: "codex-agent",
      input: "please focus on tests",
      actions,
      sendMode: "immediate",
    });

    expect(mockSteerAcp).toHaveBeenCalledTimes(1);
    expect(mockSteerAcp).toHaveBeenCalledWith(
      expect.objectContaining({
        chat: expect.objectContaining({ workbench: enabled }),
      }),
    );
    expect(mockStreamAcp).not.toHaveBeenCalled();
    expect(mockInterruptAcp).not.toHaveBeenCalled();
    expect(acpState.get("message:user-msg-47")).toBe("sent");
    expect(actions.syncdb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        message_id: "user-msg-47",
        acp_state: "sending",
      }),
    );
    expect(actions.syncdb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        message_id: "user-msg-47",
        acp_state: "sent",
      }),
    );
    expect(actions.syncdb.set.mock.invocationCallOrder[0]).toBeLessThan(
      actions.syncdb.save.mock.invocationCallOrder[0],
    );
  });

  it("does not mark steer guidance sent again after its receipt", async () => {
    jest.spyOn(Date, "now").mockReturnValue(4800);
    // The hub saves the receipt (and may finish the turn) before replying.
    mockSteerAcp.mockResolvedValue({ ok: true, state: "steered" });
    const acpState = new FakeAcpState();
    const actions: any = {
      syncdb: {
        save: jest.fn().mockResolvedValue(undefined),
        set: jest.fn(),
        commit: jest.fn(),
        get_one: jest.fn((where: any) =>
          where.message_id === "user-msg-48"
            ? {
                message_id: "user-msg-48",
                acp_state: "sent",
                acp_guidance_delivered_at_ms: 4801,
              }
            : undefined,
        ),
      },
      store: {
        get: (key: string) =>
          ({ project_id: "proj", path: "x.chat", acpState })[key],
        setState: jest.fn(),
      },
      chatStreams: new Set<string>(),
      getAllMessages: () => new Map(),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => []),
      getCodexConfig: jest.fn(() => ({})),
      sendReply: jest.fn(),
    };
    await processAcpLLM({
      message: {
        event: "chat",
        sender_id: "user-1",
        date: new Date(4800),
        message_id: "user-msg-48",
        thread_id: "thread-48",
        history: [{ author_id: "user-1", content: "also check docs" }],
      } as any,
      model: "codex-agent",
      input: "also check docs",
      actions,
      sendMode: "immediate",
    });
    expect(mockSteerAcp).toHaveBeenCalledTimes(1);
    expect(acpState.get("message:user-msg-48")).toBeUndefined();
    expect(actions.syncdb.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ acp_state: "sent" }),
    );
  });

  it("retries a no-ack ACP submission with interrupt and backoff", async () => {
    jest.spyOn(Date, "now").mockReturnValue(4500);
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: any) => {
      fn();
      return 0 as any;
    }) as any);
    mockStreamAcp
      .mockResolvedValueOnce(
        (async function* () {
          return;
        })(),
      )
      .mockResolvedValueOnce(queuedAckStream("queued"));
    mockInterruptAcp.mockResolvedValue(undefined);

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const actions: any = {
      syncdb: { commit: jest.fn() },
      store,
      chatStreams: new Set<string>(),
      getAllMessages: () =>
        new Map<string, any>([
          [
            "4500",
            {
              date: new Date(4500),
              message_id: "root-msg-45",
              thread_id: "thread-45",
            },
          ],
        ]),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => []),
      getCodexConfig: jest.fn(() => undefined),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: new Date(4500),
      message_id: "user-msg-45",
      thread_id: "thread-45",
      history: [
        {
          author_id: "user-1",
          content: "retry please",
          date: new Date(4500).toISOString(),
        },
      ],
    };

    await processAcpLLM({
      message,
      model: "codex-agent",
      input: "retry please",
      actions,
    });

    expect(mockStreamAcp).toHaveBeenCalledTimes(2);
    expect(mockStreamAcp.mock.calls[0][1]).toEqual({ timeout: 120000 });
    expect(mockInterruptAcp).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "proj",
        threadId: "thread-45",
      }),
    );
    expect(acpState.get("message:user-msg-45")).toBe("queue");
  });

  it("waits for syncdb save acknowledgement before starting ACP", async () => {
    jest.spyOn(Date, "now").mockReturnValue(4600);
    let resolveSave: (() => void) | undefined;
    const savePromise = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    mockStreamAcp.mockResolvedValue(queuedAckStream("running"));

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const actions: any = {
      syncdb: {
        save: jest.fn(() => savePromise),
      },
      store,
      chatStreams: new Set<string>(),
      getAllMessages: () =>
        new Map<string, any>([
          [
            "4600",
            {
              date: new Date(4600),
              message_id: "root-msg-46",
              thread_id: "thread-46",
            },
          ],
        ]),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => []),
      getCodexConfig: jest.fn(() => undefined),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: new Date(4600),
      message_id: "user-msg-46",
      thread_id: "thread-46",
      history: [
        {
          author_id: "user-1",
          content: "persist first",
          date: new Date(4600).toISOString(),
        },
      ],
    };

    const pending = processAcpLLM({
      message,
      model: "codex-agent",
      input: "persist first",
      actions,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(actions.syncdb.save).toHaveBeenCalledTimes(1);
    expect(mockStreamAcp).not.toHaveBeenCalled();

    resolveSave?.();
    await pending;

    expect(mockStreamAcp).toHaveBeenCalledTimes(1);
  });

  it("chooses a unique assistant message timestamp", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1000);
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: any) => {
      fn();
      return 0 as any;
    }) as any);
    mockStreamAcp.mockResolvedValue(queuedAckStream());

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const actions: any = {
      syncdb: {},
      store,
      chatStreams: new Set<string>(),
      computeThreadKey: jest.fn(() => "1000"),
      getAllMessages: () =>
        new Map<string, any>([
          [
            "1000",
            {
              date: new Date(1000),
              message_id: "root-msg-1",
              thread_id: "thread-1",
            },
          ],
          ["1001", { date: new Date(1001) }],
          ["1002", { date: new Date(1002) }],
        ]),
      getCodexConfig: jest.fn(() => ({
        notifyOnTurnFinish: true,
      })),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: new Date(1000),
      message_id: "user-msg-1",
      thread_id: "thread-1",
      history: [
        {
          author_id: "user-1",
          content: "run codex",
          date: new Date(1000).toISOString(),
        },
      ],
    };

    await processAcpLLM({
      message,
      model: "codex-agent",
      input: "run codex",
      actions,
    });

    expect(mockStreamAcp).toHaveBeenCalledTimes(1);
    const arg = mockStreamAcp.mock.calls[0][0];
    expect(arg.chat.message_date).toBe(new Date(1003).toISOString());
    expect(arg.chat.reply_to).toBeUndefined();
    expect(typeof arg.chat.message_id).toBe("string");
    expect(arg.chat.message_id).toBeTruthy();
    expect(arg.chat.message_id).not.toBe("user-msg-1");
    expect(arg.chat.thread_id).toBe("thread-1");
    expect(arg.chat.parent_message_id).toBe("user-msg-1");
    expect(arg.chat.user_message_date).toBe(new Date(1000).toISOString());
    expect(arg.chat.user_message_content).toBe("run codex");
    expect(arg.chat.user_parent_message_id).toBeUndefined();
    expect(arg.chat.reply_to_message_id).toBeUndefined();
    expect(arg.chat.notify_on_turn_finish).toBeUndefined();
    expect(arg.chat.completion_notification_enabled).toBe(true);
    expect(arg.session_id).toBe("thread-1");
  });

  it("reuses latest acp_thread_id when thread-config sessionId is blank or not yet persisted", async () => {
    jest.spyOn(Date, "now").mockReturnValue(2000);
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: any) => {
      fn();
      return 0 as any;
    }) as any);
    mockStreamAcp.mockResolvedValue(queuedAckStream());

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const threadRoot = new Date(2000);
    const actions: any = {
      syncdb: {},
      store,
      chatStreams: new Set<string>(),
      computeThreadKey: jest.fn(() => "2000"),
      getAllMessages: () =>
        new Map<string, any>([
          [
            "2000",
            {
              date: threadRoot,
              message_id: "root-msg-2",
              thread_id: "thread-2",
            },
          ],
        ]),
      getMessagesInThread: jest.fn(() => [
        {
          date: new Date(2001),
          message_id: "assistant-msg-1",
          acp_thread_id: "codex-session-123",
        },
        {
          date: new Date(2002),
          message_id: "automation-msg-1",
          acp_thread_id: "codex-automation-session-1",
          acp_automation_id: "automation-1",
        },
      ]),
      getCodexConfig: jest.fn(() => ({
        model: "gpt-5.3-codex",
        sessionId: "",
      })),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: threadRoot,
      message_id: "user-msg-2",
      thread_id: "thread-2",
      history: [
        {
          author_id: "user-1",
          content: "continue",
          date: threadRoot.toISOString(),
        },
      ],
      reply_to: threadRoot.toISOString(),
    };

    await processAcpLLM({
      message,
      model: "codex-agent",
      input: "continue",
      actions,
    });

    expect(mockStreamAcp).toHaveBeenCalledTimes(1);
    const arg = mockStreamAcp.mock.calls[0][0];
    expect(arg.session_id).toBe("codex-session-123");
    expect(arg.config?.sessionId).toBe("codex-session-123");
    expect(arg.chat.reply_to).toBeUndefined();
  });

  it("prefers explicit ACP config override over lookup defaults", async () => {
    jest.spyOn(Date, "now").mockReturnValue(3000);
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: any) => {
      fn();
      return 0 as any;
    }) as any);
    mockStreamAcp.mockResolvedValue(queuedAckStream());

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const messageDate = new Date(3000);
    const actions: any = {
      syncdb: {},
      store,
      chatStreams: new Set<string>(),
      computeThreadKey: jest.fn(() => "3000"),
      getAllMessages: () =>
        new Map<string, any>([
          [
            "3000",
            {
              date: messageDate,
              message_id: "root-msg-3",
              thread_id: "thread-3",
            },
          ],
        ]),
      getCodexConfig: jest.fn(() => undefined),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => []),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: messageDate,
      message_id: "user-msg-3",
      thread_id: "thread-3",
      history: [
        {
          author_id: "user-1",
          content: "run codex",
          date: messageDate.toISOString(),
        },
      ],
    };

    await processAcpLLM({
      message,
      model: "gpt-5.3-codex-spark",
      input: "run codex",
      actions,
      acpConfigOverride: {
        model: "gpt-5.3-codex-spark",
        sessionMode: "full-access",
        reasoning: "extra_high",
      },
    });

    const arg = mockStreamAcp.mock.calls[0][0];
    expect(arg.config).toEqual(
      expect.objectContaining({
        model: "gpt-5.3-codex-spark",
        sessionMode: "full-access",
        reasoning: "extra_high",
        allowWrite: true,
      }),
    );
  });

  it("passes explicit Codex Fast service tier through ACP config", async () => {
    jest.spyOn(Date, "now").mockReturnValue(3100);
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: any) => {
      fn();
      return 0 as any;
    }) as any);
    mockStreamAcp.mockResolvedValue(queuedAckStream());

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const messageDate = new Date(3100);
    const actions: any = {
      syncdb: {},
      store,
      chatStreams: new Set<string>(),
      getAllMessages: () => new Map<string, any>(),
      getCodexConfig: jest.fn(() => ({
        model: "gpt-5.6-sol",
        serviceTier: "fast",
        sessionMode: "full-access",
      })),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => []),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: messageDate,
      message_id: "user-msg-fast",
      thread_id: "thread-fast",
      history: [
        {
          author_id: "user-1",
          content: "run codex fast",
          date: messageDate.toISOString(),
        },
      ],
    };

    await processAcpLLM({
      message,
      model: "codex-agent",
      input: "run codex fast",
      actions,
    });

    const arg = mockStreamAcp.mock.calls[0][0];
    expect(arg.config).toEqual(
      expect.objectContaining({
        model: "gpt-5.6-sol",
        serviceTier: "fast",
      }),
    );
  });

  it("keeps queued state on the submitted message after backend acknowledgement", async () => {
    jest.spyOn(Date, "now").mockReturnValue(4000);
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: any) => {
      fn();
      return 0 as any;
    }) as any);
    mockStreamAcp.mockResolvedValue(queuedAckStream("queued"));

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const actions: any = {
      syncdb: { commit: jest.fn() },
      store,
      chatStreams: new Set<string>(),
      getAllMessages: () =>
        new Map<string, any>([
          [
            "4000",
            {
              date: new Date(4000),
              message_id: "root-msg-4",
              thread_id: "thread-4",
            },
          ],
        ]),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => []),
      getCodexConfig: jest.fn(() => undefined),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: new Date(4000),
      message_id: "user-msg-4",
      thread_id: "thread-4",
      history: [
        {
          author_id: "user-1",
          content: "queued turn",
          date: new Date(4000).toISOString(),
        },
      ],
    };

    await processAcpLLM({
      message,
      model: "codex-agent",
      input: "queued turn",
      actions,
    });

    expect(acpState.get("message:user-msg-4")).toBe("queue");
  });

  it("marks pre-ack Codex auth failures as retryable", async () => {
    jest.spyOn(Date, "now").mockReturnValue(4100);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockStreamAcp.mockRejectedValue(
      new Error(
        "unexpected status 401 Unauthorized: Encountered invalidated oauth token for user, failing request, url: https://chatgpt.com/backend-api/codex/responses, auth error: identity_edge_internal_error",
      ),
    );

    const acpState = new FakeAcpState();
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };

    const actions: any = {
      syncdb: {
        set: jest.fn(),
        commit: jest.fn(),
      },
      store,
      chatStreams: new Set<string>(),
      getAllMessages: () =>
        new Map<string, any>([
          [
            "4100",
            {
              date: new Date(4100),
              message_id: "root-msg-41",
              thread_id: "thread-41",
            },
          ],
        ]),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => []),
      getCodexConfig: jest.fn(() => undefined),
      sendReply: jest.fn(),
    };

    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: new Date(4100),
      message_id: "user-msg-41",
      thread_id: "thread-41",
      history: [
        {
          author_id: "user-1",
          content: "install a kernel",
          date: new Date(4100).toISOString(),
        },
      ],
    };

    await processAcpLLM({
      message,
      model: "codex-agent",
      input: "install a kernel",
      actions,
    });

    expect(console.error).toHaveBeenCalledWith(
      "ACP turn failed",
      expect.any(Error),
    );
    expect(actions.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({
        reply: "Codex authentication expired.",
      }),
    );
    expect(acpState.get("message:user-msg-41")).toBe("not-sent");
    expect(actions.syncdb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        message_id: "user-msg-41",
        acp_state: "not-sent",
      }),
    );
  });
});

describe("sanitizeSharedCodexConfig", () => {
  it("removes collaborator-persisted credential selectors", () => {
    expect(
      sanitizeSharedCodexConfig({
        paymentSource: "subscription",
        model: "gpt-5.4",
        credentialId: "00000000-0000-4000-8000-000000000001",
      }),
    ).toEqual({
      paymentSource: "subscription",
      model: "gpt-5.4",
    });
  });
});

describe("queued ACP controls", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it("converts a queued turn into attached steer guidance", async () => {
    mockControlAcp.mockResolvedValue({ ok: true, state: "running" });
    const acpState = new FakeAcpState();
    acpState.set("message:user-msg-queued", "queue");
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };
    const actions: any = {
      store,
      syncdb: {
        set: jest.fn(),
        commit: jest.fn(),
      },
    };
    const message: any = {
      message_id: "user-msg-queued",
      thread_id: "thread-queued",
      history: [{ content: "actually say hello" }],
    };

    await expect(
      sendQueuedAcpTurnImmediately({ actions, message }),
    ).resolves.toBe(true);

    expect(mockControlAcp).toHaveBeenCalledWith({
      project_id: "proj",
      path: "x.chat",
      thread_id: "thread-queued",
      user_message_id: "user-msg-queued",
      action: "send_immediately",
    });
    expect(store.setState).toHaveBeenCalledWith({
      acpState,
    });
    expect(acpState.get("message:user-msg-queued")).toBe("sent");
    expect(actions.syncdb.set).toHaveBeenLastCalledWith({
      ...message,
      acp_send_mode: "immediate",
      acp_state: "sent",
    });
  });

  it("leaves a queued turn final when its guidance receipt came first", async () => {
    mockControlAcp.mockResolvedValue({ ok: true, state: "running" });
    const acpState = new FakeAcpState();
    acpState.set("message:user-msg-queued", "queue");
    const store: any = {
      get: (key: string) =>
        ({ project_id: "proj", path: "x.chat", acpState })[key],
      setState: jest.fn(),
    };
    const actions: any = {
      store,
      syncdb: {
        set: jest.fn(),
        commit: jest.fn(),
        get_one: jest.fn(() => ({
          message_id: "user-msg-queued",
          acp_state: "sent",
          acp_guidance_delivered_at_ms: 1234,
        })),
      },
    };
    const message: any = {
      message_id: "user-msg-queued",
      thread_id: "thread-queued",
      history: [{ content: "actually say hello" }],
    };

    await expect(
      sendQueuedAcpTurnImmediately({ actions, message }),
    ).resolves.toBe(true);

    expect(acpState.get("message:user-msg-queued")).toBeUndefined();
    expect(actions.syncdb.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ acp_state: "sent" }),
    );
  });

  it.each([
    [{ ok: false, state: "error", reason: "requeue_cap" }, "not-sent"],
    [{ ok: false, state: "error" }, "queue"],
    [{ ok: false, state: "running" }, "queue"],
  ])(
    "keeps a turn ended at its requeue cap shown as not sent when send-now is refused (%j)",
    async (response, expected) => {
      mockControlAcp.mockResolvedValue(response);
      const acpState = new FakeAcpState();
      const actions: any = {
        store: {
          get: (key: string) =>
            ({ project_id: "proj", path: "x.chat", acpState })[key],
          setState: jest.fn(),
        },
        syncdb: { set: jest.fn(), commit: jest.fn() },
        getThreadMetadata: () => ({}),
        getMessagesInThread: () => [],
      };
      const message: any = {
        message_id: "user-msg-capped",
        thread_id: "thread-capped",
        history: [{ content: "hello" }],
      };
      await expect(
        sendQueuedAcpTurnImmediately({ actions, message }),
      ).resolves.toBe(false);
      expect(acpState.get("message:user-msg-capped")).toBe(expected);
      expect(actions.syncdb.set).toHaveBeenLastCalledWith(
        expect.objectContaining({ acp_state: expected }),
      );
    },
  );

  it("tells the hub which clear a send-now follows", async () => {
    mockControlAcp.mockResolvedValue({ ok: true, state: "queued" });
    const acpState = new FakeAcpState();
    const actions: any = {
      store: {
        get: (key: string) =>
          ({ project_id: "proj", path: "x.chat", acpState })[key],
        setState: jest.fn(),
      },
      syncdb: { set: jest.fn(), commit: jest.fn() },
      getThreadMetadata: () => ({
        context_generation: "cleared-1",
        context_cleared_at: "2026-10-16T00:00:00.000Z",
      }),
      getMessagesInThread: () => [],
    };
    await sendQueuedAcpTurnImmediately({
      actions,
      message: { message_id: "m-1", thread_id: "t-1" } as any,
    });
    expect(mockControlAcp).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "send_immediately",
        context_generation: "cleared-1",
        context_cleared_at: "2026-10-16T00:00:00.000Z",
      }),
    );
  });

  it("still succeeds when the chat closed while send-now was in flight", async () => {
    mockControlAcp.mockResolvedValue({ ok: true, state: "running" });
    const acpState = new FakeAcpState();
    const actions: any = {
      store: {
        get: (key: string) =>
          ({ project_id: "proj", path: "x.chat", acpState })[key],
        setState: jest.fn(),
      },
      syncdb: {
        set: jest.fn(),
        commit: jest.fn(),
        get_one: jest.fn(() => {
          throw Error("closed");
        }),
      },
    };
    await expect(
      sendQueuedAcpTurnImmediately({
        actions,
        message: { message_id: "m-closed", thread_id: "t-closed" } as any,
      }),
    ).resolves.toBe(true);
    expect(acpState.get("message:m-closed")).toBe("sent");
  });

  it("updates local state after cancelling a queued turn", async () => {
    mockControlAcp.mockResolvedValue({ ok: true });
    const acpState = new FakeAcpState();
    acpState.set("message:user-msg-queued", "queue");
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };
    const actions: any = { store };
    const message: any = {
      message_id: "user-msg-queued",
      thread_id: "thread-queued",
    };

    await expect(cancelQueuedAcpTurn({ actions, message })).resolves.toBe(true);

    expect(acpState.get("message:user-msg-queued")).toBe("not-sent");
  });

  it("reports a resend that must wait for a clear to sync", async () => {
    mockControlAcp.mockRejectedValue(
      Error(
        "This conversation's latest Clear context has not reached its project yet; try again in a moment.",
      ),
    );
    const acpState = new FakeAcpState();
    const actions: any = {
      store: {
        get: (key: string) =>
          ({ project_id: "proj", path: "x.chat", acpState })[key],
        setState: jest.fn(),
      },
      syncdb: { set: jest.fn(), commit: jest.fn() },
      getMessagesInThread: jest.fn(() => []),
    };
    await expect(
      resendCanceledAcpTurn({
        actions,
        message: { message_id: "m-1", thread_id: "t-1" } as any,
      }),
    ).rejects.toThrow(/try again in a moment/);
    expect(acpState.get("message:m-1")).toBe("not-sent");
  });

  it("updates local state after resending a not-sent turn", async () => {
    mockControlAcp.mockResolvedValue({ ok: true, state: "queued" });
    const acpState = new FakeAcpState();
    acpState.set("message:user-msg-queued", "not-sent");
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };
    const staleFailureReply: any = {
      event: "chat",
      sender_id: "codex-agent",
      date: new Date(8200),
      message_id: "error-reply",
      thread_id: "thread-queued",
      parent_message_id: "user-msg-queued",
      history: [
        {
          author_id: "codex-agent",
          content: "Codex authentication expired.",
          date: new Date(8200).toISOString(),
        },
      ],
    };
    const actions: any = {
      store,
      syncdb: {
        set: jest.fn(),
        commit: jest.fn(),
      },
      getMessagesInThread: jest.fn(() => [staleFailureReply]),
      deleteMessage: jest.fn(() => true),
    };
    const message: any = {
      message_id: "user-msg-queued",
      thread_id: "thread-queued",
      history: [{ content: "retry this" }],
    };

    await expect(resendCanceledAcpTurn({ actions, message })).resolves.toBe(
      true,
    );

    expect(mockControlAcp).toHaveBeenCalledWith({
      project_id: "proj",
      path: "x.chat",
      thread_id: "thread-queued",
      user_message_id: "user-msg-queued",
      action: "resend",
    });
    expect(store.setState).toHaveBeenCalledWith({
      acpState,
    });
    expect(acpState.get("message:user-msg-queued")).toBe("queue");
    expect(actions.deleteMessage).toHaveBeenCalledWith(staleFailureReply);
    expect(actions.syncdb.set).toHaveBeenLastCalledWith({
      ...message,
      acp_state: "queue",
    });
  });

  it.each(["missing", "running", "error"])(
    "does not create a fresh turn when model recovery returns %s",
    async (state) => {
      mockControlAcp.mockResolvedValue({ ok: false, state });
      const acpState = new FakeAcpState();
      const actions: any = {
        store: {
          get: (key) => ({ project_id: "proj", path: "x.chat", acpState })[key],
          setState: jest.fn(),
        },
        syncdb: { set: jest.fn(), commit: jest.fn() },
      };
      const message: any = {
        message_id: "user-msg",
        thread_id: "thread",
        history: [{ content: "original" }],
      };
      const modelRecovery = {
        model: "gpt-5.6-terra",
        expected_model: "gpt-5.6-sol",
      };
      expect(
        await resendCanceledAcpTurn({ actions, message, modelRecovery }),
      ).toBe(false);
      expect(mockControlAcp).toHaveBeenCalledWith({
        project_id: "proj",
        path: "x.chat",
        thread_id: "thread",
        user_message_id: "user-msg",
        action: "resend_with_model",
        model_recovery: modelRecovery,
      });
      expect(mockStreamAcp).not.toHaveBeenCalled();
    },
  );

  it("resubmits the original prompt when the canceled backend job is missing", async () => {
    jest.spyOn(Date, "now").mockReturnValue(8300);
    mockControlAcp.mockResolvedValue({ ok: false, state: "missing" });
    mockStreamAcp.mockResolvedValue(queuedAckStream("queued"));
    const acpState = new FakeAcpState();
    acpState.set("message:user-msg-missing", "not-sent");
    const store: any = {
      get: (key: string) => {
        if (key === "project_id") return "proj";
        if (key === "path") return "x.chat";
        if (key === "acpState") return acpState;
        return undefined;
      },
      setState: jest.fn(),
    };
    const staleFailureReply: any = {
      event: "chat",
      sender_id: "codex-agent",
      date: new Date(8301),
      message_id: "error-reply-missing",
      thread_id: "thread-missing",
      parent_message_id: "user-msg-missing",
      history: [
        {
          author_id: "codex-agent",
          content: "Codex authentication expired.",
          date: new Date(8301).toISOString(),
        },
      ],
    };
    const message: any = {
      event: "chat",
      sender_id: "user-1",
      date: new Date(8300),
      message_id: "user-msg-missing",
      thread_id: "thread-missing",
      acp_prompt: "hidden retry context",
      // The interface's note (which turn was open) is kept, once.
      acp_context: "[earlier turn]",
      history: [
        {
          author_id: "user-1",
          content: "@codex retry this",
          date: new Date(8300).toISOString(),
        },
      ],
    };
    const actions: any = {
      store,
      syncdb: {
        save: jest.fn().mockResolvedValue(undefined),
        set: jest.fn(),
        commit: jest.fn(),
      },
      chatStreams: new Set<string>(),
      getAllMessages: () =>
        new Map<string, any>([
          ["8300", message],
          ["8301", staleFailureReply],
        ]),
      getThreadMetadata: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => [message, staleFailureReply]),
      getCodexConfig: jest.fn(() => ({ model: "codex-agent" })),
      deleteMessage: jest.fn(() => true),
      sendReply: jest.fn(),
    };

    await expect(resendCanceledAcpTurn({ actions, message })).resolves.toBe(
      true,
    );

    expect(mockControlAcp).toHaveBeenCalledWith({
      project_id: "proj",
      path: "x.chat",
      thread_id: "thread-missing",
      user_message_id: "user-msg-missing",
      action: "resend",
    });
    expect(mockStreamAcp).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "proj",
        prompt: "hidden retry context\n\n[earlier turn]",
        chat: expect.objectContaining({
          user_message_content: "@codex retry this",
          user_message_date: new Date(8300).toISOString(),
          user_parent_message_id: undefined,
          parent_message_id: "user-msg-missing",
          thread_id: "thread-missing",
          workbench: true,
        }),
      }),
      { timeout: expect.any(Number) },
    );
    expect(actions.deleteMessage).toHaveBeenCalledWith(staleFailureReply);
    expect(actions.sendReply).not.toHaveBeenCalled();
    expect(acpState.get("message:user-msg-missing")).toBe("queue");
  });
});

describe("which subscription a Claude request was sent with", () => {
  const PROJECT = "00000000-0000-4000-8000-000000000001";
  const CREDENTIAL = "00000000-0000-4000-8000-00000000000a";
  const known = (messageId: string) =>
    claudeTurnCredential({
      accountId: "account-a",
      projectId: PROJECT,
      messageId,
    });
  let server: ReturnType<typeof createMemoryPaymentApiForTests>;
  beforeEach(() => {
    jest
      .spyOn(redux, "getStore")
      .mockReturnValue({
        get: () => "account-a",
        getIn: () => undefined,
      } as any);
    jest
      .spyOn(sharing, "needsClaudeSubscriptionSharingConfirm")
      .mockReturnValue(false);
    server = createMemoryPaymentApiForTests();
    resetPaymentSelectionStoreForTests(server);
    mockStreamAcp.mockImplementation(async () => queuedAckStream());
    mockSteerAcp.mockResolvedValue({ ok: true, state: "steered" });
  });
  afterEach(() => {
    resetPaymentSelectionStoreForTests();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    resetAcpApiStateForTests();
  });
  const send = async (
    messageId: string,
    selection: AgentPaymentSelection,
    sendMode?: "immediate",
  ) => {
    server.rows.set(`thread:${PROJECT}:thread-1:claude-code`, selection);
    const state = new FakeAcpState();
    const rows: any[] = [];
    const actions: any = {
      syncdb: {
        commit: jest.fn(),
        save: jest.fn(async () => {}),
        set: jest.fn((row) => rows.push(row)),
      },
      store: {
        get: (key) =>
          ({ project_id: PROJECT, path: "x.chat", acpState: state })[key],
        setState: jest.fn(),
      },
      chatStreams: new Set(),
      getAllMessages: () => new Map(),
      getThreadMetadata: () => ({
        agent_runtime: qualifiedHarnessRuntime("claude-code", "/home/user"),
      }),
      getMessagesInThread: () => [],
      getCodexConfig: jest.fn(),
      sendReply: jest.fn(),
    };
    await processAcpLLM({
      actions,
      model: "acp-harness",
      input: "hello",
      sendMode,
      message: {
        event: "chat",
        sender_id: "account-a",
        date: new Date(12345),
        message_id: messageId,
        thread_id: "thread-1",
        history: [
          {
            author_id: "account-a",
            content: "hello",
            date: new Date(12345).toISOString(),
          },
        ],
      } as any,
    });
    expect(actions.sendReply).not.toHaveBeenCalled();
    // never in the chat, which others read
    expect(JSON.stringify(rows)).not.toContain(CREDENTIAL);
  };
  const subscription = {
    version: 1,
    provider: "claude-code",
    mode: "account-subscription",
    credential_id: CREDENTIAL,
  } as const;

  it("is known for a request sent here, and never for guidance or Auto", async () => {
    await send("m1", subscription);
    expect(mockStreamAcp.mock.calls[0][0].harness_credential).toMatchObject({
      credentialId: CREDENTIAL,
    });
    expect(known("m1")).toBe(CREDENTIAL);
    await send("m2", subscription, "immediate");
    expect(mockSteerAcp).toHaveBeenCalledTimes(1);
    expect(known("m2")).toBeUndefined();
    await send("m1", {
      version: 1,
      provider: "claude-code",
      mode: "subscription-pool",
    });
    expect(known("m1")).toBeUndefined();
  });
});

describe("resubmitAcpTurnAsNew", () => {
  it("sends the original request as a new turn in the same thread", () => {
    const sendChat = jest.fn(() => "2026-10-04T00:00:00.000Z");
    const message = {
      message_id: "user-1",
      thread_id: "thread-1",
      history: [{ content: "fix ![shot](/blobs/a.png?uuid=1)" }],
      acp_prompt: "fix it",
    } as any;
    expect(
      resubmitAcpTurnAsNew({ actions: { sendChat } as any, message }),
    ).toBe(true);
    expect(sendChat).toHaveBeenCalledWith({
      input: "fix ![shot](/blobs/a.png?uuid=1)",
      acp_prompt: "fix it",
      reply_thread_id: "thread-1",
      preserveSelectedThread: true,
      skipDraftDelete: true,
    });
    expect(mockControlAcp).not.toHaveBeenCalled();
  });

  it("keeps the interface's note about which turn was open", () => {
    const sendChat = jest.fn(() => "2026-10-04T00:00:00.000Z");
    const message = {
      message_id: "user-1",
      thread_id: "thread-1",
      history: [{ content: "why?" }],
      acp_context: "[earlier turn]",
    } as any;
    expect(
      resubmitAcpTurnAsNew({ actions: { sendChat } as any, message }),
    ).toBe(true);
    expect(sendChat).toHaveBeenCalledWith(
      expect.objectContaining({
        input: "why?",
        acp_prompt: undefined,
        acp_context: "[earlier turn]",
      }),
    );
  });

  it("refuses a message without content or thread", () => {
    const sendChat = jest.fn();
    expect(
      resubmitAcpTurnAsNew({
        actions: { sendChat } as any,
        message: { thread_id: "t", history: [{ content: " " }] } as any,
      }),
    ).toBe(false);
    expect(sendChat).not.toHaveBeenCalled();
  });
});
