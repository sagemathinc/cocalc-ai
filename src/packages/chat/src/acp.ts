import type { AgentUserLocale } from "@cocalc/util/ai/agent-user-locale";
import type {
  AcpStreamEvent,
  AcpStreamMessage,
} from "@cocalc/conat/ai/acp/types";
import type {
  CodexSessionMode,
  CodexReasoningLevel,
  CodexServiceTier,
  CodexPaymentSourcePreference,
  CodexSessionConfig,
} from "@cocalc/util/ai/codex";
import {
  DEFAULT_CODEX_MODEL_NAME,
  DEFAULT_CODEX_MODELS,
  normalizeCodexSessionId,
  resolveCodexServiceTier,
  resolveCodexSessionMode,
} from "@cocalc/util/ai/codex";
import type { AcpChatContext } from "@cocalc/conat/ai/acp/types";
import { nextMarkdownBlockBoundary } from "./markdown-blocks";
import { isRegExpWhitespace } from "@cocalc/util/linear-text";

// Configuration stored on the chat thread root for Codex/ACP turns.
// This is persisted as `acp_config` on the root message.
export interface CodexThreadConfig {
  sessionId?: string; // Codex session/thread id
  model?: string;
  reasoning?: CodexReasoningLevel["id"];
  serviceTier?: CodexServiceTier;
  workingDirectory?: string;
  envHome?: string;
  envPath?: string;
  sessionMode?: CodexSessionMode;
  allowWrite?: boolean;
  codexPathOverride?: string;
  notifyOnTurnFinish?: boolean;
  paymentSource?: CodexPaymentSourcePreference;
  credentialId?: string; // Explicit credential; server validates caller ownership.
}

export type CodexCompletionNotificationOverride = "inherit" | "on" | "off";

/** An empty stored harness ID explicitly resets context; absence may be sync lag. */
export function resolveHarnessSessionId(
  persisted?: string | null,
  inferred?: string,
): string | undefined {
  if (persisted === "") return undefined;
  return normalizeCodexSessionId(persisted) ?? inferred;
}

// A "Context cleared" line in an agent thread: turns after it start a new
// agent session, so no session is inferred from messages before it.
export const CONTEXT_CLEARED_FIELD = "acp_context_cleared";

type ChatRowLike = { get?: (key: string) => unknown } | Record<string, unknown>;

function rowField(row: ChatRowLike | null | undefined, key: string): unknown {
  if (row == null) return undefined;
  return typeof (row as any).get === "function"
    ? (row as any).get(key)
    : (row as Record<string, unknown>)[key];
}

export function isContextClearedMarker(
  row: ChatRowLike | null | undefined,
): boolean {
  return rowField(row, CONTEXT_CLEARED_FIELD) === true;
}

// The messages since the latest "Context cleared" line (all of them if none),
// and that line's message id. Also drops messages at or before `clearedAtMs`,
// for when the line itself has been archived.
export function messagesSinceContextCleared<T extends ChatRowLike>(
  messages: readonly T[],
  clearedAtMs = -Infinity,
): { messages: readonly T[]; clearedMessageId?: string } {
  const after = (rows: readonly T[]) =>
    clearedAtMs === -Infinity
      ? rows
      : rows.filter(
          (row) =>
            !(new Date(rowField(row, "date") as any).valueOf() <= clearedAtMs),
        );
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!isContextClearedMarker(messages[i])) continue;
    const id = rowField(messages[i], "message_id");
    return {
      messages: after(messages.slice(i + 1)),
      clearedMessageId: typeof id === "string" && id ? id : undefined,
    };
  }
  return { messages: after(messages) };
}

// Where a thread's current context began. Its generation is the id of the
// latest "Context cleared" line ("" if never cleared), and a fresh Codex
// session key. Clearing also records it in the thread config, because old
// chat rows, the line included, get archived.
export interface ThreadContext {
  generation: string;
  clearedAtMs: number;
}

export function threadContext(
  thread: object | null | undefined,
  messages: Iterable<ChatRowLike>,
): ThreadContext {
  const context: ThreadContext = { generation: "", clearedAtMs: -Infinity };
  const consider = (id: unknown, date: unknown) => {
    const ms = new Date(date as any).valueOf();
    if (typeof id !== "string" || !id || !(ms >= context.clearedAtMs)) return;
    context.generation = id;
    context.clearedAtMs = ms;
  };
  const config = thread as ChatRowLike | null | undefined;
  consider(
    rowField(config, "context_generation"),
    rowField(config, "context_cleared_at"),
  );
  for (const row of messages) {
    if (isContextClearedMarker(row))
      consider(rowField(row, "message_id"), rowField(row, "date"));
  }
  return context;
}

// A replay control (send now, resend) that follows a clear the project has
// not synced yet is refused with this; retrying a moment later works.
export const CONTEXT_NOT_SYNCED_ERROR =
  "This conversation's latest Clear context has not reached its project yet; try again in a moment.";

// The request fields that record which context a session was chosen in.
export function contextStamp(context: ThreadContext): {
  context_generation: string;
  context_cleared_at?: string;
} {
  return {
    context_generation: context.generation,
    context_cleared_at: Number.isFinite(context.clearedAtMs)
      ? new Date(context.clearedAtMs).toISOString()
      : undefined,
  };
}

// A session saved in the thread config is tagged with the generation of the
// turn that saved it. A turn from before a clear can still save one (its
// change may merge after the clear), so only a current tag counts. Sessions
// saved before tags existed have none, and count.
export function storedSessionInContext(
  thread: object | null | undefined,
  context: ThreadContext,
): boolean {
  const tag = rowField(
    thread as ChatRowLike | null | undefined,
    "agent_session_generation",
  );
  return typeof tag !== "string" || tag === context.generation;
}

export function normalizeCodexMention(model?: string): string | undefined {
  if (!model || model === "codex-agent") return undefined;
  return model;
}

export function resolveChatWorkingDirectory(chatPath?: string): string {
  if (!chatPath) return ".";
  const index = chatPath.lastIndexOf("/");
  return index <= 0 ? "." : chatPath.slice(0, index);
}

