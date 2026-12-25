/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Button, Drawer, Popconfirm } from "antd";
import { ClockCircleOutlined, LoadingOutlined } from "@ant-design/icons";
import type { CSSProperties } from "react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "@cocalc/frontend/app-framework";
import { TimeAgo } from "@cocalc/frontend/components/time-ago";
import { Tooltip } from "@cocalc/frontend/components/tip";
import StaticMarkdown from "@cocalc/frontend/editors/slate/static-markdown";
import { ChatSourceContent } from "./source-file-context";
import type { InlineCodeLink } from "@cocalc/chat";
import type {
  AcpStreamMessage,
  AcpTurnPhase,
} from "@cocalc/conat/ai/acp/types";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import {
  formatSiteFundedTurnUsageWarning,
  type SiteFundedTurnUsageWarning,
} from "@cocalc/util/ai/site-funded-codex";
import CodexLogPanel from "./codex-log-panel";
import { agentMessageDirectionFromMarkdown } from "./agent-message-presentation";
import {
  reconcileSubagentEvents,
  summarizeSubagentEvents,
} from "./codex-activity";
import type { ActivityLogContext } from "./actions/activity-logs";
import type { CodexLiveLogStatus } from "./use-codex-log";
import "./agent-message-status.css";
import { PeerMessageList, type PeerMessageEvent } from "./peer-message-card";

const activityScrollPositions = new Map<string, number>();
const SCROLL_BOTTOM_SENTINEL = Number.POSITIVE_INFINITY;
const SCROLL_BOTTOM_EPSILON = 1;

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => n.toString().padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

function getSavedScrollPosition(node: HTMLDivElement): number {
  const maxTop = node.scrollHeight - node.clientHeight;
  if (maxTop > 0 && node.scrollTop >= maxTop - SCROLL_BOTTOM_EPSILON) {
    return SCROLL_BOTTOM_SENTINEL;
  }
  return node.scrollTop;
}

type LogRefs = {
  store?: string;
  key?: string;
  subject?: string;
  liveStream?: string;
};

export function reconcileAvailableSubagentEvents(
  events: AcpStreamMessage[] | null | undefined,
  activeThreadIds: readonly string[] | undefined,
): AcpStreamMessage[] | null | undefined {
  if (events == null) return events;
  return reconcileSubagentEvents(events, activeThreadIds);
}

export type AttachedSteerState =
  | "saved"
  | "sending"
  | "sent"
  | "queued"
  | "not-sent";

export interface AttachedSteerMessage {
  messageId: string;
  assistantMessageId?: string;
  date: number;
  text: string;
  state: AttachedSteerState;
}

function renderSteerStatus(state: AttachedSteerState, text: string) {
  const agentDirection = agentMessageDirectionFromMarkdown(text);
  if (state === "saved") {
    return {
      label: "Message saved; receipt by Codex unconfirmed",
      borderColor: UI_COLORS.border,
      background: UI_COLORS.surface,
      pillBackground: UI_COLORS.surface,
      pillColor: UI_COLORS.secondary,
    };
  }
  if (agentDirection === "incoming" && state === "sent") {
    return {
      label: "Agent message received during this turn",
      borderColor: UI_COLORS.infoBg,
      background: UI_COLORS.infoBg,
      pillBackground: UI_COLORS.infoBg,
      pillColor: UI_COLORS.info,
    };
  }
  if (agentDirection === "outgoing" && state === "sent") {
    return {
      label: "Agent guidance sent",
      borderColor: UI_COLORS.successBg,
      background: UI_COLORS.successBg,
      pillBackground: UI_COLORS.successBg,
      pillColor: UI_COLORS.success,
    };
  }
  switch (state) {
    case "sending":
      return {
        label: "Sending guidance",
        borderColor: UI_COLORS.infoBg,
        background: UI_COLORS.infoBg,
        pillBackground: UI_COLORS.infoBg,
        pillColor: UI_COLORS.info,
      };
    case "queued":
      return {
        label: "Guidance queued",
        borderColor: UI_COLORS.warningBg,
        background: UI_COLORS.warningBg,
        pillBackground: UI_COLORS.warningBg,
        pillColor: UI_COLORS.warning,
      };
    case "not-sent":
      return {
        label: "Guidance not sent",
        borderColor: UI_COLORS.dangerBg,
        background: UI_COLORS.dangerBg,
        pillBackground: UI_COLORS.dangerBg,
        pillColor: UI_COLORS.danger,
      };
    default:
      return {
        label: "Sent into this turn",
        borderColor: UI_COLORS.infoBg,
        background: UI_COLORS.infoBg,
        pillBackground: UI_COLORS.infoBg,
        pillColor: UI_COLORS.info,
      };
  }
}

