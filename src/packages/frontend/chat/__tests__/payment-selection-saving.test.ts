/** @jest-environment jsdom */

// A choice that is being saved: loads answered meanwhile have the old value.

import {
  copyPaymentSelection,
  createMemoryPaymentApiForTests,
  fetchPaymentSelectionForSend,
  holdSavesForTests,
  readPaymentSelection,
  refreshPaymentSelections,
  reloadPaymentSelection,
  resetPaymentSelectionStoreForTests,
  writePaymentSelection,
} from "../payment-selection-store";

const A = "00000000-1000-4000-8000-00000000000a";
const B = "00000000-1000-4000-8000-00000000000b";
const C = "00000000-1000-4000-8000-00000000000c";
const target = { accountId: "acct", projectId: "p", threadKey: "t" };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const selection = (credential_id: string) => ({
  version: 1 as const,
  provider: "codex" as const,
  mode: "credential" as const,
  credential_id,
});

let server: ReturnType<typeof createMemoryPaymentApiForTests>;
let held: ReturnType<typeof holdSavesForTests>;

const chosen = (threadKey = "t") =>
  (
    readPaymentSelection({ ...target, threadKey, provider: "codex" }) as
      | { credential_id?: string }
      | undefined
  )?.credential_id;
const saved = (threadKey = "t") =>
  (server.rows.get(`thread:p:${threadKey}:codex`) as any)?.credential_id;
const choose = (id: string) =>
  writePaymentSelection({
    ...target,
    provider: "codex",
    selection: selection(id),
  });

beforeEach(async () => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  server = createMemoryPaymentApiForTests();
  resetPaymentSelectionStoreForTests(server);
  server.rows.set("thread:p:t:codex", selection(A));
  chosen();
  await settle();
  expect(chosen()).toBe(A);
  held = holdSavesForTests(server);
});
afterEach(() => jest.restoreAllMocks());

it("stays on screen when the window is focused again meanwhile", async () => {
  void choose(B);
  refreshPaymentSelections();
  expect(chosen()).toBe(B);
  await settle();
  expect(chosen()).toBe(B);
  held[0].save();
  await settle();
  expect(chosen()).toBe(B);
});

describe("a load with the old choice", () => {
  let answers: Array<() => void>;
  beforeEach(() => {
    answers = [];
    const read = server.getPaymentSelections;
    server.getPaymentSelections = async (opts) => {
      const old = await read(opts);
      await new Promise<void>((resolve) => answers.push(resolve));
      return old;
    };
  });
  const load = () => {
    refreshPaymentSelections();
    chosen();
  };

  it("does not undo it if it began before the choice", async () => {
    load();
    await settle();
    void choose(B);
    held[0].save();
    await settle();
    answers.forEach((answer) => answer());
    await settle();
    expect(chosen()).toBe(B);
  });

  // The load is only sent a moment after it was asked for.
  it("does not undo it while it is being saved", async () => {
    load();
    void choose(B);
    await settle();
    expect(answers).toHaveLength(1);
    answers[0]();
    await settle();
    expect(chosen()).toBe(B);
  });

  it("does not undo it if it ends after the choice is saved", async () => {
    load();
    void choose(B);
    await settle();
    expect(answers).toHaveLength(1);
    held[0].save();
    await settle();
    answers[0]();
    await settle();
    expect(chosen()).toBe(B);
  });
});

it("is saved in the order chosen", async () => {
  void choose(B);
  void choose(C);
  await settle();
  expect(held).toHaveLength(1);
  held[0].save();
  await settle();
  expect(saved()).toBe(B);
  expect(chosen()).toBe(C);
  held[1].save();
  await settle();
  expect(saved()).toBe(C);
});

it("a refused choice does not undo, or hold up, a later one", async () => {
  void choose(B);
  void choose(C);
  held[0].refuse();
  await settle();
  expect(chosen()).toBe(C);
  held[1].save();
  await fetchPaymentSelectionForSend(target);
  expect(chosen()).toBe(C);
});

it("when refused, the server's choice is shown, and the next turn stops once", async () => {
  void choose(B);
  held[0].refuse();
  await settle();
  chosen();
  await settle();
  expect(chosen()).toBe(A);
  // Looking is not sending.
  await reloadPaymentSelection(target);
  await expect(fetchPaymentSelectionForSend(target)).rejects.toThrow(
    "could not be saved",
  );
  await fetchPaymentSelectionForSend(target);
  expect(chosen()).toBe(A);
});

it("a copied chat gets the choice that is still being saved", async () => {
  void choose(B);
  const copied = copyPaymentSelection({
    accountId: "acct",
    from: { project_id: "p", thread_id: "t" },
    to: { project_id: "p", thread_id: "copy" },
  });
  expect(chosen("copy")).toBe(B);
  held[0].save();
  await copied;
  expect(saved("copy")).toBe(B);
  await fetchPaymentSelectionForSend({ ...target, threadKey: "copy" });
  expect(chosen("copy")).toBe(B);
});
