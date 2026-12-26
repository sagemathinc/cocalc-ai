import { LoadingOutlined } from "@ant-design/icons";
import { Button, Popconfirm, Space, Tag, Typography } from "antd";
import { mergeProgressiveMessageText, type InlineCodeLink } from "@cocalc/chat";
import type {
  AcpStreamEvent,
  AcpStreamMessage as AcpLogStreamMessage,
} from "@cocalc/conat/ai/acp/types";
import {
  React,
  redux,
  useEffect,
  useMemo,
  useState,
} from "@cocalc/frontend/app-framework";
import { alert_message } from "@cocalc/frontend/alerts";
import CopyButton from "@cocalc/frontend/components/copy-button";
import { TimeAgo } from "@cocalc/frontend/components/time-ago";
import { Tooltip } from "@cocalc/frontend/components/tip";
import { IS_TOUCH } from "@cocalc/frontend/feature";
import StaticMarkdown from "./bounded-static-markdown";
import { ChatSourceContent } from "./source-file-context";
import { getProjectHomeDirectory } from "@cocalc/frontend/project/home-directory";
import {
  parseLineFromHashFragment,
  parsePathWithOptionalLineSuffix,
} from "@cocalc/frontend/project/parse-path-line";
import { useEffectiveEditorThemeForPath } from "@cocalc/frontend/project/workspaces/use-effective-editor-theme";
import type { LineDiffResult } from "@cocalc/util/line-diff";
import { formatSiteFundedTurnUsageWarning } from "@cocalc/util/ai/site-funded-codex";
import { containingPath, humanSize, plural } from "@cocalc/util/misc";
import { isAbsolutePath, normalizeAbsolutePath } from "@cocalc/util/path-model";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import type { AttachedSteerMessage } from "./agent-message-status";
import { agentMessageDirectionFromMarkdown } from "./agent-message-presentation";
import { formatCodexErrorForDisplay } from "./codex-error-presentation";
import { lite } from "@cocalc/frontend/lite";
import { CodexVmApprovalPrompt } from "./codex-vm-approval";
import { ActivityDiff } from "./activity-diff";
import { activityPathContexts } from "./activity-path-context";
import { PeerMessageCard, type PeerMessageEvent } from "./peer-message-card";
import { useChatEmbeddingOptions } from "./embedding-options";
import { openProjectFileResult } from "./open-result";
import { projectFileTargetFromHref } from "./project-file-target";
import { HarnessToolRow, updateHarnessTool } from "./harness-tool";
import type { HarnessToolEntry } from "./harness-tool";
import {
  HarnessPlanRow,
  harnessPlanToMarkdown,
  updateHarnessPlan,
} from "./harness-plan";
import type { HarnessPlanEntry } from "./harness-plan";
import {
  ActivityCodeBlock,
  MAX_TERMINAL_PAGE_CHARS,
  stripAnsi,
  toFencedCodeBlock,
} from "./activity-code-block";

const { Text } = Typography;
const OpenActivityFileContext = React.createContext<
  ((target: { path: string; line?: number }) => void) | undefined
>(undefined);
type SubagentEvent = Extract<AcpStreamEvent, { type: "subagent" }>;
type SubagentActivityItem = SubagentEvent & { seq: number; time?: number };
type ActivityEntry =
  | HarnessToolEntry
  | HarnessPlanEntry
  | {
      kind: "reasoning";
      id: string;
      seq: number;
      time?: number;
      text?: string;
      delta?: boolean;
    }
  | {
      kind: "agent";
      id: string;
      seq: number;
      time?: number;
      text?: string;
      delta?: boolean;
    }
  | {
      kind: "status";
      id: string;
      seq: number;
      time?: number;
      label: string;
      detail?: string;
      level?: "info" | "warning" | "error";
    }
  | {
      kind: "config";
      id: string;
      seq: number;
      time?: number;
      model: string;
      reasoning?: string;
      serviceTier?: string;
      appServerServiceTier?: string | null;
      sessionMode?: string;
      sandbox?: string;
      workingDirectory?: string;
      authSource?: string;
    }
  | {
      kind: "diff";
      id: string;
      seq: number;
      time?: number;
      path: string;
      diff: LineDiffResult;
    }
  | {
      kind: "terminal";
      id: string;
      seq: number;
      time?: number;
      terminalId: string;
      command?: string;
      args?: string[];
      cwd?: string;
      output: string;
      truncated?: boolean;
      completed?: boolean;
      exitStatus?: {
        exitCode?: number;
        signal?: string;
      };
    }
  | {
      kind: "file";
      id: string;
      seq: number;
      time?: number;
      path: string;
      operation: "read" | "write";
      cwd?: string;
      command?: string;
      args?: string[];
      bytes?: number;
      bytesKnown?: boolean;
      truncated?: boolean;
      line?: number;
      limit?: number;
      existed?: boolean;
    }
  | {
      kind: "image";
      id: string;
      seq: number;
      time?: number;
      imageId?: string;
      status: string;
      revisedPrompt?: string;
      savedPath?: string;
      blob?: {
        uuid: string;
        filename: string;
        url: string;
      };
    }
  | {
      kind: "subagents";
      id: string;
      seq: number;
      time?: number;
      agents: SubagentActivityItem[];
    }
  | {
      kind: "steer";
      id: string;
      seq: number;
      time?: number;
      text: string;
      state: AttachedSteerMessage["state"];
    }
  | {
      kind: "peer-message";
      id: string;
      seq: number;
      time?: number;
      event: PeerMessageEvent;
    };

export interface CodexActivityProps {
  events?: AcpLogStreamMessage[];
  generating?: boolean;
  fontSize?: number;
  durationLabel?: string;
  persistKey?: string;
  projectId?: string;
  basePath?: string;
  chatPath?: string;
  inlineCodeLinks?: InlineCodeLink[];
  onDeleteEvents?: () => void;
  onDeleteAllEvents?: () => void;
  onJumpToBottom?: () => void;
  jumpText?: string;
  jumpToken?: number;
  expanded?: boolean;
  onOpenFileLink?: () => void;
  activitySteers?: AttachedSteerMessage[];
}

