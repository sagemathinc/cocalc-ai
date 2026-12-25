import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import Message from "../message";

jest.mock("../use-codex-log", () => ({
  useCodexLog: () => ({
    events: undefined,
    liveStatus: "idle",
    hasLogRef: false,
    loadState: "idle",
    deleteLog: jest.fn(),
  }),
}));
jest.mock("../agent-message-status", () => ({
  AgentMessageStatus: () => null,
  AttachedSteerStatusList: () => null,
}));
jest.mock("../git-commit-drawer", () => ({ GitCommitDrawer: () => null }));
jest.mock("../input", () => ({ __esModule: true, default: () => null }));
jest.mock("@cocalc/frontend/editors/markdown-input/mentionable-users", () => ({
  useMentionableUsers: () => () => [],
}));

function renderWaiting(
  stopWaitingResume: jest.Mock,
  extra: Record<string, unknown> = {},
) {
  const message = {
    date: 3000,
    message_id: "resume-1",
    thread_id: "thread-1",
    sender_id: "openai-codex-agent",
    acp_resume_at: 60_000,
    history: [{ content: "Resumes soon", author_id: "openai-codex-agent" }],
    ...extra,
  };
  const actions = {
    isLanguageModelThread: () => "codex",
    getMessagesInThread: () => [],
    getMessageById: () => undefined,
    getThreadMetadata: () => undefined,
    store: { get: () => undefined },
    setEditing: jest.fn(),
    stopWaitingResume,
    save_to_disk: jest.fn(async () => {}),
    syncdb: {
      save: jest.fn(async () => {}),
      get_one: () => undefined,
      get: () => [],
      on: jest.fn(),
      removeListener: jest.fn(),
    },
  } as any;
  render(
    <IntlProvider locale="en">
      <Message
        project_id="11111111-1111-4111-8111-111111111111"
        path="a.chat"
        index={0}
        actions={actions}
        message={message as any}
        messages={new Map([["3000", message]])}
        account_id="viewer"
        get_user_name={() => "Viewer"}
        mode="standalone"
        is_thread_body={false}
      />
    </IntlProvider>,
  );
  return actions;
}

const stopIt = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  fireEvent.click(await screen.findByRole("button", { name: "Don't resume" }));
};

test("a turn that waits to be resumed can be stopped", async () => {
  const stop = jest.fn(async () => true);
  renderWaiting(stop);
  expect(screen.getByRole("status").textContent).toBe("waiting to resume");
  await stopIt();
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("will not resume"),
  );
  expect(stop).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledWith(
    expect.objectContaining({ message_id: "resume-1" }),
  );
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
});

test.each([
  ["it runs already", async () => false, /isn't waiting any more/],
  [
    "the request failed",
    async () => Promise.reject(Error("offline")),
    /offline/,
  ],
])("says so if it wasn't stopped: %s", async (_, stop, says) => {
  renderWaiting(jest.fn(stop));
  await stopIt();
  expect((await screen.findByRole("alert")).textContent).toMatch(says);
  expect(screen.getByRole("status").textContent).toBe("waiting to resume");
  expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
});

test("nothing to stop once it runs", () => {
  renderWaiting(jest.fn(), { acp_resume_at: null });
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
});
