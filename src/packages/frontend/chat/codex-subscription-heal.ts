/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Signing out of ChatGPT and in again creates a new subscription with a new
// id. A conversation that chose the old one would stay blocked, so once a
// loaded list shows the chosen one is gone, use the only one left. With
// several, the person chooses. Nothing here ever changes to CoCalc Membership
// or an API key, and a list that failed to load never counts as "gone".

import { useEffect, useRef, useState } from "react";
import type { CodexThreadConfig } from "@cocalc/chat";
import type { CodexPaymentSourceInfo } from "@cocalc/conat/hub/api/system";
import {
  readCodexSubscriptionSelection,
  writeCodexSubscriptionSelection,
} from "./codex-subscription-selection";
import { reconcileCodexConfigWithSiteFundedPolicy } from "./new-thread-funding";
import {
  fetchPaymentSelectionForSend,
  isPaymentSelectionLoaded,
  reloadPaymentSelection,
} from "./payment-selection-store";
import {
  fetchCodexPaymentSourceForSubmit,
  fetchCodexPaymentSourceRecent,
} from "./use-codex-payment-source";

type Target = {
  accountId?: string;
  projectId?: string;
  threadKey?: string;
};

/**
 * The subscription to use instead of the chosen one: set only if the loaded
 * list lacks the chosen one (or, with none chosen, there is no usable default)
 * and exactly one subscription is connected.
 */
export function replacementCodexSubscription(
  credentialId: string | undefined,
  paymentSource: CodexPaymentSourceInfo | undefined,
): string | undefined {
  const subscriptions = paymentSource?.subscriptions;
  if (subscriptions?.length !== 1) return;
  const usable = credentialId
    ? subscriptions[0].id === credentialId
    : paymentSource?.hasSubscription;
  return usable ? undefined : subscriptions[0].id;
}

/** A conversation set to a ChatGPT subscription that is not usable. */
export function codexSubscriptionProblemLabel(
  paymentSource: CodexPaymentSourceInfo | undefined,
): string {
  if (paymentSource == null) return "ChatGPT not checked";
  return paymentSource.subscriptions?.length
    ? "Choose ChatGPT plan"
    : "ChatGPT not connected";
}

/** The subscriptions to offer when the person has to choose one. */
export function codexSubscriptionsToChoose(
  paymentSource: CodexPaymentSourceInfo | undefined,
): NonNullable<CodexPaymentSourceInfo["subscriptions"]> {
  return paymentSource?.source === "none" &&
    paymentSource.preference === "subscription"
    ? (paymentSource.subscriptions ?? [])
    : [];
}

/**
 * The subscription that pays for the conversation's next turn, replacing (and
 * saving the replacement for) one that is gone. If the list cannot be loaded,
 * the choice stays and the host decides. Throws only if the person's own last
 * choice could not be saved.
 */
export async function healedCodexSubscription(
  target: Target,
): Promise<string | undefined> {
  // Use the latest choice, which may have been made on another device.
  await fetchPaymentSelectionForSend(target);
  return await replaceGoneSubscription(target);
}

async function replaceGoneSubscription(
  target: Target,
): Promise<string | undefined> {
  const { accountId, projectId, threadKey } = target;
  const credentialId = readCodexSubscriptionSelection(target);
  if (!accountId || !projectId || !isPaymentSelectionLoaded(target))
    return credentialId;
  const query = {
    projectId,
    preference: "subscription" as const,
    credentialId,
  };
  try {
    const recent = await fetchCodexPaymentSourceRecent(query);
    if (recent && recent.source === "subscription") return credentialId;
    // Confirm with a fresh list: another one may have been connected just now.
    const next = replacementCodexSubscription(
      credentialId,
      await fetchCodexPaymentSourceForSubmit(query),
    );
    const current = readCodexSubscriptionSelection(target);
    // Chosen by the person meanwhile: that wins.
    if (!next || current !== credentialId) return current;
    writeCodexSubscriptionSelection({
      accountId,
      projectId,
      threadKey,
      credentialId: next,
      automatic: true,
    });
    return next;
  } catch {
    return credentialId;
  }
}

/**
 * Replaces a gone subscription of the conversation on screen. True while that
 * is being worked out, so the page can wait instead of showing a problem.
 */
export function useHealedCodexSubscription({
  accountId,
  projectId,
  threadKey,
  preference,
  credentialId,
  paymentSource,
  loading,
  error,
}: Target & {
  preference: string;
  credentialId?: string;
  paymentSource?: CodexPaymentSourceInfo;
  loading: boolean;
  error?: string;
}): boolean {
  const next =
    accountId && preference === "subscription" && !loading && !error
      ? replacementCodexSubscription(credentialId, paymentSource)
      : undefined;
  const key = next
    ? [accountId, projectId, threadKey, credentialId, next].join(":")
    : "";
  const [finished, setFinished] = useState("");
  // Once each, so a choice the server cannot save does not repeat forever.
  const tried = useRef(new Set<string>());
  useEffect(() => {
    if (!key) return;
    if (tried.current.has(key)) {
      setFinished(key);
      return;
    }
    tried.current.add(key);
    void (async () => {
      const target = { accountId, projectId, threadKey };
      await reloadPaymentSelection(target);
      await replaceGoneSubscription(target);
      setFinished(key);
    })();
  }, [key]);
  return !!key && finished !== key;
}

/**
 * Pay for a conversation with this subscription: the one the person just
 * signed in to, or picked. The subscription is saved for their account only;
 * that the conversation uses ChatGPT is shared, as when picked in the menu.
 */
export function chooseCodexSubscription({
  actions,
  accountId,
  projectId,
  threadKey,
  credentialId,
  paymentSource,
}: {
  actions?: {
    getCodexConfig?: (
      threadKey?: string,
    ) => Partial<CodexThreadConfig> | undefined;
    setCodexConfig?: (
      threadKey: string,
      config: Partial<CodexThreadConfig>,
    ) => void;
  };
  accountId?: string;
  projectId?: string;
  threadKey?: string;
  credentialId: string;
  paymentSource?: CodexPaymentSourceInfo;
}): void {
  if (!accountId || !projectId || !threadKey) return;
  writeCodexSubscriptionSelection({
    accountId,
    projectId,
    threadKey,
    credentialId,
  });
  const config = actions?.getCodexConfig?.(threadKey);
  if (config?.paymentSource === "subscription") return;
  actions?.setCodexConfig?.(threadKey, {
    // Like the menu: a conversation that ran on the membership keeps its model.
    ...(config?.paymentSource === "site-api-key"
      ? reconcileCodexConfigWithSiteFundedPolicy({ config, paymentSource })
      : config),
    paymentSource: "subscription",
  });
}