export function SteerGuidanceCard({ steer }: { steer: AttachedSteerMessage }) {
  const status = renderSteerStatus(steer.state, steer.text);
  return (
    <section
      aria-label={status.label}
      className="cocalc-steer-guidance-card"
      style={{
        padding: "8px 10px 10px",
        borderRadius: 10,
        background: status.background,
        color: UI_COLORS.text,
        border: `1px solid ${status.borderColor}`,
      }}
    >
      <div style={{ marginBottom: 7 }}>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "2px 8px",
            borderRadius: 999,
            background: status.pillBackground,
            color: status.pillColor,
            fontSize: 12,
            fontWeight: 600,
            lineHeight: 1.2,
          }}
        >
          {steer.state === "sending" ? (
            <LoadingOutlined spin style={{ fontSize: 12 }} />
          ) : null}
          {status.label}
        </span>
      </div>
      <div
        className="cocalc-steer-guidance-content"
        style={{
          fontSize: 13,
          color: UI_COLORS.secondary,
          minWidth: 0,
          overflowWrap: "anywhere",
        }}
      >
        <ChatSourceContent>
          <StaticMarkdown
            value={steer.text}
            style={{
              fontSize: 13,
              color: UI_COLORS.secondary,
              overflowWrap: "anywhere",
            }}
          />
        </ChatSourceContent>
      </div>
    </section>
  );
}

export function AttachedSteerStatusList({
  attachedSteers,
}: {
  attachedSteers?: AttachedSteerMessage[];
}) {
  const steerItems = Array.isArray(attachedSteers) ? attachedSteers : [];
  if (steerItems.length === 0) return null;
  return (
    <div
      className="cocalc-steer-guidance-list"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        marginTop: 5,
        marginBottom: 8,
      }}
    >
      {steerItems.map((steer) => {
        return <SteerGuidanceCard key={steer.messageId} steer={steer} />;
      })}
    </div>
  );
}

export function InlineSteerStatusRow({
  steer,
}: {
  steer?: AttachedSteerMessage;
}) {
  if (!steer) return null;
  return <AttachedSteerStatusList attachedSteers={[steer]} />;
}

// Agents can think for many minutes before a step on hard problems, so only
// a long silence is worth a warning color.
export function UsageWarningNotice({
  warning,
}: {
  warning?: SiteFundedTurnUsageWarning;
}) {
  if (!warning) return null;
  return (
    <div
      role="status"
      data-testid="agent-usage-warning"
      style={{
        marginBottom: 8,
        color: warning.threshold >= 95 ? UI_COLORS.danger : UI_COLORS.warning,
      }}
    >
      {formatSiteFundedTurnUsageWarning(warning)}
    </div>
  );
}

export const STALE_ACTIVITY_MS = 15 * 60 * 1000;
// Shorter gaps are ordinary pauses between streamed updates.
export const QUIET_ACTIVITY_MS = 10 * 1000;

/** Whether the log shows a tool call or command that has not finished. */
export function hasOpenToolWork(
  events: readonly AcpStreamMessage[] | null | undefined,
): boolean {
  const open = new Map<string, boolean>();
  for (const message of events ?? []) {
    if (message?.type !== "event") continue;
    const event = message.event as any;
    if (event?.type === "harness" && event.kind === "update") {
      const update = event.data;
      if (
        (update?.sessionUpdate === "tool_call" ||
          update?.sessionUpdate === "tool_call_update") &&
        typeof update.toolCallId === "string" &&
        typeof update.status === "string"
      )
        open.set(
          `tool:${update.toolCallId}`,
          update.status === "pending" || update.status === "in_progress",
        );
    } else if (event?.type === "terminal" && event.terminalId) {
      if (event.phase === "start")
        open.set(`terminal:${event.terminalId}`, true);
      else if (event.phase === "exit")
        open.set(`terminal:${event.terminalId}`, false);
    }
  }
  return [...open.values()].some(Boolean);
}

