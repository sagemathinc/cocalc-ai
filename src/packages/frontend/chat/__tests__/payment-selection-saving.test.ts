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
import {
  readHarnessCredentialSelection,
  writeHarnessCredentialSelection,
} from "../harness-credential-selection";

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

const outcome = (sent: Promise<void>) =>
  sent.then(
    () => "sent",
    () => "stopped",
  );

it("a refused choice stops every message that waited for it", async () => {
  void choose(B);
  const sends = [1, 2, 3].map(() =>
    outcome(fetchPaymentSelectionForSend(target)),
  );
  await settle();
  // Pressed again after the refusal, but before anything was said about it.
  held[0].refuse();
  sends.push(outcome(fetchPaymentSelectionForSend(target)));
  expect(await Promise.all(sends)).toEqual(Array(4).fill("stopped"));
  expect(await outcome(fetchPaymentSelectionForSend(target))).toBe("sent");
  expect(chosen()).toBe(A);
});

it("messages that waited go when a later choice is saved", async () => {
  void choose(B);
  const first = outcome(fetchPaymentSelectionForSend(target));
  void choose(C);
  const second = outcome(fetchPaymentSelectionForSend(target));
  held[0].refuse();
  await settle();
  held[1].save();
  expect(await Promise.all([first, second])).toEqual(["sent", "sent"]);
  expect(chosen()).toBe(C);
});

it("an automatic replacement that is refused is not called the person's choice", async () => {
  void writePaymentSelection({
    ...target,
    provider: "codex",
    selection: selection(B),
    automatic: true,
  });
  const sent = outcome(fetchPaymentSelectionForSend(target));
  held[0].refuse();
  expect(await sent).toBe("sent");
});

it("an automatic replacement does not hide that the person's choice was refused", async () => {
  void choose(B);
  void writePaymentSelection({
    ...target,
    provider: "codex",
    selection: selection(C),
    automatic: true,
  });
  held[0].refuse();
  await settle();
  held[1].save();
  expect(await outcome(fetchPaymentSelectionForSend(target))).toBe("stopped");
});

describe("a copied chat", () => {
  const from = { project_id: "p", thread_id: "t" };
  const to = { project_id: "p", thread_id: "copy" };
  const copyTarget = { ...target, threadKey: "copy" };

  it.each([false, true])(
    "stops once if the original's choice was refused (strict: %s)",
    async (strict) => {
      void choose(B);
      const copied = outcome(
        copyPaymentSelection({ accountId: "acct", from, to, strict }),
      );
      const sent = outcome(fetchPaymentSelectionForSend(copyTarget));
      held[0].refuse();
      expect(await copied).toBe(strict ? "stopped" : "sent");
      expect(await sent).toBe("stopped");
      await fetchPaymentSelectionForSend(copyTarget);
      expect(chosen("copy")).toBe(A);
      expect(saved("copy")).toBe(A);
    },
  );

  it.each([false, true])(
    "stops once if the copy was refused (strict: %s)",
    async (strict) => {
      server.copyPaymentSelection = async () => {
        await settle();
        throw Error("refused");
      };
      const copied = outcome(
        copyPaymentSelection({ accountId: "acct", from, to, strict }),
      );
      const sent = outcome(fetchPaymentSelectionForSend(copyTarget));
      expect(await copied).toBe(strict ? "stopped" : "sent");
      expect(await sent).toBe("stopped");
      await fetchPaymentSelectionForSend(copyTarget);
      expect(chosen("copy")).toBeUndefined();
    },
  );

  it("stops once if the original's choice was refused before, and nobody was told", async () => {
    void choose(B);
    held[0].refuse();
    await settle();
    const copied = copyPaymentSelection({ accountId: "acct", from, to });
    expect(chosen("copy")).toBeUndefined();
    await copied;
    const sends = [1, 2].map(() =>
      outcome(fetchPaymentSelectionForSend(copyTarget)),
    );
    expect(await Promise.all(sends)).toEqual(["stopped", "stopped"]);
    await fetchPaymentSelectionForSend(copyTarget);
    expect(chosen("copy")).toBe(A);
    // Copying it again, as "Copy agent" does, doesn't forget it either.
    await copyPaymentSelection({ accountId: "acct", from, to });
    expect(await outcome(fetchPaymentSelectionForSend(copyTarget))).toBe(
      "stopped",
    );
  });

  it("a strict copy fails then, and works once the person was told", async () => {
    void choose(B);
    held[0].refuse();
    await settle();
    const strict = () =>
      outcome(
        copyPaymentSelection({ accountId: "acct", from, to, strict: true }),
      );
    expect(await strict()).toBe("stopped");
    expect(await outcome(fetchPaymentSelectionForSend(target))).toBe("stopped");
    expect(await strict()).toBe("sent");
    expect(await outcome(fetchPaymentSelectionForSend(copyTarget))).toBe(
      "sent",
    );
  });

  it("gets a later choice of the original that is saved", async () => {
    void choose(B);
    void choose(C);
    const copied = outcome(
      copyPaymentSelection({ accountId: "acct", from, to, strict: true }),
    );
    held[0].refuse();
    await settle();
    held[1].save();
    expect(await copied).toBe("sent");
    expect(await outcome(fetchPaymentSelectionForSend(copyTarget))).toBe(
      "sent",
    );
    expect(chosen("copy")).toBe(C);
  });

  it("two chats copied into each other don't wait for ever", async () => {
    void choose(B);
    const all = [
      copyPaymentSelection({ accountId: "acct", from: to, to: from }),
      copyPaymentSelection({ accountId: "acct", from, to }),
    ];
    held[0].save();
    await Promise.all(all);
  });
});

