import { Button, Popover, Progress, Typography } from "antd";
import { MembershipAIAllowance } from "./membership-ai-allowance";
import { useEffect, useRef, useState } from "react";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { TimeAgo } from "@cocalc/frontend/components/time-ago";
import {
  CLAUDE_USAGE_METADATA_KEY,
  claudeSubscriptionUsage,
} from "@cocalc/util/ai/claude-usage";
import type { ExternalCredentialInfo } from "@cocalc/conat/hub/api/system";
import { claudeSubscriptionName } from "@cocalc/frontend/agents/claude-credential-options";
import {
  HARNESS_CREDENTIAL_SELECTION_EVENT,
  readClaudePoolSelection,
  readHarnessCredentialSelection,
} from "./harness-credential-selection";
import {
  CLAUDE_POOL_LABEL,
  CLAUDE_POOL_VALUE,
  ClaudePoolForecast,
  claudePoolSummary,
} from "./claude-pool";
import { KeyboardBoundary } from "@cocalc/frontend/keyboard/boundary";
import { ClaudeUsageLimitWarning } from "./claude-credential-list";
import {
  ClaudeSignInRefusedCount,
  ClaudeSignInRefusedNote,
} from "./claude-sign-in-refused";
import { DocsLink } from "@cocalc/frontend/docs/link";
import {
  SHARING_DOCS_SLUG,
  claudeSubscriptionSharingRisk,
} from "./claude-subscription-sharing";
import { lite } from "@cocalc/frontend/lite";

import { LITE_CLAUDE_DESCRIPTION, LITE_CLAUDE_LABEL } from "./lite-claude";
export { LITE_CLAUDE_DESCRIPTION, LITE_CLAUDE_LABEL };

const CLAUDE_CREDENTIALS_EVENT = "cocalc:claude-credentials";
const CLAUDE_CREDENTIALS_MAX_AGE_MS = 60_000;
let claudeCredentials:
  | { at: number; promise: Promise<ExternalCredentialInfo[]> }
  | undefined;

/**
 * The account's Claude credentials (one list call, shared by every footer),
 * reused for a minute unless fresh is asked for.
 */
export function listClaudeCredentials(
  fresh = false,
): Promise<ExternalCredentialInfo[]> {
  if (
    fresh ||
    !claudeCredentials ||
    Date.now() - claudeCredentials.at > CLAUDE_CREDENTIALS_MAX_AGE_MS
  ) {
    const promise = webapp_client.conat_client.hub.system
      .listExternalCredentials({ provider: "anthropic", scope: "account" })
      .catch((err) => {
        if (claudeCredentials?.promise === promise)
          claudeCredentials = undefined;
        throw err;
      });
    claudeCredentials = { at: Date.now(), promise };
    void promise.then(
      () => window.dispatchEvent(new Event(CLAUDE_CREDENTIALS_EVENT)),
      () => {},
    );
  }
  return claudeCredentials.promise;
}

/** Settings changed the list (connect, rename, disconnect): show it at once. */
export function setClaudeCredentials(rows: ExternalCredentialInfo[]): void {
  claudeCredentials = { at: Date.now(), promise: Promise.resolve(rows) };
  window.dispatchEvent(new Event(CLAUDE_CREDENTIALS_EVENT));
}

/** Called whenever the shared list changes (a reload, or an edit in settings). */
export function onClaudeCredentialsChanged(listener: () => void): () => void {
  window.addEventListener(CLAUDE_CREDENTIALS_EVENT, listener);
  return () => window.removeEventListener(CLAUDE_CREDENTIALS_EVENT, listener);
}

export function clearClaudeCredentialsForTests(): void {
  claudeCredentials = undefined;
}

// The selected account credential's row, kept current as the list changes.
export function useClaudeCredential(
  credentialId: string | undefined,
): ExternalCredentialInfo | undefined {
  const [row, setRow] = useState<ExternalCredentialInfo>();
  useEffect(() => {
    // Never show another credential's name while (or if) this one loads.
    setRow(undefined);
    if (!credentialId) return;
    let active = true;
    const load = () =>
      void listClaudeCredentials()
        .then((rows) => {
          if (active)
            setRow(
              rows.find(({ id, revoked }) => id === credentialId && !revoked),
            );
        })
        .catch(() => {});
    load();
    window.addEventListener(CLAUDE_CREDENTIALS_EVENT, load);
    return () => {
      active = false;
      window.removeEventListener(CLAUDE_CREDENTIALS_EVENT, load);
    };
  }, [credentialId]);
  // Synchronous guard: the render right after a switch still holds the old
  // row until the effect clears it.
  return row?.id === credentialId ? row : undefined;
}

/**
 * The footer name of a payment source: a subscription's own name (its label,
 * else plan and email), an API key's label, else the generic kind.
 */