// How long the notice of a retry is shown after the retry was sent. A model that
// answers may think for minutes before it sends anything, and nothing says that
// the retry worked. A retry that fails brings a notice of its own.
const RETRY_NOTICE_MS = 30_000;

/**
 * The agent's notice that it sends its last model request again, while nothing
 * newer has arrived. Reports of usage and settings are not news from the model.
 */
export function pendingRetry(
  events: readonly AcpStreamMessage[] | null | undefined,
):
  | { attempt: number; maxRetries: number; delayMs: number; why?: string }
  | undefined {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const message = events![i];
    if (message?.type === "usage") continue;
    if (message?.type !== "event") return;
    const event = message.event as any;
    if (event?.type !== "harness") return;
    if (
      event.kind === "controls" ||
      (event.kind === "update" &&
        [
          "usage_update",
          "config_option_update",
          "session_info_update",
        ].includes(event.data?.sessionUpdate))
    )
      continue;
    if (event.kind !== "retry") return;
    const { attempt, maxRetries, delayMs, status, reason } = event.data ?? {};
    if (typeof attempt !== "number" || typeof maxRetries !== "number") return;
    return {
      attempt,
      maxRetries,
      delayMs: typeof delayMs === "number" ? delayMs : 0,
      why:
        reason === "overloaded"
          ? "The model is overloaded."
          : reason === "rate_limit"
            ? "The model accepts fewer requests at the moment."
            : typeof status === "number"
              ? `The model answered with an error (HTTP ${status}).`
              : "The model did not answer.",
    };
  }
}

function formatTimestampTitle(ms: number): string {
  return new Date(ms).toLocaleString();
}

export function resolveLiveRunStartMs({
  startedAtMs,
  date,
}: {
  startedAtMs?: number;
  date: number;
}): number {
  return typeof startedAtMs === "number" && Number.isFinite(startedAtMs)
    ? startedAtMs
    : date;
}

export function resolveActivityDurationLabel({
  generating,
  durationLabel,
  runStartMs,
  lastActivityAtMs,
}: {
  generating: boolean;
  durationLabel: string;
  runStartMs: number;
  lastActivityAtMs?: number;
}): string {
  if (durationLabel.trim()) return durationLabel;
  if (
    !generating &&
    typeof lastActivityAtMs === "number" &&
    Number.isFinite(lastActivityAtMs) &&
    lastActivityAtMs > runStartMs
  ) {
    return formatElapsed(lastActivityAtMs - runStartMs);
  }
  return durationLabel;
}

export function describeLastActivity({
  generating,
  lastActivityAtMs,
  now = Date.now(),
  toolRunning = false,
  phase,
  retryDelayMs,
}: {
  generating: boolean;
  lastActivityAtMs?: number;
  now?: number;
  toolRunning?: boolean;
  phase?: AcpTurnPhase;
  /** Set while the agent's last word is that it tries again after this time. */
  retryDelayMs?: number;
}): {
  label?: string;
  ageMs?: number;
  stale: boolean;
  quiet?: "thinking" | "tool" | "compacting" | "retrying";
} {
  if (!generating) {
    return { label: undefined, ageMs: undefined, stale: false };
  }
  if (
    typeof lastActivityAtMs !== "number" ||
    !Number.isFinite(lastActivityAtMs)
  ) {
    return { label: "Starting...", ageMs: undefined, stale: false };
  }
  const ageMs = Math.max(0, now - lastActivityAtMs);
  const stale = ageMs >= STALE_ACTIVITY_MS;
  if (retryDelayMs != null && ageMs < retryDelayMs + RETRY_NOTICE_MS) {
    return {
      label: `Trying again · ${formatElapsed(ageMs)}`,
      ageMs,
      stale,
      quiet: "retrying",
    };
  }
  if (phase === "compacting") {
    return {
      label: `Summarizing its context · ${formatElapsed(ageMs)}`,
      ageMs,
      stale,
      quiet: "compacting",
    };
  }
  if (ageMs >= QUIET_ACTIVITY_MS) {
    // Say what a quiet turn is doing, like Claude Code's "Thinking…".
    const quiet = toolRunning || phase === "tool" ? "tool" : "thinking";
    return {
      label: `${quiet === "tool" ? "Waiting for a command or tool" : "Thinking"} · ${formatElapsed(ageMs)}`,
      ageMs,
      stale,
      quiet,
    };
  }
  return { label: `${formatElapsed(ageMs)} ago`, ageMs, stale };
}