function renderSteerStatus(state: AttachedSteerMessage["state"], text: string) {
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
        borderColor: UI_COLORS.danger,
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

// Persist log visibility per chat message so Virtuoso remounts don’t reset it.
const expandedState = new Map<string, boolean>();
export const ACTIVITY_PAGE_SIZE = 100;

export const CodexActivity: React.FC<CodexActivityProps> = ({
  events,
  generating,
  fontSize,
  durationLabel,
  persistKey,
  projectId,
  basePath,
  chatPath,
  inlineCodeLinks,
  onDeleteEvents,
  onDeleteAllEvents,
  onJumpToBottom,
  jumpText,
  jumpToken,
  expanded: initExpanded,
  onOpenFileLink,
  activitySteers,
}): React.ReactElement | null => {
  const entries = useMemo(
    () => normalizeEvents(events ?? [], activitySteers),
    [events, activitySteers],
  );
  const [chosenStart, setChosenStart] = useState<number>();
  const handledJump = React.useRef(0);
  const latestStart = Math.max(0, entries.length - ACTIVITY_PAGE_SIZE);
  const pageStart = Math.min(chosenStart ?? latestStart, latestStart);
  const pageEnd = Math.min(entries.length, pageStart + ACTIVITY_PAGE_SIZE);
  const waitingForVmApproval = useMemo(
    () =>
      generating === true &&
      entries.some((entry) => {
        if (entry.kind !== "terminal" || entry.completed === true) return false;
        const input = formatTerminalInput(entry.command, entry.args) ?? "";
        return /(?:^|\s)vm\s+(?:start|stop|create|delete|ttl|funding|machine|volume)\b/.test(
          input,
        );
      }),
    [entries, generating],
  );
  const entryBasePaths = useMemo(
    () =>
      activityPathContexts(
        entries,
        basePath ?? (chatPath ? containingPath(chatPath) : undefined),
      ),
    [basePath, entries, chatPath],
  );
  const editorTheme = useEffectiveEditorThemeForPath(
    projectId,
    chatPath ?? basePath,
  );
  const [expanded, setExpanded] = useState<boolean>(() => {
    if (persistKey) {
      const persisted = expandedState.get(persistKey);
      if (persisted != null) return persisted;
    }
    return !!initExpanded;
  });
  const [hovered, setHovered] = useState(false);
  const embeddingOptions = useChatEmbeddingOptions();
  const openFileInWorkbench = React.useCallback(
    (target: { path: string; line?: number }) => {
      if (!embeddingOptions.openFilesInWorkbench || !projectId || !chatPath)
        return;
      const projectActions = redux.getProjectActions(projectId);
      void (async () => {
        try {
          let isDir = projectActions?.isDirViaCache?.(target.path);
          if (
            typeof isDir !== "boolean" &&
            typeof projectActions?.isDir === "function"
          ) {
            isDir = await projectActions.isDir(target.path);
          }
          if (isDir === true) {
            projectActions?.open_directory?.(target.path);
            return;
          }
          const editorActions = redux.getEditorActions(projectId, chatPath);
          const chatActions = editorActions?.getChatActions?.();
          if (!chatActions) throw Error("Chat Workbench is unavailable");
          openProjectFileResult(chatActions, { kind: "file", ...target });
        } catch (err) {
          alert_message({
            type: "error",
            message: `Cannot open path in Workbench: ${target.path} (${err})`,
            timeout: 8,
          });
        }
      })();
    },
    [chatPath, embeddingOptions.openFilesInWorkbench, projectId],
  );

  useEffect(() => {
    if (!persistKey) return;
    expandedState.set(persistKey, expanded);
  }, [persistKey, expanded]);

  useEffect(() => {
    if (!persistKey) return;
    const persisted = expandedState.get(persistKey);
    const next = persisted ?? (generating || expanded);
    if (next !== expanded) {
      setExpanded(next);
    }
  }, [persistKey, generating]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (
      typeof jumpToken !== "number" ||
      jumpToken <= 0 ||
      handledJump.current === jumpToken ||
      !jumpText ||
      !entries.length
    ) {
      return;
    }
    const index = findActivityEntryIndexForJumpText(entries, jumpText);
    if (index < 0) return;
    if (index < pageStart || index >= pageEnd) {
      setChosenStart(index);
      return;
    }
    const node = document.querySelector(
      `[data-codex-activity-entry-index="${index}"]`,
    ) as HTMLElement | null;
    node?.scrollIntoView({ block: "start" });
    if (node) handledJump.current = jumpToken;
  }, [entries, jumpText, jumpToken, pageStart, pageEnd]);

  const activityMarkdown = React.useCallback(
    () =>
      codexActivityToMarkdown(events ?? [], {
        generating,
        durationLabel,
        activitySteers,
      }),
    [activitySteers, durationLabel, events, generating],
  );

  if (!entries.length) return null;

  const baseFontSize = fontSize ?? 13;
  const secondarySize = Math.max(11, baseFontSize - 2);
  const durationSummary =
    generating === true
      ? durationLabel && durationLabel.trim().length > 0
        ? `Working... ${durationLabel}`
        : "Working..."
      : durationLabel && durationLabel.trim().length > 0
        ? `Worked for ${durationLabel}`
        : `${entries.length} ${plural(entries.length, "step")}`;
  const toggleLabel = expanded ? "Hide log" : `${durationSummary} (show)`;
  const hasActivityEntries = entries.length > 0;

  const showCloseButton = IS_TOUCH || hovered;
  const handleClickCapture = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    if (anchor.closest(".cocalc-steer-guidance-card")) return;
    const href = anchor.getAttribute("href")?.trim() ?? "";
    const file = projectFileTargetFromHref({
      href,
      projectId,
      basePath,
    });
    if (file && embeddingOptions.openFilesInWorkbench) {
      e.preventDefault();
      e.stopPropagation();
      openFileInWorkbench(file);
      onOpenFileLink?.();
      return;
    }
    if (!onOpenFileLink) return;
    if (
      href.startsWith("cocalc-file://open") ||
      href.startsWith("/") ||
      href.startsWith("./") ||
      href.startsWith("../") ||
      href.startsWith("~/")
    ) {
      onOpenFileLink();
    }
  };

  if (!expanded) {
    return (
      <div style={{ marginTop: 8, marginLeft: -8, marginBottom: 8 }}>
        <CodexVmApprovalPrompt
          projectId={projectId}
          active={waitingForVmApproval}
        />
        {hasActivityEntries ? (
          <Button size="small" type="text" onClick={() => setExpanded(true)}>
            {toggleLabel}
          </Button>
        ) : null}
      </div>
    );
  }

  const renderCloseButton = (style?: React.CSSProperties) => (
    <Button
      size="small"
      type="text"
      aria-label="Hide log"
      className="codex-activity-close"
      onClick={() => setExpanded(false)}
      style={{
        fontSize: "16pt",
        color: UI_COLORS.secondary,
        opacity: showCloseButton ? 1 : 0,
        transition: "opacity 150ms ease",
        ...style,
      }}
    >
      ×
    </Button>
  );

  const headerActions = (
    <Space size={6} align="center">
      {onJumpToBottom ? (
        <Button
          size="small"
          type="text"
          onClick={onJumpToBottom}
          title="Jump to bottom"
        >
          Bottom
        </Button>
      ) : null}
      <Tooltip title="Copy activity as markdown">
        <CopyButton markdown value={activityMarkdown} size="small" noText />
      </Tooltip>
      {onDeleteEvents ? (
        <Popconfirm
          title="Delete this activity log?"
          okText="Delete"
          cancelText="Cancel"
          okButtonProps={{ danger: true, size: "small" }}
          onConfirm={onDeleteEvents}
        >
          <Button size="small" danger type="text">
            Delete
          </Button>
        </Popconfirm>
      ) : null}
      {onDeleteAllEvents ? (
        <Popconfirm
          title="Delete all activity logs in this thread?"
          okText="Delete all"
          cancelText="Cancel"
          okButtonProps={{ danger: true, size: "small" }}
          onConfirm={onDeleteAllEvents}
        >
          <Button size="small" danger type="text">
            Delete all
          </Button>
        </Popconfirm>
      ) : null}
      {renderCloseButton()}
    </Space>
  );

  const header = (
    <div
      className="codex-activity-header"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}
    >
      <Space
        size={6}
        align="center"
        wrap
        style={{ cursor: "pointer" }}
        onClick={() => setExpanded(false)}
      >
        <Text
          strong
          style={{ color: UI_COLORS.secondary, fontSize: baseFontSize }}
        >
          Activity
        </Text>
        {durationLabel ? (
          <Text type="secondary" style={{ fontSize: secondarySize }}>
            {generating === true
              ? `Working... ${durationLabel}`
              : `Worked for ${durationLabel}`}
          </Text>
        ) : generating === true ? (
          <Text type="secondary" style={{ fontSize: secondarySize }}>
            Working...
          </Text>
        ) : null}
      </Space>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        {headerActions}
      </div>
    </div>
  );

  return (
    <OpenActivityFileContext.Provider
      value={
        embeddingOptions.openFilesInWorkbench ? openFileInWorkbench : undefined
      }
    >
      <div
        style={{
          marginTop: 8,
          marginBottom: 8,
          position: "relative",
          padding: "8px 10px",
          fontSize: baseFontSize,
        }}
        onMouseEnter={() => {
          if (!IS_TOUCH) setHovered(true);
        }}
        onMouseLeave={() => {
          if (!IS_TOUCH) setHovered(false);
        }}
        onClickCapture={handleClickCapture}
      >
        <Space orientation="vertical" size={10} style={{ width: "100%" }}>
          {hasActivityEntries ? header : null}
          <CodexVmApprovalPrompt
            projectId={projectId}
            active={waitingForVmApproval}
          />
          {entries.length > ACTIVITY_PAGE_SIZE && (
            <Space wrap>
              <span>
                Activity {pageStart + 1}-{pageEnd} of {entries.length}
              </span>
              <Button
                size="small"
                disabled={pageStart === 0}
                onClick={() =>
                  setChosenStart(Math.max(0, pageStart - ACTIVITY_PAGE_SIZE))
                }
              >
                Earlier activity
              </Button>
              <Button
                size="small"
                disabled={pageEnd === entries.length}
                onClick={() =>
                  setChosenStart(
                    Math.min(latestStart, pageStart + ACTIVITY_PAGE_SIZE),
                  )
                }
              >
                Later activity
              </Button>
              <Button
                size="small"
                disabled={chosenStart == null}
                onClick={() => setChosenStart(undefined)}
              >
                Latest activity
              </Button>
            </Space>
          )}
          {entries.slice(pageStart, pageEnd).map((entry, index) => (
            <ActivityRow
              key={entry.id}
              rowIndex={pageStart + index}
              entry={entry}
              fontSize={baseFontSize}
              projectId={projectId}
              basePath={entryBasePaths[pageStart + index]}
              editorTheme={editorTheme}
              inlineCodeLinks={inlineCodeLinks}
            />
          ))}
        </Space>
      </div>
    </OpenActivityFileContext.Provider>
  );
};