/**
 * Thread config as shared with project collaborators. Which ChatGPT
 * subscription pays is the account's own choice (its payment selection), so
 * a credential saved in shared config is ignored: it may belong to another
 * collaborator, or name a subscription that was since removed.
 */
export function sharedCodexThreadConfig<T extends CodexThreadConfig>(
  config: T | null | undefined,
): Omit<T, "credentialId"> {
  const { credentialId: _credentialId, ...shared } = config ?? ({} as T);
  if (shared.paymentSource === "subscription-credential") {
    shared.paymentSource = "subscription";
  }
  return shared;
}

export function buildCodexAcpConfig({
  path,
  config,
  model,
  maxConcurrentSubagents,
}: {
  path?: string;
  config?: CodexThreadConfig & { credentialId?: string };
  model?: string;
  maxConcurrentSubagents?: number;
}): CodexSessionConfig {
  const workingDirectory =
    config?.workingDirectory || resolveChatWorkingDirectory(path);
  const opts: CodexSessionConfig = { workingDirectory, maxConcurrentSubagents };
  const defaultModel = DEFAULT_CODEX_MODEL_NAME;
  const selectedModel = config?.model ?? model ?? defaultModel;
  if (selectedModel) opts.model = selectedModel;
  const modelInfo = DEFAULT_CODEX_MODELS.find(
    (candidate) => candidate.name === selectedModel,
  );
  const selectedReasoning =
    config?.reasoning ??
    modelInfo?.reasoning?.find((level) => level.default)?.id;
  if (
    selectedReasoning &&
    ["low", "medium", "high", "extra_high", "max", "ultra"].includes(
      selectedReasoning,
    )
  ) {
    opts.reasoning = selectedReasoning as CodexSessionConfig["reasoning"];
  }
  const sessionMode = resolveCodexSessionMode(config);
  opts.sessionMode = sessionMode;
  opts.allowWrite = sessionMode !== "read-only";
  const serviceTier = resolveCodexServiceTier({
    model: selectedModel,
    serviceTier: config?.serviceTier,
  });
  if (serviceTier === "fast") opts.serviceTier = serviceTier;
  const env: Record<string, string> = {};
  if (config?.envHome) env.HOME = config.envHome;
  if (config?.envPath) env.PATH = config.envPath;
  if (Object.keys(env).length) opts.env = env;
  if (config?.codexPathOverride) {
    opts.codexPathOverride = config.codexPathOverride;
  }
  if (config?.paymentSource) opts.paymentSource = config.paymentSource;
  if (config?.credentialId) {
    opts.paymentSource = "subscription-credential";
    opts.credentialId = config.credentialId;
  }
  const sessionId = normalizeCodexSessionId(config?.sessionId);
  if (sessionId) opts.sessionId = sessionId;
  return opts;
}

export function buildAcpChatContext({
  project_id,
  path,
  sender_id,
  user_message_date,
  user_message_content,
  user_parent_message_id,
  api_url,
  browser_id,
  messageDate,
  thread_id,
  message_id,
  parent_message_id,
  sendMode,
  completionNotificationEnabled,
  userLocale,
}: {
  project_id?: string;
  path?: string;
  sender_id: string;
  user_message_date?: string;
  user_message_content?: string;
  user_parent_message_id?: string;
  api_url?: string;
  browser_id?: string;
  messageDate: Date;
  thread_id?: string;
  message_id?: string;
  parent_message_id?: string;
  sendMode?: "immediate";
  completionNotificationEnabled?: boolean;
  userLocale?: AgentUserLocale;
}): AcpChatContext {
  if (!project_id) throw new Error("Codex requires a project context to run");
  if (!path) throw new Error("Codex requires a chat file path");
  if (!(messageDate instanceof Date) || Number.isNaN(messageDate.valueOf())) {
    throw new Error("Codex chat metadata missing timestamp");
  }
  return {
    project_id,
    path,
    sender_id,
    user_message_date,
    user_message_content,
    user_parent_message_id,
    api_url,
    browser_id,
    message_date: messageDate.toISOString(),
    thread_id,
    message_id,
    parent_message_id,
    send_mode: sendMode,
    completion_notification_enabled: completionNotificationEnabled,
    ...(userLocale ? { user_locale: userLocale } : {}),
  };
}

export function appendStreamMessage(
  events: AcpStreamMessage[],
  message: AcpStreamMessage,
): AcpStreamMessage[] {
  const next = events.slice();
  appendStreamMessageMutable(next, message);
  return next;
}

export function appendStreamMessages(
  events: AcpStreamMessage[],
  messages: AcpStreamMessage[],
): AcpStreamMessage[] {
  if (!messages.length) {
    return events;
  }
  const next = events.slice();
  for (const message of messages) {
    appendStreamMessageMutable(next, message);
  }
  return next;
}

function appendStreamMessageMutable(
  events: AcpStreamMessage[],
  message: AcpStreamMessage,
): void {
  if (message.type !== "event") {
    events.push(message);
    return;
  }
  const last = events[events.length - 1];
  const nextEvent = message.event;
  if (
    last?.type === "event" &&
    eventHasText(last.event) &&
    eventHasText(nextEvent) &&
    last.event.type === nextEvent.type &&
    shouldAppendStreamTextEvent(last.event, nextEvent)
  ) {
    const merged: AcpStreamMessage = {
      ...last,
      event: {
        ...last.event,
        // Two pieces with nothing between them are parts of one message.
        text:
          isDeltaTextEvent(last.event) && isDeltaTextEvent(nextEvent)
            ? last.event.text + nextEvent.text
            : joinStreamText(last.event.text, nextEvent.text, {
                preferParagraphBreaks:
                  isDeltaTextEvent(last.event) || isDeltaTextEvent(nextEvent),
              }),
        ...(isDeltaTextEvent(last.event) || isDeltaTextEvent(nextEvent)
          ? { delta: true }
          : {}),
      },
      seq: message.seq ?? last.seq,
      time: message.time ?? last.time,
    };
    events[events.length - 1] = merged;
    return;
  }
  events.push(message);
}

