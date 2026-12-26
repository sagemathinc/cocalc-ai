/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Alert, Button, Space } from "antd";
import { useRef, useState } from "react";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { ClaudeSubscriptionConnect } from "./claude-subscription-connect";
import { claudeSubscriptionName } from "@cocalc/frontend/agents/claude-credential-options";
import { field } from "./access";
import { useClaudeCredential } from "./claude-payment-status";
import { newest_content } from "./utils";
import {
  readHarnessCredentialSelection,
  writeHarnessCredentialSelection,
} from "./harness-credential-selection";

/**
 * Whether a failed Claude turn failed because its subscription sign-in
 * expired: Claude Code reports "Failed to authenticate: OAuth session expired
 * and could not be refreshed", and CoCalc's own guidance for ACP sign-in
 * errors asks to reconnect the subscription.
 */
export function isClaudeSignInExpired(text: string): boolean {
  const value = `${text ?? ""}`;
  return (
    (/Failed to authenticate\b/i.test(value) &&
      /\b(OAuth|token|expired|refresh|sign[- ]?in|log[- ]?in)/i.test(value)) ||
    /reconnect your Claude subscription/i.test(value)
  );
}

/**
 * Whether the host queued a continuation of this failed turn (its "System
 * recovery" message answers the turn's own; lite/hub/acp/index.ts): then the
 * turn resumes by itself after a new sign-in, and sending the request again
 * could do its work twice.
 */
export function claudeTurnResumesItself(
  thread: Iterable<unknown> | undefined,
  messageId: string | undefined,
): boolean {
  if (!messageId) return false;
  for (const row of thread ?? []) {
    if (field<string>(row as any, "parent_message_id") !== messageId) continue;
    const text = `${newest_content(row as any) ?? ""}`;
    if (/^System recovery: /.test(text)) return true;
  }
  return false;
}

/** The thread's Claude subscription credential, if it uses one. */
export function useClaudeSubscriptionCredentialId(
  projectId: string | undefined,
  threadKey: string | undefined,
): string | undefined {
  const accountId = useTypedRedux("account", "account_id");
  if (!projectId || !threadKey) return;
  const selection = readHarnessCredentialSelection({
    accountId,
    projectId,
    threadKey,
  });
  return selection?.mode === "account-subscription"
    ? selection.credentialId
    : undefined;
}

export function ClaudeSignInRecovery({
  projectId,
  threadKey,
  credentialId,
  details,
  onRetry,
  resumesItself,
}: {
  projectId: string;
  threadKey: string;
  credentialId: string;
  details: string;
  // Resend the failed request; omitted when it cannot be retried.
  onRetry?: () => Promise<void>;
  /** The host continues this turn by itself once reconnected. */
  resumesItself?: () => boolean;
}) {
  const accountId = useTypedRedux("account", "account_id");
  const [reconnected, setReconnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState("");
  const row = useClaudeCredential(credentialId);
  const name = row ? claudeSubscriptionName(row) : undefined;
  const resumes = reconnected && !!resumesItself?.();
  async function retry() {
    if (!onRetry || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await onRetry();
    } catch {
      setError("We couldn't retry this request. Please send it again.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  return (
    <Alert
      type="warning"
      showIcon
      title={
        name
          ? `Claude refused the sign-in of ${name}.`
          : "Your Claude sign-in expired."
      }
      description={
        <Space orientation="vertical" style={{ width: "100%" }}>
          <div role="status" aria-live="polite">
            {resumes
              ? "Claude is reconnected. This conversation resumes on its own in about a minute."
              : reconnected
                ? onRetry
                  ? "Claude is reconnected. Your original request is ready to retry."
                  : "Claude is reconnected. Send your request again."
                : "Reconnect your Claude subscription to continue."}
          </div>
          {!reconnected && (
            <ClaudeSubscriptionConnect
              compact
              reconnectOnly
              hasConnection
              projectId={projectId}
              reconnectCredentialId={credentialId}
              onConnected={(connectedId) => {
                const current = readHarnessCredentialSelection({
                  accountId,
                  projectId,
                  threadKey,
                });
                writeHarnessCredentialSelection({
                  accountId,
                  projectId,
                  threadKey,
                  credential: {
                    version: 1,
                    provider: "anthropic",
                    mode: "account-subscription",
                    credentialId: connectedId,
                    ...(current?.mode === "account-subscription" &&
                    current.claudeAiConnectors === false
                      ? { claudeAiConnectors: false }
                      : {}),
                  },
                });
                setReconnected(true);
              }}
            />
          )}
          {reconnected && !resumes && onRetry && (
            <Button type="primary" loading={busy} onClick={() => void retry()}>
              Retry request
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
