/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import Message from "../message";
import { resubmitAcpTurnAsNew } from "../acp-api";
import { rememberClaudeTurnCredential } from "../claude-turn-credential";
import {
  createMemoryPaymentApiForTests,
  resetPaymentSelectionStoreForTests,
} from "../payment-selection-store";

const PROJECT = "00000000-0000-4000-8000-000000000001";
const CREDENTIAL = "00000000-0000-4000-8000-00000000000a";

jest.mock("../git-commit-drawer", () => ({ GitCommitDrawer: () => null }));
jest.mock("../acp-api", () => ({
  ...jest.requireActual("../acp-api"),
  resubmitAcpTurnAsNew: jest.fn(),
}));
jest.mock("@cocalc/frontend/app-framework", () => ({
  ...jest.requireActual("@cocalc/frontend/app-framework"),
  useTypedRedux: (store: string, name: string) =>
    store === "account" && name === "account_id"
      ? "viewer"
      : jest
          .requireActual("@cocalc/frontend/app-framework")
          .useTypedRedux(store, name),
}));
jest.mock("../claude-subscription-connect", () => ({
  ClaudeSubscriptionConnect: ({ onConnected, reconnectCredentialId }) => (
    <button onClick={() => onConnected(reconnectCredentialId)}>
      Reconnect Claude
    </button>
  ),
}));
jest.mock("../use-codex-log", () => ({
  useCodexLog: () => ({
    events: [],
    liveStatus: "connected",
    hasLogRef: false,
    loadState: "idle",
  }),
}));
jest.mock("../agent-message-status", () => ({
  AgentMessageStatus: () => null,
  AttachedSteerStatusList: () => null,
}));
jest.mock("@cocalc/frontend/editors/markdown-input/mentionable-users", () => ({
  useMentionableUsers: () => () => [],
}));

function renderFailedTurn({
  messageId = "user-1",
  sender = "viewer",
  profile = "claude-code",
}: { messageId?: string; sender?: string; profile?: string } = {}) {
  const parent = {
    message_id: messageId,
    thread_id: "thread-1",
    sender_id: sender,
    acp_state: "not-sent",
  };
  const message = {
    date: 2000,
    message_id: "assistant-1",
    parent_message_id: messageId,
    thread_id: "thread-1",
    sender_id: "codex",
    acp_account_id: "codex",
    history: [{ content: "Failed to authenticate: OAuth session expired" }],
  };
  const actions = {
    isLanguageModelThread: () => "codex",
    getMessagesInThread: () => [],
    getMessageById: () => parent,
    getThreadMetadata: () => ({ agent_runtime: { profile: { id: profile } } }),
    store: { get: () => undefined },
  } as any;
  render(
    <IntlProvider locale="en">
      <Message
        project_id={PROJECT}
        path="test.chat"
        index={0}
        actions={actions}
        message={message as any}
        messages={new Map([["2000", message]])}
        account_id="viewer"
        get_user_name={() => "Claude"}
        mode="standalone"
        is_thread_body={false}
        acpState="error"
      />
    </IntlProvider>,
  );
  return { actions, parent };
}

beforeEach(() => {
  const server = createMemoryPaymentApiForTests();
  server.rows.set(`thread:${PROJECT}:thread-1:claude-code`, {
    version: 1,
    provider: "claude-code",
    mode: "account-subscription",
    credential_id: CREDENTIAL,
  });
  resetPaymentSelectionStoreForTests(server);
  rememberClaudeTurnCredential({
    accountId: "viewer",
    projectId: PROJECT,
    messageId: "user-1",
    credentialId: CREDENTIAL,
  });
});

test("a request this browser did not send gets general help, no Reconnect", () => {
  // the chat has a subscription selected, but it may be another one
  renderFailedTurn({ messageId: "sent-elsewhere" });
  expect(screen.getByText("Claude needs you to sign in again.")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Open agent settings" }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Reconnect Claude" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Resubmit|Retry/ })).toBeNull();
});

test("another person's request offers this viewer nothing to reconnect", () => {
  renderFailedTurn({ sender: "someone-else" });
  expect(screen.getByText("Claude needs a sign-in.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Reconnect Claude" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Open agent settings" }),
  ).toBeNull();
});

test("another agent's error keeps its own text", () => {
  renderFailedTurn({ profile: "other-agent" });
  expect(screen.queryByText(/Claude needs/)).toBeNull();
});

test.each(["rejected", "false"])(
  "Claude recovery displays a failed %s resubmit from Message inline",
  async (outcome) => {
    const resend = jest.mocked(resubmitAcpTurnAsNew);
    resend.mockReset();
    if (outcome === "rejected")
      resend.mockImplementation(() => {
        throw Error("offline");
      });
    else resend.mockReturnValue(false);
    const { actions, parent } = renderFailedTurn();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Reconnect Claude" }));
    await user.click(
      await screen.findByRole("button", { name: "Retry request" }),
    );
    expect(
      await screen.findByText(
        "We couldn't retry this request. Please send it again.",
      ),
    ).toHaveAttribute("role", "alert");
    expect(resend).toHaveBeenCalledTimes(1);
    expect(resend).toHaveBeenCalledWith({
      actions,
      message: parent,
    });
  },
);