function ActivityRow({
  rowIndex,
  entry,
  fontSize,
  projectId,
  basePath,
  editorTheme,
  inlineCodeLinks,
}: {
  rowIndex: number;
  entry: ActivityEntry;
  fontSize: number;
  projectId?: string;
  basePath?: string;
  editorTheme?: string | null;
  inlineCodeLinks?: InlineCodeLink[];
}) {
  const secondarySize = Math.max(11, fontSize - 2);
  const timestamp = formatEntryTimestamp(entry.time);
  switch (entry.kind) {
    case "harness-plan":
      return <HarnessPlanRow entry={entry} fontSize={fontSize} />;
    case "harness-tool":
      return (
        <HarnessToolRow
          entry={entry}
          fontSize={fontSize}
          editorTheme={editorTheme}
        />
      );
    case "subagents": {
      const active = entry.agents.filter((agent) =>
        isActiveSubagentState(agent.state),
      ).length;
      return (
        <section
          aria-label="Subagent activity"
          data-codex-activity-entry-index={rowIndex}
          style={{
            border: `1px solid ${UI_COLORS.border}`,
            borderRadius: 8,
            padding: "8px 10px",
          }}
        >
          <Space
            size={8}
            wrap
            style={{ width: "100%", justifyContent: "space-between" }}
          >
            <Text strong>Subagents</Text>
            <Text type="secondary">
              {active > 0 ? `${active} working` : "None working"} ·{" "}
              {entry.agents.length - active} done
            </Text>
          </Space>
          <div style={{ marginTop: 6 }}>
            {entry.agents.map((agent, index) => (
              <details
                key={agent.threadId}
                style={{
                  borderTop: `1px solid ${UI_COLORS.inset}`,
                  padding: "7px 0",
                }}
              >
                <summary style={{ cursor: "pointer" }}>
                  <Space size={7} wrap>
                    {isActiveSubagentState(agent.state) ? (
                      <LoadingOutlined spin aria-label="working" />
                    ) : null}
                    <Text strong>
                      {agent.agentPath
                        ?.split("/")
                        .filter(Boolean)
                        .slice(-1)[0] || `Subagent ${index + 1}`}
                    </Text>
                    <Tag
                      color={
                        agent.state === "failed"
                          ? "red"
                          : agent.state === "unknown"
                            ? "orange"
                            : isActiveSubagentState(agent.state)
                              ? "processing"
                              : "default"
                      }
                      style={{ margin: 0 }}
                    >
                      {agent.state}
                    </Tag>
                    {agent.task ? (
                      <Text
                        type="secondary"
                        ellipsis={{ tooltip: agent.task }}
                        style={{ maxWidth: 300 }}
                      >
                        {agent.task}
                      </Text>
                    ) : null}
                    <ActivityTimestamp time={agent.time} />
                  </Space>
                </summary>
                <div style={{ padding: "6px 0 0 24px" }}>
                  {agent.agentPath && agent.task ? (
                    <ParagraphText text={agent.task} fontSize={secondarySize} />
                  ) : null}
                  {agent.message ? (
                    <ParagraphText
                      text={agent.message}
                      fontSize={secondarySize}
                    />
                  ) : null}
                  <Text type="secondary" copyable={{ text: agent.threadId }}>
                    Thread {agent.threadId}
                    {agent.model ? ` · ${agent.model}` : ""}
                    {agent.reasoning ? ` · ${agent.reasoning}` : ""}
                  </Text>
                </div>
              </details>
            ))}
          </div>
        </section>
      );
    }
    case "reasoning":
      // The agent's private reasoning, not a reply: say so, so it is not
      // mistaken for output missing from the transcript.
      return (
        <div data-codex-activity-entry-index={rowIndex}>
          <Space size={6} align="center" wrap style={{ marginBottom: 4 }}>
            <Tag style={{ margin: 0 }}>Thinking</Tag>
            <ActivityTimestamp time={entry.time} />
          </Space>
          {entry.text ? (
            <StaticMarkdown
              value={entry.text}
              style={{ fontSize, marginTop: 4, color: UI_COLORS.secondary }}
              editorTheme={editorTheme}
              inlineCodeLinks={inlineCodeLinks}
              inlineCodeProjectRoot={basePath}
            />
          ) : (
            <Text type="secondary" style={{ fontSize: secondarySize }}>
              …
            </Text>
          )}
        </div>
      );
    case "agent":
      return (
        <div data-codex-activity-entry-index={rowIndex}>
          <Space size={6} align="center" wrap style={{ marginBottom: 4 }}>
            <TimestampTooltip timestamp={timestamp}>
              <Tag color="cyan" style={{ margin: 0 }}>
                Agent
              </Tag>
            </TimestampTooltip>
            <ActivityTimestamp time={entry.time} />
          </Space>
          {entry.text ? (
            <StaticMarkdown
              value={entry.text}
              style={{ fontSize, marginTop: 4 }}
              editorTheme={editorTheme}
              inlineCodeLinks={inlineCodeLinks}
              inlineCodeProjectRoot={basePath}
            />
          ) : (
            <Text type="secondary" style={{ fontSize: secondarySize }}>
              …
            </Text>
          )}
        </div>
      );
    case "steer":
      const status = renderSteerStatus(entry.state, entry.text);
      return (
        <div
          data-codex-activity-entry-index={rowIndex}
          className="cocalc-steer-guidance-card"
        >
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              flexWrap: "wrap",
              padding: "6px 10px",
              borderRadius: 8,
              background: status.background,
              border: `1px solid ${status.borderColor}`,
            }}
          >
            <Space
              size={6}
              align="center"
              wrap
              style={{ width: "100%", justifyContent: "space-between" }}
            >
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
                {entry.state === "sending" ? (
                  <LoadingOutlined spin style={{ fontSize: 12 }} />
                ) : null}
                {status.label}
              </span>
              <ActivityTimestamp time={entry.time} />
            </Space>
            <div
              style={{
                fontSize: 12,
                color: UI_COLORS.secondary,
                flex: "1 1 220px",
                minWidth: 0,
              }}
            >
              <ChatSourceContent>
                <StaticMarkdown
                  value={entry.text}
                  style={{
                    fontSize: 12,
                    color: UI_COLORS.secondary,
                    overflowWrap: "anywhere",
                  }}
                  editorTheme={editorTheme}
                  inlineCodeLinks={inlineCodeLinks}
                  inlineCodeProjectRoot={basePath}
                />
              </ChatSourceContent>
            </div>
          </div>
        </div>
      );
    case "peer-message":
      return (
        <div data-codex-activity-entry-index={rowIndex}>
          <PeerMessageCard event={entry.event} />
        </div>
      );
    case "diff":
      return (
        <div data-codex-activity-entry-index={rowIndex}>
          <Space size={6} align="center" wrap style={{ marginBottom: 4 }}>
            <TimestampTooltip timestamp={timestamp}>
              <span>
                <PathLink
                  path={entry.path}
                  projectId={projectId}
                  basePath={basePath}
                  literal
                  bold
                />
              </span>
            </TimestampTooltip>
            <ActivityTimestamp time={entry.time} />
          </Space>
          <ActivityDiff
            diff={entry.diff}
            path={entry.path ?? "activity.txt"}
            fontSize={fontSize}
          />
        </div>
      );
    case "config":
      return <ConfigRow entry={entry} fontSize={fontSize} />;
    case "terminal":
      return (
        <TerminalRow
          entry={entry}
          fontSize={fontSize}
          editorTheme={editorTheme}
        />
      );
    case "file":
      return (
        <FileRow
          entry={entry}
          fontSize={fontSize}
          projectId={projectId}
          basePath={basePath}
          editorTheme={editorTheme}
        />
      );
    case "image":
      return (
        <ImageRow
          entry={entry}
          fontSize={fontSize}
          projectId={projectId}
          basePath={basePath}
        />
      );
    case "status":
    default:
      return (
        <Space size={6} align="center">
          <TimestampTooltip timestamp={timestamp}>
            <Tag
              color={
                entry.level === "error"
                  ? "red"
                  : entry.level === "warning"
                    ? "orange"
                    : "default"
              }
              style={{ margin: 0 }}
            >
              {entry.label}
            </Tag>
          </TimestampTooltip>
          <ActivityTimestamp time={entry.time} />
          {entry.detail ? (
            <Text
              type={
                entry.level === "error"
                  ? "danger"
                  : entry.level === "warning"
                    ? "warning"
                    : "secondary"
              }
              style={{ fontSize: secondarySize }}
            >
              {entry.detail}
            </Text>
          ) : null}
        </Space>
      );
  }
}

