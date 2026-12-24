/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import {
  chooseCodexSubscription,
  codexSubscriptionProblemLabel,
  codexSubscriptionsToChoose,
  healedCodexSubscription,
  replacementCodexSubscription,
  useHealedCodexSubscription,
} from "../codex-subscription-heal";
import {
  readCodexSubscriptionSelection,
  writeCodexSubscriptionSelection,
} from "../codex-subscription-selection";
import {
  createMemoryPaymentApiForTests,
  resetPaymentSelectionStoreForTests,
} from "../payment-selection-store";
import { invalidateCodexPaymentSources } from "../use-codex-payment-source";

jest.mock("@cocalc/frontend/lite", () => ({ lite: false }));
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: { hub: { system: { getCodexPaymentSource: jest.fn() } } },
  },
}));

const getPaymentSource = webapp_client.conat_client.hub.system
  .getCodexPaymentSource as jest.Mock;
const OLD = "00000000-1000-4000-8000-00000000000a";
const NEW = "00000000-1000-4000-8000-00000000000b";
const OTHER = "00000000-1000-4000-8000-00000000000c";
const target = {
  accountId: "00000000-1000-4000-8000-000000000001",
  projectId: "00000000-1000-4000-8000-000000000002",
  threadKey: "00000000-1000-4000-8000-000000000003",
};
const rowKey = `thread:${target.projectId}:${target.threadKey}:codex`;
const selection = (credential_id: string) =>
  ({
    version: 1,
    provider: "codex",
    mode: "credential",
    credential_id,
  }) as const;

// As the server answers: keys and membership are there, and never chosen.
function connected(ids: string[], defaultId?: string) {
  getPaymentSource.mockImplementation(async ({ credential_id, preference }) => {
    const usable = credential_id
      ? ids.includes(credential_id)
      : defaultId != null;
    return {
      source: usable ? "subscription" : "none",
      preference,
      hasSubscription: usable,
      subscriptions: ids.map((id) => ({ id, isDefault: id === defaultId })),
      hasProjectApiKey: true,
      hasAccountApiKey: true,
      hasSiteApiKey: true,
    };
  });
}

let api: ReturnType<typeof createMemoryPaymentApiForTests>;
beforeEach(() => {
  getPaymentSource.mockReset();
  api = createMemoryPaymentApiForTests();
  resetPaymentSelectionStoreForTests(api);
  invalidateCodexPaymentSources();
});