function shouldAppendStreamTextEvent(
  previous: Extract<AcpStreamEvent, { text: string }>,
  next: Extract<AcpStreamEvent, { text: string }>,
): boolean {
  if (isDeltaTextEvent(next)) return true;
  return (
    mergeProgressiveMessageText(previous.text, next.text, {
      previousHasDelta: false,
      nextIsDelta: false,
    }) == null
  );
}

function isDeltaTextEvent(event: Extract<AcpStreamEvent, { text: string }>) {
  return "delta" in event && event.delta === true;
}

/**
 * Which events of this log end the message before them. The pieces (deltas) of
 * one message are joined exactly as they came; only between two messages may
 * white space be missing.
 *
 * - ACP harnesses (Claude): none. The adapter puts the blank line between two
 *   messages into the text (harness-agent.ts).
 * - Codex: the status that is written when a message is complete
 *   (codex-app-server.ts). A tool's output may come between two pieces.
 * - A Codex log without any such status, as older ones are: possibly every
 *   event that isn't text of the agent. A newer log looks the same until its
 *   first message is complete, e.g. if the turn is interrupted before that.
 *
 * Two pieces with nothing at all between them are always one message.
 */
function messageEndsOf(
  events: AcpStreamMessage[],
): (evt: AcpStreamMessage) => boolean {
  let sawMessage = false;
  let marked = false;
  for (const evt of events ?? []) {
    if (evt?.type === "event") {
      if (evt.event?.type === "harness") return () => false;
      if (evt.event?.type === "message") sawMessage = true;
    } else if (evt?.type === "status" && sawMessage) {
      marked = true;
    }
  }
  return (evt) => {
    const strength = agentMessageBoundaryStrength(evt);
    return marked ? strength === "hard" : strength != null;
  };
}

interface StreamJoinOptions {
  preferParagraphBreaks?: boolean;
}

// Joins two texts that may be separate messages, whose blank line can be
// lost: guesses the white space between them. Not for pieces of one message.
function joinStreamText(
  previousText: string,
  nextText: string,
  options?: StreamJoinOptions,
): string {
  if (!previousText || !nextText) return previousText + nextText;
  const separator = streamJoinSeparator(previousText, nextText, options);
  if (!separator) {
    return previousText + nextText;
  }
  const left = previousText.trimEnd();
  const right = nextText.replace(/^\s+/, "");
  return `${left}${separator}${right}`;
}

function streamJoinSeparator(
  previousText: string,
  nextText: string,
  options?: StreamJoinOptions,
): "" | " " | "\n\n" {
  if (hasOpenMarkdownCodeFence(previousText)) return "";
  if (needsTextBoundaryParagraph(previousText, nextText, options))
    return "\n\n";
  if (needsTextBoundarySpace(previousText, nextText)) return " ";
  return "";
}

function hasOpenMarkdownCodeFence(text: string): boolean {
  let backticks = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "`") continue;
    if (i > 0 && text[i - 1] === "\\") continue;
    backticks += 1;
  }
  return backticks % 2 === 1;
}