function normalizeEvents(
  events: AcpLogStreamMessage[],
  activitySteers?: AttachedSteerMessage[],
): ActivityEntry[] {
  const rows: ActivityEntry[] = [];
  const harness = events.some(
    (message) => message.type === "event" && message.event.type === "harness",
  );
  let fallbackId = 0;
  const terminals = new Map<string, ActivityEntry & { kind: "terminal" }>();
  const harnessTools = new Map<string, HarnessToolEntry>();
  const harnessPlan: { current?: HarnessPlanEntry } = {};
  const subagents = new Map<string, SubagentActivityItem>();
  let sawTerminalFinalizer = false;
  for (const message of events) {
    const seq = message.seq ?? ++fallbackId;
    const time = getMessageTimestamp(message);
    if (message.type === "error") {
      sawTerminalFinalizer = true;
      rows.push({
        kind: "status",
        id: `error-${seq}`,
        seq,
        time,
        label: "Error",
        detail: formatErrorDetail(message.error),
        level: "error",
      });
      continue;
    }
    if (message.type === "summary") {
      sawTerminalFinalizer = true;
      rows.push({
        kind: "status",
        id: `summary-${seq}`,
        seq,
        time,
        label: "Summary",
        detail: formatSummaryDetail(message),
      });
      continue;
    }
    if (message.type === "status") {
      rows.push({
        kind: "status",
        id: `status-${seq}`,
        seq,
        time,
        label:
          message.state === "running"
            ? harness
              ? "ACP started"
              : "Codex started"
            : message.state === "queued"
              ? "Queued"
              : "Starting",
      });
      continue;
    }
    if (
      message.type === "event" &&
      "event" in message &&
      message.event != null
    ) {
      if (message.event.type === "subagent") {
        const previous = subagents.get(message.event.threadId);
        subagents.set(message.event.threadId, {
          ...previous,
          ...message.event,
          task: message.event.task ?? previous?.task,
          message: message.event.message ?? previous?.message,
          agentPath: message.event.agentPath ?? previous?.agentPath,
          model: message.event.model ?? previous?.model,
          reasoning: message.event.reasoning ?? previous?.reasoning,
          seq,
          time,
        });
        continue;
      }
      const entry = createEventEntry({
        harnessTools,
        harnessPlan,
        event: message.event,
        seq,
        time,
        rows,
        terminals,
      });
      if (entry) {
        rows.push(entry);
      }
    }
  }
  if (subagents.size > 0) {
    const agents = [...subagents.values()].sort((a, b) => a.seq - b.seq);
    rows.push({
      kind: "subagents",
      id: "subagents",
      seq: Math.max(...agents.map((agent) => agent.seq)),
      time: Math.max(
        ...agents.map((agent) =>
          typeof agent.time === "number" ? agent.time : 0,
        ),
      ),
      agents,
    });
  }
  if (sawTerminalFinalizer) {
    for (const row of rows) {
      if (row.kind !== "terminal" || row.completed === true) continue;
      row.completed = true;
    }
  }
  const steerRows = (activitySteers ?? []).map((steer, index) => ({
    kind: "steer" as const,
    id: `steer-${steer.messageId}`,
    seq: Number.MAX_SAFE_INTEGER - (activitySteers?.length ?? 0) + index,
    time: steer.date,
    text: steer.text,
    state: steer.state,
  }));
  const sorted = [...rows, ...steerRows].sort((a, b) => {
    const aTime = typeof a.time === "number" ? a.time : undefined;
    const bTime = typeof b.time === "number" ? b.time : undefined;
    if (aTime != null && bTime != null && aTime !== bTime) {
      return aTime - bTime;
    }
    return a.seq - b.seq;
  });
  return coalesceStatusEntries(coalesceTextEntries(coalesceFileReads(sorted)));
}

function isActiveSubagentState(state: SubagentEvent["state"]): boolean {
  return state === "pending" || state === "running";
}

export function summarizeSubagentEvents(events: AcpLogStreamMessage[]): {
  total: number;
  active: number;
} {
  const latest = new Map<string, SubagentEvent>();
  for (const message of events) {
    if (message.type !== "event" || message.event.type !== "subagent") continue;
    latest.set(message.event.threadId, message.event);
  }
  return {
    total: latest.size,
    active: [...latest.values()].filter((event) =>
      isActiveSubagentState(event.state),
    ).length,
  };
}

export function reconcileSubagentEvents(
  events: AcpLogStreamMessage[],
  activeThreadIds: readonly string[] | undefined,
  time = Date.now(),
): AcpLogStreamMessage[] {
  if (activeThreadIds == null) return events;
  const active = new Set(activeThreadIds);
  const latest = new Map<string, SubagentEvent>();
  let seq = 0;
  for (const message of events) {
    seq = Math.max(seq, message.seq ?? 0);
    if (message.type === "event" && message.event.type === "subagent") {
      latest.set(message.event.threadId, message.event);
    }
  }
  const reconciled: AcpLogStreamMessage[] = [];
  for (const [threadId, event] of latest) {
    if (!isActiveSubagentState(event.state) || active.has(threadId)) continue;
    reconciled.push({
      type: "event",
      seq: ++seq,
      time,
      event: {
        ...event,
        operationId: `reconcile:${threadId}`,
        state: "unknown",
        message:
          "The subagent is no longer active; its final status was not observed.",
      },
    });
  }
  for (const threadId of active) {
    if (latest.has(threadId)) continue;
    reconciled.push({
      type: "event",
      seq: ++seq,
      time,
      event: {
        type: "subagent",
        operationId: `reconcile:${threadId}`,
        threadId,
        state: "running",
        tool: "activity",
        message: "Active according to Codex runtime reconciliation.",
      },
    });
  }
  return reconciled.length > 0 ? [...events, ...reconciled] : events;
}

function ParagraphText({ text, fontSize }: { text: string; fontSize: number }) {
  return (
    <div style={{ marginBottom: 4, fontSize, whiteSpace: "pre-wrap" }}>
      {text}
    </div>
  );
}

function coalesceFileReads(entries: ActivityEntry[]): ActivityEntry[] {
  const merged: ActivityEntry[] = [];
  for (const entry of entries) {
    if (
      entry.kind === "file" &&
      entry.operation === "read" &&
      merged.length > 0
    ) {
      const last = merged[merged.length - 1];
      if (
        last.kind === "file" &&
        last.operation === "read" &&
        last.path === entry.path
      ) {
        merged[merged.length - 1] = {
          ...last,
          // Multiple read slices are ambiguous: they can overlap or reflect
          // repeated probes of the same file. Do not claim a merged byte-size.
          bytes: undefined,
          bytesKnown: false,
          truncated: last.truncated || entry.truncated,
          // Multiple read slices: clear scope so we don't mislead with a line range.
          line: undefined,
          limit: undefined,
        };
        continue;
      }
    }
    merged.push(entry);
  }
  return merged;
}

// Codex "exec" emits separate reasoning/agent items that are often meant to be read
// as one block, but adjacent fragments sometimes lose blank lines (e.g., bold headers
// run into the previous paragraph). Coalescing adjacent text entries with \n\n keeps
// the original content while restoring readable paragraph breaks.
function coalesceTextEntries(entries: ActivityEntry[]): ActivityEntry[] {
  const merged: ActivityEntry[] = [];
  for (const entry of entries) {
    if (
      (entry.kind === "reasoning" || entry.kind === "agent") &&
      merged.length > 0
    ) {
      const last = merged[merged.length - 1];
      if (last.kind === entry.kind) {
        const lastText = last.text ?? "";
        const nextText = entry.text ?? "";
        const progressive =
          entry.kind === "agent"
            ? mergeProgressiveMessageText(lastText, nextText, {
                previousHasDelta: last.delta === true,
                nextIsDelta: entry.delta === true,
              })
            : undefined;
        merged[merged.length - 1] = {
          ...last,
          text:
            progressive ??
            (lastText && nextText
              ? `${lastText}\n\n${nextText}`
              : lastText || nextText),
          delta: last.delta === true || entry.delta === true,
        };
        continue;
      }
    }
    merged.push(entry);
  }
  return merged;
}

function coalesceStatusEntries(entries: ActivityEntry[]): ActivityEntry[] {
  const merged: ActivityEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "status" && merged.length > 0) {
      const last = merged[merged.length - 1];
      if (
        last.kind === "status" &&
        last.label === entry.label &&
        last.detail === entry.detail &&
        last.level === entry.level
      ) {
        merged[merged.length - 1] = {
          ...last,
          seq: entry.seq,
          time:
            typeof entry.time === "number"
              ? entry.time
              : typeof last.time === "number"
                ? last.time
                : undefined,
        };
        continue;
      }
    }
    merged.push(entry);
  }
  return merged;
}

