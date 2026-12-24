/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { SafetyCertificateOutlined } from "@ant-design/icons";
import { Alert, Button, Radio, Space, Tag, Typography } from "antd";
import { Tooltip } from "@cocalc/frontend/components/tip";
import type { CSSProperties } from "react";
import MarkdownInput from "@cocalc/frontend/editors/markdown-input/multimode";
import type {
  AcpAttentionQuestion,
  AcpAttentionRecord,
} from "@cocalc/conat/ai/acp/types";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "@cocalc/frontend/app-framework";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import {
  CODEX_ATTENTION_ANSWER_MAX_LENGTH,
  codexAttentionAcceptingRuntime,
} from "@cocalc/util/ai/codex-attention";
import { isValidUUID } from "@cocalc/util/misc";
import { appendUrlPath } from "@cocalc/util/url-path";
import { appBasePath } from "@cocalc/frontend/customize/app-base-path";
import { getControlPlaneAppUrl } from "@cocalc/frontend/control-plane-origin";
import { open_new_tab } from "@cocalc/frontend/misc/open-browser-tab";
import { lite } from "@cocalc/frontend/lite";
import {
  namedAgentReference,
  useNamedAgents,
} from "@cocalc/frontend/agents/api";
import { AgentMentionContext } from "@cocalc/frontend/agents/mention-context";
import { useAgentMentions } from "@cocalc/frontend/agents/use-agent-mentions";
import {
  bindAgentName,
  bindUnambiguousAgentNames,
  hasUnboundAgentName,
  isAmbiguousAgentName,
} from "@cocalc/frontend/agents/unbound-mentions";
import { findWorkspaceAgentForThread } from "@cocalc/frontend/agents/workspace-model";

import { healedCodexSubscription } from "./codex-subscription-heal";
import { readCodexSubscriptionSelection } from "./codex-subscription-selection";

const { Paragraph, Text, Title } = Typography;
const POLL_MS = 2_000;
const RESPONSE_PREVIEW_LENGTH = 400;

function SubmittedAnswer({ value }: { value: string }) {
  const [expanded, setExpanded] = useState(false);
  if (value.length <= RESPONSE_PREVIEW_LENGTH) {
    return <div style={{ whiteSpace: "pre-wrap" }}>{value}</div>;
  }
  return (
    <div>
      <div style={{ whiteSpace: "pre-wrap" }}>
        {expanded ? value : `${value.slice(0, RESPONSE_PREVIEW_LENGTH)}...`}
      </div>
      <Button
        size="small"
        type="link"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? "Hide full response" : "Show full response"}
      </Button>
    </div>
  );
}

