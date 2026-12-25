/** @jest-environment jsdom */

import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  AgentActivityChip,
  AgentMessageStatus,
  AttachedSteerStatusList,
  describeLastActivity,
  hasOpenToolWork,
  pendingRetry,
  QUIET_ACTIVITY_MS,
  reconcileAvailableSubagentEvents,
  resolveActivityDurationLabel,
  resolveLiveRunStartMs,
  STALE_ACTIVITY_MS,
} from "../agent-message-status";
import { latestUsageWarning } from "../usage-warning";

describe("reconcileAvailableSubagentEvents", () => {
  it("identifies generic activity before lazy log loading", () => {
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: false,
        durationLabel: "0:01",
        date: 1000,
        runtimeKind: "acp",
        logRefs: {},
        activityContext: {} as any,
      }),
    );
    const chip = screen.getByRole("button", {
      name: "Open Agent activity details",
    });
    fireEvent.keyDown(chip, { key: "Enter" });
    expect(screen.getByText("Agent activity")).toBeTruthy();
  });
  it("preserves missing events so the activity panel can load its persisted log", () => {
    expect(reconcileAvailableSubagentEvents(undefined, [])).toBeUndefined();
    expect(reconcileAvailableSubagentEvents(null, [])).toBeNull();
  });

  it("reconciles events that have already been loaded", () => {
    const events = [
      {
        type: "event",
        seq: 1,
        event: {
          type: "subagent",
          operationId: "spawn-1",
          threadId: "child-1",
          state: "running",
        },
      },
    ] as any;

    const reconciled = reconcileAvailableSubagentEvents(events, []);

    expect(reconciled).toHaveLength(2);
    expect((reconciled as any[])[1].event.state).toBe("unknown");
  });
});

describe("describeLastActivity", () => {
  it("prefers the ACP start time over the row date for live timing", () => {
    expect(resolveLiveRunStartMs({ startedAtMs: 5000, date: 1000 })).toBe(5000);
    expect(resolveLiveRunStartMs({ startedAtMs: undefined, date: 1000 })).toBe(
      1000,
    );
  });

  it("returns no label when not generating", () => {
    expect(
      describeLastActivity({
        generating: false,
        lastActivityAtMs: 1000,
        now: 5000,
      }),
    ).toEqual({
      label: undefined,
      ageMs: undefined,
      stale: false,
    });
  });

  it("derives a completed duration from activity after restart recovery", () => {
    expect(
      resolveActivityDurationLabel({
        generating: false,
        durationLabel: "",
        runStartMs: 1_000,
        lastActivityAtMs: 66_000,
      }),
    ).toBe("1:05");
  });

  it("shows awaiting activity before the first backend event", () => {
    expect(
      describeLastActivity({
        generating: true,
        lastActivityAtMs: undefined,
        now: 5000,
      }),
    ).toEqual({
      label: "Starting...",
      ageMs: undefined,
      stale: false,
    });
  });

  it("formats recent activity age and marks stale after the threshold", () => {
    expect(
      describeLastActivity({
        generating: true,
        lastActivityAtMs: 4000,
        now: 9000,
      }),
    ).toEqual({
      label: "0:05 ago",
      ageMs: 5000,
      stale: false,
    });

    const stale = describeLastActivity({
      generating: true,
      lastActivityAtMs: 1000,
      now: 1000 + STALE_ACTIVITY_MS,
    });
    expect(stale.label).toBe("Thinking · 15:00");
    expect(stale.ageMs).toBe(STALE_ACTIVITY_MS);
    expect(stale.stale).toBe(true);
  });

  it("says what a quiet turn is doing instead of warning", () => {
    // Eight minutes of thinking before the first step is normal.
    const thinking = describeLastActivity({
      generating: true,
      lastActivityAtMs: 0,
      now: 8 * 60 * 1000,
    });
    expect(thinking).toEqual({
      label: "Thinking · 8:00",
      ageMs: 8 * 60 * 1000,
      stale: false,
      quiet: "thinking",
    });
    expect(
      describeLastActivity({
        generating: true,
        lastActivityAtMs: 0,
        now: QUIET_ACTIVITY_MS,
        toolRunning: true,
      }).label,
    ).toBe("Waiting for a command or tool · 0:10");
  });
});