function createEventEntry({
  harnessTools,
  harnessPlan,
  event,
  seq,
  time,
  rows,
  terminals,
}: {
  harnessTools: Map<string, HarnessToolEntry>;
  harnessPlan: { current?: HarnessPlanEntry };
  event: AcpStreamEvent;
  seq: number;
  time?: number;
  rows: ActivityEntry[];
  terminals: Map<string, ActivityEntry & { kind: "terminal" }>;
}): ActivityEntry | undefined {
  if (event?.type === "harness") {
    const plan = updateHarnessPlan(event, harnessPlan, seq, time);
    if (plan !== false) return plan;
    return updateHarnessTool(event, harnessTools, seq, time);
  }
  if (event?.type === "goal") {
    const goal = event.snapshot?.goal;
    return {
      kind: "status",
      id: `goal-${seq}`,
      seq,
      time,
      label: event.ack
        ? "Goal change"
        : `Goal ${event.phase === "start" ? "at turn start" : event.phase === "end" ? "at turn end" : "updated"}`,
      detail:
        event.ack?.error ??
        (event.ack
          ? event.ack.state === "cancelled"
            ? "Cancelled by Stop"
            : event.ack.state === "applying"
              ? "Applying"
              : "Applied"
          : goal
            ? `${goal.objective}\n${goal.status.replaceAll("_", " ")} · ${goal.tokensUsed.toLocaleString()} tokens used`
            : "No goal"),
      level: event.ack?.error ? "error" : "info",
    };
  }
  if (event?.type === "memory") {
    const notes = typeof event.notes === "number" ? event.notes : 0;
    return {
      kind: "status",
      id: `memory-${seq}`,
      seq,
      time,
      label: "Memory",
      detail:
        event.state === "loaded"
          ? `On · ${notes} saved ${notes === 1 ? "note" : "notes"} in context`
          : "On, but the saved notes could not be loaded for this turn",
      level: event.state === "loaded" ? "info" : "error",
    };
  }
  if (event?.type === "payment" && event.mode === "auto") {
    const name = (value: unknown) =>
      typeof value === "string" && value.trim()
        ? value.trim().slice(0, 60)
        : undefined;
    const label = name(event.label) ?? "a Claude subscription";
    const previous = name(event.previous_label);
    return {
      kind: "status",
      id: `payment-${seq}`,
      seq,
      time,
      label: "Auto",
      detail: event.moved
        ? `Moved to ${label}${previous ? ` from ${previous}` : ""}`
        : `Using ${label}`,
      level: "info",
    };
  }
  if (
    event?.type === "usage_warning" &&
    (event.window === "5h" || event.window === "7d")
  ) {
    return {
      kind: "status",
      id: `usage-warning-${seq}`,
      seq,
      time,
      label: "AI allowance",
      detail: formatSiteFundedTurnUsageWarning({
        window: event.window,
        threshold: event.threshold === 95 ? 95 : 80,
      }),
      level: "warning",
    };
  }
  if (event?.type === "config") {
    return {
      kind: "config",
      id: `config-${seq}`,
      seq,
      time,
      model: typeof event.model === "string" ? event.model : "",
      reasoning:
        typeof event.reasoning === "string" ? event.reasoning : undefined,
      serviceTier:
        typeof event.serviceTier === "string" ? event.serviceTier : undefined,
      appServerServiceTier:
        typeof event.appServerServiceTier === "string" ||
        event.appServerServiceTier === null
          ? event.appServerServiceTier
          : undefined,
      sessionMode:
        typeof event.sessionMode === "string" ? event.sessionMode : undefined,
      sandbox: typeof event.sandbox === "string" ? event.sandbox : undefined,
      workingDirectory:
        typeof event.workingDirectory === "string"
          ? event.workingDirectory
          : undefined,
      authSource:
        typeof event.authSource === "string" ? event.authSource : undefined,
    };
  }
  if (event?.type === "diff") {
    return {
      kind: "diff",
      id: `diff-${seq}`,
      seq,
      time,
      path: stringifyPath(event.path),
      diff: event.diff,
    };
  }
  if (event?.type === "terminal" && event.terminalId) {
    let entry = terminals.get(event.terminalId);
    if (entry == null) {
      entry = {
        kind: "terminal",
        id: `terminal-${event.terminalId}`,
        seq,
        time,
        terminalId: event.terminalId,
        command: event.command,
        args: event.args,
        cwd: event.cwd,
        output: "",
        truncated: event.truncated,
        exitStatus: undefined,
        completed: false,
      };
      terminals.set(event.terminalId, entry);
      rows.push(entry);
    }
    if (event.phase === "start") {
      // Reset transient state for each new command run in the same terminal.
      entry.output = "";
      entry.truncated = event.truncated;
      entry.exitStatus = undefined;
      entry.completed = false;
      entry.command = event.command ?? entry.command;
      entry.args = event.args ?? entry.args;
      entry.cwd = event.cwd ?? entry.cwd;
      entry.time = time ?? entry.time;
    } else if (event.phase === "data") {
      entry.output = (entry.output ?? "") + (event.chunk ?? "");
      entry.truncated = event.truncated ?? entry.truncated;
      entry.time = time ?? entry.time;
    } else if (event.phase === "exit") {
      entry.completed = true;
      entry.exitStatus = event.exitStatus ?? entry.exitStatus;
      if (event.output != null) {
        entry.output = event.output;
      }
      entry.truncated = event.truncated ?? entry.truncated;
      entry.time = time ?? entry.time;
    }
    return undefined;
  }
  if (event?.type === "peerMessage") {
    return {
      kind: "peer-message",
      id: `peer-message-${event.attempt_id}`,
      seq,
      time,
      event,
    };
  }
  if (event?.type === "file") {
    return {
      kind: "file",
      id: `file-${seq}`,
      seq,
      time,
      path: stringifyPath(event.path),
      operation: event.operation,
      cwd: typeof event.cwd === "string" ? event.cwd : undefined,
      command: event.command,
      args: event.args,
      bytes: event.bytes,
      bytesKnown: event.bytes_known,
      truncated: event.truncated,
      line: event.line,
      limit: event.limit,
      existed: event.existed,
    };
  }
  if (event?.type === "image") {
    return {
      kind: "image",
      id: `image-${seq}`,
      seq,
      time,
      imageId: typeof event.id === "string" ? event.id : undefined,
      status:
        typeof event.status === "string" && event.status.trim()
          ? event.status.trim()
          : "unknown",
      revisedPrompt:
        typeof event.revisedPrompt === "string"
          ? event.revisedPrompt
          : undefined,
      savedPath: stringifyPath(event.savedPath) || undefined,
      blob: isActivityBlob(event.blob) ? event.blob : undefined,
    };
  }
  if (event?.type === "thinking") {
    return {
      kind: "reasoning",
      id: `thinking-${seq}`,
      seq,
      time,
      text: event.text ?? "",
      delta: false,
    };
  }
  if (event?.type === "message") {
    return {
      kind: "agent",
      id: `agent-${seq}`,
      seq,
      time,
      text: eventHasText(event) ? (event.text ?? "") : "",
      delta: event.delta === true,
    };
  }
  return undefined;
}

function formatSummaryDetail(
  message: AcpLogStreamMessage & { type: "summary" },
) {
  const parts: string[] = [];
  if (message.finalResponse) {
    parts.push(truncate(message.finalResponse, 60));
  }
  if (message.usage) {
    parts.push(`Usage: ${formatUsage(message.usage)}`);
  }
  return parts.join(" · ");
}

function normalizeJumpText(text?: string): string {
  return `${text ?? ""}`.replace(/\s+/g, " ").trim().toLowerCase();
}

export function findActivityEntryIndexForJumpText(
  entries: ActivityEntry[],
  jumpText?: string,
): number {
  const normalizedTarget = normalizeJumpText(jumpText);
  if (!normalizedTarget) return -1;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.kind !== "reasoning" && entry.kind !== "agent") continue;
    const normalizedEntry = normalizeJumpText(entry.text);
    if (!normalizedEntry) continue;
    if (
      normalizedEntry.includes(normalizedTarget) ||
      normalizedTarget.includes(normalizedEntry)
    ) {
      return i;
    }
  }
  return -1;
}

export function findActivityEntryIndexForJumpEvents(
  events: AcpLogStreamMessage[],
  jumpText?: string,
): number {
  return findActivityEntryIndexForJumpText(
    normalizeEvents(events, undefined),
    jumpText,
  );
}

function formatUsage(usage?: {
  input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}) {
  if (!usage) return "";
  const parts: string[] = [];
  if (usage.input_tokens != null) parts.push(`${usage.input_tokens} in`);
  if (usage.output_tokens != null) parts.push(`${usage.output_tokens} out`);
  if (usage.reasoning_output_tokens)
    parts.push(`${usage.reasoning_output_tokens} reasoning`);
  return parts.join(", ");
}

