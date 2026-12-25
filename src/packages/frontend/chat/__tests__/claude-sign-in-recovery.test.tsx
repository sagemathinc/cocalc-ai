/** @jest-environment jsdom */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AgentPaymentSelection } from "@cocalc/util/ai/agent-payment-selection";
import { onAgentSettingsRequest } from "../agent-settings-request";
import {
  ClaudeSignInRecovery,
  isClaudeSignInExpired,
} from "../claude-sign-in-recovery";
import { readHarnessCredentialSelection } from "../harness-credential-selection";
import {
  createMemoryPaymentApiForTests,
  resetPaymentSelectionStoreForTests,
} from "../payment-selection-store";

const ACCOUNT = "account-a";
const PROJECT = "00000000-0000-4000-8000-000000000001";
const THREAD = "thread-1";
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const NEW = "00000000-0000-4000-8000-00000000000c";

jest.mock("@cocalc/frontend/app-framework", () => ({
  ...jest.requireActual("@cocalc/frontend/app-framework"),
  useTypedRedux: () => "account-a",
}));

// What the sign-in returns: the same subscription, unless a test says else.
let mockConnectedId: string | undefined;
jest.mock("../claude-subscription-connect", () => ({
  ClaudeSubscriptionConnect: ({
    onConnected,
    reconnectOnly,
    reconnectCredentialId,
  }) => (
    <div>
      <button
        data-credential={reconnectCredentialId}
        onClick={() =>
          void onConnected(mockConnectedId ?? reconnectCredentialId)
        }
      >
        Reconnect Claude
      </button>
      {!reconnectOnly && <button>Connect another subscription</button>}
    </div>
  ),
}));

const failure =
  "Failed to authenticate: OAuth session expired and could not be refreshed\n\nACP harness failed: Claude could not process this message. Check the agent activity before trying again. (ACP session/prompt, code -32603)";

const rowKey = `thread:${PROJECT}:${THREAD}:claude-code`;
const subscription = (credential_id: string): AgentPaymentSelection => ({
  version: 1,
  provider: "claude-code",
  mode: "account-subscription",
  credential_id,
});
const selected = () => {
  const selection = readHarnessCredentialSelection({
    accountId: ACCOUNT,
    projectId: PROJECT,
    threadKey: THREAD,
  });
  return selection?.mode === "account-subscription"
    ? selection.credentialId
    : selection?.mode;
};

let server: ReturnType<typeof createMemoryPaymentApiForTests>;
beforeEach(() => {
  mockConnectedId = undefined;
  server = createMemoryPaymentApiForTests();
  server.rows.set(rowKey, subscription(A));
  // else the first choice written becomes the account's default instead
  server.rows.set("default:claude-code", subscription(B));
  resetPaymentSelectionStoreForTests(server);
});
afterEach(() => resetPaymentSelectionStoreForTests());

const box = (props: Partial<Parameters<typeof ClaudeSignInRecovery>[0]> = {}) =>
  render(
    <ClaudeSignInRecovery
      projectId={PROJECT}
      threadKey={THREAD}
      credentialId={A}
      own
      details={failure}
      {...props}
    />,
  );
const button = (name: string) => screen.queryByRole("button", { name });
const status = () => screen.getByRole("status").textContent;

test("recognizes a Claude sign-in that is needed, not other failures", () => {
  expect(isClaudeSignInExpired(failure)).toBe(true);
  expect(
    isClaudeSignInExpired(
      "Claude could not start the session. Sign-in is required. Open agent settings and reconnect your Claude subscription. (ACP session/new, code -32000)",
    ),
  ).toBe(true);
  // the check before each message (ai/acp/harness-client.ts)
  expect(
    isClaudeSignInExpired(
      "The Claude sign-in selected for this chat was removed or can no longer be used. Nothing was sent to Claude. Reconnect it, or select another one, in the agent settings.",
    ),
  ).toBe(true);
  for (const other of [
    "The Claude connection of this chat could not be checked just now. Nothing was sent to Claude. Wait a minute, then send your message again. If this keeps happening, report it to the site administrator.",
    "This project may not use the Claude credential selected for this chat. Nothing was sent to Claude. Select another one in the agent settings.",
    "ACP harness failed: Claude could not process this message. (ACP session/prompt, code -32603)",
    "Failed to authenticate the webhook",
    "",
  ])
    expect(isClaudeSignInExpired(other)).toBe(false);
});

