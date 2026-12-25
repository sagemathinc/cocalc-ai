import type { AcpStreamMessage } from "@cocalc/conat/ai/acp/types";
import { TURN_PHASE_INTERVAL_MS, TurnPhaseTracker } from "../turn-phase";

function event(time: number, event: any): AcpStreamMessage {
  return { type: "event", seq: time, time, event } as AcpStreamMessage;
}

function tool(
  time: number,
  toolCallId: string,
  status: string,
  _meta?: object,
): AcpStreamMessage {
  return event(time, {
    type: "harness",
    source: "acp",
    kind: "update",
    data: {
      sessionUpdate: "tool_call_update",
      toolCallId,
      title: "cat private-file",
      status,
      ...(_meta ? { _meta } : {}),
    },
  });
}

const phaseOf = (report: any) => report?.message.event.phase;

describe("TurnPhaseTracker", () => {
  it.each([
    [{ claudeCode: { toolName: "compact" } }],
    [{ jetbrains: { air: { contextCompaction: { version: 1 } } } }],
  ])("reports a summary while it runs: %j", (meta) => {
    const tracker = new TurnPhaseTracker();
    expect(phaseOf(tracker.observe(tool(1, "c", "in_progress", meta)))).toBe(
      "compacting",
    );
    expect(phaseOf(tracker.observe(tool(2, "c", "completed")))).toBe("working");
  });

  it("carries only the phase, never the tool", () => {
    const tracker = new TurnPhaseTracker();
    expect(tracker.observe(tool(5, "a", "in_progress"))).toEqual({
      changed: true,
      message: {
        type: "event",
        seq: 5,
        time: 5,
        event: { type: "turn_phase", phase: "tool" },
      },
    });
  });

  it("stays on the tool until every open one ended", () => {
    const tracker = new TurnPhaseTracker();
    tracker.observe(tool(1, "a", "in_progress"));
    tracker.observe(
      event(2, { type: "terminal", terminalId: "t", phase: "start" }),
    );
    expect(tracker.observe(tool(3, "a", "failed"))).toBeUndefined();
    expect(
      phaseOf(
        tracker.observe(
          event(4, { type: "terminal", terminalId: "t", phase: "exit" }),
        ),
      ),
    ).toBe("working");
  });

  it("limits reports of an unchanged phase", () => {
    const tracker = new TurnPhaseTracker();
    expect(tracker.observe(tool(0, "a", "in_progress"))?.changed).toBe(true);
    expect(tracker.observe(tool(100, "a", "in_progress"))).toBeUndefined();
    const later = tracker.observe(
      tool(TURN_PHASE_INTERVAL_MS, "a", "in_progress"),
    );
    expect(later?.changed).toBe(false);
    expect(phaseOf(later)).toBe("tool");
  });

  it("ends a summary whose end was lost when the agent writes again", () => {
    const tracker = new TurnPhaseTracker();
    tracker.observe(
      tool(1, "c", "in_progress", { claudeCode: { toolName: "compact" } }),
    );
    expect(
      phaseOf(tracker.observe(event(2, { type: "message", text: "On." }))),
    ).toBe("working");
    // Text itself already shows that the agent is alive.
    expect(
      tracker.observe(event(99_999, { type: "message", text: "More." })),
    ).toBeUndefined();
  });
});