function truncate(text: string, max: number): string {
  if (!text) return "";
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function formatErrorDetail(error: unknown): string {
  let detail: string;
  if (typeof error === "string") {
    detail = error;
  } else if (error instanceof Error) {
    detail = error.message;
  } else if (error == null) {
    detail = "Unknown error";
  } else {
    try {
      detail = JSON.stringify(error);
    } catch {
      detail = String(error);
    }
  }
  return formatCodexErrorForDisplay(detail, lite);
}

function eventHasText(
  event?: AcpStreamEvent,
): event is Extract<AcpStreamEvent, { text: string }> {
  return event?.type === "thinking" || event?.type === "message";
}

function stringifyPath(pathValue: any): string {
  if (typeof pathValue === "string") return pathValue;
  if (pathValue == null) return "";
  if (typeof pathValue.toString === "function") {
    return pathValue.toString();
  }
  try {
    return JSON.stringify(pathValue);
  } catch {
    return String(pathValue);
  }
}

function isActivityBlob(
  blob: any,
): blob is { uuid: string; filename: string; url: string } {
  return (
    blob != null &&
    typeof blob === "object" &&
    typeof blob.uuid === "string" &&
    typeof blob.filename === "string" &&
    typeof blob.url === "string"
  );
}

function PathLink({
  path,
  line,
  projectId,
  fontSize,
  bold,
  basePath,
  literal = false,
}: {
  path?: string;
  line?: number;
  projectId?: string;
  fontSize?: number;
  bold?: boolean;
  basePath?: string;
  literal?: boolean;
}) {
  const openInWorkbench = React.useContext(OpenActivityFileContext);
  const actions =
    projectId != null ? redux.getProjectActions(projectId) : undefined;
  const parsedTarget = React.useMemo(
    () => (literal ? { path, line } : parsePathLineTarget(path, line)),
    [path, line, literal],
  );
  const resolvedPath = resolvePath(
    parsedTarget.path,
    basePath,
    projectId,
    literal,
  );
  const onClick = React.useCallback(
    (e: React.MouseEvent) => {
      if (!actions || !resolvedPath) return;
      e.preventDefault();
      if (openInWorkbench) {
        openInWorkbench({ path: resolvedPath, line: parsedTarget.line });
        return;
      }
      void (async () => {
        try {
          let isDir = actions.isDirViaCache?.(resolvedPath);
          if (
            typeof isDir !== "boolean" &&
            typeof actions.isDir === "function"
          ) {
            isDir = await actions.isDir(resolvedPath);
          }
          if (isDir === true) {
            actions.open_directory?.(resolvedPath);
            return;
          }
          await actions.open_file({
            path: resolvedPath,
            line: parsedTarget.line,
            foreground: true,
            explicit: true,
          });
        } catch (err) {
          alert_message({
            type: "error",
            message: `Cannot open path from activity log: ${resolvedPath} (${err})`,
            timeout: 8,
          });
        }
      })();
    },
    [actions, openInWorkbench, resolvedPath, parsedTarget.line],
  );
  const node = (
    <code
      style={{
        fontSize,
        color: UI_COLORS.secondary,
        background: UI_COLORS.inset,
        padding: "0 4px",
        borderRadius: 3,
        fontWeight: bold ? 600 : undefined,
      }}
    >
      {path || "(unknown)"}
    </code>
  );
  if (actions && resolvedPath) {
    return (
      <a
        href={resolvedPath}
        onClick={onClick}
        style={{ textDecoration: "none" }}
        role="button"
      >
        {node}
      </a>
    );
  }
  return node;
}

export function parsePathLineTarget(
  path?: string,
  explicitLine?: number,
): { path?: string; line?: number } {
  const normalized = normalizeSlashPath(path);
  if (!normalized) return { path: normalized, line: explicitLine };
  const hashIndex = normalized.indexOf("#");
  const pathPart = hashIndex >= 0 ? normalized.slice(0, hashIndex) : normalized;
  const hashPart = hashIndex >= 0 ? normalized.slice(hashIndex) : undefined;
  const lineFromHash = parseLineFromHashFragment(hashPart);
  const parsed = parsePathWithOptionalLineSuffix(pathPart);
  return {
    path: parsed.path,
    line: explicitLine ?? parsed.line ?? lineFromHash,
  };
}

function resolvePath(
  path?: string,
  basePath?: string,
  projectId?: string,
  literal = false,
): string | undefined {
  const normalizedPath = literal ? path : normalizeSlashPath(path);
  if (!normalizedPath) return undefined;
  const absolutePath = literal
    ? isAbsolutePath(normalizedPath)
      ? normalizeAbsolutePath(normalizedPath)
      : undefined
    : normalizeAbsoluteMaybe(normalizedPath);
  if (absolutePath) return absolutePath;
  const homePath = normalizeAbsoluteMaybe(getProjectHomeDirectory(projectId));
  if (!literal && normalizedPath === "~") return homePath;
  if (!literal && normalizedPath.startsWith("~/")) {
    return homePath
      ? normalizeAbsolutePath(normalizedPath.slice(2), homePath)
      : undefined;
  }
  // Context directories come from structured events, not prose.
  const normalizedBase =
    basePath && isAbsolutePath(basePath)
      ? normalizeAbsolutePath(basePath)
      : undefined;
  if (normalizedBase && homePath) {
    const homePrefix = homePath.endsWith("/") ? homePath : `${homePath}/`;
    if (normalizedBase === homePath || normalizedBase.startsWith(homePrefix)) {
      const baseRel = normalizedBase.slice(homePrefix.length);
      // Some backend events are HOME-relative (e.g., "build/repo/src/file.ts").
      // If that prefix is present, resolve against HOME first; otherwise we'd
      // incorrectly resolve against cwd and duplicate path segments.
      if (
        baseRel &&
        (normalizedPath === baseRel || normalizedPath.startsWith(`${baseRel}/`))
      ) {
        return normalizeAbsolutePath(normalizedPath, homePath);
      }
    }
  }
  if (normalizedBase) {
    return normalizeAbsolutePath(normalizedPath, normalizedBase);
  }
  if (homePath) {
    return normalizeAbsolutePath(normalizedPath, homePath);
  }
  return undefined;
}

function normalizeSlashPath(path?: string): string | undefined {
  if (typeof path !== "string") return undefined;
  const trimmed = path.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\\/g, "/");
}

function normalizeAbsoluteMaybe(path?: string): string | undefined {
  const normalized = normalizeSlashPath(path);
  if (!normalized) return undefined;
  return isAbsolutePath(normalized)
    ? normalizeAbsolutePath(normalized)
    : undefined;
}

function ConfigRow({
  entry,
  fontSize,
}: {
  entry: Extract<ActivityEntry, { kind: "config" }>;
  fontSize: number;
}) {
  const secondarySize = Math.max(11, fontSize - 2);
  const tags = buildConfigTags(entry);
  return (
    <div data-codex-activity-config>
      <Space size={6} align="center" wrap>
        <TimestampTooltip timestamp={formatEntryTimestamp(entry.time)}>
          <Tag color="blue" style={{ margin: 0 }}>
            Config
          </Tag>
        </TimestampTooltip>
        <ActivityTimestamp time={entry.time} />
        {tags.map((tag) => (
          <Tag
            key={tag.key}
            color={tag.color}
            style={{ margin: 0, fontSize: secondarySize }}
          >
            {tag.label}
          </Tag>
        ))}
      </Space>
      {entry.workingDirectory ? (
        <div style={{ marginTop: 4 }}>
          <Text type="secondary" style={{ fontSize: secondarySize }}>
            Working directory: <code>{entry.workingDirectory}</code>
          </Text>
        </div>
      ) : null}
    </div>
  );
}

function buildConfigTags(entry: Extract<ActivityEntry, { kind: "config" }>) {
  const tags: { key: string; label: string; color?: string }[] = [];
  if (entry.model) {
    tags.push({ key: "model", label: `Model ${entry.model}` });
  }
  tags.push({
    key: "service-tier",
    label:
      entry.serviceTier === "fast"
        ? "Fast"
        : entry.serviceTier
          ? `Tier ${entry.serviceTier}`
          : "Standard",
    color: entry.serviceTier === "fast" ? "orange" : undefined,
  });
  if (entry.reasoning) {
    tags.push({ key: "reasoning", label: `Reasoning ${entry.reasoning}` });
  }
  if (entry.sessionMode) {
    tags.push({ key: "session", label: `Session ${entry.sessionMode}` });
  }
  if (entry.sandbox) {
    tags.push({ key: "sandbox", label: `Sandbox ${entry.sandbox}` });
  }
  const funding = formatFundingSource(entry.authSource);
  if (funding) {
    tags.push({ key: "funding", label: `Funding ${funding}`, color: "green" });
  }
  return tags;
}

function formatFundingSource(source?: string): string | undefined {
  switch (source) {
    case "subscription":
      return "ChatGPT Plan";
    case "site-api-key":
      return "CoCalc Membership";
    case "project-api-key":
      return "Project API key";
    case "account-api-key":
      return "Account API key";
    case "shared-home":
      return "Shared Codex home";
    default:
      return source ? source.replaceAll("-", " ") : undefined;
  }
}

function formatConfigSummary(
  entry: Extract<ActivityEntry, { kind: "config" }>,
): string {
  const parts: string[] = [];
  if (entry.model) {
    parts.push(`model ${entry.model}`);
  }
  parts.push(
    `service tier ${
      entry.serviceTier === "fast" ? "fast" : entry.serviceTier || "standard"
    }`,
  );
  if (entry.appServerServiceTier) {
    parts.push(`app-server tier ${entry.appServerServiceTier}`);
  }
  if (entry.reasoning) {
    parts.push(`reasoning ${entry.reasoning}`);
  }
  if (entry.sessionMode) {
    parts.push(`session ${entry.sessionMode}`);
  }
  if (entry.sandbox) {
    parts.push(`sandbox ${entry.sandbox}`);
  }
  const funding = formatFundingSource(entry.authSource);
  if (funding) {
    parts.push(`funding ${funding}`);
  }
  if (entry.workingDirectory) {
    parts.push(`cwd ${formatPathMarkdown(entry.workingDirectory)}`);
  }
  return parts.join("; ");
}