function responseId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `attention-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

// Only the "list" reply carries the person's own saved answer (own_response);
// other replies about the same question must not drop it from the card.
export function keepOwnResponse(
  next: AcpAttentionRecord,
  current: AcpAttentionRecord,
): AcpAttentionRecord {
  return next.own_response == null &&
    current.own_response != null &&
    next.attention_id === current.attention_id
    ? { ...next, own_response: current.own_response }
    : next;
}

function stateLabel(state: AcpAttentionRecord["state"]): string {
  switch (state) {
    case "pending":
      return "Waiting for your response";
    case "answered":
      return "Answered";
    case "declined":
      return "Declined";
    case "stale":
      return "Request no longer active";
    case "canceled":
      return "Canceled";
    case "expired":
      return "Expired";
    case "superseded":
      return "Superseded";
    default:
      return "Resolved";
  }
}

export function codexFreshAuthUrl(
  reference: string,
  baseUrl = getControlPlaneAppUrl() ?? appBasePath,
): string | undefined {
  if (!isValidUUID(reference)) return;
  return appendUrlPath(baseUrl, "auth", "cli-elevate", reference);
}

function answersForQuestion(opts: {
  question: AcpAttentionQuestion;
  selected?: string;
  other: string;
}): string[] {
  const answer = opts.other.trim();
  return answer ? [answer] : opts.selected ? [opts.selected] : [];
}

export interface CodexAttentionDraft {
  selected: Record<string, string | undefined>;
  other: Record<string, string>;
  submitted?: {
    answers: Record<string, string[]>;
    declined: boolean;
  };
}

export type CodexAttentionDraftUpdater = (
  current: CodexAttentionDraft,
) => CodexAttentionDraft;

/** The approval dialog was opened by Send, not by an answer's picker. */
const SEND_FOCUS = "\u0000send";

// Read by screen readers, not shown.
const VISUALLY_HIDDEN: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
};

export function CodexAttentionCard({
  initialRecord,
  responseInActivity,
  draft: savedDraft,
  onDraftChange,
}: {
  initialRecord: AcpAttentionRecord;
  responseInActivity?: boolean;
  draft?: CodexAttentionDraft;
  onDraftChange?: (update: CodexAttentionDraftUpdater) => void;
}) {
  return (
    <RuntimeCodexAttentionCard
      key={`${initialRecord.account_id}:${initialRecord.attention_id}`}
      initialRecord={initialRecord}
      responseInActivity={responseInActivity}
      draft={savedDraft}
      onDraftChange={onDraftChange}
    />
  );
}

function RuntimeCodexAttentionCard({
  initialRecord,
  responseInActivity,
  draft: savedDraft,
  onDraftChange,
}: {
  initialRecord: AcpAttentionRecord;
  responseInActivity?: boolean;
  draft?: CodexAttentionDraft;
  onDraftChange?: (update: CodexAttentionDraftUpdater) => void;
}) {
  const [record, setRecord] = useState(initialRecord);
  // Replies to the person's own actions (respond, continue, dismiss) carry
  // the public record, without their saved answer.
  const takeActionResult = (next: AcpAttentionRecord) =>
    setRecord((current) => keepOwnResponse(next, current));
  // Questions come from any agent runtime (Codex, Claude, ...): name the agent
  // by the @alias the user gave it, not by one runtime.
  const { directory } = useNamedAgents(!lite);
  const namedAgent = findWorkspaceAgentForThread(
    directory?.agents ?? [],
    record.project_id,
    record.path,
    record.thread_id,
  );
  const agentName = namedAgent ? `@${namedAgent.name}` : undefined;
  // @agents in a custom answer are checked as in the composer (an active
  // Agent Network with this agent, approved here if needed) before sending.
  // Each custom answer's editor, and the one last typed in: focus goes back
  // there after the network approval dialog closes.
  const answerControls = useRef(new Map<string, { current: any }>());
  const answerControl = (id: string) => {
    let control = answerControls.current.get(id);
    if (!control) {
      control = { current: null };
      answerControls.current.set(id, control);
    }
    return control;
  };
  // Which answer was last typed in, or Send when Send asked for approval:
  // the dialog returns focus to whichever opened it.
  const lastAnswer = useRef<string | undefined>(undefined);
  const sendButton = useRef<HTMLButtonElement>(null);
  const agentMentions = useAgentMentions({
    projectId: record.project_id,
    path: record.path,
    threadId: record.thread_id,
    threadTitle: agentName,
    runnable: !lite,
    restoreFocus: () => {
      const id = lastAnswer.current;
      if (id === SEND_FOCUS) sendButton.current?.focus();
      else if (id) answerControls.current.get(id)?.current?.focus?.();
    },
  });
  const agentMentionContext = {
    ...agentMentions.context,
    // An answer's @agents are checked; artifacts and computers would reach
    // the agent unresolved, so they are not offered here.
    agentsOnly: true,
    source: {
      projectId: record.project_id,
      path: record.path,
      threadId: record.thread_id,
    },
  };
  const [localDraft, setLocalDraft] = useState<CodexAttentionDraft>({
    selected: {},
    other: {},
  });
  const draft = savedDraft ?? localDraft;
  const updateDraft = onDraftChange ?? setLocalDraft;
  const [submitting, setSubmitting] = useState(false);
  const [uploads, setUploads] = useState(0);
  const [error, setError] = useState<string>();
  const [collapsed, setCollapsed] = useState(() => {
    try {
      const stored = sessionStorage.getItem(
        `codex-attention-collapsed:${initialRecord.attention_id}`,
      );
      return (
        stored === "1" ||
        (stored == null &&
          ["answered", "declined"].includes(initialRecord.state))
      );
    } catch {
      return false;
    }
  });
  const responseIdRef = useRef(responseId());
  const markedSeenRef = useRef(initialRecord.seen_at != null);
  const receiptRef = useRef<HTMLDivElement>(null);
  const restoreReceiptFocus = useRef(false);

  const acceptRecord = (next: AcpAttentionRecord) => {
    setRecord((current) =>
      next.updated_at > current.updated_at
        ? keepOwnResponse(next, current)
        : current,
    );
  };

  useEffect(() => {
    if (restoreReceiptFocus.current && draft.submitted) {
      restoreReceiptFocus.current = false;
      receiptRef.current?.focus();
    }
  }, [draft.submitted]);

  useEffect(() => {
    setRecord((current) =>
      initialRecord.updated_at > current.updated_at
        ? keepOwnResponse(initialRecord, current)
        : current,
    );
  }, [initialRecord]);

  useEffect(() => {
    if (markedSeenRef.current) return;
    markedSeenRef.current = true;
    void webapp_client.conat_client
      .attentionAcp({
        action: "seen",
        project_id: initialRecord.project_id,
        attention_id: initialRecord.attention_id,
      })
      .then((result) => {
        if (result.ok && result.record) acceptRecord(result.record);
      })
      .catch(() => {
        // Seeing the request must not be blocked by a transient delivery error.
        markedSeenRef.current = false;
      });
  }, [initialRecord.attention_id, initialRecord.project_id]);

  useEffect(() => {
    if (record.state !== "pending") return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const result = await webapp_client.conat_client.attentionAcp({
          action: "list",
          project_id: initialRecord.project_id,
          path: initialRecord.path,
          thread_id: initialRecord.thread_id,
          state: "all",
        });
        if (!disposed) {
          const next = result.records?.find(
            ({ attention_id }) => attention_id === initialRecord.attention_id,
          );
          if (result.ok && next) acceptRecord(next);
        }
      } catch {
        // A background refresh: a dropped connection is retried at the next
        // poll and is not the person's concern. Errors from their own
        // actions are still shown.
      } finally {
        if (!disposed && record.state === "pending") {
          timer = setTimeout(() => void refresh(), POLL_MS);
        }
      }
    };
    void refresh();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    initialRecord.attention_id,
    initialRecord.path,
    initialRecord.project_id,
    initialRecord.thread_id,
    record.state,
  ]);

  const answersFor = (value: CodexAttentionDraft) =>
    Object.fromEntries(
      record.questions.map((question) => [
        question.id,
        answersForQuestion({
          question,
          selected: value.selected[question.id],
          other: value.other[question.id] ?? "",
        }),
      ]),
    );
  const submittable = (value: Record<string, string[]>) =>
    record.questions.every(
      ({ id }) =>
        (value[id]?.length ?? 0) > 0 &&
        value[id].every(
          (answer) => answer.length <= CODEX_ATTENTION_ANSWER_MAX_LENGTH,
        ),
    );
  const answers = useMemo(() => answersFor(draft), [draft, record.questions]);
  const canSubmit = submittable(answers);

  // Send the response, from the Send button or Shift+Enter in an answer:
  // `origin` is where focus returns if a network approval opens first.
  // `from` is the draft to send: the rendered one, or, for Shift+Enter, the
  // editor's live value, which may not have rendered yet.
  const send = (origin: string, typed: CodexAttentionDraft = draft) => {
    lastAnswer.current = origin;
    // A name only one agent has is bound now, as in the composer.
    const references = agentMentions.agents.map(namedAgentReference);
    const other = Object.fromEntries(
      Object.entries(typed.other).map(([id, value]) => [
        id,
        value ? bindUnambiguousAgentNames(value, references).value : value,
      ]),
    );
    const from = { ...typed, other };
    if (Object.keys(other).some((id) => other[id] !== typed.other[id]))
      updateDraft((current) => ({ ...current, other }));
    void agentMentions.preflight(
      // Only what the person wrote: an agent's own choices may name agents,
      // with no picker to bind them.
      Object.values(from.other)
        .filter((value) => value?.trim())
        .join("\n"),
      () => respond(false, answersFor(from)),
    );
  };

  const selectedCredentialId = async () => {
    const target = {
      accountId: record.account_id,
      projectId: record.project_id,
      threadKey: record.thread_id,
    };
    // Only a chosen subscription: Automatic stays Automatic.
    return readCodexSubscriptionSelection(target)
      ? await healedCodexSubscription(target)
      : undefined;
  };

  const respond = async (decline = false, submitted = answers) => {
    setSubmitting(true);
    setError(undefined);
    const focusedControl = document.activeElement;
    try {
      const result = await webapp_client.conat_client.attentionAcp({
        action: "respond",
        codex_credential_id: await selectedCredentialId(),
        project_id: record.project_id,
        attention_id: record.attention_id,
        response_id: responseIdRef.current,
        answers: decline ? undefined : submitted,
        decline,
      });
      if (result.state === "already_submitted") {
        if (result.record) takeActionResult(result.record);
        throw new Error(
          "This question already has a response. Your draft was not submitted.",
        );
      }
      // A dispatch failure can still include a durably saved response.
      if (
        result.record &&
        (result.ok || result.record.response_submitted_at != null)
      ) {
        restoreReceiptFocus.current = document.activeElement === focusedControl;
        updateDraft((current) => ({
          ...current,
          submitted: { answers: decline ? {} : submitted, declined: decline },
        }));
        takeActionResult(result.record);
      }
      if (!result.ok || !result.record) {
        throw new Error(result.error ?? "The response was not accepted.");
      }
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSubmitting(false);
    }
  };

  // Acknowledge stops the email reminder for a request still waiting.
  const acknowledge = async () => {
    setSubmitting(true);
    setError(undefined);
    try {
      const result = await webapp_client.conat_client.attentionAcp({
        action: "acknowledge",
        project_id: record.project_id,
        attention_id: record.attention_id,
      });
      if (!result.ok || !result.record) {
        throw new Error(result.error ?? "The request could not be updated.");
      }
      takeActionResult(result.record);
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSubmitting(false);
    }
  };

  const continueAnswer = async () => {
    setSubmitting(true);
    setError(undefined);
    try {
      const result = await webapp_client.conat_client.attentionAcp({
        action: "continue",
        codex_credential_id: await selectedCredentialId(),
        project_id: record.project_id,
        attention_id: record.attention_id,
      });
      if (!result.ok || !result.record) {
        throw new Error(result.error ?? "The answer could not be continued.");
      }
      takeActionResult(result.record);
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSubmitting(false);
    }
  };

  const openFreshAuth = async () => {
    const action = record.action;
    const url =
      action?.kind === "fresh_auth"
        ? codexFreshAuthUrl(action.reference)
        : undefined;
    if (!url) {
      setError("This authorization request is invalid.");
      return;
    }
    open_new_tab(url);
    setSubmitting(true);
    setError(undefined);
    try {
      const result = await webapp_client.conat_client.attentionAcp({
        action: "execute_action",
        project_id: record.project_id,
        attention_id: record.attention_id,
      });
      if (!result.ok || !result.record) {
        throw new Error(
          result.error ?? "The authorization could not be checked.",
        );
      }
      takeActionResult(result.record);
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSubmitting(false);
    }
  };

  const pending = record.state === "pending";
  const lateQuestion =
    record.state === "stale" && record.source_kind === "codex_sync_question";
  // This browser's just-submitted draft, else the answer saved with the
  // question (listed only for its author), so it survives a reload.
  const submitted =
    draft.submitted ??
    (record.own_response
      ? {
          answers: record.own_response.answers,
          declined: record.own_response.declined === true,
        }
      : undefined);
  const hasResponse = record.response_submitted_at != null || submitted != null;
  const answerable = (pending || lateQuestion) && !hasResponse;
  const pendingFreshAuth =
    pending &&
    record.source_kind === "cocalc_action" &&
    record.action?.kind === "fresh_auth";
  const staleWithAnswer = record.state === "stale" && hasResponse;
  // An async "answered" record can mean merely queued, not model receipt.
  const acceptingRuntime =
    record.source_kind === "codex_sync_question" && record.state === "answered"
      ? codexAttentionAcceptingRuntime(record.resolution_reason)
      : undefined;
  const received = acceptingRuntime != null;
  const responseAgent =
    acceptingRuntime === "Codex"
      ? "Codex"
      : (agentName ?? (acceptingRuntime === "Claude" ? "Claude" : "The agent"));
  const responseLabel = received
    ? `Received by ${responseAgent === "The agent" ? "agent" : responseAgent}`
    : staleWithAnswer
      ? "Response saved; delivery failed"
      : "Response submitted";
  const responseDescription = received
    ? `${responseAgent} accepted your response.`
    : staleWithAnswer
      ? `Your response is saved, but could not be delivered. You can retry with this answer.${record.resolution_reason ? ` ${record.resolution_reason}` : ""}`
      : "Your response is saved. Receipt by the agent is not confirmed.";
  // An unanswered async question stays open across turns until it is
  // answered or dismissed here, on every device.
  const dismissable =
    pending && !hasResponse && record.source_kind === "codex_async_question";
  const dismiss = async () => {
    setSubmitting(true);
    setError(undefined);
    try {
      const result = await webapp_client.conat_client.attentionAcp({
        action: "dismiss",
        project_id: record.project_id,
        attention_id: record.attention_id,
      });
      if (result.record) acceptRecord(result.record);
      if (!result.ok)
        throw new Error(result.error ?? "The question could not be dismissed.");
      setDismissed(true);
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSubmitting(false);
    }
  };
  const setDismissed = (value: boolean) => {
    setCollapsed(value);
    try {
      const key = `codex-attention-collapsed:${record.attention_id}`;
      if (value) sessionStorage.setItem(key, "1");
      else sessionStorage.removeItem(key);
    } catch {
      // Session storage may be unavailable in a restricted browser context.
    }
  };
  // One question: the card's title says it once, and a numbered default
  // ("Question 1") says nothing a lone question needs.
  const generic = /^Question \d+$/;
  const cardTitle =
    record.questions.length === 1 &&
    generic.test(`${record.title ?? ""}`.trim())
      ? "Question"
      : record.title;
  const repeatsTitle = (header: string) =>
    record.questions.length === 1 &&
    (header === record.title || generic.test(header.trim()));
  return (
    <section
      aria-label={`${agentName ?? "The agent"} needs attention`}
      data-codex-attention-id={record.attention_id}
      tabIndex={-1}
      style={{
        border: `1px solid ${UI_COLORS.border}`,
        borderLeft: `3px solid ${pending ? UI_COLORS.warning : UI_COLORS.secondary}`,
        borderRadius: 12,
        padding: "12px 16px",
        width: "100%",
        minWidth: 0,
        overflowWrap: "anywhere",
        color: UI_COLORS.text,
        background: UI_COLORS.surface,
      }}
    >
      <Space orientation="vertical" size={10} style={{ width: "100%" }}>
        <Space wrap style={{ justifyContent: "space-between", width: "100%" }}>
          <Space wrap>
            <Title level={5} style={{ margin: 0 }}>
              {cardTitle}
            </Title>
            <Tag color={pending ? "gold" : "default"}>
              {pendingFreshAuth
                ? "Waiting for authorization"
                : hasResponse
                  ? responseLabel
                  : lateQuestion
                    ? "Turn ended"
                    : stateLabel(record.state)}
            </Tag>
          </Space>
          <Button
            type="text"
            aria-expanded={!collapsed}
            disabled={submitting}
            onClick={() =>
              collapsed || !dismissable
                ? setDismissed(!collapsed)
                : void dismiss()
            }
          >
            {collapsed ? "Show question" : "Dismiss"}
          </Button>
        </Space>
        <div
          ref={receiptRef}
          tabIndex={-1}
          role={hasResponse ? "status" : undefined}
          aria-live="polite"
          aria-atomic="true"
        >
          {hasResponse ? responseDescription : null}
        </div>
        {!collapsed && (
          <>
            {!hasResponse && (
              <Text type="secondary" aria-live="polite">
                {pendingFreshAuth
                  ? "Approve this request in CoCalc. The waiting command will continue automatically."
                  : lateQuestion
                    ? "That turn has ended. Send your answer as a new message to continue."
                    : !pending
                      ? record.resolution_reason
                      : record.is_blocking
                        ? (record.summary ??
                          "The current turn is paused until you respond.")
                        : // Not blocking: plain to see, so not said.
                          null}
              </Text>
            )}
            {lite && pending ? (
              <Text type="secondary">
                This request is available in this project. Cross-device inbox
                and email delivery are not available in CoCalc Lite.
              </Text>
            ) : null}
            {hasResponse && responseInActivity ? (
              <Text type="secondary">
                Your question and saved answer are in the turn activity.
              </Text>
            ) : null}
            {hasResponse && !responseInActivity
              ? record.questions.map((question) => (
                  <section
                    key={question.id}
                    aria-label={`Response for ${question.header}`}
                  >
                    {repeatsTitle(question.header) ? null : (
                      <Text strong>{question.header}</Text>
                    )}
                    <Paragraph
                      style={{ margin: "4px 0 8px", whiteSpace: "pre-wrap" }}
                    >
                      {question.question}
                    </Paragraph>
                    <Text strong>Your response</Text>
                    <SubmittedAnswer
                      value={
                        submitted?.declined
                          ? "Declined to answer"
                          : (submitted?.answers[question.id]?.join("\n") ??
                            "Response saved. Answer text is not available in this view.")
                      }
                    />
                  </section>
                ))
              : null}
            {answerable && !pendingFreshAuth
              ? record.questions.map((question) => (
                  <fieldset
                    key={question.id}
                    style={{
                      border: 0,
                      margin: 0,
                      minWidth: 0,
                      padding: 0,
                    }}
                  >
                    <legend
                      style={
                        repeatsTitle(question.header)
                          ? VISUALLY_HIDDEN
                          : { fontWeight: 600, padding: 0 }
                      }
                    >
                      {question.header}
                    </legend>
                    <Paragraph
                      style={{ margin: "4px 0 8px", whiteSpace: "pre-wrap" }}
                    >
                      {question.question}
                    </Paragraph>
                    {question.options?.length ? (
                      <Radio.Group
                        aria-label={`Suggested answers for ${question.header}`}
                        name={`codex-attention-${record.attention_id}-${question.id}`}
                        value={draft.selected[question.id]}
                        onChange={(event) => {
                          updateDraft((current) => ({
                            selected: {
                              ...current.selected,
                              [question.id]: String(event.target.value),
                            },
                            other: { ...current.other, [question.id]: "" },
                          }));
                        }}
                        style={{ display: "grid", gap: 6, marginBottom: 8 }}
                      >
                        {question.options.map((option) => (
                          <Radio key={option.label} value={option.label}>
                            <Space orientation="vertical" size={0}>
                              <span>{option.label}</span>
                              {option.description ? (
                                <Text type="secondary">
                                  {option.description}
                                </Text>
                              ) : null}
                            </Space>
                          </Radio>
                        ))}
                      </Radio.Group>
                    ) : null}
                    {question.isOther || !question.options?.length ? (
                      <div
                        role="group"
                        aria-label={`Custom answer for ${question.header}`}
                      >
                        <AgentMentionContext.Provider
                          value={agentMentionContext}
                        >
                          <MarkdownInput
                            cacheId={`codex-answer:${record.attention_id}:${question.id}`}
                            project_id={record.project_id}
                            path={record.path}
                            placeholder={`Custom answer for ${question.header}`}
                            autoGrow
                            autoGrowMaxHeight={220}
                            hideHelp
                            compact
                            enableMentions={!lite}
                            enableUpload
                            saveDebounceMs={0}
                            undoMode="local"
                            redoMode="local"
                            onUploadStart={() => setUploads((n) => n + 1)}
                            onUploadEnd={() =>
                              setUploads((n) => Math.max(0, n - 1))
                            }
                            controlRef={answerControl(question.id)}
                            // Shift+Enter sends, as in chat, once the
                            // response can be sent.
                            onShiftEnter={(value) => {
                              // The editor's live value: its onChange may not
                              // have rendered into the draft yet.
                              const live = `${value ?? draft.other[question.id] ?? ""}`;
                              const from: CodexAttentionDraft = {
                                other: { ...draft.other, [question.id]: live },
                                selected: live
                                  ? {
                                      ...draft.selected,
                                      [question.id]: undefined,
                                    }
                                  : draft.selected,
                              };
                              if (
                                answerable &&
                                !pendingFreshAuth &&
                                submittable(answersFor(from)) &&
                                uploads === 0 &&
                                !submitting
                              )
                                send(question.id, from);
                            }}
                            value={draft.other[question.id] ?? ""}
                            onChange={(value) => {
                              lastAnswer.current = question.id;
                              updateDraft((current) => ({
                                other: {
                                  ...current.other,
                                  [question.id]: value,
                                },
                                selected: value
                                  ? {
                                      ...current.selected,
                                      [question.id]: undefined,
                                    }
                                  : current.selected,
                              }));
                            }}
                          />
                        </AgentMentionContext.Provider>
                        {/* A typed @name is checked before sending, as in the
                            composer: offer the same way to resolve it. */}
                        {agentMentions.agents
                          .filter(
                            (agent) =>
                              hasUnboundAgentName(
                                draft.other[question.id] ?? "",
                                agent.name,
                              ) &&
                              isAmbiguousAgentName(
                                agent.name,
                                agentMentions.agents,
                              ),
                          )
                          .map((agent) => (
                            <Button
                              key={agent.endpoint.agent_id}
                              size="small"
                              onClick={() => {
                                const reference = namedAgentReference(agent);
                                lastAnswer.current = question.id;
                                updateDraft((current) => ({
                                  ...current,
                                  other: {
                                    ...current.other,
                                    [question.id]: bindAgentName(
                                      current.other[question.id] ?? "",
                                      reference,
                                    ),
                                  },
                                }));
                                agentMentionContext.onSelect(reference);
                                // The button goes once the name is bound:
                                // keep the focus in this answer. An approval
                                // dialog, if one opens, returns it here too.
                                setTimeout(
                                  () =>
                                    answerControls.current
                                      .get(question.id)
                                      ?.current?.focus?.(),
                                  0,
                                );
                              }}
                            >
                              Resolve @{agent.name} to named agent (
                              {agent.thread_title ?? "Agent thread"} /{" "}
                              {agent.project_title ?? "Project"})
                            </Button>
                          ))}
                        <div role="status" aria-live="polite">
                          <Text
                            type={
                              (draft.other[question.id] ?? "").trim().length >
                              CODEX_ATTENTION_ANSWER_MAX_LENGTH
                                ? "danger"
                                : "secondary"
                            }
                          >
                            {(draft.other[question.id] ?? "").trim().length} /{" "}
                            {CODEX_ATTENTION_ANSWER_MAX_LENGTH} characters
                            {(draft.other[question.id] ?? "").trim().length >
                            CODEX_ATTENTION_ANSWER_MAX_LENGTH
                              ? ` (${(draft.other[question.id] ?? "").trim().length - CODEX_ATTENTION_ANSWER_MAX_LENGTH} over the limit)`
                              : ""}
                          </Text>
                        </div>
                      </div>
                    ) : null}
                  </fieldset>
                ))
              : null}
            {error ? (
              <Alert type="error" showIcon message={error} role="alert" />
            ) : null}
            {agentMentions.ui}
            {pendingFreshAuth ? (
              <Space wrap>
                <Button
                  type="primary"
                  icon={<SafetyCertificateOutlined />}
                  aria-label="Approve in CoCalc"
                  loading={submitting}
                  onClick={() => void openFreshAuth()}
                >
                  Approve in CoCalc
                </Button>
                <AcknowledgeButton
                  disabled={submitting || record.acknowledged_at != null}
                  onClick={() => void acknowledge()}
                />
              </Space>
            ) : answerable ? (
              <Space wrap>
                <Button
                  ref={sendButton}
                  type="primary"
                  disabled={!canSubmit || uploads > 0}
                  loading={submitting}
                  onClick={() => send(SEND_FOCUS)}
                >
                  {lateQuestion ? "Send as new message" : "Send response"}
                </Button>
                <Button
                  disabled={submitting}
                  onClick={() => void respond(true)}
                >
                  Decline
                </Button>
                <AcknowledgeButton
                  disabled={submitting || record.acknowledged_at != null}
                  onClick={() => void acknowledge()}
                />
              </Space>
            ) : staleWithAnswer ? (
              <Button
                type="primary"
                loading={submitting}
                onClick={() => void continueAnswer()}
              >
                Continue with this answer
              </Button>
            ) : null}
          </>
        )}
      </Space>
    </section>
  );
}

function AcknowledgeButton({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip title="You have seen this: no email reminder about it">
      <Button disabled={disabled} onClick={onClick}>
        Acknowledge
      </Button>
    </Tooltip>
  );
}
