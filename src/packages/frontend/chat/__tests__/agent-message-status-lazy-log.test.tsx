/** @jest-environment jsdom */

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockCodexLogPanel = jest.fn((_props: unknown) => (
  <section
    data-testid="attention-target"
    data-codex-attention-id="attention-1"
    tabIndex={-1}
  />
));

jest.mock("../codex-log-panel", () => ({
  __esModule: true,
  default: (props: unknown) => mockCodexLogPanel(props),
}));

jest.mock("../peer-message-card", () => ({
  PeerMessageList: () => <div>Peer message activity</div>,
}));

import { AgentMessageStatus, SteerGuidanceCard } from "../agent-message-status";
import { UI_COLORS } from "@cocalc/util/appearance-palette";

it("renders attached guidance with theme-aware colors", () => {
  const { container } = render(
    <SteerGuidanceCard
      steer={{ text: "Please check dark mode", state: "sent" } as any}
    />,
  );
  const card = container.querySelector<HTMLElement>(
    ".cocalc-steer-guidance-card",
  )!;
  expect(card.style.background).toBe(UI_COLORS.infoBg);
  expect(card.style.color).toBe(UI_COLORS.text);
});

describe("AgentMessageStatus activity loading", () => {
  beforeEach(() => {
    mockCodexLogPanel.mockClear();
  });

  it("shows a keyboard-operable activity toggle beside the worked-for chip", async () => {
    const onToggle = jest.fn();
    const props = {
      show: true,
      generating: false,
      durationLabel: "0:10",
      date: 1000,
      logRefs: {},
      activityContext: {} as any,
    };
    const { rerender } = render(
      <AgentMessageStatus
        {...props}
        activityToggle={{
          expanded: false,
          label: "Show activity",
          loading: false,
          disabled: false,
          onToggle,
        }}
      />,
    );
    const button = screen.getByRole("button", { name: "Show activity" });
    expect(button).toHaveClass("ant-btn-text", "ant-btn-sm");
    expect(button.style.color).toBe(UI_COLORS.muted);
    expect(screen.queryByText("Peer message activity")).toBeNull();
    expect(button.parentElement).toContainElement(
      screen.getByText("Worked for 0:10"),
    );
    expect(button).toHaveAttribute("aria-expanded", "false");
    button.focus();
    await userEvent.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(mockCodexLogPanel).not.toHaveBeenCalled();
    rerender(
      <AgentMessageStatus
        {...props}
        activityToggle={{
          expanded: true,
          label: "Hide activity",
          loading: false,
          disabled: false,
          onToggle,
        }}
      />,
    );
    const hide = screen.getByRole("button", { name: "Hide activity" });
    expect(hide).toHaveClass("ant-btn-text", "ant-btn-sm");
    expect(hide.style.color).toBe(UI_COLORS.muted);
    expect(screen.getByText("Peer message activity")).toBeTruthy();
    expect(hide).toHaveAttribute("aria-expanded", "true");
    expect(hide).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it("does not mount the full activity panel until the drawer opens", async () => {
    render(
      <AgentMessageStatus
        show
        generating
        durationLabel="0:10"
        date={1000}
        project_id="project-1"
        path="chat.chat"
        logRefs={{
          store: "acp-log/chat.chat",
          key: "thread:turn",
          subject: "project.project-1.acp-log.thread.turn",
          liveStream: "acp-live-log/chat.chat/thread/turn",
        }}
        activityContext={{} as any}
        activeDescendantThreadIds={["child-1", "child-2"]}
      />,
    );

    expect(mockCodexLogPanel).not.toHaveBeenCalled();
    expect(screen.getByText(/2 subagents working/)).toBeTruthy();
    const activityButton = screen.getByRole("button", {
      name: "Open Agent activity details",
    });
    expect(activityButton.style.border).toContain(UI_COLORS.warning);
    expect(activityButton.style.background).toBe(UI_COLORS.warningBg);

    fireEvent.click(
      screen.getByRole("button", { name: "Open Agent activity details" }),
    );

    await waitFor(() => expect(mockCodexLogPanel).toHaveBeenCalled());
    expect(mockCodexLogPanel.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({
        events: undefined,
        liveLogStream: "acp-live-log/chat.chat/thread/turn",
        logEnabled: true,
      }),
    );
  });

  it("opens and focuses a notification-targeted attention request", async () => {
    render(
      <AgentMessageStatus
        show
        generating
        durationLabel="0:10"
        date={1000}
        logRefs={{}}
        activityContext={{} as any}
        openDrawerToken={1}
        focusAttentionId="attention-1"
      />,
    );

    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute(
        "data-codex-attention-id",
        "attention-1",
      ),
    );
  });

  it("cancels saved scroll restoration before focusing an attention request", async () => {
    const queuedFrames: FrameRequestCallback[] = [];
    const requestAnimationFrame = window.requestAnimationFrame;
    const cancelAnimationFrame = window.cancelAnimationFrame;
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    window.requestAnimationFrame = jest.fn((callback: FrameRequestCallback) => {
      queuedFrames.push(callback);
      return queuedFrames.length;
    });
    window.cancelAnimationFrame = jest.fn();
    HTMLElement.prototype.scrollIntoView = jest.fn(function () {
      if (this.parentElement) {
        this.parentElement.scrollTop = 250;
      }
    });

    try {
      const props = {
        show: true,
        generating: true,
        durationLabel: "0:10",
        date: 2000,
        project_id: "scroll-project",
        path: "scroll.chat",
        logRefs: {},
        activityContext: {} as any,
      };
      const first = render(<AgentMessageStatus {...props} />);
      fireEvent.click(
        screen.getByRole("button", { name: "Open Agent activity details" }),
      );
      const firstTarget = await screen.findByTestId("attention-target");
      const firstScrollNode = firstTarget.parentElement as HTMLDivElement;
      Object.defineProperties(firstScrollNode, {
        clientHeight: { configurable: true, value: 100 },
        scrollHeight: { configurable: true, value: 1000 },
      });
      firstScrollNode.scrollTop = 900;
      fireEvent.scroll(firstScrollNode);
      fireEvent.click(
        document.querySelector<HTMLButtonElement>(".ant-drawer-close")!,
      );
      first.unmount();
      queuedFrames.length = 0;

      render(
        <AgentMessageStatus
          {...props}
          openDrawerToken={1}
          focusAttentionId="attention-1"
        />,
      );
      const target = await screen.findByTestId("attention-target");
      await waitFor(() => expect(document.activeElement).toBe(target));
      const scrollNode = target.parentElement as HTMLDivElement;
      expect(scrollNode.scrollTop).toBe(250);

      for (let i = 0; i < 100 && queuedFrames.length > 0; i += 1) {
        queuedFrames.shift()?.(i);
      }
      expect(scrollNode.scrollTop).toBe(250);
    } finally {
      window.requestAnimationFrame = requestAnimationFrame;
      window.cancelAnimationFrame = cancelAnimationFrame;
      HTMLElement.prototype.scrollIntoView = scrollIntoView;
    }
  });
});

describe("AgentMessageStatus interrupt", () => {
  it("asks before interrupting a running turn, by keyboard and pointer", async () => {
    const user = userEvent.setup();
    const onInterrupt = jest.fn();
    render(
      <AgentMessageStatus
        show
        generating
        durationLabel="0:10"
        date={1000}
        logRefs={{}}
        activityContext={{} as any}
        onInterrupt={onInterrupt}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Interrupt" });

    // Keyboard: Enter only opens the confirmation; Escape leaves it running.
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(
      await screen.findByText("Interrupt the agent's turn?"),
    ).toBeInTheDocument();
    expect(onInterrupt).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Keep running" })).toBeNull(),
    );
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // A stray tap: "Keep running" sends nothing.
    await user.click(trigger);
    await user.click(
      await screen.findByRole("button", { name: "Keep running" }),
    );
    expect(onInterrupt).not.toHaveBeenCalled();

    // Confirming interrupts exactly once.
    await user.click(trigger);
    const confirm = (
      await screen.findAllByRole("button", { name: "Interrupt" })
    ).at(-1)!;
    expect(confirm).not.toBe(trigger);
    await user.click(confirm);
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });
});