function ImageRow({
  entry,
  fontSize,
  projectId,
  basePath,
}: {
  entry: Extract<ActivityEntry, { kind: "image" }>;
  fontSize: number;
  projectId?: string;
  basePath?: string;
}) {
  const secondarySize = Math.max(11, fontSize - 2);
  const timestamp = formatEntryTimestamp(entry.time);
  const isCompleted = entry.status.toLowerCase() === "completed";
  const imageMarkdown = entry.blob?.url
    ? `![Generated image](${entry.blob.url})`
    : undefined;
  return (
    <div>
      <Space size={6} wrap align="center" style={{ marginBottom: 4 }}>
        <TimestampTooltip timestamp={timestamp}>
          <Tag
            color={isCompleted ? "geekblue" : "default"}
            style={{ margin: 0 }}
          >
            Generated image
          </Tag>
        </TimestampTooltip>
        <ActivityTimestamp time={entry.time} />
        {!isCompleted ? (
          <Tag color="default" style={{ margin: 0 }}>
            {entry.status}
          </Tag>
        ) : null}
        {entry.blob?.url ? (
          <>
            <a href={entry.blob.url} target="_blank" rel="noreferrer">
              Open image
            </a>
            <CopyButton markdown value={imageMarkdown} size="small" />
          </>
        ) : entry.savedPath ? (
          <PathLink
            path={entry.savedPath}
            projectId={projectId}
            fontSize={secondarySize}
            basePath={basePath}
          />
        ) : null}
      </Space>
      {entry.revisedPrompt ? (
        <Text type="secondary" style={{ display: "block", fontSize }}>
          {entry.revisedPrompt}
        </Text>
      ) : null}
      {entry.imageId ? (
        <Text
          type="secondary"
          style={{ display: "block", fontSize: secondarySize }}
        >
          id {entry.imageId}
        </Text>
      ) : null}
    </div>
  );
}

export function TerminalRow({
  entry,
  fontSize,
  editorTheme,
}: {
  entry: Extract<ActivityEntry, { kind: "terminal" }>;
  fontSize: number;
  editorTheme?: string | null;
}) {
  const inputText = formatTerminalInput(entry.command, entry.args);
  const status = formatTerminalStatus(entry);
  const secondarySize = Math.max(11, fontSize - 2);
  const timestamp = formatEntryTimestamp(entry.time);
  const outputText = stripAnsi(entry.output ?? "").trimEnd();
  const emptyOutputLabel =
    !outputText && !entry.truncated
      ? entry.completed
        ? "No output."
        : "Waiting for output…"
      : undefined;

  return (
    <div>
      <Space size={8} wrap align="center" style={{ marginBottom: 4 }}>
        {status ? (
          <TimestampTooltip timestamp={timestamp}>
            <Text type="secondary" style={{ fontSize: secondarySize }}>
              {status}
            </Text>
          </TimestampTooltip>
        ) : null}
        <ActivityTimestamp time={entry.time} />
        {entry.cwd ? (
          <Text type="secondary" style={{ fontSize: secondarySize }}>
            cwd {shortenPath(entry.cwd)}
          </Text>
        ) : null}
        {entry.truncated ? (
          <Tag color="red" style={{ margin: 0 }}>
            Output truncated
          </Tag>
        ) : null}
      </Space>
      {inputText ? (
        <>
          <Text
            type="secondary"
            style={{
              display: "block",
              fontSize: secondarySize,
              marginBottom: 4,
            }}
          >
            Input
          </Text>
          <ActivityCodeBlock
            value={inputText}
            language="sh"
            fontSize={fontSize}
            editorTheme={editorTheme}
          />
        </>
      ) : null}
      {outputText.length || entry.truncated ? (
        <>
          <Text
            type="secondary"
            style={{
              display: "block",
              fontSize: secondarySize,
              marginTop: inputText ? 6 : 0,
              marginBottom: 4,
            }}
          >
            Output
          </Text>
          <ActivityCodeBlock
            value={
              entry.truncated
                ? `${outputText}\n[output truncated]`.trim()
                : outputText
            }
            fontSize={fontSize}
            editorTheme={editorTheme}
          />
        </>
      ) : null}
      {emptyOutputLabel ? (
        <Text
          type="secondary"
          style={{
            display: "block",
            fontSize: secondarySize,
            marginTop: 4,
          }}
        >
          {emptyOutputLabel}
        </Text>
      ) : null}
    </div>
  );
}

function formatTerminalInput(
  command?: string,
  args?: string[],
): string | undefined {
  if (!command) return undefined;
  const shellPayload = extractShellPayload(command, args ?? []);
  if (shellPayload != null) {
    return shellPayload.trimEnd();
  }
  return formatCommand(command, args)?.trimEnd();
}

function shortenPath(path?: string): string {
  if (!path) return "~";
  if (path.startsWith("./")) {
    return "~" + path.slice(1);
  }
  const homeMatch = path.match(/^\/home\/([^/]+)(.*)$/);
  if (homeMatch) {
    return homeMatch[2] ? `~${homeMatch[2]}` : "~";
  }
  const rootMatch = path.match(/^\/root(.*)$/);
  if (rootMatch) {
    return rootMatch[1] ? `~${rootMatch[1]}` : "~";
  }
  return path;
}

function FileRow({
  entry,
  fontSize,
  projectId,
  basePath,
  editorTheme,
}: {
  entry: Extract<ActivityEntry, { kind: "file" }>;
  fontSize: number;
  projectId?: string;
  basePath?: string;
  editorTheme?: string | null;
}) {
  const [showCommand, setShowCommand] = useState(false);
  const isRead = entry.operation === "read";
  const actionLabel = isRead
    ? "Read"
    : entry.existed === false
      ? "Created"
      : "Wrote";
  const commandLine = formatCommand(entry.command, entry.args);
  const scope = formatReadScope(entry);
  const sizeLabel =
    shouldShowByteSize(entry) &&
    typeof entry.bytes === "number" &&
    entry.bytes > 0
      ? formatByteCount(entry.bytes)
      : undefined;
  const pathNode = (
    <PathLink
      path={entry.path}
      line={entry.line}
      projectId={projectId}
      fontSize={Math.max(11, fontSize - 2)}
      basePath={entry.cwd ?? basePath}
    />
  );
  return (
    <div>
      <Space size={6} wrap align="center" style={{ marginBottom: 6 }}>
        {/*<Tag color={isRead ? "blue" : "green"}>File</Tag> */}
        <TimestampTooltip timestamp={formatEntryTimestamp(entry.time)}>
          <Text strong style={{ fontSize }}>
            {actionLabel}
          </Text>
        </TimestampTooltip>
        <ActivityTimestamp time={entry.time} />
        {pathNode}
        {sizeLabel ? (
          <Text
            type="secondary"
            style={{ fontSize: Math.max(11, fontSize - 2) }}
          >
            {sizeLabel}
          </Text>
        ) : null}
        {scope ? (
          <Text
            type="secondary"
            style={{ fontSize: Math.max(11, fontSize - 2) }}
          >
            {scope}
          </Text>
        ) : null}
        {entry.truncated ? (
          <Tag color="orange" style={{ margin: 0 }}>
            Partial content
          </Tag>
        ) : null}
        {commandLine ? (
          <Button
            size="small"
            type="link"
            style={{ padding: 0 }}
            onClick={() => setShowCommand((v) => !v)}
          >
            {showCommand ? "Hide command" : "Show command"}
          </Button>
        ) : null}
      </Space>
      {showCommand && commandLine ? (
        <StaticMarkdown
          value={`$ ${commandLine}`}
          format={(part) => toFencedCodeBlock(part, "sh")}
          maxChars={MAX_TERMINAL_PAGE_CHARS}
          style={{ fontSize, marginTop: 2 }}
          editorTheme={editorTheme}
        />
      ) : null}
    </div>
  );
}

function formatCommand(command?: string, args?: string[]): string | undefined {
  if (!command) return undefined;
  const { cmd, argv } = unwrapShellCommand(command, args ?? []);
  const cleaned = [cmd, ...argv]
    .filter((part): part is string => typeof part === "string")
    .map(stripOuterQuotes);
  if (!cleaned.length) return undefined;
  const [head, ...rest] = cleaned;
  const tail = rest.map((part) =>
    /\s/.test(part) ? JSON.stringify(part) : part,
  );
  return [head, ...tail].join(" ");
}

function unwrapShellCommand(
  command: string,
  args: string[],
): { cmd: string; argv: string[] } {
  const shellPayload = extractShellPayload(command, args);
  if (shellPayload != null) {
    return { cmd: shellPayload, argv: [] };
  }
  if (!args.length) {
    return { cmd: command, argv: [] };
  }
  return { cmd: command, argv: args };
}

