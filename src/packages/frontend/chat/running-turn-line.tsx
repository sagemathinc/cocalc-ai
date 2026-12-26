/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// One line between the log and the composer while an agent turn runs. The
// messages that arrive during a turn are listed in its activity, so without
// this the end of a chat can show nothing but messages, as if no agent worked.

import { Button } from "antd";
import { useEffect, useState, type CSSProperties } from "react";
import type { AcpTurnPhase } from "@cocalc/conat/ai/acp/types";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import {
  formatElapsed,
  resolveLiveRunStartMs,
  STALE_ACTIVITY_MS,
} from "./agent-message-status";
import type { CodexLiveLogStatus } from "./use-codex-log";

// A turn this quiet, with no tool or summary running, says so in words.
export const SILENT_TURN_MS = 2 * 60 * 1000;

const VISUALLY_HIDDEN: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
};

const PHASE_TEXT: Record<AcpTurnPhase, string> = {
  working: "Agent is working",
  // Open does not mean started: it can still wait for an approval.
  tool: "Agent is waiting for a command or tool",
  compacting: "Agent is summarizing its context",
};

const WAITS_FOR_TEXT = {
  answer: "Agent is waiting for your answer",
  action: "Agent is waiting for you",
} as const;

/** The time since the turn's last event, in words. */
export function describeSignOfLife({
  phase = "working",
  waitsFor,
  lastActivityAtMs,
  now,
}: {
  phase?: AcpTurnPhase;
  /** The person it waits for: then its silence is no fault. */
  waitsFor?: keyof typeof WAITS_FOR_TEXT;
  lastActivityAtMs?: number;
  now: number;
}): { text: string; stale: boolean } {
  if (lastActivityAtMs == null || !Number.isFinite(lastActivityAtMs))
    return { text: "no sign of life seen yet", stale: false };
  const age = Math.max(0, now - lastActivityAtMs);
  const elapsed = formatElapsed(age);
  return {
    text:
      phase === "working" && !waitsFor && age >= SILENT_TURN_MS
        ? `no sign of life for ${elapsed}`
        : `last sign of life ${elapsed} ago`,
    stale: !waitsFor && age >= STALE_ACTIVITY_MS,
  };
}

export function RunningTurnLine({
  date,
  startedAtMs,
  lastActivityAtMs,
  phase = "working",
  waitsFor,
  liveStatus,
  onShowAnswer,
}: {
  date: number;
  startedAtMs?: number;
  lastActivityAtMs?: number;
  phase?: AcpTurnPhase;
  /** The turn cannot go on without this from the person. */
  waitsFor?: keyof typeof WAITS_FOR_TEXT;
  liveStatus?: CodexLiveLogStatus;
  /** Scrolls to the agent's latest output. */
  onShowAnswer?: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const start = resolveLiveRunStartMs({ startedAtMs, date });
  const life = describeSignOfLife({
    phase,
    waitsFor,
    lastActivityAtMs,
    now,
  });
  const doing = waitsFor ? WAITS_FOR_TEXT[waitsFor] : PHASE_TEXT[phase];
  const disconnected = liveStatus === "reconnecting" || liveStatus === "error";
  return (
    <div
      role="group"
      aria-label="Running agent turn"
      style={{
        display: "flex",
        flex: "0 0 auto",
        flexWrap: "wrap",
        alignItems: "center",
        columnGap: 8,
        padding: "3px 12px",
        fontSize: 12,
        color: UI_COLORS.secondary,
        background: UI_COLORS.inset,
        borderTop: `1px solid ${UI_COLORS.border}`,
      }}
    >
      {/* Only the phase is announced: the times change every second. */}
      <span role="status" style={VISUALLY_HIDDEN}>
        {doing}
      </span>
      <span aria-hidden="true" style={{ fontWeight: 600 }}>
        {doing}
      </span>
      <span>
        started{" "}
        {new Date(start).toLocaleTimeString([], {
          hour: "numeric",
          minute: "2-digit",
        })}{" "}
        ({formatElapsed(now - start)})
      </span>
      <span style={life.stale ? { color: UI_COLORS.warning } : undefined}>
        {life.text}
      </span>
      {disconnected ? (
        <span style={{ color: UI_COLORS.warning }}>
          {liveStatus === "error"
            ? "activity stream disconnected, this may be out of date"
            : "activity stream reconnecting, this may be out of date"}
        </span>
      ) : null}
      {onShowAnswer ? (
        <Button
          size="small"
          type="link"
          style={{ marginLeft: "auto", padding: 0 }}
          onClick={onShowAnswer}
        >
          Show running answer
        </Button>
      ) : null}
    </div>
  );
}