describe("a chosen ChatGPT subscription that is gone", () => {
  it("is known only from a loaded list, and replaced only by the only one", () => {
    const list = (...ids: string[]) =>
      ({ subscriptions: ids.map((id) => ({ id })) }) as any;
    expect(replacementCodexSubscription(OLD, undefined)).toBeUndefined();
    expect(replacementCodexSubscription(OLD, {} as any)).toBeUndefined();
    expect(replacementCodexSubscription(OLD, list())).toBeUndefined();
    expect(replacementCodexSubscription(OLD, list(OLD))).toBeUndefined();
    expect(replacementCodexSubscription(OLD, list(NEW))).toBe(NEW);
    expect(replacementCodexSubscription(OLD, list(NEW, OTHER))).toBeUndefined();
    // Nothing chosen: only if there is no usable default either.
    expect(replacementCodexSubscription(undefined, list(NEW))).toBe(NEW);
    expect(
      replacementCodexSubscription(undefined, {
        ...list(NEW),
        hasSubscription: true,
      }),
    ).toBeUndefined();
  });

  it("is replaced, for every device, by the only one connected", async () => {
    api.rows.set(rowKey, selection(OLD));
    connected([NEW]);
    expect(await healedCodexSubscription(target)).toBe(NEW);
    expect(api.rows.get(rowKey)).toEqual(selection(NEW));
    expect(readCodexSubscriptionSelection(target)).toBe(NEW);
  });

  it("is replaced also when it was the account's default", async () => {
    api.rows.set("default:codex", selection(OLD));
    connected([NEW]);
    expect(await healedCodexSubscription(target)).toBe(NEW);
    expect(api.rows.get(rowKey)).toEqual(selection(NEW));
  });

  it("is replaced in a chat that has no thread yet", async () => {
    const draft = { ...target, threadKey: "" };
    writeCodexSubscriptionSelection({ ...draft, credentialId: OLD });
    connected([NEW]);
    expect(await healedCodexSubscription(draft)).toBe(NEW);
    expect(readCodexSubscriptionSelection(draft)).toBe(NEW);
  });

  it.each([
    ["several are connected", [NEW, OTHER]],
    ["none is connected", []],
  ])("stays, for the person to decide, when %s", async (_, ids) => {
    api.rows.set(rowKey, selection(OLD));
    connected(ids);
    expect(await healedCodexSubscription(target)).toBe(OLD);
    expect(api.rows.get(rowKey)).toEqual(selection(OLD));
  });

  it("does not count as gone when the list cannot be loaded", async () => {
    api.rows.set(rowKey, selection(OLD));
    getPaymentSource.mockRejectedValue(new Error("offline"));
    expect(await healedCodexSubscription(target)).toBe(OLD);
    expect(api.rows.get(rowKey)).toEqual(selection(OLD));
  });

  it("does not go by an earlier list when loading it again fails", async () => {
    api.rows.set(rowKey, selection(OLD));
    // Another chat with the same choice, checked a moment ago.
    const other = { ...target, threadKey: "other-thread" };
    writeCodexSubscriptionSelection({ ...other, credentialId: OLD });
    connected([NEW]);
    expect(await healedCodexSubscription(other)).toBe(NEW);
    getPaymentSource.mockRejectedValue(new Error("offline"));
    expect(await healedCodexSubscription(target)).toBe(OLD);
    expect(api.rows.get(rowKey)).toEqual(selection(OLD));
  });

  it("is not replaced when the chat's own choice could not be loaded", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const setPaymentSelections = jest.fn();
    resetPaymentSelectionStoreForTests({
      ...api,
      getPaymentSelections: async () => {
        throw new Error("offline");
      },
      setPaymentSelections,
    });
    connected([NEW]);
    await healedCodexSubscription(target);
    expect(setPaymentSelections).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps a valid choice among several", async () => {
    api.rows.set(rowKey, selection(OTHER));
    connected([NEW, OTHER], NEW);
    expect(await healedCodexSubscription(target)).toBe(OTHER);
    expect(api.rows.get(rowKey)).toEqual(selection(OTHER));
  });

  it("uses a choice made on another device rather than replacing it", async () => {
    writeCodexSubscriptionSelection({ ...target, credentialId: OLD });
    api.rows.set(rowKey, selection(OTHER));
    connected([OTHER]);
    expect(await healedCodexSubscription(target)).toBe(OTHER);
  });

  it("lets a choice made while checking win", async () => {
    api.rows.set(rowKey, selection(OLD));
    connected([NEW]);
    const answer = getPaymentSource.getMockImplementation()!;
    getPaymentSource.mockImplementation(async (opts) => {
      const result = await answer(opts);
      writeCodexSubscriptionSelection({ ...target, credentialId: OTHER });
      return result;
    });
    expect(await healedCodexSubscription(target)).toBe(OTHER);
    expect(api.rows.get(rowKey)).toEqual(selection(OTHER));
  });
});