function extractShellPayload(
  command: string,
  args: string[],
): string | undefined {
  const shells = new Set([
    "bash",
    "/bin/bash",
    "/usr/bin/bash",
    "sh",
    "/bin/sh",
    "/usr/bin/sh",
  ]);
  // Some events arrive wrapped in `/bin/bash -lc`, but the actual input we
  // want to show is the shell payload, not a fake terminal prompt.
  if (!args.length) {
    const inline = command.match(
      /^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh)\s+-l?c\s+([\s\S]+)$/,
    );
    if (inline?.[1]) {
      return stripOuterQuotes(inline[1]);
    }
  }
  if (args.length >= 2 && (args[0] === "-lc" || args[0] === "-c")) {
    return args[1];
  }
  if (shells.has(command) && args.length > 0) {
    return args.join(" ");
  }
  return undefined;
}

function stripOuterQuotes(value: string): string {
  if (!value) return value;
  const match = value.match(/^["']([\s\S]*)["']$/);
  return match ? match[1] : value;
}

function getMessageTimestamp(message: any): number | undefined {
  const candidates = [
    message?.time,
    message?.timestamp,
    message?.ts,
    message?.wall,
    message?.date,
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) return ms;
    }
  }
  return undefined;
}

function formatEntryTimestamp(time?: number): string | undefined {
  if (typeof time !== "number" || !Number.isFinite(time)) return undefined;
  return new Date(time).toLocaleString();
}

function ActivityTimestamp({ time }: { time?: number }) {
  if (typeof time !== "number" || !Number.isFinite(time)) return null;
  return (
    <TimestampTooltip timestamp={formatEntryTimestamp(time)}>
      <Text style={{ fontSize: "9pt", color: UI_COLORS.muted }}>
        <TimeAgo date={new Date(time)} />
      </Text>
    </TimestampTooltip>
  );
}

function TimestampTooltip({
  timestamp,
  children,
}: {
  timestamp?: string;
  children: React.ReactNode;
}) {
  if (!timestamp) return children;
  return (
    <Tooltip title={timestamp}>
      <span>{children}</span>
    </Tooltip>
  );
}

function formatTerminalStatus(entry: {
  completed?: boolean;
  exitStatus?: { exitCode?: number; signal?: string };
}): string | undefined {
  const status = entry.exitStatus;
  if (status == null) {
    return entry.completed ? "" : "Running…";
  }
  if (status.signal) {
    return `Terminated (${status.signal})`;
  }
  if (typeof status.exitCode === "number") {
    return status.exitCode === 0 ? "" : `Exited with code ${status.exitCode}`;
  }
  if (!entry.completed) {
    return "Running…";
  }
  return "";
}

function formatByteCount(bytes: number): string {
  const formatted = humanSize(bytes, { keepTrailingZero: true });
  return /^\d+ [KMGTPE]B$/.test(formatted)
    ? formatted.replace(/^(\d+) /, "$1.0 ")
    : formatted;
}

function formatReadScope(entry: {
  operation: "read" | "write";
  line?: number;
  limit?: number;
}): string | undefined {
  if (entry.operation !== "read") return undefined;
  const lineInfo =
    typeof entry.line === "number" && entry.line > 1
      ? `from line ${entry.line}`
      : undefined;
  const limitInfo =
    typeof entry.limit === "number" && entry.limit > 0
      ? `${entry.limit} ${plural(entry.limit, "line")}`
      : undefined;
  if (!lineInfo && !limitInfo) return undefined;
  if (lineInfo && limitInfo) {
    return `${lineInfo}, ${limitInfo}`;
  }
  return lineInfo ?? limitInfo;
}

function shouldShowByteSize(
  entry: Extract<ActivityEntry, { kind: "file" }>,
): boolean {
  // Byte sizes are shown only when backend marks them as exact.
  return entry.bytesKnown === true;
}

// Convert Codex activity events into markdown for exports.
export function codexEventsToMarkdown(
  events: AcpLogStreamMessage[],
  activitySteers?: AttachedSteerMessage[],
): string {
  const entries = normalizeEvents(events ?? [], activitySteers);
  return activityEntriesToMarkdown(entries);
}

function activityEntriesToMarkdown(entries: ActivityEntry[]): string {
  if (!entries.length) return "";
  const lines: string[] = [];
  for (const entry of entries) {
    switch (entry.kind) {
      case "harness-plan":
        lines.push(harnessPlanToMarkdown(entry));
        break;
      case "harness-tool":
        lines.push(
          `- ${entry.parentId ? "Subagent " : ""}ACP tool: ${entry.title} (${entry.status})\n\n${entry.output}`,
        );
        break;
      case "reasoning":
        lines.push(
          entry.text ? `- Reasoning: ${entry.text}` : "- Reasoning step",
        );
        break;
      case "agent":
        lines.push(entry.text ? `- Agent: ${entry.text}` : "- Agent message");
        break;
      case "steer":
        lines.push(`- Guidance: ${entry.text}`);
        break;
      case "peer-message":
        lines.push(
          `- Message to ${entry.event.target_name ? `@${entry.event.target_name}` : "agent"} (${entry.event.outcome}): ${entry.event.body}`,
        );
        break;
      case "subagents":
        lines.push(
          [
            "- Subagents:",
            ...entry.agents.map(
              (agent) =>
                `  - ${agent.agentPath || agent.task || agent.threadId}: ${agent.state}${agent.message ? `: ${agent.message}` : ""}`,
            ),
          ].join("\n"),
        );
        break;
      case "status": {
        const detail =
          entry.detail && entry.detail.trim().length > 0
            ? `: ${entry.detail}`
            : "";
        lines.push(`- ${entry.label}${detail}`);
        break;
      }
      case "config":
        lines.push(`- Config: ${formatConfigSummary(entry)}`);
        break;
      case "terminal": {
        const input =
          formatTerminalInput(entry.command, entry.args) ?? "Command";
        const cwd = entry.cwd ? ` (cwd ${entry.cwd})` : "";
        const status = formatTerminalStatus(entry);
        let block = `- Terminal${cwd}`;
        const output = stripAnsi(entry.output ?? "").trimEnd();
        block += `\n\nInput:\n\n${toFencedCodeBlock(input, "sh")}`;
        if (output.length || entry.truncated) {
          const outputBlock = entry.truncated
            ? `${output}\n[output truncated]`.trim()
            : output;
          block += `\n\nOutput:\n\n${toFencedCodeBlock(outputBlock)}`;
        }
        const tags: string[] = [];
        if (status) {
          tags.push(status);
        }
        if (tags.length) {
          block += `\n\n(${tags.join(", ")})`;
        }
        lines.push(block);
        break;
      }
      case "file": {
        const path =
          entry.path && entry.path.length > 0
            ? formatPathMarkdown(entry.path, entry.line)
            : "(file)";
        const action =
          entry.operation === "read"
            ? "Read"
            : entry.existed === false
              ? "Created"
              : "Wrote";
        const parts = [`- File: ${action} ${path}`];
        if (
          shouldShowByteSize(entry) &&
          typeof entry.bytes === "number" &&
          entry.bytes > 0
        ) {
          parts.push(`(${formatByteCount(entry.bytes)})`);
        }
        const scope = formatReadScope(entry);
        if (scope) {
          parts.push(`(${scope})`);
        }
        if (entry.truncated) {
          parts.push("(output truncated)");
        }
        lines.push(parts.join(" "));
        break;
      }
      case "image": {
        const prompt =
          entry.revisedPrompt && entry.revisedPrompt.trim().length > 0
            ? `: ${entry.revisedPrompt.trim()}`
            : "";
        const status =
          entry.status && entry.status.toLowerCase() !== "completed"
            ? ` (${entry.status})`
            : "";
        if (entry.blob?.url) {
          lines.push(
            `- Generated image${status}${prompt}\n\n![Generated image](${entry.blob.url})`,
          );
        } else {
          const parts = [`- Generated image${status}${prompt}`];
          if (entry.savedPath) {
            parts.push(`Saved file: ${formatPathMarkdown(entry.savedPath)}`);
          }
          lines.push(parts.join("\n"));
        }
        break;
      }
      default:
        break;
    }
  }
  return lines.join("\n\n");
}

export function codexActivityToMarkdown(
  events: AcpLogStreamMessage[],
  options?: {
    generating?: boolean;
    durationLabel?: string;
    activitySteers?: AttachedSteerMessage[];
  },
): string {
  const body = codexEventsToMarkdown(events, options?.activitySteers);
  const harness = events.some(
    (message) => message.type === "event" && message.event.type === "harness",
  );
  const sections = [harness ? "## ACP Activity" : "## Codex Activity"];
  const durationLabel = options?.durationLabel?.trim();
  if (options?.generating === true) {
    sections.push(
      durationLabel
        ? `*Status:* Working... ${durationLabel}`
        : "*Status:* Working...",
    );
  } else if (durationLabel) {
    sections.push(`*Status:* Worked for ${durationLabel}`);
  }
  if (body) {
    sections.push(body);
  }
  return sections.join("\n\n").trim();
}

function formatPathMarkdown(path: string, line?: number): string {
  const clean = normalizeSlashPath(path) || path;
  return line != null ? `\`${clean}#L${line}\`` : `\`${clean}\``;
}

export default CodexActivity;
