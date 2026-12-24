/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Which Claude credential pays for a conversation, for the signed-in account.
// Stored on the server (see payment-selection-store), so every device sees the
// same choice. A conversation with no choice follows the account default.

import type { AcpHarnessCredential } from "@cocalc/util/ai/runtime";
import {
  claudePoolSelection,
  harnessCredentialFromSelection,
  selectionFromHarnessCredential,
  type ClaudePaymentSelection,
} from "@cocalc/util/ai/agent-payment-selection";
import {
  PAYMENT_SELECTION_EVENT,
  readPaymentDefault,
  readPaymentSelection,
  isPaymentDefaultPending,
  setPaymentDefault,
  writePaymentSelection,
} from "./payment-selection-store";

export const HARNESS_CREDENTIAL_SELECTION_EVENT = PAYMENT_SELECTION_EVENT;

export function readHarnessCredentialSelection({
  accountId,
  projectId,
  threadKey,
  forNewAgent = false,
}: {
  accountId?: string;
  projectId?: string;
  threadKey?: string;
  forNewAgent?: boolean;
}): AcpHarnessCredential | undefined {
  if (!accountId) return;
  if (!projectId && !forNewAgent) return;
  const stored = projectId
    ? (readPaymentSelection({
        accountId,
        projectId,
        threadKey,
        provider: "claude-code",
      }) as ClaudePaymentSelection | undefined)
    : undefined;
  const fallback = readPaymentDefault({
    accountId,
    provider: "claude-code",
  }) as ClaudePaymentSelection | undefined;
  // A new agent with nothing chosen yet has no preselected credential.
  if (forNewAgent && !stored && !fallback) return;
  return harnessCredentialFromSelection(stored, fallback);
}

/** Auto, if this conversation (or the account default it follows) uses it:
 * then readHarnessCredentialSelection is undefined, since the host picks a
 * subscription for each turn. */
export function readClaudePoolSelection({
  accountId,
  projectId,
  threadKey,
  forNewAgent = false,
}: {
  accountId?: string;
  projectId?: string;
  threadKey?: string;
  forNewAgent?: boolean;
}): Extract<ClaudePaymentSelection, { mode: "subscription-pool" }> | undefined {
  if (!accountId) return;
  if (!projectId && !forNewAgent) return;
  const stored = projectId
    ? (readPaymentSelection({
        accountId,
        projectId,
        threadKey,
        provider: "claude-code",
      }) as ClaudePaymentSelection | undefined)
    : undefined;
  const fallback = readPaymentDefault({
    accountId,
    provider: "claude-code",
  }) as ClaudePaymentSelection | undefined;
  return claudePoolSelection(stored, fallback);
}

/** Pay for this conversation with Auto. */
export function writeClaudePoolSelection({
  accountId,
  projectId,
  threadKey,
  connectors = true,
}: {
  accountId?: string;
  projectId: string;
  threadKey: string;
  connectors?: boolean;
}): void {
  writeClaudeSelection({
    accountId,
    projectId,
    threadKey,
    selection: {
      version: 1,
      provider: "claude-code",
      mode: "subscription-pool",
      ...(connectors ? {} : { claude_ai_connectors: false as const }),
    },
  });
}

export function writeHarnessCredentialSelection({
  accountId,
  projectId,
  threadKey,
  credential,
  automatic,
}: {
  accountId?: string;
  projectId: string;
  threadKey: string;
  credential: AcpHarnessCredential;
  /** Not chosen by the person. */
  automatic?: boolean;
}): void {
  writeClaudeSelection({
    accountId,
    projectId,
    threadKey,
    selection: selectionFromHarnessCredential(credential),
    automatic,
  });
}

function writeClaudeSelection({
  accountId,
  projectId,
  threadKey,
  selection,
  automatic,
}: {
  accountId?: string;
  projectId: string;
  threadKey: string;
  selection: ClaudePaymentSelection;
  automatic?: boolean;
}): void {
  const fallback = readPaymentDefault({ accountId, provider: "claude-code" });
  // The first credential chosen becomes the account default, so agents that
  // follow the default have one; later choices never change it implicitly.
  if (fallback == null) {
    void writePaymentSelection({
      accountId,
      projectId,
      threadKey,
      provider: "claude-code",
      selection: null,
      automatic,
    });
    // Last, so that saving the line above doesn't count as saving the choice.
    void setPaymentDefault({
      accountId,
      provider: "claude-code",
      selection,
      onlyIfAbsent: true,
      ...(automatic ? {} : { chosenIn: { projectId, threadKey } }),
    });
    return;
  }
  // Choosing what the account default already is keeps following the
  // default, so changing the default later moves this agent too. Not while the
  // default is being saved: if that is refused, there is nothing to follow.
  const followsDefault =
    !isPaymentDefaultPending() &&
    JSON.stringify(fallback) === JSON.stringify(selection);
  void writePaymentSelection({
    accountId,
    projectId,
    threadKey,
    provider: "claude-code",
    selection: followsDefault ? null : selection,
    automatic,
  });
}