interface AgentMessageStatusProps {
  show: boolean;
  /** Shown on the turn when the account is close to an included-AI limit. */
  usageWarning?: SiteFundedTurnUsageWarning;
  generating: boolean;
  durationLabel: string;
  lastActivityAtMs?: number;
  /** What the running turn reports it is doing, if its host says so. */
  phase?: AcpTurnPhase;
  startedAtMs?: number;
  fontSize?: number;
  project_id?: string;
  path?: string;
  activityBasePath?: string;
  date: number;
  logRefs: LogRefs;
  activityContext: ActivityLogContext;
  inlineCodeLinks?: InlineCodeLink[];
  openDrawerToken?: number;
  focusAttentionId?: string;
  jumpText?: string;
  jumpToken?: number;
  onOpenGitBrowser?: () => void;
  onDrawerOpenChange?: (open: boolean) => void;
  logEvents?: AcpStreamMessage[] | null;
  deleteLog?: () => Promise<void>;
  attachedSteers?: AttachedSteerMessage[];
  activitySteers?: AttachedSteerMessage[];
  interruptRequested?: boolean;
  onInterrupt?: () => void;
  activityLiveStatus?: CodexLiveLogStatus;
  activeDescendantThreadIds?: readonly string[];
  backgroundTerminalProcesses?: number;
  activityToggle?: {
    expanded: boolean;
    label: string;
    loading: boolean;
    disabled: boolean;
    onToggle: () => void;
  };
  /** One row with no margin, for a toolbar slot. */
  inline?: boolean;
}

interface AgentActivityChipProps {
  agentLabel?: string;
  generating: boolean;
  durationLabel: string;
  lastActivityAtMs?: number;
  startedAtMs?: number;
  date: number;
  onOpen: () => void;
  style?: CSSProperties;
  liveStatus?: CodexLiveLogStatus;
  activeSubagents?: number;
  toolRunning?: boolean;
  phase?: AcpTurnPhase;
  retry?: ReturnType<typeof pendingRetry>;
}