// It is saved as the account's default, and the chat follows it.
describe("the first Claude credential of an account", () => {
  const claude = { ...target, provider: "claude-code" as const };
  const credential = (credentialId: string) => ({
    version: 1 as const,
    provider: "anthropic" as const,
    mode: "account-subscription" as const,
    credentialId,
  });
  const pick = (id = B, threadKey = "t") =>
    writeHarnessCredentialSelection({
      ...target,
      threadKey,
      credential: credential(id),
    });
  const send = (threadKey = "t") =>
    outcome(fetchPaymentSelectionForSend({ ...claude, threadKey }));
  const isDefault = (i: number) => i === 1;

  it.each([
    ["first", [1, 0]],
    ["last", [0, 1]],
  ])(
    "stops the message if the default is refused, answered %s",
    async (_name, order) => {
      pick();
      expect(held).toHaveLength(2);
      const sends = [send(), send()];
      for (const i of order) {
        if (isDefault(i)) held[i].refuse();
        else held[i].save();
        await settle();
      }
      expect(await Promise.all(sends)).toEqual(["stopped", "stopped"]);
    },
  );

  it("stops it too if only clearing the chat's own choice is refused", async () => {
    pick();
    const sent = send();
    held[1].save();
    held[0].refuse();
    expect(await sent).toBe("stopped");
  });

  it("is saved when chosen again after the refusal", async () => {
    pick();
    held[0].save();
    held[1].refuse();
    await settle();
    pick();
    expect(held).toHaveLength(4);
    held[2].save();
    held[3].save();
    expect(await send()).toBe("sent");
    expect(readHarnessCredentialSelection(target)).toMatchObject({
      credentialId: B,
    });
  });

  it.each([
    ["first", [1, 0]],
    ["last", [0, 1]],
  ])(
    "a copy of the chat stops too if the default is refused %s",
    async (_name, order) => {
      pick();
      const to = { project_id: "p", thread_id: "copy" };
      const copied = [true, false].map((strict) =>
        outcome(
          copyPaymentSelection({
            accountId: "acct",
            from: { project_id: "p", thread_id: "t" },
            to: strict ? { ...to, thread_id: "review" } : to,
            strict,
          }),
        ),
      );
      for (const i of order) {
        if (isDefault(i)) held[i].refuse();
        else held[i].save();
        await settle();
      }
      expect(await Promise.all(copied)).toEqual(["stopped", "sent"]);
      expect(await send("copy")).toBe("stopped");
      expect(await send("copy")).toBe("sent");
    },
  );

  it("stops a message in another chat only if it waited for that default", async () => {
    pick();
    const waited = send("other");
    held[0].save();
    held[1].refuse();
    expect(await waited).toBe("stopped");
    expect(await send("other")).toBe("sent");
    expect(await send()).toBe("stopped");
  });

  it.each([
    ["first", [1, 0]],
    ["last", [0, 1]],
  ])(
    "chosen again, after another one, is the chat's own; the default is refused %s",
    async (_name, order) => {
      pick(B);
      pick(C);
      pick(B);
      const sent = send();
      for (const i of order) {
        if (isDefault(i)) held[i].refuse();
        else held[i].save();
        await settle();
      }
      held[2].save();
      await settle();
      held[3].save();
      expect(await sent).toBe("sent");
      expect(readHarnessCredentialSelection(target)).toMatchObject({
        credentialId: B,
      });
    },
  );

  it("does not matter to a chat with its own choice made since", async () => {
    pick(B);
    pick(C);
    const sent = send();
    expect(held).toHaveLength(2);
    held[1].refuse();
    held[0].save();
    await settle();
    held[2].save();
    expect(await sent).toBe("sent");
    expect(readHarnessCredentialSelection(target)).toMatchObject({
      credentialId: C,
    });
  });
});