describe("hasOpenToolWork", () => {
  const update = (data: object): any => ({
    type: "event",
    event: { type: "harness", kind: "update", source: "acp", data },
  });
  it("tracks ACP tool calls and terminals until they finish", () => {
    const started = update({
      sessionUpdate: "tool_call",
      toolCallId: "a",
      status: "in_progress",
    });
    expect(hasOpenToolWork([])).toBe(false);
    expect(hasOpenToolWork([started])).toBe(true);
    expect(
      hasOpenToolWork([
        started,
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "a",
          status: "completed",
        }),
      ]),
    ).toBe(false);
    const terminal = (phase: string): any => ({
      type: "event",
      event: { type: "terminal", terminalId: "t", phase },
    });
    expect(hasOpenToolWork([terminal("start")])).toBe(true);
    expect(hasOpenToolWork([terminal("start"), terminal("exit")])).toBe(false);
  });
});

describe("pendingRetry", () => {
  const harness = (kind: string, data: object): any => ({
    type: "event",
    event: { type: "harness", source: "acp", kind, data },
  });
  const retry = (data: object = {}) =>
    harness("retry", {
      attempt: 2,
      maxRetries: 10,
      delayMs: 8000,
      status: 529,
      ...data,
    });
  const text: any = { type: "event", event: { type: "message", text: "Hi" } };

  it("holds until the agent sends something new", () => {
    expect(pendingRetry(undefined)).toBeUndefined();
    expect(pendingRetry([text])).toBeUndefined();
    expect(pendingRetry([text, retry()])).toEqual({
      attempt: 2,
      maxRetries: 10,
      delayMs: 8000,
      why: "The model answered with an error (HTTP 529).",
    });
    expect(pendingRetry([retry(), text])).toBeUndefined();
    expect(
      pendingRetry([
        retry(),
        harness("update", { sessionUpdate: "tool_call", toolCallId: "a" }),
      ]),
    ).toBeUndefined();
    // a report of usage is no answer of the model
    expect(
      pendingRetry([
        retry({ attempt: 3 }),
        harness("update", { sessionUpdate: "usage_update" }),
      ])?.attempt,
    ).toBe(3);
  });

  it("says why in plain words", () => {
    expect(pendingRetry([retry({ reason: "overloaded" })])?.why).toBe(
      "The model is overloaded.",
    );
    expect(pendingRetry([retry({ status: undefined })])?.why).toBe(
      "The model did not answer.",
    );
  });

  it("is shown instead of thinking, also right after the notice", () => {
    const at = (now: number, retryDelayMs?: number) =>
      describeLastActivity({
        generating: true,
        lastActivityAtMs: 0,
        now,
        retryDelayMs,
      }).label;
    expect(at(2_000, 8_000)).toBe("Trying again · 0:02");
    expect(at(37_000, 8_000)).toBe("Trying again · 0:37");
    expect(at(70_000, 60_000)).toBe("Trying again · 1:10");
    expect(at(70_000)).toBe("Thinking · 1:10");
  });

  it("gives way to thinking when only silence follows the retry", () => {
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: true,
        durationLabel: "4:10",
        lastActivityAtMs: Date.now() - 240_000,
        date: 1000,
        logRefs: {},
        activityContext: {} as any,
        logEvents: [retry()],
      }),
    );
    expect(screen.queryByText(/^Trying again/)).toBeNull();
    expect(screen.getByText("Thinking · 4:00")).toBeTruthy();
  });

  it("appears on the turn while it runs, and not afterwards", () => {
    const show = (generating: boolean) =>
      React.createElement(AgentMessageStatus, {
        show: true,
        generating,
        durationLabel: "0:20",
        lastActivityAtMs: Date.now(),
        date: 1000,
        logRefs: {},
        activityContext: {} as any,
        logEvents: [retry()],
      });
    const { rerender } = render(show(true));
    expect(screen.getByText(/^Trying again/)).toBeTruthy();
    rerender(show(false));
    expect(screen.queryByText(/^Trying again/)).toBeNull();
  });
});

