/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What a running turn is doing when it writes no text: running a tool, or
// summarizing its context. The chat's live preview carries only this word and
// its time, never tool names, commands or output, so a page can tell a busy
// agent from a silent one without reading the full activity log.

import type {
  AcpStreamMessage,
  AcpTurnPhase,
} from "@cocalc/conat/ai/acp/types";

// While the phase stays the same, activity is reported at most this often.
export const TURN_PHASE_INTERVAL_MS = 10_000;

/** Whether an ACP tool call is the Claude adapter's report of a compaction. */
function isCompaction(update: any): boolean {
  const meta = update?._meta;
  return (
    meta?.claudeCode?.toolName === "compact" ||
    meta?.jetbrains?.air?.contextCompaction != null
  );
}

export class TurnPhaseTracker {
  private open = new Map<string, "tool" | "compacting">();
  private phase: AcpTurnPhase = "working";
  private reportedAt?: number;

  /** The phase report to publish for this activity event, if one is due. */
  observe(
    message: AcpStreamMessage,
  ): { message: AcpStreamMessage; changed: boolean } | undefined {
    if (message.type !== "event") return;
    this.update(message.event);
    const kinds = [...this.open.values()];
    const phase: AcpTurnPhase = kinds.includes("compacting")
      ? "compacting"
      : kinds.length > 0
        ? "tool"
        : "working";
    const changed = phase !== this.phase;
    this.phase = phase;
    const now = message.time ?? Date.now();
    // Text already shows that the agent is alive: only report a new phase.
    if (!changed && message.event.type === "message") return;
    if (
      !changed &&
      this.reportedAt != null &&
      now - this.reportedAt < TURN_PHASE_INTERVAL_MS
    )
      return;
    this.reportedAt = now;
    return {
      message: { ...message, event: { type: "turn_phase", phase } },
      changed,
    };
  }

  private update(
    event: Extract<AcpStreamMessage, { type: "event" }>["event"],
  ): void {
    if (event.type === "message") {
      // The agent writes again: its summary is done, even if its end was lost.
      for (const [id, kind] of this.open)
        if (kind === "compacting") this.open.delete(id);
      return;
    }
    if (event.type === "terminal") {
      const id = `terminal:${event.terminalId}`;
      if (event.phase === "start") this.open.set(id, "tool");
      else if (event.phase === "exit") this.open.delete(id);
      return;
    }
    if (event.type !== "harness" || event.kind !== "update") return;
    const update = event.data as any;
    if (
      (update?.sessionUpdate !== "tool_call" &&
        update?.sessionUpdate !== "tool_call_update") ||
      typeof update.toolCallId !== "string" ||
      typeof update.status !== "string"
    )
      return;
    const id = `tool:${update.toolCallId}`;
    if (update.status === "pending" || update.status === "in_progress") {
      if (isCompaction(update)) this.open.set(id, "compacting");
      else if (!this.open.has(id)) this.open.set(id, "tool");
    } else {
      this.open.delete(id);
    }
  }
}