export function AgentActivityChip({
  generating,
  durationLabel,
  lastActivityAtMs,
  startedAtMs,
  date,
  onOpen,
  style,
  liveStatus = "idle",
  activeSubagents = 0,
  agentLabel = "Codex",
  toolRunning = false,
  phase,
  retry,
}: AgentActivityChipProps) {
  const runStartMs = resolveLiveRunStartMs({ startedAtMs, date });
  const lastActivityInfo = useMemo(
    () =>
      describeLastActivity({
        generating,
        lastActivityAtMs,
        now: Date.now(),
        toolRunning,
        phase,
        retryDelayMs: retry?.delayMs,
      }),
    [
      generating,
      lastActivityAtMs,
      durationLabel,
      toolRunning,
      phase,
      retry?.delayMs,
    ],
  );
  const lastActivityColor = lastActivityInfo.stale
    ? UI_COLORS.warning
    : UI_COLORS.secondary;
  const liveStatusIssue =
    generating && (liveStatus === "reconnecting" || liveStatus === "error");
  const palette = generating
    ? {
        background: UI_COLORS.warningBg,
        border: UI_COLORS.warning,
        text: UI_COLORS.warning,
        accent: liveStatusIssue
          ? liveStatus === "error"
            ? UI_COLORS.danger
            : UI_COLORS.warning
          : UI_COLORS.warning,
      }
    : {
        background: UI_COLORS.inset,
        border: UI_COLORS.border,
        text: UI_COLORS.secondary,
        accent: liveStatusIssue
          ? liveStatus === "error"
            ? UI_COLORS.danger
            : UI_COLORS.warning
          : UI_COLORS.secondary,
      };

  const started =
    Number.isFinite(runStartMs) && runStartMs > 0
      ? new Date(runStartMs)
      : undefined;
  return (
    <Tooltip
      allow_touch
      ignore_hide_setting
      title={
        <div>
          {started ? (
            <div>
              Started <TimeAgo date={started} />
            </div>
          ) : (
            <div>Start time unavailable</div>
          )}
          {liveStatusIssue ? (
            <div>
              Activity stream:{" "}
              {liveStatus === "error" ? "disconnected" : "reconnecting"}
            </div>
          ) : null}
        </div>
      }
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onOpen();
          }
        }}
        aria-label={`Open ${agentLabel} activity details`}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          padding: "4px 9px",
          borderRadius: 999,
          background: palette.background,
          border: `1px solid ${palette.border}`,
          lineHeight: 1.2,
          cursor: "pointer",
          boxShadow: generating
            ? `inset 0 0 0 1px ${palette.border}`
            : undefined,
          ...style,
        }}
      >
        <span
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: palette.accent,
            flex: "0 0 auto",
          }}
        />
        {generating ? (
          <ClockCircleOutlined
            style={{ fontSize: 11, color: palette.accent }}
          />
        ) : null}
        <span
          style={{
            color: palette.text,
            fontSize: 12,
            fontWeight: generating ? 600 : 500,
          }}
        >
          {generating
            ? `Running ${durationLabel}`
            : `Worked for ${durationLabel}`}
        </span>
        {activeSubagents > 0 ? (
          <span
            style={{ color: UI_COLORS.warning, fontSize: 12, fontWeight: 600 }}
          >
            · {activeSubagents} subagent{activeSubagents === 1 ? "" : "s"}{" "}
            working
          </span>
        ) : null}
        {generating && lastActivityInfo.label ? (
          <Tooltip
            title={
              typeof lastActivityAtMs === "number" &&
              Number.isFinite(lastActivityAtMs) ? (
                <span>
                  {lastActivityInfo.quiet === "thinking"
                    ? "No new output yet: the agent is thinking. On hard problems this can take several minutes before its next step. "
                    : lastActivityInfo.quiet === "tool"
                      ? "Waiting for a command or tool call to finish. "
                      : lastActivityInfo.quiet === "compacting"
                        ? "The conversation got long, so the agent is summarizing it before it goes on. This can take a few minutes. "
                        : lastActivityInfo.quiet === "retrying" && retry
                          ? `${retry.why} The agent tries again by itself: attempt ${retry.attempt} of ${retry.maxRetries}. `
                          : ""}
                  Last backend activity{" "}
                  <TimeAgo date={new Date(lastActivityAtMs)} /> at{" "}
                  {formatTimestampTitle(lastActivityAtMs)}
                </span>
              ) : (
                `The turn is running, but no ${agentLabel} activity event has arrived yet.`
              )
            }
          >
            <span
              style={{
                color: generating ? palette.text : lastActivityColor,
                fontSize: 12,
                fontWeight: generating ? 500 : undefined,
                opacity: 0.82,
              }}
            >
              {lastActivityInfo.label}
            </span>
          </Tooltip>
        ) : null}
        {liveStatusIssue ? (
          <Tooltip
            title={
              liveStatus === "error"
                ? `The ${agentLabel} activity stream did not reconnect. Refresh this browser tab if the turn appears stuck.`
                : `The ${agentLabel} activity stream is reconnecting. New activity may be delayed.`
            }
          >
            <span
              style={{
                color:
                  liveStatus === "error" ? UI_COLORS.danger : UI_COLORS.warning,
                fontSize: 12,
                fontWeight: 500,
              }}
            >
              {liveStatus === "error"
                ? "Stream disconnected"
                : "Stream reconnecting"}
            </span>
          </Tooltip>
        ) : null}
      </div>
    </Tooltip>
  );
}

