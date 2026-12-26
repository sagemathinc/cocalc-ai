/** @jest-environment jsdom */

import {
  createMemoryPaymentApiForTests,
  fetchPaymentSelectionForSend,
  holdSavesForTests,
  readPaymentSelection,
  resetPaymentSelectionStoreForTests,
  writePaymentSelection,
} from "@cocalc/frontend/chat/payment-selection-store";
import { startFreshConversation } from "./start-fresh-conversation";

const mockStart = jest.fn();
jest.mock("./api", () => ({
  personalAgentApi: () => ({
    startFreshConversation: (...args: any[]) => mockStart(...args),
  }),
}));

const A = "00000000-1000-4000-8000-00000000000a";
const B = "00000000-1000-4000-8000-00000000000b";
const target = { accountId: "acct", projectId: "p", threadKey: "old" };
const fresh = { ...target, threadKey: "fresh", provider: "codex" as const };
const agent = {
  endpoint: { project_id: "p", agent_id: "agent" },
  thread_id: "old",
  path: "a.chat",
};
const selection = (credential_id: string) => ({
  version: 1 as const,
  provider: "codex" as const,
  mode: "credential" as const,
  credential_id,
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
let server: ReturnType<typeof createMemoryPaymentApiForTests>;
let held: ReturnType<typeof holdSavesForTests>;

beforeEach(async () => {
  server = createMemoryPaymentApiForTests();
  resetPaymentSelectionStoreForTests(server);
  server.rows.set("thread:p:old:codex", selection(A));
  readPaymentSelection({ ...target, provider: "codex" });
  await settle();
  held = holdSavesForTests(server);
  // As on the server: it copies what it has, and a later copy changes nothing.
  const copy = server.copyPaymentSelection;
  mockStart.mockReset().mockImplementation(async () => {
    await copy({
      from: { project_id: "p", thread_id: "old" },
      to: { project_id: "p", thread_id: "fresh" },
    });
    return { thread_id: "fresh" };
  });
  void writePaymentSelection({
    ...target,
    provider: "codex",
    selection: selection(B),
  });
});
afterEach(() => resetPaymentSelectionStoreForTests());

it("a new conversation is paid by the choice that was still being saved", async () => {
  const started = startFreshConversation(agent as any, "acct");
  await settle();
  expect(mockStart).not.toHaveBeenCalled();
  held[0].save();
  await started;
  expect(mockStart).toHaveBeenCalledWith({
    project_id: "p",
    agent_id: "agent",
    expected_thread_id: "old",
  });
  await fetchPaymentSelectionForSend(fresh);
  expect(readPaymentSelection(fresh)).toEqual(selection(B));
  expect(server.rows.get("thread:p:fresh:codex")).toEqual(selection(B));
});

it("nothing is started if that choice is refused; then it is what the page shows", async () => {
  const started = startFreshConversation(agent as any, "acct");
  held[0].refuse();
  await expect(started).rejects.toThrow("Nothing was copied");
  expect(mockStart).not.toHaveBeenCalled();
  await startFreshConversation(agent as any, "acct");
  await fetchPaymentSelectionForSend(fresh);
  expect(readPaymentSelection(fresh)).toEqual(selection(A));
});
