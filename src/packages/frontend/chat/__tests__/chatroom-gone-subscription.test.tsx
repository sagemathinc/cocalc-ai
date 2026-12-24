/** @jest-environment jsdom */

import { act, render, screen, waitFor } from "@testing-library/react";
import { message } from "antd";
import * as immutable from "immutable";
import { ChatPanel } from "../chatroom";
import {
  createMemoryPaymentApiForTests,
  holdSavesForTests,
  resetPaymentSelectionStoreForTests,
} from "../payment-selection-store";
import { writeHarnessCredentialSelection } from "../harness-credential-selection";
import { invalidateCodexPaymentSources } from "../use-codex-payment-source";

// A chat as it is on screen: its ChatGPT subscription is gone, or the person
// signs in to another one here.

const mockGetPaymentSource = jest.fn();
const OLD = "00000000-1000-4000-8000-00000000000a";
const mockNew = "00000000-1000-4000-8000-00000000000b";
const OTHER = "00000000-1000-4000-8000-00000000000c";
let composer: any;
const currentAcpState = immutable.Map();

jest.mock("@cocalc/frontend/feature", () => ({
  IS_MOBILE: false,
}));

jest.mock("@cocalc/frontend/app-framework", () => {
  const actual = jest.requireActual("@cocalc/frontend/app-framework");
  return {
    ...actual,
    useEditorRedux: () => (key: string) => {
      if (key === "activity") return undefined;
      if (key === "acpState") return currentAcpState;
      return undefined;
    },
    useTypedRedux: (...args: any[]) => {
      if (args[0] === "account" && args[1] === "account_id") return "acct";
      return undefined;
    },
  };
});

const selectedThread = {
  key: "t1",
  label: "Thread 1",
  displayLabel: "Thread 1",
  newestTime: 10,
  messageCount: 5,
  hasCustomName: false,
  hasCustomAppearance: false,
  readCount: 5,
  unreadCount: 0,
  isAI: true,
  isPinned: false,
  isArchived: false,
};

jest.mock("../threads", () => ({
  useThreadSections: () => ({
    threads: [selectedThread],
    archivedThreads: [],
    threadSections: [],
  }),
}));

jest.mock("../thread-selection", () => ({
  useChatThreadSelection: () => ({
    selectedThreadKey: "t1",
    setSelectedThreadKey: jest.fn(),
    setAllowAutoSelectThread: jest.fn(),
    singleThreadView: true,
    selectedThread,
  }),
}));

const setInput = jest.fn();
const clearInput = jest.fn();
const clearComposerDraft = jest.fn();

jest.mock("../use-chat-composer-draft", () => ({
  useChatComposerAcpPromptDraft: () => ({
    input: "",
    setInput: jest.fn(),
    clearInput: jest.fn(),
    clearComposerDraft: jest.fn(),
  }),
  useChatComposerDraft: () => ({
    input: "",
    setInput,
    clearInput,
    clearComposerDraft,
  }),
}));

jest.mock("@cocalc/frontend/account/codex-credentials-panel", () => ({
  CodexCredentialsPanel: ({ onSubscriptionConnected }: any) => (
    <button onClick={() => onSubscriptionConnected(mockNew)}>signed in</button>
  ),
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        system: {
          getCodexPaymentSource: (opts: any) => mockGetPaymentSource(opts),
        },
      },
    },
  },
}));

// What a message that may be sent does next. The rest is not needed here.
const mockEnsureRunning = jest.fn();
jest.mock("../codex-submit-preflight", () => ({
  ...jest.requireActual("../codex-submit-preflight"),
  ensureProjectRunningForCodex: (...args: any[]) => {
    mockEnsureRunning(...args);
    return new Promise(() => {});
  },
}));

jest.mock("../drawer-overlay-state", () => ({
  setChatOverlayOpen: jest.fn(),
  useAnyChatOverlayOpen: () => false,
}));

jest.mock("../utils", () => ({
  getMessageByLookup: () => undefined,
  markChatAsReadIfUnseen: jest.fn(),
  stableDraftKeyFromThreadKey: (key: string) => key,
}));