export function AgentMessageStatus({
  show,
  generating,
  durationLabel,
  lastActivityAtMs,
  phase,
  startedAtMs,
  fontSize,
  project_id,
  path,
  activityBasePath,
  date,
  logRefs,
  activityContext,
  inlineCodeLinks,
  openDrawerToken,
  focusAttentionId,
  jumpText,
  jumpToken,
  onOpenGitBrowser,
  onDrawerOpenChange,
  logEvents,
  deleteLog,
  attachedSteers,
  activitySteers,
  interruptRequested = false,
  onInterrupt,
  activityLiveStatus,
  activeDescendantThreadIds,
  backgroundTerminalProcesses = 0,
  activityToggle,
  inline = false,
  usageWarning,
}: AgentMessageStatusProps) {
  const [showDrawer, setShowDrawer] = useState(false);
  const [activitySize, setActivitySize0] = useState<number>(
    parseInt(localStorage?.acpActivitySize ?? "600"),
  );
  const persistKey = `${(project_id ?? "no-project").slice(0, 8)}:${
    path ?? ""
  }:${date}`;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pendingRestoreRef = useRef<number | null>(null);
  const restoringRef = useRef(false);
  const restoreGenerationRef = useRef(0);
  const [contentVersion, setContentVersion] = useState(0);
  const [tick, setTick] = useState(0);
  const runStartMs = resolveLiveRunStartMs({ startedAtMs, date });
  const liveDurationLabel = useMemo(() => {
    if (generating && Number.isFinite(runStartMs) && runStartMs > 0) {
      return formatElapsed(Date.now() - runStartMs);
    }
    return resolveActivityDurationLabel({
      generating,
      durationLabel,
      runStartMs,
      lastActivityAtMs,
    });
  }, [runStartMs, durationLabel, generating, lastActivityAtMs, tick]);
  const setActivitySize = (size: number) => {
    setActivitySize0(size);
    try {
      localStorage.acpActivitySize = size;
    } catch {}
  };
  const handleDrawerClose = () => {
    const node = scrollRef.current;
    if (node) {
      activityScrollPositions.set(persistKey, getSavedScrollPosition(node));
    }
    pendingRestoreRef.current = null;
    setShowDrawer(false);
  };
  const handleScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    if (restoringRef.current) return;
    activityScrollPositions.set(persistKey, getSavedScrollPosition(node));
    pendingRestoreRef.current = null;
  };
  const handleJumpToBottom = () => {
    const node = scrollRef.current;
    if (!node) return;
    const maxTop = node.scrollHeight - node.clientHeight;
    restoringRef.current = true;
    node.scrollTop = Math.max(0, maxTop);
    restoringRef.current = false;
    pendingRestoreRef.current = SCROLL_BOTTOM_SENTINEL;
    activityScrollPositions.set(persistKey, SCROLL_BOTTOM_SENTINEL);
  };

  useEffect(() => {
    if (!generating) return;
    const handle = window.setInterval(() => {
      setTick((n) => n + 1);
    }, 1000);
    return () => window.clearInterval(handle);
  }, [generating]);

  useEffect(() => {
    if (!showDrawer) return;
    const saved = activityScrollPositions.get(persistKey);
    pendingRestoreRef.current = saved ?? null;
  }, [persistKey, showDrawer]);

  useEffect(() => {
    if (!showDrawer) return;
    const restoreGeneration = ++restoreGenerationRef.current;
    if (typeof requestAnimationFrame === "function") {
      let frame: number | undefined;
      let cancelled = false;
      const deadline = Date.now() + 1500;
      const attemptRestore = () => {
        if (cancelled || restoreGeneration !== restoreGenerationRef.current) {
          return;
        }
        const node = scrollRef.current;
        const target = pendingRestoreRef.current;
        if (!node || target == null) return;
        const maxTop = node.scrollHeight - node.clientHeight;
        const wantsBottom = target === SCROLL_BOTTOM_SENTINEL;
        if (!wantsBottom && maxTop < target && Date.now() < deadline) {
          frame = requestAnimationFrame(attemptRestore);
          return;
        }
        const nextTop = wantsBottom
          ? Math.max(0, maxTop)
          : Math.min(target, Math.max(0, maxTop));
        restoringRef.current = true;
        node.scrollTop = nextTop;
        frame = requestAnimationFrame(() => {
          if (cancelled || restoreGeneration !== restoreGenerationRef.current) {
            restoringRef.current = false;
            return;
          }
          restoringRef.current = false;
          if (wantsBottom && Date.now() < deadline) {
            frame = requestAnimationFrame(attemptRestore);
            return;
          }
          pendingRestoreRef.current = null;
          activityScrollPositions.set(persistKey, getSavedScrollPosition(node));
        });
      };
      frame = requestAnimationFrame(attemptRestore);
      return () => {
        cancelled = true;
        if (frame != null) cancelAnimationFrame(frame);
      };
    }
    const node = scrollRef.current;
    const target = pendingRestoreRef.current;
    if (!node || target == null) return;
    const maxTop = node.scrollHeight - node.clientHeight;
    const nextTop =
      target === SCROLL_BOTTOM_SENTINEL
        ? Math.max(0, maxTop)
        : Math.min(target, Math.max(0, maxTop));
    restoringRef.current = true;
    node.scrollTop = nextTop;
    restoringRef.current = false;
    pendingRestoreRef.current = null;
    activityScrollPositions.set(persistKey, getSavedScrollPosition(node));
  }, [persistKey, showDrawer, contentVersion]);

  useEffect(() => {
    if (!show) return;
    if (typeof openDrawerToken !== "number" || openDrawerToken <= 0) return;
    setShowDrawer(true);
  }, [show, openDrawerToken]);

  useEffect(() => {
    if (!showDrawer || !focusAttentionId) return;
    // A notification target takes precedence over the drawer's saved scroll
    // position. Otherwise its restoration loop can move the focused card back
    // off-screen on the next animation frame.
    restoreGenerationRef.current += 1;
    pendingRestoreRef.current = null;
    restoringRef.current = false;
    let canceled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const focusTarget = () => {
      if (canceled) return;
      const target = Array.from(
        document.querySelectorAll<HTMLElement>("[data-codex-attention-id]"),
      ).find(
        (node) =>
          node.getAttribute("data-codex-attention-id") === focusAttentionId,
      );
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: "center" });
        const scrollNode = scrollRef.current;
        if (scrollNode) {
          activityScrollPositions.set(
            persistKey,
            getSavedScrollPosition(scrollNode),
          );
        }
        return;
      }
      attempts += 1;
      if (attempts < 30) {
        timer = setTimeout(focusTarget, 50);
      }
    };
    timer = setTimeout(focusTarget, 0);
    return () => {
      canceled = true;
      if (timer != null) clearTimeout(timer);
    };
  }, [
    contentVersion,
    focusAttentionId,
    openDrawerToken,
    persistKey,
    showDrawer,
  ]);

  useEffect(() => {
    onDrawerOpenChange?.(showDrawer);
  }, [onDrawerOpenChange, showDrawer]);

  const effectiveLogEvents = useMemo(
    () =>
      reconcileAvailableSubagentEvents(
        logEvents,
        activeDescendantThreadIds ?? (generating === false ? [] : undefined),
      ),
    [activeDescendantThreadIds, generating, logEvents],
  );
  const activeSubagents =
    activeDescendantThreadIds != null
      ? new Set(activeDescendantThreadIds).size
      : summarizeSubagentEvents(effectiveLogEvents ?? []).active;
  const peerMessages = (effectiveLogEvents ?? []).flatMap((message) =>
    message.type === "event" && message.event.type === "peerMessage"
      ? [message.event as PeerMessageEvent]
      : [],
  );
  const backgroundCommands = Math.max(
    0,
    Number.isFinite(backgroundTerminalProcesses)
      ? Math.floor(backgroundTerminalProcesses)
      : 0,
  );
  const outstandingWork = activeSubagents + backgroundCommands;

  if (!show) return null;

  const openActivity = () => setShowDrawer(true);

  return (
    <>
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 8,
          marginBottom: inline ? 0 : 8,
          flexWrap: inline ? "nowrap" : "wrap",
        }}
      >
        <AgentActivityChip
          agentLabel="Agent"
          generating={generating}
          durationLabel={liveDurationLabel}
          lastActivityAtMs={lastActivityAtMs}
          startedAtMs={startedAtMs}
          date={date}
          onOpen={openActivity}
          liveStatus={activityLiveStatus}
          activeSubagents={activeSubagents}
          toolRunning={hasOpenToolWork(effectiveLogEvents)}
          phase={phase}
          retry={generating ? pendingRetry(effectiveLogEvents) : undefined}
        />
        {activityToggle && (
          <Button
            size="small"
            type="text"
            style={{ color: UI_COLORS.muted }}
            aria-expanded={activityToggle.expanded}
            loading={activityToggle.loading}
            disabled={activityToggle.disabled}
            onClick={activityToggle.onToggle}
          >
            {activityToggle.label}
          </Button>
        )}
        {(generating || outstandingWork > 0) && onInterrupt ? (
          // Confirm first: a stray tap (e.g. a phone waking up) must not cut
          // off a running agent, which is then told that you stopped it.
          <Popconfirm
            title={
              outstandingWork > 0
                ? "Stop this turn and all of its background work?"
                : "Interrupt the agent's turn?"
            }
            description="The agent stops what it is doing and is told that you interrupted it."
            okText={outstandingWork > 0 ? "Stop all" : "Interrupt"}
            cancelText="Keep running"
            okButtonProps={{ danger: true }}
            disabled={interruptRequested}
            onConfirm={onInterrupt}
          >
            <Button
              size="small"
              disabled={interruptRequested}
              loading={interruptRequested}
            >
              {interruptRequested
                ? "Stopping..."
                : outstandingWork > 0
                  ? "Stop all"
                  : "Interrupt"}
            </Button>
          </Popconfirm>
        ) : null}
      </div>
      {!generating && outstandingWork > 0 ? (
        <div
          role="status"
          style={{
            marginBottom: 8,
            color: UI_COLORS.warning,
            fontWeight: 600,
          }}
        >
          Manager finished ·{" "}
          {activeSubagents > 0
            ? `${activeSubagents} subagent${activeSubagents === 1 ? " is" : "s are"} still running`
            : ""}
          {activeSubagents > 0 && backgroundCommands > 0 ? " · " : ""}
          {backgroundCommands > 0
            ? `${backgroundCommands} background command${backgroundCommands === 1 ? " is" : "s are"} still running`
            : ""}{" "}
          · AI usage may continue
        </div>
      ) : null}
      <UsageWarningNotice warning={usageWarning} />
      {(!activityToggle || activityToggle.expanded) && (
        <>
          <AttachedSteerStatusList attachedSteers={attachedSteers} />
          <PeerMessageList events={peerMessages} />
        </>
      )}

      <Drawer
        title={
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <span>Agent activity</span>
            {onOpenGitBrowser ? (
              <Button
                size="small"
                onClick={() => {
                  handleDrawerClose();
                  onOpenGitBrowser();
                }}
              >
                Open git browser
              </Button>
            ) : null}
          </div>
        }
        placement="right"
        open={showDrawer}
        onClose={handleDrawerClose}
        destroyOnHidden
        size={activitySize}
        resizable={{
          onResize: setActivitySize,
        }}
      >
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          style={{ height: "100%", overflowY: "auto" }}
        >
          <CodexLogPanel
            generating={generating === true}
            fontSize={fontSize}
            persistKey={persistKey}
            basePath={activityBasePath}
            chatPath={path}
            logStore={logRefs.store}
            logKey={logRefs.key}
            logSubject={logRefs.subject}
            liveLogStream={logRefs.liveStream}
            logProjectId={project_id}
            logEnabled={showDrawer}
            events={effectiveLogEvents}
            activityContext={activityContext}
            onJumpToBottom={handleJumpToBottom}
            jumpText={jumpText}
            jumpToken={jumpToken}
            onEventsChange={() => setContentVersion((prev) => prev + 1)}
            durationLabel={liveDurationLabel}
            projectId={project_id}
            inlineCodeLinks={inlineCodeLinks}
            onOpenFileLink={handleDrawerClose}
            deleteLog={deleteLog}
            activitySteers={activitySteers}
          />
        </div>
      </Drawer>
    </>
  );
}