function needsTextBoundaryParagraph(
  previousText: string,
  nextText: string,
  options?: StreamJoinOptions,
): boolean {
  if (/\s$/.test(previousText) || /^\s/.test(nextText)) return false;
  const left = previousText.trimEnd();
  const right = nextText.replace(/^\s+/, "");
  if (!left || !right) return false;
  if (!/[.!?]$/.test(left)) return false;
  if (isLikelyMarkdownSectionStart(right)) return true;
  if (
    options?.preferParagraphBreaks &&
    isLikelyCompleteSentenceParagraph(right)
  ) {
    return true;
  }
  if (left.length < 60 || right.length < 30) return false;
  if (!/^(?:[#>*-]|\d+\.|[A-Z`])/.test(right)) return false;
  return true;
}

function isLikelyCompleteSentenceParagraph(text: string): boolean {
  if (!/^(?:[A-Z`"]|[#>*-]|\d+\.)/.test(text)) return false;
  return /[.!?][)"'`*]*$/.test(text);
}

function isLikelyMarkdownSectionStart(text: string): boolean {
  if (/^(?:[#>*-]|\d+\.)/.test(text)) return true;
  if (/^\*{1,2}\s*[A-Z`#\d]/.test(text)) return true;
  if (/^_{1,2}\s*[A-Z`#\d]/.test(text)) return true;
  if (/^`\s*[A-Z#\d]/.test(text)) return true;
  return false;
}

function needsTextBoundarySpace(
  previousText: string,
  nextText: string,
): boolean {
  if (/\s$/.test(previousText) || /^\s/.test(nextText)) return false;
  const left = previousText.trimEnd();
  const right = nextText.replace(/^\s+/, "");
  if (!left || !right) return false;
  if (left.endsWith("**") && right.startsWith("**")) {
    return true;
  }
  const leftLast = left[left.length - 1];
  const rightFirst = right[0];
  if (
    endsWithMarkdownEmphasisOpener(left) &&
    /[A-Za-z0-9`"'([{]/.test(rightFirst)
  ) {
    return false;
  }
  if (shouldPreservePathLikeDotJoin(left, right)) {
    return false;
  }
  if (leftLast === "]" && rightFirst === "(") {
    return false;
  }
  if (/\d\.$/.test(left) && /^\d/.test(right)) {
    return false;
  }
  if (/[.!?;:]/.test(leftLast) && /[A-Za-z0-9`"'([{]/.test(rightFirst)) {
    return true;
  }
  if (/[)\]}`"'*]/.test(leftLast) && /[A-Za-z0-9`(]/.test(rightFirst)) {
    return true;
  }
  return false;
}

function endsWithMarkdownEmphasisOpener(text: string): boolean {
  const match = text.match(/(\*{1,2}|_{1,2})$/);
  if (!match) return false;
  const marker = match[1];
  const before = text.slice(0, -marker.length).slice(-1);
  return before === "" || /[\s([{'"`]/.test(before);
}

// left.match(/([^\s]+)\.$/)?.[1] ?? "": the non-whitespace run before a
// final ".", found by scanning back once instead of retrying the pattern
// from every position.
export function tokenBeforeFinalDot(left: string): string {
  if (!left.endsWith(".")) return "";
  const end = left.length - 1;
  let start = end;
  while (start > 0 && !isRegExpWhitespace(left[start - 1])) {
    start -= 1;
  }
  return left.slice(start, end);
}

function shouldPreservePathLikeDotJoin(left: string, right: string): boolean {
  if (!left.endsWith(".") || !/^[A-Za-z0-9_~/-]/.test(right)) {
    return false;
  }
  const beforeDot = left.slice(-2, -1);
  if (beforeDot === "" || /[\s([{/\\'"`]/.test(beforeDot)) {
    return true;
  }
  const leftToken = tokenBeforeFinalDot(left);
  if (!leftToken || leftToken.includes(".")) {
    return false;
  }
  if (/[\/[`(_-]/.test(leftToken)) {
    return true;
  }
  if (/[A-Z]/.test(leftToken)) {
    return true;
  }
  return false;
}

export function extractEventText(event?: AcpStreamEvent): string | undefined {
  if (!eventHasText(event)) return;
  return event.text;
}

export function eventHasText(
  event?: AcpStreamEvent,
): event is Extract<AcpStreamEvent, { text: string }> {
  return event?.type === "thinking" || event?.type === "message";
}

function mergeResponseText(
  previous: string | undefined,
  next: string | undefined,
  options?: StreamJoinOptions,
): string | undefined {
  const prev = typeof previous === "string" ? previous : "";
  const cur = typeof next === "string" ? next : "";
  if (!prev) return cur || undefined;
  if (!cur) return prev;
  if (cur.startsWith(prev)) return cur;
  if (prev.startsWith(cur)) return prev;
  if (prev.endsWith(cur)) return prev;
  return joinStreamText(prev, cur, options);
}

export function getLatestMessageText(
  events: AcpStreamMessage[],
): string | undefined {
  const endsMessage = messageEndsOf(events);
  let latest: string | undefined;
  let hasDelta = false;
  let newMessage = false;
  for (const evt of events ?? []) {
    if (evt?.type !== "event" || evt.event?.type !== "message") {
      newMessage ||= endsMessage(evt);
      continue;
    }
    const isDelta = evt.event.delta === true;
    latest =
      latest && isDelta && hasDelta
        ? joinDelta(latest, evt.event.text, newMessage)
        : mergeResponseText(latest, evt.event.text);
    hasDelta ||= isDelta;
    newMessage = false;
  }
  return latest;
}

export function getLatestSummaryText(
  events: AcpStreamMessage[],
): string | undefined {
  let latest: string | undefined;
  for (const evt of events ?? []) {
    if (evt?.type === "summary") {
      latest = mergeResponseText(latest, evt.finalResponse);
    }
  }
  return latest;
}

function generatedImageMarkdownBlocks(events: AcpStreamMessage[]): string[] {
  const seen = new Set<string>();
  const blocks: string[] = [];
  for (const evt of events ?? []) {
    if (evt?.type !== "event" || evt.event?.type !== "image") continue;
    const url = `${evt.event.blob?.url ?? ""}`.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    blocks.push(`![Generated image](${url})`);
  }
  return blocks;
}

export function appendGeneratedImageMarkdown(
  text: string | undefined,
  events: AcpStreamMessage[],
): string | undefined {
  const content = `${text ?? ""}`.trim();
  const blocks = generatedImageMarkdownBlocks(events).filter(
    (block) => !content.includes(block),
  );
  if (!blocks.length) return content || undefined;
  if (!content) return blocks.join("\n\n");
  return `${content}\n\n${blocks.join("\n\n")}`;
}

export function getLatestEventLineText(
  events: AcpStreamMessage[],
): string | undefined {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const evt = events[i];
    if (evt?.type !== "event" || !eventHasText(evt.event)) continue;
    const text = evt.event.text;
    if (typeof text === "string" && text.trim().length > 0) {
      return text;
    }
  }
  return undefined;
}

export function getAgentMessageTexts(events: AcpStreamMessage[]): string[] {
  return getAgentMessageBlocks(events).map(({ text }) => text);
}

const PROGRESSIVE_SNAPSHOT_COMPACTION_MIN = 16;

function compactProgressiveProjectionEvents(
  events: AcpStreamMessage[],
  guidance?: Array<{ date: number }>,
): AcpStreamMessage[] {
  const guidanceTimes = (guidance ?? [])
    .map(({ date }) => date)
    .filter((date) => Number.isFinite(date))
    .sort((a, b) => a - b);
  const compacted: AcpStreamMessage[] = [];
  let run: AcpStreamMessage[] = [];
  let guidanceIndex = 0;

  const flushRun = () => {
    if (run.length < PROGRESSIVE_SNAPSHOT_COMPACTION_MIN) {
      compacted.push(...run);
      run = [];
      return;
    }
    const first = run[0];
    const last = run[run.length - 1];
    const firstText =
      first.type === "event" && first.event.type === "message"
        ? first.event.text
        : "";
    const lastText =
      last.type === "event" && last.event.type === "message"
        ? last.event.text
        : "";
    // The plain prefix check is much faster and nearly always decides it.
    const isPrefix =
      (firstText.trim() !== "" && hasPrefix(lastText, firstText)) ||
      ["previous-prefix", "equal"].includes(
        compareNormalizedProgressiveText(firstText, lastText),
      );
    if (isPrefix) {
      compacted.push(last);
    } else {
      compacted.push(...run);
    }
    run = [];
  };

  for (const evt of events ?? []) {
    if (isTurnPhase(evt)) continue;
    const time = typeof evt?.time === "number" ? evt.time : undefined;
    if (time != null) {
      while (
        guidanceIndex < guidanceTimes.length &&
        guidanceTimes[guidanceIndex] < time
      ) {
        flushRun();
        guidanceIndex += 1;
      }
    }
    if (
      evt?.type === "event" &&
      evt.event?.type === "message" &&
      evt.event.delta !== true
    ) {
      run.push(evt);
      continue;
    }
    flushRun();
    compacted.push(evt);
  }
  flushRun();
  return compacted;
}

export function getAgentMessageBlocks(
  events: AcpStreamMessage[],
): Array<{ text: string; time?: number }> {
  const blocks: Array<{
    text: string;
    time?: number;
    hasDelta: boolean;
    sourceEvent?: object;
  }> = [];
  const endsMessage = messageEndsOf(events);
  let newMessage = false;
  for (const evt of compactProgressiveProjectionEvents(events)) {
    if (evt?.type !== "event" || evt.event?.type !== "message") {
      newMessage ||= endsMessage(evt);
      continue;
    }
    const text = evt.event.text;
    const isDelta = evt.event.delta === true;
    const last = blocks[blocks.length - 1];
    if (typeof text !== "string") continue;
    // (the white space between two words can be a piece of its own)
    if (text.trim().length === 0 && !(isDelta && last?.hasDelta)) continue;
    const separate = newMessage;
    newMessage = false;
    if (last?.text === text && !isDelta) {
      last.hasDelta = last.hasDelta || evt.event.delta === true;
      last.time = evt.time ?? last.time;
      last.sourceEvent = evt;
      continue;
    }
    const progressive = mergeProgressiveEventText({
      previous: last?.text,
      next: text,
      previousEvent: last?.sourceEvent,
      nextEvent: evt,
      previousHasDelta: last?.hasDelta === true,
      nextIsDelta: isDelta,
      newMessage: separate,
    });
    if (typeof progressive.text === "string") {
      blocks[blocks.length - 1] = {
        text: progressive.text,
        hasDelta: (last?.hasDelta ?? false) || evt.event.delta === true,
        time: evt.time ?? last?.time,
        sourceEvent: progressive.sourceEvent,
      };
      continue;
    }
    blocks.push({
      text,
      hasDelta: evt.event.delta === true,
      time: evt.time,
      sourceEvent: evt,
    });
  }
  return blocks.map(({ text, time }) => ({ text, time }));
}

export function getLiveResponseBlocks(
  events: AcpStreamMessage[],
  guidance?: Array<{
    date: number;
    text: string;
    state?: "saved" | "sending" | "sent" | "queued" | "not-sent";
  }>,
): Array<{
  kind: "agent" | "guidance" | "thinking";
  text: string;
  time?: number;
  state?: "saved" | "sending" | "sent" | "queued" | "not-sent";
}> {
  type TimelineItem =
    | {
        kind: "agent-event";
        text: string;
        time?: number;
        delta: boolean;
        seq: number;
        sourceEvent: object;
      }
    | {
        kind: "agent-boundary";
        time?: number;
        seq: number;
        strength: "hard" | "soft";
        endsMessage: boolean;
      }
    | {
        kind: "thinking";
        text: string;
        time?: number;
        seq: number;
        endsMessage: boolean;
      }
    | {
        kind: "guidance";
        text: string;
        time?: number;
        state?: "saved" | "sending" | "sent" | "queued" | "not-sent";
        seq: number;
      };

  const endsMessage = messageEndsOf(events);
  const timeline: TimelineItem[] = [
    ...compactProgressiveProjectionEvents(
      events,
      guidance,
    ).flatMap<TimelineItem>((evt) => {
      if (
        evt?.type === "event" &&
        evt.event?.type === "message" &&
        typeof evt.event.text === "string" &&
        (evt.event.text.trim().length > 0 ||
          (evt.event.delta === true && evt.event.text.length > 0))
      ) {
        return [
          {
            kind: "agent-event" as const,
            text: evt.event.text,
            time: evt.time,
            delta: evt.event.delta === true,
            seq: evt.seq ?? 0,
            sourceEvent: evt,
          },
        ];
      }
      if (
        evt?.type === "event" &&
        evt.event?.type === "thinking" &&
        typeof evt.event.text === "string" &&
        evt.event.text.trim().length > 0
      ) {
        return [
          {
            kind: "thinking" as const,
            text: evt.event.text,
            time: evt.time,
            seq: evt.seq ?? 0,
            endsMessage: endsMessage(evt),
          },
        ];
      }
      const boundaryStrength = agentMessageBoundaryStrength(evt);
      if (boundaryStrength == null) {
        return [];
      }
      return [
        {
          kind: "agent-boundary" as const,
          time: evt?.time,
          seq: evt?.seq ?? 0,
          strength: boundaryStrength,
          endsMessage: endsMessage(evt),
        },
      ];
    }),
    ...(guidance ?? [])
      .filter(
        (item) => typeof item?.text === "string" && item.text.trim().length > 0,
      )
      .map((item, index) => ({
        kind: "guidance" as const,
        text: item.text,
        time: item.date,
        state: item.state,
        seq: Number.MAX_SAFE_INTEGER - (guidance?.length ?? 0) + index,
      })),
  ].sort((a, b) => {
    const aTime = typeof a.time === "number" ? a.time : undefined;
    const bTime = typeof b.time === "number" ? b.time : undefined;
    if (aTime != null && bTime != null && aTime !== bTime) {
      return aTime - bTime;
    }
    if (aTime == null && bTime != null) return 1;
    if (aTime != null && bTime == null) return -1;
    return a.seq - b.seq;
  });

  const blocks: Array<{
    kind: "agent" | "guidance" | "thinking";
    text: string;
    time?: number;
    state?: "saved" | "sending" | "sent" | "queued" | "not-sent";
  }> = [];
  let latestFullText: string | undefined;
  let latestFullHasDelta = false;
  let latestFullSourceEvent: object | undefined;
  let newMessage = false;
  let activeSegmentBaseText: string | undefined;
  let pendingGuidanceSplitBaseText: string | undefined;
  let pendingAgentBoundary:
    | { baseText: string | undefined; strength: "hard" | "soft" }
    | undefined;
  // Guidance that arrived while an agent message was being written. It is
  // shown once that message reaches a markdown block boundary (or ends), so
  // it never splits a sentence, list, or code block.
  let deferredGuidance:
    | { items: typeof blocks; splitAt: number; blockIndex: number }
    | undefined;
  const flushDeferredGuidance = () => {
    if (deferredGuidance == null) return;
    blocks.push(...deferredGuidance.items);
    deferredGuidance = undefined;
  };
  // The agent's reasoning, shown in place. It ends the agent message before
  // it: later text starts a new block.
  const joinThinking = (a: string, b: string) =>
    `${a.trimEnd()}\n\n${b.trimStart()}`;
  const pushThinking = (text: string, time?: number) => {
    const last = blocks[blocks.length - 1];
    if (last?.kind === "thinking") {
      last.text = joinThinking(last.text, text);
      last.time = time ?? last.time;
    } else {
      blocks.push({ kind: "thinking", text, time });
    }
    pendingAgentBoundary = { baseText: latestFullText, strength: "hard" };
  };
  let pendingThinking: { text: string; time?: number } | undefined;
  const flushPendingThinking = () => {
    if (pendingThinking == null) return;
    const { text, time } = pendingThinking;
    pendingThinking = undefined;
    pushThinking(text, time);
  };

  for (const item of timeline) {
    if (item.kind === "agent-boundary" || item.kind === "thinking") {
      newMessage ||= item.endsMessage;
    }
    if (item.kind === "guidance") {
      const block = {
        kind: "guidance" as const,
        text: item.text,
        time: item.time,
        state: item.state,
      };
      const last = blocks[blocks.length - 1];
      if (deferredGuidance != null) {
        deferredGuidance.items.push(block);
      } else if (last?.kind === "agent") {
        deferredGuidance = {
          items: [block],
          splitAt: last.text.length,
          blockIndex: blocks.length - 1,
        };
      } else {
        blocks.push(block);
        pendingGuidanceSplitBaseText = latestFullText;
        activeSegmentBaseText = undefined;
      }
      continue;
    }

    if (item.kind === "thinking") {
      // Reasoning streamed alongside one message's deltas (Codex) waits for
      // that message to end, so it never splits it.
      if (
        blocks[blocks.length - 1]?.kind === "agent" &&
        pendingAgentBoundary == null &&
        latestFullHasDelta
      ) {
        pendingThinking = pendingThinking
          ? {
              text: joinThinking(pendingThinking.text, item.text),
              time: item.time,
            }
          : { text: item.text, time: item.time };
        continue;
      }
      flushDeferredGuidance();
      flushPendingThinking();
      pushThinking(item.text, item.time);
      continue;
    }

    if (item.kind === "agent-boundary" && pendingThinking != null) {
      flushPendingThinking();
      continue;
    }

    if (item.kind === "agent-boundary") {
      if (pendingAgentBoundary == null || item.strength === "hard") {
        pendingAgentBoundary = {
          baseText: latestFullText,
          strength: item.strength,
        };
      }
      // Keep the current segment's base: raw deltas continue the same message
      // across tool events, and forgetting the base would make the next delta
      // repeat the whole turn in the block after a guidance split.
      continue;
    }

    if (pendingAgentBoundary != null) {
      // Terminal, file, reasoning, and usage events can arrive between chunks
      // of one app-server agentMessage. A raw delta remains part of that same
      // message; only an ACP status/finalizer is a definite item boundary.
      // Snapshot events retain the legacy soft-boundary behavior.
      if (
        pendingAgentBoundary.strength === "hard" ||
        item.delta !== true ||
        latestFullHasDelta !== true
      ) {
        pendingGuidanceSplitBaseText = pendingAgentBoundary.baseText;
        activeSegmentBaseText = undefined;
      }
      pendingAgentBoundary = undefined;
    }

    const progressive = mergeProgressiveEventText({
      previous: latestFullText,
      next: item.text,
      previousEvent: latestFullSourceEvent,
      nextEvent: item.sourceEvent,
      previousHasDelta: latestFullHasDelta,
      nextIsDelta: item.delta,
      newMessage,
    });
    newMessage = false;
    if (typeof progressive.text === "string") {
      latestFullText = progressive.text;
      latestFullHasDelta = latestFullHasDelta || item.delta;
      latestFullSourceEvent = progressive.sourceEvent;
      const baseText = pendingGuidanceSplitBaseText ?? activeSegmentBaseText;
      const segmentText = getInterleavedAgentSegmentText(
        baseText,
        progressive.text,
      );
      if (segmentText.trim().length === 0) {
        continue;
      }
      const last = blocks[blocks.length - 1];
      if (last?.kind === "agent" && pendingGuidanceSplitBaseText == null) {
        activeSegmentBaseText = baseText ?? "";
        const deferred = deferredGuidance;
        const boundary =
          deferred?.blockIndex === blocks.length - 1
            ? nextMarkdownBlockBoundary(segmentText, deferred.splitAt)
            : undefined;
        if (boundary == null) {
          last.text = segmentText;
          last.time = item.time ?? last.time;
        } else {
          last.text = segmentText.slice(0, boundary.end);
          flushDeferredGuidance();
          blocks.push({
            kind: "agent",
            text: segmentText.slice(boundary.start),
            time: item.time,
          });
          // Later snapshots of this message continue the new block.
          activeSegmentBaseText = progressive.text.slice(
            0,
            progressive.text.length - segmentText.length + boundary.start,
          );
        }
      } else {
        flushDeferredGuidance();
        blocks.push({
          kind: "agent",
          text: segmentText,
          time: item.time,
        });
        activeSegmentBaseText = baseText ?? "";
      }
      pendingGuidanceSplitBaseText = undefined;
      continue;
    }

    flushDeferredGuidance();
    latestFullText = item.text;
    latestFullHasDelta = item.delta;
    latestFullSourceEvent = item.sourceEvent;
    if (item.text.trim().length === 0) {
      activeSegmentBaseText = "";
      pendingGuidanceSplitBaseText = undefined;
      continue;
    }
    blocks.push({
      kind: "agent",
      text: item.text,
      time: item.time,
    });
    activeSegmentBaseText = "";
    pendingGuidanceSplitBaseText = undefined;
  }
  flushDeferredGuidance();
  flushPendingThinking();

  return blocks;
}

// A report of what the turn is doing says nothing about its text: it must not
// split a paragraph into two blocks.
function isTurnPhase(evt?: AcpStreamMessage): boolean {
  return evt?.type === "event" && evt.event?.type === "turn_phase";
}

function agentMessageBoundaryStrength(
  evt?: AcpStreamMessage,
): "hard" | "soft" | undefined {
  if (!evt) return undefined;
  if (evt.type === "event") {
    return evt.event?.type === "message" || isTurnPhase(evt)
      ? undefined
      : "soft";
  }
  return evt.type === "status" || evt.type === "summary" || evt.type === "error"
    ? "hard"
    : "soft";
}

export function getMountedIntermediateResponseBlocks(
  events: AcpStreamMessage[],
  guidance?: Array<{
    date: number;
    text: string;
    state?: "saved" | "sending" | "sent" | "queued" | "not-sent";
  }>,
): Array<{
  kind: "agent" | "guidance" | "thinking";
  text: string;
  time?: number;
  state?: "saved" | "sending" | "sent" | "queued" | "not-sent";
}> {
  const blocks = getLiveResponseBlocks(events, guidance);
  return trimFinalResponseFromActivity(blocks, getLatestSummaryText(events));
}

// Where the copy of `end` that `text` ends with begins, white space ignored;
// undefined if it doesn't end with one.
function trailingCopyStart(text: string, end: string): number | undefined {
  let i = text.length;
  let j = end.length;
  let start: number | undefined;
  while (true) {
    while (j > 0 && isRegExpWhitespace(end[j - 1])) j -= 1;
    if (j === 0) return start;
    while (i > 0 && isRegExpWhitespace(text[i - 1])) i -= 1;
    if (i === 0 || text[i - 1] !== end[j - 1]) return undefined;
    i -= 1;
    j -= 1;
    start = i;
  }
}

function startsParagraph(text: string, index: number): boolean {
  let newlines = 0;
  let i = index;
  while (i > 0 && isRegExpWhitespace(text[i - 1])) {
    i -= 1;
    if (text[i] === "\n") newlines += 1;
  }
  return i === 0 || newlines >= 2;
}

// Preview projections can combine commentary and the final response into one
// block. Never discard that whole block just because it contains the summary.
// Without message/channel boundaries, prefer duplication to hiding activity.
// White space is ignored: older logs have some between the pieces of a
// message that the final response doesn't have. So this isn't "the same text":
// a copy that differs only by white space ("now here", "nowhere") is hidden.
export function trimFinalResponseFromActivity<
  T extends { kind: "agent" | "guidance" | "thinking"; text: string },
>(blocks: T[], finalResponse?: string): T[] {
  const final = finalResponse?.trim();
  if (!final) return blocks;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block.kind !== "agent") continue;
    const { text } = block;
    let prefix: string;
    const inText = trailingCopyStart(text, final);
    const inFinal = trailingCopyStart(final, text);
    if (inText != null && startsParagraph(text, inText)) {
      prefix = text.slice(0, inText).trimEnd();
    } else if (inFinal != null && startsParagraph(final, inFinal)) {
      prefix = "";
    } else {
      return blocks;
    }
    return prefix
      ? blocks.map((item, index) =>
          index === i ? { ...item, text: prefix } : item,
        )
      : blocks.filter((_, index) => index !== i);
  }
  return blocks;
}

// text.startsWith(prefix), but V8 compares a slice as one block of memory and
// startsWith one character at a time. The texts here are a whole turn so far,
// compared for each of its snapshots.
function hasPrefix(text: string, prefix: string): boolean {
  return (
    text.length >= prefix.length && text.slice(0, prefix.length) === prefix
  );
}

function getInterleavedAgentSegmentText(
  baseText: string | undefined,
  fullText: string,
): string {
  if (!baseText) return fullText;
  if (fullText === baseText) return "";
  if (!hasPrefix(fullText, baseText)) return fullText;
  const suffix = fullText.slice(baseText.length);
  if (!suffix) return "";
  // Look at the one character: /\S$/ would scan all of baseText.
  if (
    isRegExpWhitespace(suffix[0]) &&
    !isRegExpWhitespace(baseText[baseText.length - 1])
  ) {
    return suffix.trimStart();
  }
  return suffix;
}

type ProgressiveMergeCacheChoice = "previous" | "next" | "none";

const progressiveEventMergeCache = new WeakMap<
  object,
  WeakMap<object, Map<number, ProgressiveMergeCacheChoice>>
>();

function mergeProgressiveEventText({
  previous,
  next,
  previousEvent,
  nextEvent,
  previousHasDelta,
  nextIsDelta,
  newMessage,
}: {
  previous: string | undefined;
  next: string | undefined;
  previousEvent?: object;
  nextEvent: object;
  previousHasDelta: boolean;
  nextIsDelta: boolean;
  newMessage: boolean;
}): { text?: string; sourceEvent?: object } {
  const flags =
    (previousHasDelta ? 1 : 0) | (nextIsDelta ? 2 : 0) | (newMessage ? 4 : 0);
  const choices = previousEvent
    ? progressiveEventMergeCache.get(nextEvent)?.get(previousEvent)
    : undefined;
  const cached = choices?.get(flags);
  if (cached === "previous") {
    return { text: previous, sourceEvent: previousEvent };
  }
  if (cached === "next") {
    return { text: next, sourceEvent: nextEvent };
  }
  if (cached === "none") {
    return {};
  }

  const text = mergeProgressiveMessageText(previous, next, {
    previousHasDelta,
    nextIsDelta,
    newMessage,
  });
  const choice: ProgressiveMergeCacheChoice | undefined =
    text == null
      ? "none"
      : text === next
        ? "next"
        : text === previous
          ? "previous"
          : undefined;
  const sourceEvent =
    choice === "next"
      ? nextEvent
      : choice === "previous"
        ? previousEvent
        : undefined;
  if (previousEvent && choice != null) {
    let byPrevious = progressiveEventMergeCache.get(nextEvent);
    if (byPrevious == null) {
      byPrevious = new WeakMap();
      progressiveEventMergeCache.set(nextEvent, byPrevious);
    }
    let byFlags = byPrevious.get(previousEvent);
    if (byFlags == null) {
      byFlags = new Map();
      byPrevious.set(previousEvent, byFlags);
    }
    byFlags.set(flags, choice);
  }
  return { text, sourceEvent };
}

type NormalizedTextRelation =
  | "equal"
  | "previous-prefix"
  | "next-prefix"
  | "different"
  | "empty";

interface NormalizedTextCursor {
  text: string;
  index: number;
  emitted: boolean;
  last?: string;
}

const WHITESPACE = /\s/;

function nextNormalizedTextChar(
  cursor: NormalizedTextCursor,
): string | undefined {
  while (cursor.index < cursor.text.length) {
    const char = cursor.text[cursor.index];
    if (!WHITESPACE.test(char)) {
      cursor.index += 1;
      cursor.emitted = true;
      cursor.last = char;
      return char;
    }
    let next = cursor.index + 1;
    while (next < cursor.text.length && WHITESPACE.test(cursor.text[next])) {
      next += 1;
    }
    cursor.index = next;
    if (
      !cursor.emitted ||
      next >= cursor.text.length ||
      cursor.text[next] === "`" ||
      cursor.last === "`"
    ) {
      continue;
    }
    cursor.last = " ";
    return " ";
  }
  return undefined;
}

function compareNormalizedProgressiveText(
  previous: string,
  next: string,
): NormalizedTextRelation {
  const previousCursor: NormalizedTextCursor = {
    text: previous,
    index: 0,
    emitted: false,
  };
  const nextCursor: NormalizedTextCursor = {
    text: next,
    index: 0,
    emitted: false,
  };
  let previousChar = nextNormalizedTextChar(previousCursor);
  let nextChar = nextNormalizedTextChar(nextCursor);
  if (previousChar == null || nextChar == null) {
    return "empty";
  }
  while (previousChar === nextChar) {
    previousChar = nextNormalizedTextChar(previousCursor);
    nextChar = nextNormalizedTextChar(nextCursor);
    if (previousChar == null || nextChar == null) {
      if (previousChar == null && nextChar == null) return "equal";
      return previousChar == null ? "previous-prefix" : "next-prefix";
    }
  }
  return "different";
}

// A delta is an append-only transport chunk, not a cumulative snapshot.
// Prefix/substring deduplication would drop a chunk such as "I" whenever
// the full turn happened to start with the same character.
function joinDelta(
  previous: string,
  delta: string,
  newMessage: boolean,
): string {
  return newMessage
    ? joinStreamText(previous, delta, { preferParagraphBreaks: true })
    : previous + delta;
}

export function mergeProgressiveMessageText(
  previous: string | undefined,
  next: string | undefined,
  opts?: {
    previousHasDelta?: boolean;
    nextIsDelta?: boolean;
    /** the message that `previous` ends with is complete */
    newMessage?: boolean;
  },
): string | undefined {
  const prev = typeof previous === "string" ? previous : "";
  const cur = typeof next === "string" ? next : "";
  if (!prev || !cur) return undefined;
  if (opts?.nextIsDelta) {
    return joinDelta(prev, cur, opts.newMessage || !opts.previousHasDelta);
  }
  if (cur.startsWith(prev)) return cur;
  if (prev.startsWith(cur)) return prev;
  if (prev.endsWith(cur)) return prev;
  const relation = compareNormalizedProgressiveText(prev, cur);
  if (relation === "previous-prefix") return cur;
  if (relation === "next-prefix") return prev;
  if (relation === "equal") return cur;
  if (relation === "empty") return undefined;
  if (opts?.previousHasDelta) {
    return mergeResponseText(prev, cur, { preferParagraphBreaks: true });
  }
  return undefined;
}

// During a running turn the main chat row should be rendered from the live ACP
// log, not from patchflow-backed chat-row edits. Show all agent message blocks
// seen so far. If there are no agent blocks yet, fall back to the latest
// streamed summary so the row is never blank.
export function getLiveResponseMarkdown(
  events: AcpStreamMessage[],
): string | undefined {
  const blocks = getAgentMessageTexts(events);
  const summary = getLatestSummaryText(events);
  if (blocks.length > 0) {
    return appendGeneratedImageMarkdown(blocks.join("\n\n"), events);
  }
  if (typeof summary === "string" && summary.trim().length > 0) {
    return appendGeneratedImageMarkdown(summary, events);
  }
  return appendGeneratedImageMarkdown(getLatestEventLineText(events), events);
}

// After a Codex turn finishes, keep the mounted intermediate activity visible
// without re-showing the final agent block, since the durable summary is
// rendered separately in the chat row.
export function getMountedIntermediateResponseMarkdown(
  events: AcpStreamMessage[],
): string | undefined {
  const blocks = getAgentMessageTexts(events).map((text) => ({
    kind: "agent" as const,
    text,
  }));
  const trimmedBlocks = trimFinalResponseFromActivity(
    blocks,
    getLatestSummaryText(events),
  );
  const content = trimmedBlocks
    .map(({ text }) => text)
    .join("\n\n")
    .trim();
  return content.length > 0 ? content : undefined;
}

export function getInterruptedResponseMarkdown(
  events: AcpStreamMessage[],
  interruptedText?: string,
): string | undefined {
  const recoveredAgentText = getLiveResponseBlocks(events)
    .filter(({ kind }) => kind === "agent")
    .map(({ text }) => text)
    .join("\n\n");
  const base =
    appendGeneratedImageMarkdown(recoveredAgentText, events) ??
    getLiveResponseMarkdown(events) ??
    getBestResponseText(events) ??
    "";
  const content = `${base}`.trim();
  const suffix = `${interruptedText ?? "Conversation interrupted."}`.trim();
  if (!content) return suffix || undefined;
  if (!suffix || content.includes(suffix)) return content;
  return `${content}\n\n${suffix}`;
}

export function getBestResponseText(
  events: AcpStreamMessage[],
): string | undefined {
  return appendGeneratedImageMarkdown(
    getLatestSummaryText(events) ?? getLatestMessageText(events),
    events,
  );
}