describe("the chat on screen", () => {
  const gone = {
    source: "none",
    preference: "subscription",
    hasSubscription: false,
    subscriptions: [{ id: NEW }],
  } as any;
  const props = {
    ...target,
    preference: "subscription",
    credentialId: OLD,
    paymentSource: gone,
    loading: false,
  };

  it("replaces a gone subscription, and says when it is done", async () => {
    api.rows.set(rowKey, selection(OLD));
    connected([NEW]);
    const { result } = renderHook(() => useHealedCodexSubscription(props));
    expect(result.current).toBe(true);
    await waitFor(() => expect(result.current).toBe(false));
    expect(api.rows.get(rowKey)).toEqual(selection(NEW));
  });

  it.each([
    ["the list is loading", { loading: true }],
    ["the list failed to load", { error: "offline" }],
    ["the chat is on Automatic", { preference: "auto" }],
    ["the chat uses the membership", { preference: "site-api-key" }],
    [
      "several are connected",
      {
        paymentSource: { ...gone, subscriptions: [{ id: NEW }, { id: OTHER }] },
      },
    ],
  ])("does nothing while %s", async (_, change) => {
    api.rows.set(rowKey, selection(OLD));
    connected([NEW]);
    const { result } = renderHook(() =>
      useHealedCodexSubscription({ ...props, ...change }),
    );
    await act(async () => {});
    expect(result.current).toBe(false);
    expect(getPaymentSource).not.toHaveBeenCalled();
    expect(api.rows.get(rowKey)).toEqual(selection(OLD));
  });

  it("does not repeat forever when the choice cannot be saved", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    api.rows.set(rowKey, selection(OLD));
    const setPaymentSelections = jest.fn(async () => {
      throw new Error("offline");
    });
    resetPaymentSelectionStoreForTests({ ...api, setPaymentSelections });
    connected([NEW]);
    const { result, rerender } = renderHook(
      (change: object) => useHealedCodexSubscription({ ...props, ...change }),
      { initialProps: {} },
    );
    await waitFor(() => expect(result.current).toBe(false));
    for (let i = 0; i < 3; i++) {
      rerender({ credentialId: NEW });
      rerender({ credentialId: OLD });
      await waitFor(() => expect(result.current).toBe(false));
    }
    expect(setPaymentSelections).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("choosing a subscription for a chat", () => {
  it.each(["auto", "account-api-key", undefined])(
    "changes a chat on %s to that subscription",
    (paymentSource) => {
      const setCodexConfig = jest.fn();
      chooseCodexSubscription({
        ...target,
        credentialId: NEW,
        actions: {
          getCodexConfig: () => ({ model: "m", paymentSource }) as any,
          setCodexConfig,
        },
      });
      expect(api.rows.get(rowKey)).toEqual(selection(NEW));
      expect(setCodexConfig).toHaveBeenCalledWith(target.threadKey, {
        model: "m",
        paymentSource: "subscription",
      });
    },
  );

  it("does not save the subscription in the chat, which others can read", () => {
    const setCodexConfig = jest.fn();
    chooseCodexSubscription({
      ...target,
      credentialId: NEW,
      actions: { getCodexConfig: () => ({}), setCodexConfig },
    });
    expect(JSON.stringify(setCodexConfig.mock.calls)).not.toContain(NEW);
  });

  it("leaves the shared settings alone when they already say ChatGPT", () => {
    const setCodexConfig = jest.fn();
    chooseCodexSubscription({
      ...target,
      credentialId: NEW,
      actions: {
        getCodexConfig: () => ({ paymentSource: "subscription" }),
        setCodexConfig,
      },
    });
    expect(setCodexConfig).not.toHaveBeenCalled();
  });
});

it("says what is wrong, and asks only when there is a choice", () => {
  const none = { source: "none", preference: "subscription" } as any;
  const several = { ...none, subscriptions: [{ id: NEW }, { id: OTHER }] };
  expect(codexSubscriptionProblemLabel(undefined)).toBe("ChatGPT not checked");
  expect(codexSubscriptionProblemLabel(none)).toBe("ChatGPT not connected");
  expect(codexSubscriptionProblemLabel(several)).toBe("Choose ChatGPT plan");
  expect(codexSubscriptionsToChoose(undefined)).toEqual([]);
  expect(codexSubscriptionsToChoose(none)).toEqual([]);
  expect(codexSubscriptionsToChoose(several)).toHaveLength(2);
  expect(
    codexSubscriptionsToChoose({ ...several, preference: "auto" }),
  ).toEqual([]);
});
