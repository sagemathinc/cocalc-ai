/** @jest-environment jsdom */

// A message sent in a chat whose ChatGPT subscription is gone: which one the
// turn is sent with. Never another payment source.

import { redux } from "@cocalc/frontend/app-framework";
import {
  processAcpLLM,
  resendCanceledAcpTurn,
  resetAcpApiStateForTests,
} from "../acp-api";
import {
  createMemoryPaymentApiForTests,
  holdSavesForTests,
  resetPaymentSelectionStoreForTests,
} from "../payment-selection-store";
import {
  readCodexSubscriptionSelection,
  writeCodexSubscriptionSelection,
} from "../codex-subscription-selection";
import { invalidateCodexPaymentSources } from "../use-codex-payment-source";

const mockStreamAcp = jest.fn();
const mockControlAcp = jest.fn();
const mockGetPaymentSource = jest.fn();

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      streamAcp: (...args: any[]) => mockStreamAcp(...args),
      steerAcp: (...args: any[]) => mockStreamAcp(...args),
      controlAcp: (...args: any[]) => mockControlAcp(...args),
      getProjectHostAcpBearer: async () => "",
      hub: {
        system: {
          getCodexPaymentSource: (...args: any[]) =>
            mockGetPaymentSource(...args),
        },
        projects: {
          getCodexCredentialSelectionCapability: async () => ({ version: 2 }),
        },
      },
    },
  },
}));

const accountId = "00000000-1000-4000-8000-000000000001";
const projectId = "00000000-1000-4000-8000-000000000002";
const threadId = "00000000-1000-4000-8000-000000000003";
const OLD = "00000000-1000-4000-8000-00000000000a";
const NEW = "00000000-1000-4000-8000-00000000000b";
const OTHER = "00000000-1000-4000-8000-00000000000c";
const rowKey = `thread:${projectId}:${threadId}:codex`;

let api: ReturnType<typeof createMemoryPaymentApiForTests>;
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
  const getStore = redux.getStore.bind(redux);
  jest.spyOn(redux, "getStore").mockImplementation(((name: string) =>
    name === "account"
      ? {
          get: (key: string) => (key === "account_id" ? accountId : undefined),
          getIn: () => undefined,
        }
      : getStore(name as any)) as any);
  mockStreamAcp.mockImplementation(async () =>
    (async function* () {
      yield { seq: 0, type: "status", state: "queued" };
    })(),
  );
  mockControlAcp.mockResolvedValue({ ok: true });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  resetAcpApiStateForTests();
});

function connected(...ids: string[]) {
  mockGetPaymentSource.mockImplementation(async ({ credential_id }) => ({
    source: ids.includes(credential_id) ? "subscription" : "none",
    preference: "subscription",
    hasSubscription: ids.includes(credential_id),
    subscriptions: ids.map((id) => ({ id })),
    hasAccountApiKey: true,
    hasSiteApiKey: true,
  }));
}

function chat(paymentSource: string) {
  const acpState: any = {
    set: () => acpState,
    delete: () => acpState,
    get: () => undefined,
  };
  const actions: any = {
    syncdb: {
      commit: jest.fn(),
      set: jest.fn(),
      save: jest.fn(async () => {}),
    },
    store: {
      get: (key: string) =>
        ({ project_id: projectId, path: "x.chat", acpState })[key],
      setState: jest.fn(),
    },
    chatStreams: new Set(),
    getAllMessages: () => new Map(),
    getThreadMetadata: () => ({}),
    getMessagesInThread: () => [],
    getCodexConfig: () => ({ model: "gpt-5.4", paymentSource }),
    sendReply: jest.fn(),
  };
  const message: any = {
    event: "chat",
    sender_id: accountId,
    date: new Date(12345),
    message_id: "user-msg",
    thread_id: threadId,
    history: [{ author_id: accountId, content: "hello", date: "2026-01-01" }],
  };
  return { actions, message };
}

async function sentConfig(paymentSource = "subscription", opts = {}) {
  await processAcpLLM({
    ...chat(paymentSource),
    model: "codex-agent",
    input: "hello",
    ...opts,
  });
  expect(mockStreamAcp).toHaveBeenCalledTimes(1);
  return mockStreamAcp.mock.calls[0][0].config;
}

it("is sent with the only subscription connected now", async () => {
  connected(NEW);
  expect(await sentConfig()).toMatchObject({
    paymentSource: "subscription-credential",
    credentialId: NEW,
  });
  expect(api.rows.get(rowKey)).toMatchObject({ credential_id: NEW });
});