jest.mock("../chatroom-layout", () => ({
  ChatRoomLayout: ({ chatContent }: any) => <div>{chatContent}</div>,
}));

jest.mock("../composer", () => ({
  ChatRoomComposer: (props: any) => {
    composer = props;
    return null;
  },
}));

jest.mock("../chatroom-sidebar", () => ({
  ChatRoomSidebarContent: () => null,
}));

jest.mock("../git-commit-drawer", () => ({
  GitCommitDrawer: () => null,
}));

jest.mock("../chatroom-modals", () => ({
  ChatRoomModals: () => null,
}));

jest.mock("../chatroom-thread-actions", () => ({
  ChatRoomThreadActions: () => null,
}));

jest.mock("../chatroom-thread-panel", () => ({
  ChatRoomThreadPanel: () => null,
  getDefaultNewThreadSetup: () => ({
    agentMode: "codex",
    title: "",
    icon: "",
    color: "",
    image: "",
    model: "gpt-5.4",
    codexConfig: {
      model: "gpt-5.4",
      workingDirectory: "/",
    },
  }),
}));

jest.mock("../agent-session-index", () => ({
  upsertAgentSessionRecord: async () => {},
}));

jest.mock("../external-side-chat-selection", () => ({
  persistExternalSideChatSelectedThreadKey: jest.fn(),
}));

const rowKey = "thread:project-1:t1:codex";
const chosen = () => (api.rows.get(rowKey) as any)?.credential_id;
let api: ReturnType<typeof createMemoryPaymentApiForTests>;
let connected: string[];
let config: any;
let actions: any;

beforeEach(() => {
  api = createMemoryPaymentApiForTests();
  resetPaymentSelectionStoreForTests(api);
  api.rows.set(rowKey, {
    version: 1,
    provider: "codex",
    mode: "credential",
    credential_id: OLD,
  });
  invalidateCodexPaymentSources();
  mockGetPaymentSource.mockReset();
  // Automatic pays with the membership: what must not happen by itself.
  mockGetPaymentSource.mockImplementation(
    async ({ credential_id, preference }) => {
      const usable = connected.includes(credential_id);
      return {
        source: usable
          ? "subscription"
          : preference === "subscription"
            ? "none"
            : "site-api-key",
        preference,
        hasSubscription: usable,
        subscriptions: connected.map((id) => ({ id })),
        hasSiteApiKey: true,
      };
    },
  );
  config = { model: "gpt-5.4", paymentSource: "subscription" };
  actions = {
    sendChat: jest.fn(() => Date.now()),
    getThreadMetadata: jest.fn(() => ({
      agent_kind: "acp",
      acp_config: config,
    })),
    getMessagesInThread: jest.fn(() => []),
    deleteDraft: jest.fn(),
    getCodexConfig: jest.fn(() => config),
    setCodexConfig: jest.fn((_key, next) => {
      config = { ...config, ...next };
    }),
  };
});

function panel(docVersion = 0) {
  return (
    <ChatPanel
      actions={actions}
      project_id="project-1"
      path="chat/test.chat"
      messages={new Map()}
      threadIndex={undefined}
      docVersion={docVersion}
    />
  );
}

const settled = () =>
  waitFor(() => {
    expect(composer.codexPaymentSourceLoading).toBe(false);
    expect(composer.codexPaymentSource).toBeDefined();
  });

it("uses the only subscription connected, with nothing to click", async () => {
  connected = [mockNew];
  render(panel());
  await waitFor(() =>
    expect(composer.codexPaymentSource?.source).toBe("subscription"),
  );
  expect(chosen()).toBe(mockNew);
  expect(actions.setCodexConfig).not.toHaveBeenCalled();
});

it("asks when several are connected, and uses the answer", async () => {
  connected = [mockNew, OTHER];
  render(panel());
  await settled();
  expect(composer.codexPaymentSource).toMatchObject({
    source: "none",
    subscriptions: [{ id: mockNew }, { id: OTHER }],
  });
  expect(chosen()).toBe(OLD);
  act(() => composer.onChooseCodexSubscription(OTHER));
  await waitFor(() =>
    expect(composer.codexPaymentSource?.source).toBe("subscription"),
  );
  expect(chosen()).toBe(OTHER);
});

