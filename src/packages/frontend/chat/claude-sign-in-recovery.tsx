/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Alert, Button, Space } from "antd";
import { useRef, useState } from "react";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { requestAgentSettings } from "./agent-settings-request";
import { ClaudeSubscriptionConnect } from "./claude-subscription-connect";
import {
  readHarnessCredentialSelection,
  writeHarnessCredentialSelection,
} from "./harness-credential-selection";
import { reloadPaymentSelection } from "./payment-selection-store";

/**
 * Whether a failed Claude turn failed because of its sign-in: Claude Code
 * reports "Failed to authenticate: OAuth session expired and could not be
 * refreshed", CoCalc's own guidance for ACP sign-in errors asks to reconnect
 * the subscription, and so does its check before each message once the hub
 * says that the credential is gone.
 */
export function isClaudeSignInExpired(text: string): boolean {
  const value = `${text ?? ""}`;
  return (
    (/Failed to authenticate\b/i.test(value) &&
      /\b(OAuth|token|expired|refresh|sign[- ]?in|log[- ]?in)/i.test(value)) ||
    /reconnect your Claude subscription/i.test(value) ||
    /Claude sign-in selected for this chat was removed/i.test(value)
  );
}

type Outcome =
  // The chat still uses the subscription that was just reconnected.
  | { kind: "ready"; credentialId: string }
  // The chat uses something else by now: left alone.
  | { kind: "switched" }
  // What the chat uses now could not be read.
  | { kind: "unchecked" };

export function ClaudeSignInRecovery({
  projectId,
  threadKey,
  credentialId,
  own,
  readOnly,
  details,
  onRetry,
}: {
  projectId: string;
  threadKey: string;
  // The subscription this very request was sent with, only when that is known
  // (claude-turn-credential.ts). Never the one selected now: that may be
  // another one, and reconnecting it would not help.
  credentialId?: string;
  // The viewer sent the failed request.
  own: boolean;
  readOnly?: boolean;
  details: string;
  // Resend the failed request; omitted when it cannot be retried.
  onRetry?: () => Promise<void>;
}) {
  const accountId = useTypedRedux("account", "account_id");
  const [outcome, setOutcome] = useState<Outcome>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState("");
  const known = own && !readOnly ? credentialId : undefined;

  // What the chat uses now, asked of the server: it may have been changed
  // during the sign-in, also on another device.
  async function currentSelection() {
    const conversation = { accountId, projectId, threadKey };
    const answered = await reloadPaymentSelection({
      ...conversation,
      provider: "claude-code",
    });
    return {
      answered,
      selection: readHarnessCredentialSelection(conversation),
    };
  }

  async function connected(connectedId: string) {
    const { answered, selection } = await currentSelection();
    if (!answered) {
      setOutcome({ kind: "unchecked" });
      return;
    }
    if (
      selection?.mode !== "account-subscription" ||
      (selection.credentialId !== known &&
        selection.credentialId !== connectedId)
    ) {
      setOutcome({ kind: "switched" });
      return;
    }
    // Signing in may give a new subscription, when the old one is gone.
    if (selection.credentialId !== connectedId)
      writeHarnessCredentialSelection({
        accountId,
        projectId,
        threadKey,
        credential: { ...selection, credentialId: connectedId },
      });
    setOutcome({ kind: "ready", credentialId: connectedId });
  }

  async function retry() {
    if (!onRetry || busyRef.current || outcome?.kind !== "ready") return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const { answered, selection } = await currentSelection();
      if (!answered) {
        setOutcome({ kind: "unchecked" });
        return;
      }
      if (
        selection?.mode !== "account-subscription" ||
        selection.credentialId !== outcome.credentialId
      ) {
        setOutcome({ kind: "switched" });
        return;
      }
      await onRetry();
    } catch {
      setError("We couldn't retry this request. Please send it again.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function status(): string {
    switch (outcome?.kind) {
      case "ready":
        return onRetry
          ? "Claude is reconnected. Your original request is ready to retry."
          : "Claude is reconnected. Send your request again.";
      case "switched":
        return "Claude is reconnected. This chat now uses a different Claude credential, and that was not changed. Send your request again if you still need it.";
      case "unchecked":
        return "Claude is reconnected. We couldn't check which Claude credential this chat uses now. Check the agent settings, then send your request again.";
    }
    if (known)
      return "Reconnect the Claude subscription this request was sent with to continue.";
    return own
      ? "Check in the agent settings which Claude connection this chat uses, and reconnect it if needed. Then send your request again."
      : "The Claude connection used for this request needs a new sign-in by the person it belongs to.";
  }

  return (
    <Alert
      type="warning"
      showIcon
      title={
        own ? "Claude needs you to sign in again." : "Claude needs a sign-in."
      }
      description={
        <Space orientation="vertical" style={{ width: "100%" }}>
          <div role="status" aria-live="polite">
            {status()}
          </div>
          {known && !outcome && (
            <ClaudeSubscriptionConnect
              compact
              reconnectOnly
              hasConnection
              projectId={projectId}
              reconnectCredentialId={known}
              onConnected={connected}
            />
          )}
          {outcome?.kind === "ready" && onRetry && (
            <Button type="primary" loading={busy} onClick={() => void retry()}>
              Retry request
            </Button>
          )}
          {own && !readOnly && (!known || outcome?.kind === "unchecked") && (
            <Button
              aria-haspopup="dialog"
              onClick={() =>
                setError(
                  requestAgentSettings(projectId, threadKey)
                    ? ""
                    : "The agent settings are not shown here. Open this chat, then its agent settings.",
                )
              }
            >
              Open agent settings
            </Button>
          )}
          {error && <div role="alert">{error}</div>}
          <details>
            <summary>Technical details</summary>
            <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {details}
            </pre>
          </details>
        </Space>
      }
    />
  );
}