export function claudePaymentName(
  mode: string | undefined,
  row: ExternalCredentialInfo | undefined,
): string {
  const label = claudePaymentLabel(mode);
  if (!row) return label;
  if (mode === "account-subscription") return claudeSubscriptionName(row, true);
  const named = `${row.metadata?.label ?? ""}`.trim();
  return mode === "account-api-key" && named ? named : label;
}

export function claudePaymentLabel(mode: string | undefined): string {
  if (mode === CLAUDE_POOL_VALUE) return CLAUDE_POOL_LABEL;
  return mode === "account-subscription"
    ? "Claude subscription"
    : mode === "account-api-key"
      ? "Account API key"
      : mode === "site-funded"
        ? "CoCalc Membership"
        : "Project API key";
}

// The short label of the payment source selected for a thread.
export function useClaudePaymentLabel(
  projectId: string | undefined,
  threadKey: string | undefined,
): string | undefined {
  const accountId = useTypedRedux("account", "account_id");
  const [, setVersion] = useState(0);
  useEffect(() => {
    const update = () => setVersion((value) => value + 1);
    window.addEventListener(HARNESS_CREDENTIAL_SELECTION_EVENT, update);
    window.addEventListener("storage", update);
    return () => {
      window.removeEventListener(HARNESS_CREDENTIAL_SELECTION_EVENT, update);
      window.removeEventListener("storage", update);
    };
  }, []);
  const selection =
    projectId && threadKey
      ? readHarnessCredentialSelection({ accountId, projectId, threadKey })
      : undefined;
  const row = useClaudeCredential(
    selection?.mode === "account-subscription" ||
      selection?.mode === "account-api-key"
      ? selection.credentialId
      : undefined,
  );
  if (!projectId || !threadKey) return undefined;
  if (lite) return LITE_CLAUDE_LABEL;
  if (readClaudePoolSelection({ accountId, projectId, threadKey }))
    return CLAUDE_POOL_LABEL;
  return claudePaymentName(selection?.mode, row);
}

export function ClaudePaymentStatus({
  projectId,
  threadKey,
  onConfigure,
}: {
  projectId: string;
  threadKey: string;
  onConfigure: () => void;
}) {
  const accountId = useTypedRedux("account", "account_id");
  // subscribed, so a collaborator added or removed, or the site settings
  // loading, updates the help link
  useTypedRedux("projects", "project_map");
  useTypedRedux("customize", "_is_configured");
  const [, setVersion] = useState(0);
  useEffect(() => {
    const update = () => setVersion((value) => value + 1);
    window.addEventListener(HARNESS_CREDENTIAL_SELECTION_EVENT, update);
    window.addEventListener("storage", update);
    return () => {
      window.removeEventListener(HARNESS_CREDENTIAL_SELECTION_EVENT, update);
      window.removeEventListener("storage", update);
    };
  }, []);
  const credential = readHarnessCredentialSelection({
    accountId,
    projectId,
    threadKey,
  });
  const credentialId =
    credential?.mode === "account-subscription" ||
    credential?.mode === "account-api-key"
      ? credential.credentialId
      : undefined;
  const pool = !!readClaudePoolSelection({ accountId, projectId, threadKey });
  if (lite) return <LitePaymentStatus onConfigure={onConfigure} />;
  const sharedProject =
    (pool || credential?.mode === "account-subscription") &&
    claudeSubscriptionSharingRisk({ accountId, projectId }).show;
  return (
    <PaymentStatus
      key={JSON.stringify([accountId, projectId, credential, pool])}
      credentialId={credentialId}
      mode={pool ? CLAUDE_POOL_VALUE : (credential?.mode ?? "project-secret")}
      onConfigure={onConfigure}
      sharedProjectHelp={sharedProject ? projectId : undefined}
    />
  );
}

/** A link to the docs about using a subscription in a shared project. */
function SharedProjectHelp({ projectId }: { projectId: string }) {
  return (
    <div style={{ marginTop: 8 }}>
      <DocsLink projectId={projectId} slug={SHARING_DOCS_SLUG}>
        Using your subscription in a shared project
      </DocsLink>
    </div>
  );
}

function LitePaymentStatus({ onConfigure }: { onConfigure: () => void }) {
  return (
    <Popover
      trigger={["hover", "focus"]}
      content={
        <div style={{ width: 290, maxWidth: "calc(100vw - 48px)" }}>
          <Typography.Text strong>{LITE_CLAUDE_LABEL}</Typography.Text>
          <p style={{ margin: "8px 0 0" }}>{LITE_CLAUDE_DESCRIPTION}</p>
        </div>
      }
    >
      <Button
        type="text"
        size="small"
        onClick={onConfigure}
        aria-label={`${LITE_CLAUDE_LABEL}: Claude settings`}
        aria-haspopup="dialog"
      >
        {LITE_CLAUDE_LABEL}
      </Button>
    </Popover>
  );
}