it("changes nothing when the list cannot be loaded", async () => {
  connected = [mockNew];
  mockGetPaymentSource.mockRejectedValue(new Error("offline"));
  render(panel());
  await waitFor(() => expect(mockGetPaymentSource).toHaveBeenCalled());
  await act(async () => {});
  expect(chosen()).toBe(OLD);
  expect(actions.setCodexConfig).not.toHaveBeenCalled();
});

it("leaves Automatic alone", async () => {
  config = { model: "gpt-5.4", paymentSource: "auto" };
  connected = [mockNew];
  render(panel());
  await settled();
  expect(chosen()).toBe(OLD);
  expect(actions.setCodexConfig).not.toHaveBeenCalled();
});

it.each(["subscription", "auto", "account-api-key"])(
  "uses the subscription signed in to here, in a chat on %s",
  async (paymentSource) => {
    config = { model: "gpt-5.4", paymentSource };
    connected = [];
    const { rerender } = render(panel());
    await settled();
    act(() => composer.onOpenCodexPaymentConfig());
    // Another one is connected too: the new one is still the one to use.
    connected = [OTHER, mockNew];
    act(() => screen.getByRole("button", { name: "signed in" }).click());
    rerender(panel(1));
    await waitFor(() =>
      expect(composer.codexPaymentSource?.source).toBe("subscription"),
    );
    expect(chosen()).toBe(mockNew);
    expect(config.paymentSource).toBe("subscription");
  },
);

it("keeps the message in the box when the subscription signed in to is not saved", async () => {
  connected = [OLD, mockNew];
  render(panel());
  await settled();
  const held = holdSavesForTests(api);
  const error = jest.spyOn(message, "error").mockReturnValue(undefined as any);
  act(() => composer.onOpenCodexPaymentConfig());
  act(() => screen.getByRole("button", { name: "signed in" }).click());
  let sent: any;
  act(() => {
    // Pressed twice: told once.
    sent = Promise.all([composer.on_send("hello"), composer.on_send("hello")]);
  });
  await act(async () => {
    held[0].refuse();
    await sent;
  });
  expect(error.mock.calls).toEqual([
    [expect.stringContaining("could not be saved")],
  ]);
  error.mockRestore();
  expect(actions.sendChat).not.toHaveBeenCalled();
  expect(clearInput).not.toHaveBeenCalled();
});

it("a Claude chat waits for the default it follows, and stops if that is refused", async () => {
  connected = [mockNew];
  actions.getThreadMetadata.mockImplementation(() => ({
    agent_kind: "acp",
    acp_config: config,
    agent_runtime: {
      version: 1,
      kind: "acp",
      profile: { version: 2, kind: "acp", id: "claude-code" },
    },
  }));
  mockEnsureRunning.mockClear();
  render(panel());
  await act(async () => {});
  const held = holdSavesForTests(api);
  const error = jest.spyOn(message, "error").mockReturnValue(undefined as any);
  let sent: any;
  await act(async () => {
    // The first Claude credential of the account, chosen in another chat.
    writeHarnessCredentialSelection({
      accountId: "acct",
      projectId: "project-1",
      threadKey: "t2",
      credential: {
        version: 1,
        provider: "anthropic",
        mode: "account-subscription",
        credentialId: OTHER,
      },
    });
    sent = composer.on_send("hello");
  });
  expect(held).toHaveLength(2);
  expect(mockEnsureRunning).not.toHaveBeenCalled();
  await act(async () => {
    held[0].save();
    held[1].refuse();
    await sent;
  });
  expect(error).toHaveBeenCalledTimes(1);
  expect(mockEnsureRunning).not.toHaveBeenCalled();
  // Told: the next one is sent.
  await act(async () => {
    void composer.on_send("hello");
  });
  expect(mockEnsureRunning).toHaveBeenCalledTimes(1);
  error.mockRestore();
});