describe("AgentMessageStatus", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("renders the shared activity chip and opens it on click", () => {
    const onOpen = jest.fn();
    const { container } = render(
      React.createElement(AgentActivityChip, {
        generating: true,
        durationLabel: "0:10",
        lastActivityAtMs: Date.now() - 1000,
        startedAtMs: 1000,
        date: 1000,
        onOpen,
      }),
    );

    fireEvent.click(screen.getByRole("button"));

    expect(screen.getByText(/Running 0:10/)).toBeTruthy();
    expect(screen.getByText(/ago$/)).toBeTruthy();
    expect(screen.queryByText(/Last activity/)).toBeNull();
    expect(screen.queryByText("Activity")).toBeNull();
    expect(container.querySelector(".anticon-spin")).toBeNull();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("refreshes the last activity age when the running duration rerenders", () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(5_000));
    const onOpen = jest.fn();
    const { rerender } = render(
      React.createElement(AgentActivityChip, {
        generating: true,
        durationLabel: "0:05",
        lastActivityAtMs: 4_000,
        startedAtMs: 1_000,
        date: 1_000,
        onOpen,
      }),
    );

    expect(screen.getByText("0:01 ago")).toBeTruthy();

    jest.setSystemTime(new Date(8_000));
    rerender(
      React.createElement(AgentActivityChip, {
        generating: true,
        durationLabel: "0:08",
        lastActivityAtMs: 4_000,
        startedAtMs: 1_000,
        date: 1_000,
        onOpen,
      }),
    );

    expect(screen.getByText("0:04 ago")).toBeTruthy();
  });

  it.each([true, false])(
    "does not expose notification settings in turn status (running: %s)",
    (generating) => {
      render(
        React.createElement(AgentMessageStatus, {
          show: true,
          generating,
          durationLabel: "0:10",
          date: 1000,
          logRefs: {},
          activityContext: {} as any,
        }),
      );

      expect(
        screen.queryByRole("checkbox", {
          name: "Mute completion notifications for this thread",
        }),
      ).toBeNull();
    },
  );

  it("renders an interrupt button that confirms before interrupting", async () => {
    const onInterrupt = jest.fn();
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: true,
        durationLabel: "0:10",
        date: 1000,
        logRefs: {},
        activityContext: {} as any,
        onInterrupt,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(await screen.findByText("Interrupt the agent's turn?")).toBeTruthy();
    fireEvent.click(
      screen.getAllByRole("button", { name: "Interrupt" }).at(-1)!,
    );

    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it("keeps post-turn retained work visible and stoppable", async () => {
    const onInterrupt = jest.fn();
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: false,
        durationLabel: "0:10",
        date: 1000,
        logRefs: {},
        activityContext: {} as any,
        activeDescendantThreadIds: ["child-1"],
        backgroundTerminalProcesses: 1,
        onInterrupt,
      }),
    );

    expect(screen.getByText(/Manager finished/)).toBeTruthy();
    expect(screen.getByText(/1 subagent is still running/)).toBeTruthy();
    expect(screen.getByText(/background command/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop all" }));
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(
      await screen.findByText("Stop this turn and all of its background work?"),
    ).toBeTruthy();
    fireEvent.click(
      screen.getAllByRole("button", { name: "Stop all" }).at(-1)!,
    );
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it("does not add a continuation control after a stopped turn", () => {
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: false,
        durationLabel: "0:10",
        date: 1000,
        logRefs: {},
        activityContext: {} as any,
      }),
    );

    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(screen.queryByText(/Manager finished/)).toBeNull();
  });

  it("does not leave old pending subagents spinning after a turn completes", () => {
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: false,
        durationLabel: "0:10",
        date: 8_675_309,
        logRefs: {},
        activityContext: {} as any,
        logEvents: [
          {
            type: "event",
            seq: 1,
            event: {
              type: "subagent",
              operationId: "spawn-1",
              threadId: "child-1",
              state: "pending",
            },
          },
        ] as any,
      }),
    );

    fireEvent.click(screen.getByRole("button"));

    expect(screen.getByText(/None working/)).toBeTruthy();
    expect(screen.getByText("unknown")).toBeTruthy();
    expect(screen.queryByLabelText("working")).toBeNull();
  });

  it("includes steer guidance in the Codex activity drawer", () => {
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: false,
        durationLabel: "0:10",
        date: 1000,
        logRefs: {},
        activityContext: {} as any,
        activitySteers: [
          {
            messageId: "steer-1",
            date: 1000,
            state: "sent",
            text: "use the smaller API",
          },
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button"));

    expect(screen.getByText("Agent activity")).toBeTruthy();
    expect(screen.getByText("use the smaller API")).toBeTruthy();
  });

  it("shows outgoing peer messages while activity is collapsed", () => {
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: false,
        durationLabel: "0:10",
        date: 1000,
        logRefs: {},
        activityContext: {} as any,
        logEvents: [
          {
            type: "event",
            seq: 1,
            event: {
              type: "peerMessage",
              direction: "outgoing",
              target: { project_id: "project", agent_id: "agent" },
              target_name: "reviewer",
              body: "Please check the proof.",
              agent_network_id: "session",
              attempt_id: "attempt",
              outcome: "accepted",
              observed_at: 1,
            },
          },
        ] as any,
      }),
    );

    expect(screen.getByText("To @reviewer")).toBeTruthy();
    expect(screen.getByText("Please check the proof.")).toBeTruthy();
  });
});