function PaymentStatus({
  credentialId,
  mode,
  onConfigure,
  sharedProjectHelp,
}: {
  credentialId?: string;
  mode: string;
  onConfigure: () => void;
  /** The project id, when the shared-project docs link applies there. */
  sharedProjectHelp?: string;
}) {
  const [open, setOpen] = useState(false);
  // Counts openings: the hidden popover keeps its content mounted, so a
  // plain "open" flag would not reach it again after the first time.
  const [openings, setOpenings] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const credential = useClaudeCredential(credentialId);
  const [loading, setLoading] = useState(false);
  const subscription = mode === "account-subscription";
  const pool = mode === CLAUDE_POOL_VALUE;
  const [poolRows, setPoolRows] = useState<ExternalCredentialInfo[]>();
  // Auto's summary: the latest stored usage of every subscription.
  useEffect(() => {
    if (!open || !pool) return;
    let active = true;
    void listClaudeCredentials(true)
      .then((rows) => {
        if (active) setPoolRows(rows);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, pool]);
  const label = claudePaymentLabel(mode);
  // Opening the details reloads, so the usage shown is the latest stored.
  useEffect(() => {
    if (!open || !credentialId) return;
    let active = true;
    setLoading(true);
    void listClaudeCredentials(true)
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, credentialId]);
  const name =
    subscription && credential
      ? claudeSubscriptionName(credential)
      : credential?.metadata?.label;
  const buttonLabel = claudePaymentName(mode, credential);
  // Saved from the limits Claude reports with each response of a turn.
  const usage = claudeSubscriptionUsage(
    credential?.metadata?.[CLAUDE_USAGE_METADATA_KEY],
  );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next && !open) setOpenings((count) => count + 1);
        setOpen(next);
      }}
      trigger={["hover", "focus"]}
      content={
        <KeyboardBoundary
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              trigger.current?.focus();
              setOpen(false);
              event.stopPropagation();
            }
          }}
        >
          <div style={{ width: 290, maxWidth: "calc(100vw - 48px)" }}>
            <Typography.Text strong>{label}</Typography.Text>
            {name && name !== label && <div>{name}</div>}
            {pool ? (
              <div style={{ marginTop: 8 }}>
                {poolRows ? (
                  <>
                    <ClaudeSignInRefusedCount
                      names={claudePoolSummary(poolRows).reconnect}
                    />
                    <ClaudePoolForecast credentials={poolRows} />
                  </>
                ) : (
                  <div role="status">Loading subscription usage...</div>
                )}
                <Typography.Paragraph
                  type="secondary"
                  style={{ fontSize: 12, margin: "8px 0 0" }}
                >
                  Each turn uses one of your Claude subscriptions; the
                  conversation shows which.
                </Typography.Paragraph>
                {sharedProjectHelp && (
                  <SharedProjectHelp projectId={sharedProjectHelp} />
                )}
              </div>
            ) : subscription ? (
              <>
                <ClaudeSignInRefusedNote row={credential} />
                <div role="status">
                  {loading && !credential
                    ? "Loading subscription usage..."
                    : !usage
                      ? "Usage appears here after your next Claude turn."
                      : ""}
                </div>
                {usage?.windows.map((window) => (
                  <div key={window.name} style={{ marginTop: 12 }}>
                    <div>
                      {window.name}: {window.usedPercent}% used{" "}
                      <ClaudeUsageLimitWarning window={window} />
                    </div>
                    <Progress
                      percent={window.usedPercent}
                      status="normal"
                      showInfo={false}
                      size="small"
                    />
                    <Typography.Text type="secondary">
                      {window.resetSinceObserved ? "Reset " : "Resets "}
                      <TimeAgo date={window.resetsAt} />
                      {window.resetSinceObserved ? " (since this update)" : ""}
                    </Typography.Text>
                  </div>
                ))}
                {usage && (
                  <div style={{ marginTop: 8 }}>
                    <Typography.Text type="secondary">
                      Updated <TimeAgo date={usage.observedAt} />, as of your
                      latest Claude turn in CoCalc. Use elsewhere since then
                      (claude.ai or other apps) is not included.
                    </Typography.Text>
                  </div>
                )}
                <a
                  href="https://claude.ai/settings/usage"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View usage on Claude
                </a>
                {sharedProjectHelp && (
                  <SharedProjectHelp projectId={sharedProjectHelp} />
                )}
              </>
            ) : mode === "site-funded" ? (
              // Opening the details reloads the allowance.
              <MembershipAIAllowance variant="full" reload={openings} />
            ) : (
              <p>Anthropic bills API usage to the key owner.</p>
            )}
          </div>
        </KeyboardBoundary>
      }
    >
      <Button
        ref={trigger}
        type="text"
        size="small"
        onClick={() => {
          setOpen(false);
          onConfigure();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setOpen(false);
            event.stopPropagation();
          }
        }}
        aria-label={`${buttonLabel}: payment settings`}
        aria-haspopup="dialog"
      >
        {buttonLabel}
      </Button>
    </Popover>
  );
}