it("keeps the choice, and ChatGPT, when several are connected", async () => {
  connected(NEW, OTHER);
  expect(await sentConfig()).toMatchObject({
    paymentSource: "subscription-credential",
    credentialId: OLD,
  });
});

it("keeps the choice, and is sent, when the list cannot be loaded", async () => {
  mockGetPaymentSource.mockRejectedValue(new Error("offline"));
  expect(await sentConfig()).toMatchObject({
    paymentSource: "subscription-credential",
    credentialId: OLD,
  });
});

it("leaves a chat on Automatic alone", async () => {
  connected(NEW);
  const config = await sentConfig("auto");
  expect(config).toMatchObject({ paymentSource: "auto" });
  expect(config).not.toHaveProperty("credentialId");
  expect(mockGetPaymentSource).not.toHaveBeenCalled();
  expect(api.rows.get(rowKey)).toMatchObject({ credential_id: OLD });
});

it("is sent again with the only subscription connected now", async () => {
  connected(NEW);
  await resendCanceledAcpTurn({
    ...chat("subscription"),
    useCurrentPayment: true,
  });
  expect(mockControlAcp).toHaveBeenCalledWith(
    expect.objectContaining({
      payment_recovery: { payment_source: "subscription", credential_id: NEW },
    }),
  );
});

// The old subscription is still connected, and the person just chose another
// one here. The server has not saved that yet, so it still answers with the old.
describe("sent while the choice is being saved", () => {
  const target = { accountId, projectId, threadKey: threadId };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  async function chooseNew() {
    connected(OLD, NEW);
    readCodexSubscriptionSelection(target);
    await settle();
    expect(readCodexSubscriptionSelection(target)).toBe(OLD);
    const held = holdSavesForTests(api);
    writeCodexSubscriptionSelection({ ...target, credentialId: NEW });
    return held;
  }

  it("waits for it, and is sent with the new one", async () => {
    const held = await chooseNew();
    const sent = sentConfig();
    await settle();
    expect(api.rows.get(rowKey)).toMatchObject({ credential_id: OLD });
    expect(mockStreamAcp).not.toHaveBeenCalled();
    held[0].save();
    expect(await sent).toMatchObject({ credentialId: NEW });
  });

  it("is not sent if the server refuses it, and says so", async () => {
    const held = await chooseNew();
    const { actions, message } = chat("subscription");
    const send = () =>
      processAcpLLM({ actions, message, model: "codex-agent", input: "hello" });
    const sent = send();
    await settle();
    held[0].refuse();
    await sent;
    expect(mockStreamAcp).not.toHaveBeenCalled();
    expect(actions.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({
        reply: expect.stringContaining("could not be saved"),
      }),
    );
    // Told once. The chat shows what the server has, and can be used.
    readCodexSubscriptionSelection(target);
    await settle();
    expect(readCodexSubscriptionSelection(target)).toBe(OLD);
    await send();
    expect(mockStreamAcp.mock.calls[0][0].config.credentialId).toBe(OLD);
  });

  it("is not sent either if it was refused before", async () => {
    const held = await chooseNew();
    held[0].refuse();
    await settle();
    const { actions, message } = chat("subscription");
    await processAcpLLM({
      actions,
      message,
      model: "codex-agent",
      input: "hello",
    });
    expect(mockStreamAcp).not.toHaveBeenCalled();
    expect(actions.sendReply).toHaveBeenCalledTimes(1);
  });

  it("waits too when a canceled message is sent again", async () => {
    const held = await chooseNew();
    const sent = resendCanceledAcpTurn({
      ...chat("subscription"),
      useCurrentPayment: true,
    });
    await settle();
    expect(mockControlAcp).not.toHaveBeenCalled();
    held[0].save();
    await sent;
    expect(mockControlAcp.mock.calls[0][0].payment_recovery).toEqual({
      payment_source: "subscription",
      credential_id: NEW,
    });
  });

  it("does not fall back to the default in a chat that is new", async () => {
    const held = await chooseNew();
    held[0].save();
    api.rows.clear();
    resetPaymentSelectionStoreForTests(api);
    writeCodexSubscriptionSelection({ ...target, credentialId: NEW });
    const sent = sentConfig();
    await settle();
    expect(mockStreamAcp).not.toHaveBeenCalled();
    held[1].save();
    expect(await sent).toMatchObject({ credentialId: NEW });
  });
});
