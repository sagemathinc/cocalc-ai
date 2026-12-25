/** @jest-environment jsdom */

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { describeLastActivity } from "../agent-message-status";
import { runningTurnWaitsFor } from "../reader-item-log";
import { describeSignOfLife, RunningTurnLine } from "../running-turn-line";

const MINUTE = 60_000;

describe("describeSignOfLife", () => {
  const at = (age: number, phase?: any) =>
    describeSignOfLife({ phase, lastActivityAtMs: 1000, now: 1000 + age });

  it("says so in words after two silent minutes", () => {
    expect(at(2 * MINUTE - 1).text).toBe("last sign of life 1:59 ago");
    expect(at(130_000)).toEqual({
      text: "no sign of life for 2:10",
      stale: false,
    });
  });

  it.each(["tool", "compacting"])("does not while the phase is %s", (phase) => {
    expect(at(130_000, phase).text).toBe("last sign of life 2:10 ago");
  });

  it("warns after 15 minutes, whatever the phase", () => {
    expect(at(15 * MINUTE).stale).toBe(true);
    expect(at(15 * MINUTE, "tool").stale).toBe(true);
  });

  it("does not invent a time before the first event", () => {
    expect(describeSignOfLife({ now: 5000 }).text).toBe(
      "no sign of life seen yet",
    );
  });
});

it("names a summary in the status chip at once", () => {
  expect(
    describeLastActivity({
      generating: true,
      lastActivityAtMs: 1000,
      now: 4000,
      phase: "compacting",
    }).label,
  ).toBe("Summarizing its context · 0:03");
  expect(
    describeLastActivity({
      generating: true,
      lastActivityAtMs: 1000,
      now: 61_000,
      phase: "tool",
    }).label,
  ).toBe("Waiting for a command or tool · 1:00");
});

describe("runningTurnWaitsFor", () => {
  const TURN = Date.parse("2026-01-02T03:04:05.000Z");
  const request = (changes: object = {}) =>
    ({
      state: "pending",
      is_blocking: true,
      attention_kind: "question",
      questions: [{}],
      message_date: new Date(TURN).toISOString(),
      ...changes,
    }) as any;

  it("is what the turn is blocked on", () => {
    expect(runningTurnWaitsFor([request()], TURN)).toBe("answer");
    expect(
      runningTurnWaitsFor([request({ message_date: undefined })], TURN),
    ).toBe("answer");
    expect(
      runningTurnWaitsFor(
        [request({ attention_kind: "approval", questions: [] })],
        TURN,
      ),
    ).toBe("action");
  });

  it.each([
    ["one the agent does not wait for", { is_blocking: false }],
    ["an answered one", { response_submitted_at: 5 }],
    ["an ended one", { state: "stale" }],
    ["one of another turn", { message_date: "2026-01-01T00:00:00.000Z" }],
  ])("is not %s", (_, changes) => {
    expect(runningTurnWaitsFor([request(changes)], TURN)).toBeUndefined();
  });
});

describe("RunningTurnLine", () => {
  afterEach(() => jest.useRealTimers());

  it("announces the phase, not the running times", () => {
    jest.useFakeTimers();
    jest.setSystemTime(100_000);
    const props = { date: 1, startedAtMs: 40_000, lastActivityAtMs: 96_000 };
    const { rerender } = render(<RunningTurnLine {...props} />);
    const line = screen.getByRole("group", { name: "Running agent turn" });
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Agent is working");
    expect(line.textContent).toContain("(1:00)");
    expect(line.textContent).toContain("last sign of life 0:04 ago");

    act(() => {
      jest.advanceTimersByTime(3000);
    });
    expect(line.textContent).toContain("last sign of life 0:07 ago");
    expect(status.textContent).toBe("Agent is working");

    rerender(<RunningTurnLine {...props} phase="compacting" />);
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Agent is summarizing its context");
  });

  it("keeps the plain color until the silence is long", () => {
    jest.useFakeTimers();
    jest.setSystemTime(20 * MINUTE);
    const { rerender } = render(
      <RunningTurnLine date={1} lastActivityAtMs={17 * MINUTE} />,
    );
    expect(screen.getByText("no sign of life for 3:00").style.color).toBe("");
    rerender(<RunningTurnLine date={1} lastActivityAtMs={4 * MINUTE} />);
    expect(screen.getByText("no sign of life for 16:00").style.color).toBe(
      UI_COLORS.warning,
    );
  });

  it("asks for the person's answer instead of calling the turn silent", () => {
    jest.useFakeTimers();
    jest.setSystemTime(60 * MINUTE);
    const props = { date: 1, lastActivityAtMs: 20 * MINUTE };
    const { rerender } = render(
      <RunningTurnLine {...props} phase="tool" waitsFor="answer" />,
    );
    expect(screen.getByRole("status").textContent).toBe(
      "Agent is waiting for your answer",
    );
    expect(screen.getByText("last sign of life 40:00 ago").style.color).toBe(
      "",
    );
    rerender(<RunningTurnLine {...props} waitsFor="action" />);
    expect(screen.getByRole("status").textContent).toBe(
      "Agent is waiting for you",
    );
    expect(screen.queryByText(/no sign of life/)).toBeNull();
    rerender(<RunningTurnLine {...props} />);
    expect(screen.getByRole("status").textContent).toBe("Agent is working");
  });

  it("shows the running answer from the keyboard", async () => {
    const user = userEvent.setup();
    const onShowAnswer = jest.fn();
    render(<RunningTurnLine date={1} onShowAnswer={onShowAnswer} />);
    await user.tab();
    const button = screen.getByRole("button", { name: "Show running answer" });
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onShowAnswer).toHaveBeenCalledTimes(1);
  });

  it("says when the page lost the activity stream", () => {
    render(<RunningTurnLine date={1} liveStatus="reconnecting" />);
    expect(screen.getByText(/^activity stream reconnecting/)).toBeTruthy();
  });
});