describe("AttachedSteerStatusList", () => {
  it("labels compact incoming agent guidance as received", () => {
    render(
      React.createElement(AttachedSteerStatusList, {
        attachedSteers: [
          {
            messageId: "agent-guidance-1",
            date: 1000,
            state: "sent",
            text: "```agent-message direction=incoming from=%40reviewer\nUse 5.\n```",
          },
        ],
      }),
    );

    expect(
      screen.getByRole("region", {
        name: "Agent message received during this turn",
      }),
    ).toBeVisible();
    expect(screen.queryByText("Sent into this turn")).toBeNull();
  });

  it("keeps quoted guidance distinct from the user's follow-up", () => {
    render(
      React.createElement(AttachedSteerStatusList, {
        attachedSteers: [
          {
            messageId: "m1",
            date: 1000,
            state: "sent",
            text: "> quoted request\n\n**follow-up guidance** with `code`",
          },
        ],
      }),
    );

    const card = screen.getByRole("region", { name: "Sent into this turn" });
    expect(
      screen.getByText("quoted request").closest("blockquote"),
    ).toBeTruthy();
    expect(screen.getByText("follow-up guidance")).toBeTruthy();
    expect(screen.getByText("code")).toBeTruthy();
    expect(card).toContainElement(screen.getByText("Sent into this turn"));
  });

  it("constrains pasted images to the guidance card", () => {
    render(
      React.createElement(AttachedSteerStatusList, {
        attachedSteers: [
          {
            messageId: "m1",
            date: 1000,
            state: "sent",
            text: '<img src="/blobs/test.png" width="1200px" height="700px" />',
          },
        ],
      }),
    );

    const card = screen.getByRole("region", { name: "Sent into this turn" });
    expect(card).toHaveClass("cocalc-steer-guidance-card");
    expect(
      card.querySelector(".cocalc-steer-guidance-content img"),
    ).not.toBeNull();
  });
});

describe("usage warning on the turn", () => {
  const warningEvent = (event: Record<string, unknown>) =>
    ({ type: "event", seq: 1, event }) as any;

  it("finds the turn's latest usage warning and ignores malformed ones", () => {
    expect(latestUsageWarning(undefined)).toBeUndefined();
    expect(
      latestUsageWarning([
        warningEvent({
          type: "usage_warning",
          window: "5h",
          percent: 81,
          threshold: 80,
        }),
        warningEvent({
          type: "usage_warning",
          window: "7d",
          percent: 96,
          threshold: 95,
          resetAt: "2026-10-30T12:00:00.000Z",
        }),
        warningEvent({ type: "message", text: "hi" }),
      ]),
    ).toEqual({ window: "7d", threshold: 95 });
    expect(
      latestUsageWarning([
        warningEvent({ type: "usage_warning", window: "1y", threshold: 80 }),
      ]),
    ).toBeUndefined();
  });

  it("shows the warning as a notice on the turn, not a modal", () => {
    render(
      React.createElement(AgentMessageStatus, {
        show: true,
        generating: true,
        durationLabel: "0:01",
        date: 1000,
        logRefs: {},
        activityContext: {} as any,
        usageWarning: { window: "5h", threshold: 80 },
      } as any),
    );
    const notice = screen.getByTestId("agent-usage-warning");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain(
      "The 5-hour included AI allowance of the account running this turn is over 80% used.",
    );
    expect(document.querySelector(".ant-modal")).toBeNull();
  });
});