test("reconnects exactly the subscription of this request, then offers a retry", async () => {
  const onRetry = jest.fn(async () => {});
  box({ onRetry });
  expect(screen.getByText("Claude needs you to sign in again.")).toBeTruthy();
  expect(button("Connect another subscription")).toBeNull();
  expect(button("Retry request")).toBeNull();
  expect(button("Open agent settings")).toBeNull();
  const details = screen.getByText("Technical details").closest("details")!;
  expect(details.open).toBe(false);
  expect(details.textContent).toContain("OAuth session expired");
  const user = userEvent.setup();
  expect(button("Reconnect Claude")!.dataset.credential).toBe(A);
  await user.click(button("Reconnect Claude")!);
  await waitFor(() => expect(status()).toContain("ready to retry"));
  await user.click(button("Retry request")!);
  await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
  expect(selected()).toBe(A);
});

test("without a retryable request it asks to send again", async () => {
  box();
  await userEvent.setup().click(button("Reconnect Claude")!);
  await waitFor(() => expect(status()).toContain("Send your request again"));
  expect(button("Retry request")).toBeNull();
});

test("a new subscription in place of a removed one is selected, if nothing else was", async () => {
  mockConnectedId = NEW;
  box({ onRetry: async () => {} });
  await userEvent.setup().click(button("Reconnect Claude")!);
  await waitFor(() => expect(button("Retry request")).toBeTruthy());
  expect(selected()).toBe(NEW);
  await waitFor(() =>
    expect(server.rows.get(rowKey)).toMatchObject({ credential_id: NEW }),
  );
});

test.each([
  ["the same subscription", undefined],
  ["a new subscription", NEW],
])(
  "a choice made on another device during the sign-in stays, with no retry (%s)",
  async (_what, connectedId) => {
    mockConnectedId = connectedId;
    const onRetry = jest.fn(async () => {});
    box({ onRetry });
    server.rows.set(rowKey, subscription(B));
    await userEvent.setup().click(button("Reconnect Claude")!);
    await waitFor(() => expect(status()).toContain("was not changed"));
    expect(button("Retry request")).toBeNull();
    expect(selected()).toBe(B);
    expect(server.rows.get(rowKey)).toEqual(subscription(B));
  },
);

test("a switch after the sign-in stops the retry", async () => {
  const onRetry = jest.fn(async () => {});
  box({ onRetry });
  const user = userEvent.setup();
  await user.click(button("Reconnect Claude")!);
  await waitFor(() => expect(button("Retry request")).toBeTruthy());
  server.rows.set(rowKey, subscription(B));
  await user.click(button("Retry request")!);
  await waitFor(() => expect(status()).toContain("was not changed"));
  expect(onRetry).not.toHaveBeenCalled();
  expect(button("Retry request")).toBeNull();
});

test("when the choice cannot be read, the old one in this browser does not count", async () => {
  // it is in this browser's cache
  readHarnessCredentialSelection({
    accountId: ACCOUNT,
    projectId: PROJECT,
    threadKey: THREAD,
  });
  await waitFor(() => expect(selected()).toBe(A));
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    server.getPaymentSelections = async () => {
      throw Error("offline");
    };
    box({ onRetry: async () => {} });
    await userEvent.setup().click(button("Reconnect Claude")!);
    await waitFor(() => expect(status()).toContain("couldn't check"));
    expect(button("Retry request")).toBeNull();
    expect(button("Open agent settings")).toBeTruthy();
  } finally {
    warn.mockRestore();
  }
});

test("when the subscription of the request is not known, it only opens the settings", async () => {
  box({ credentialId: undefined, onRetry: async () => {} });
  expect(button("Reconnect Claude")).toBeNull();
  expect(button("Retry request")).toBeNull();
  const user = userEvent.setup();
  const settings = button("Open agent settings")!;
  await user.click(settings);
  expect(screen.getByText(/settings are not shown here/)).toBeTruthy();
  // by keyboard, once a control of this conversation is shown; only one opens
  const first = jest.fn();
  const second = jest.fn();
  const other = jest.fn();
  const stop = [
    onAgentSettingsRequest(PROJECT, "thread-2", other),
    onAgentSettingsRequest(PROJECT, THREAD, first),
    onAgentSettingsRequest(PROJECT, THREAD, second),
  ];
  act(() => settings.focus());
  await user.keyboard("{Enter}");
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
  expect(other).not.toHaveBeenCalled();
  expect(screen.queryByText(/settings are not shown here/)).toBeNull();
  stop.forEach((f) => f());
});

test.each([
  ["another viewer", { own: false }],
  ["a read-only view", { readOnly: true }],
])("%s gets no button at all", (_who, props) => {
  box({ ...props, onRetry: async () => {} });
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  expect(screen.getByRole("status").textContent).toBeTruthy();
});
