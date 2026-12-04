/** @jest-environment jsdom */

import {
  ACP_THINKING_PLACEHOLDER,
  trimCompletedCachedCodexActivityBlocks,
  resolveEffectiveGenerating,
  resolveInlineCodexActivityMode,
  resolveMountedCodexRenderedValue,
  resolveRenderedMessageValue,
  resolveLiveCodexActivityBlocks,
  canUseCompletedCachedCodexActivity,
  resolveCodexShowActivityButtonState,
  resolveCodexOverflowMenuLocation,
  shouldLoadCodexPreviewBody,
  shouldShowCodexShowActivityButton,
  shouldSuppressAcpPlaceholderBody,
} from "../message-state";

describe("resolveCodexOverflowMenuLocation", () => {
  it("puts human message actions in the header", () => {
    expect(
      resolveCodexOverflowMenuLocation({
        generating: false,
        isAgentMessage: false,
      }),
    ).toBe("header");
  });

  it("hides agent message actions while output is generating", () => {
    expect(
      resolveCodexOverflowMenuLocation({
        generating: true,
        isAgentMessage: true,
      }),
    ).toBe("hidden");
  });

  it("puts completed agent message actions in the footer", () => {
    expect(
      resolveCodexOverflowMenuLocation({
        generating: false,
        isAgentMessage: true,
      }),
    ).toBe("footer");
  });
});

describe("resolveLiveCodexActivityBlocks", () => {
  it("inserts saved midturn messages into a fuller cached log without duplication", () => {
    const saved = {
      kind: "guidance" as const,
      time: 200,
      text: "My Q&A answer",
      state: "saved" as const,
    };
    const cached = [
      { kind: "agent" as const, time: 100, text: "Earlier detailed output" },
      { kind: "agent" as const, time: 300, text: "Later detailed output" },
    ];
    expect(
      resolveLiveCodexActivityBlocks({
        cachedBlocks: cached,
        previewBlocks: [saved],
      }),
    ).toEqual([cached[0], saved, cached[1]]);
    expect(
      resolveLiveCodexActivityBlocks({
        cachedBlocks: [cached[0], saved, cached[1]],
        previewBlocks: [saved],
      }),
    ).toEqual([cached[0], saved, cached[1]]);
  });

  it("removes stale cached projections when a row returns to standalone recovery", () => {
    const agent = { kind: "agent" as const, time: 100, text: "Complete log" };
    expect(
      resolveLiveCodexActivityBlocks({
        cachedBlocks: [
          agent,
          {
            kind: "guidance",
            time: 200,
            text: "Saved message",
            state: "saved",
          },
        ],
        previewBlocks: [agent],
      }),
    ).toEqual([agent]);
  });

  it("moves a saved projection to its acknowledged delivery time without duplicating it", () => {
    const agent = { kind: "agent" as const, time: 100, text: "Complete log" };
    const delivered = {
      kind: "guidance" as const,
      time: 300,
      text: "Saved message",
      state: "sent" as const,
    };
    expect(
      resolveLiveCodexActivityBlocks({
        cachedBlocks: [
          agent,
          {
            kind: "guidance",
            time: 200,
            text: "Saved message",
            state: "saved",
          },
        ],
        previewBlocks: [delivered],
      }),
    ).toEqual([agent, delivered]);
  });
  it("retains cached output while both network streams are unavailable", () => {
    expect(
      resolveLiveCodexActivityBlocks({
        cachedBlocks: [
          { kind: "agent", text: "Output retained while offline." },
        ],
      }),
    ).toEqual([{ kind: "agent", text: "Output retained while offline." }]);
  });

  it("does not replace a newer preview with an older cached snapshot", () => {
    expect(
      resolveLiveCodexActivityBlocks({
        previewBlocks: [
          { kind: "agent", text: "The complete projected response." },
        ],
        cachedBlocks: [{ kind: "agent", text: "The complete" }],
      }),
    ).toEqual([{ kind: "agent", text: "The complete projected response." }]);
  });

  it("updates a cached guidance block when delivery completes", () => {
    expect(
      resolveLiveCodexActivityBlocks({
        previewBlocks: [
          {
            kind: "guidance",
            text: "Continue with the focused test.",
            time: 123,
            state: "sent",
          },
        ],
        cachedBlocks: [
          {
            kind: "guidance",
            text: "Continue with the focused test.",
            time: 123,
            state: "sending",
          },
        ],
      }),
    ).toEqual([
      {
        kind: "guidance",
        text: "Continue with the focused test.",
        time: 123,
        state: "sent",
      },
    ]);
  });

  it("treats an omitted preview state as sent", () => {
    expect(
      resolveLiveCodexActivityBlocks({
        previewBlocks: [
          { kind: "guidance", text: "Use the durable result.", time: 234 },
        ],
        cachedBlocks: [
          {
            kind: "guidance",
            text: "Use the durable result.",
            time: 234,
            state: "sending",
          },
        ],
      }),
    ).toEqual([
      { kind: "guidance", text: "Use the durable result.", time: 234 },
    ]);
  });

  it("keeps fuller cached agent output while updating guidance state", () => {
    expect(
      resolveLiveCodexActivityBlocks({
        previewBlocks: [
          { kind: "agent", text: "Waiting." },
          {
            kind: "guidance",
            text: "Check the second case.",
            time: 456,
            state: "not-sent",
          },
        ],
        cachedBlocks: [
          {
            kind: "agent",
            text: "Waiting while retaining the complete streamed response.",
          },
          {
            kind: "guidance",
            text: "Check the second case.",
            time: 456,
            state: "sending",
          },
        ],
      }),
    ).toEqual([
      {
        kind: "agent",
        text: "Waiting while retaining the complete streamed response.",
      },
      {
        kind: "guidance",
        text: "Check the second case.",
        time: 456,
        state: "not-sent",
      },
    ]);
  });
});

describe("resolveRenderedMessageValue", () => {
  it.each([
    { generating: false, interrupted: false },
    { generating: false, interrupted: true },
    { generating: true, interrupted: true },
  ])("does not replay the log when saved text wins (%j)", (state) => {
    const projectLog = jest.fn(() => "older log content");
    expect(
      resolveRenderedMessageValue({
        rowValue: "  Saved response.\n",
        logValue: projectLog,
        ...state,
      }),
    ).toBe("  Saved response.\n");
    expect(projectLog).not.toHaveBeenCalled();
  });

  it.each(["", "   ", ACP_THINKING_PLACEHOLDER])(
    "replays missing saved text exactly once (%j)",
    (rowValue) => {
      for (const interrupted of [false, true]) {
        const projectLog = jest.fn(() => "Recovered response.");
        expect(
          resolveRenderedMessageValue({
            rowValue,
            logValue: projectLog,
            generating: false,
            interrupted,
          }),
        ).toBe("Recovered response.");
        expect(projectLog).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("projects live output even when saved text exists", () => {
    const projectLog = jest.fn(() => "New live response.");
    expect(
      resolveRenderedMessageValue({
        rowValue: "Older saved text.",
        logValue: projectLog,
        generating: true,
      }),
    ).toBe("New live response.");
    expect(projectLog).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "", "   "])(
    "keeps the saved row when the lazy projection is empty (%j)",
    (logValue) => {
      const projectLog = jest.fn(() => logValue);
      expect(
        resolveRenderedMessageValue({
          rowValue: "Saved response.",
          logValue: projectLog,
          generating: true,
        }),
      ).toBe("Saved response.");
      expect(projectLog).toHaveBeenCalledTimes(1);
    },
  );

  it("prefers row content when not generating and row has text", () => {
    expect(
      resolveRenderedMessageValue({
        rowValue: "row text",
        logValue: "log text",
        generating: false,
        interrupted: false,
      }),
    ).toBe("row text");
  });

  it("uses log content when generating", () => {
    expect(
      resolveRenderedMessageValue({
        rowValue: "row text",
        logValue: "live log text",
        generating: true,
        interrupted: false,
      }),
    ).toBe("live log text");
  });

  it("uses log content when row is blank", () => {
    expect(
      resolveRenderedMessageValue({
        rowValue: "",
        logValue: "log fallback",
        generating: false,
        interrupted: false,
      }),
    ).toBe("log fallback");
  });

  it("uses log content when the durable row is still the ACP placeholder", () => {
    expect(
      resolveRenderedMessageValue({
        rowValue: ACP_THINKING_PLACEHOLDER,
        logValue: "partial live output",
        generating: false,
        interrupted: false,
      }),
    ).toBe("partial live output");
  });

  it("falls back to row when log text is empty", () => {
    expect(
      resolveRenderedMessageValue({
        rowValue: "row text",
        logValue: "   ",
        generating: true,
        interrupted: false,
      }),
    ).toBe("row text");
  });

  it("prefers log content for interrupted Codex rows", () => {
    expect(
      resolveRenderedMessageValue({
        rowValue: ACP_THINKING_PLACEHOLDER,
        logValue: "full live output\n\nConversation interrupted.",
        generating: false,
        interrupted: true,
      }),
    ).toBe("full live output\n\nConversation interrupted.");
  });

  it("prefers durable interrupted row content once it is available", () => {
    expect(
      resolveRenderedMessageValue({
        rowValue: "Paragraph one.\n\nConversation interrupted.",
        logValue: "older log content",
        generating: false,
        interrupted: true,
      }),
    ).toBe("Paragraph one.\n\nConversation interrupted.");
  });

  it("suppresses the ACP placeholder body while Codex is still starting", () => {
    expect(
      shouldSuppressAcpPlaceholderBody({
        value: ACP_THINKING_PLACEHOLDER,
        showCodexActivity: true,
      }),
    ).toBe(true);

    expect(
      shouldSuppressAcpPlaceholderBody({
        value: ACP_THINKING_PLACEHOLDER,
        showCodexActivity: false,
      }),
    ).toBe(false);
  });

  it("treats interrupted Codex rows as no longer generating", () => {
    expect(
      resolveEffectiveGenerating({
        isCodexThread: true,
        generating: true,
        acpInterrupted: true,
      }),
    ).toBe(false);

    expect(
      resolveEffectiveGenerating({
        isCodexThread: true,
        generating: true,
        acpInterrupted: false,
      }),
    ).toBe(true);

    // A newer turn of the thread started: this one is not running.
    expect(
      resolveEffectiveGenerating({
        isCodexThread: true,
        generating: true,
        acpInterrupted: false,
        superseded: true,
      }),
    ).toBe(false);
  });
});

describe("resolveMountedCodexRenderedValue", () => {
  it("keeps mounted streamed Codex output and appends the final summary once", () => {
    expect(
      resolveMountedCodexRenderedValue({
        renderedValue: "final summary",
        mountedGeneratingPrefixValue: "streamed body still visible",
        showCodexActivity: true,
        generating: false,
        interrupted: false,
      }),
    ).toBe("streamed body still visible\n\nfinal summary");
  });

  it("falls back to the durable summary when there is no preserved intermediate prefix", () => {
    expect(
      resolveMountedCodexRenderedValue({
        renderedValue: "final summary",
        mountedGeneratingPrefixValue: undefined,
        showCodexActivity: true,
        generating: false,
        interrupted: false,
      }),
    ).toBe("final summary");
  });

  it("does not override non-Codex rows", () => {
    expect(
      resolveMountedCodexRenderedValue({
        renderedValue: "final summary",
        mountedGeneratingPrefixValue: "streamed body still visible",
        showCodexActivity: false,
        generating: false,
        interrupted: false,
      }),
    ).toBe("final summary");
  });

  it("does not override while the turn is still generating", () => {
    expect(
      resolveMountedCodexRenderedValue({
        renderedValue: "live body",
        mountedGeneratingPrefixValue: "older streamed body",
        showCodexActivity: true,
        generating: true,
        interrupted: false,
      }),
    ).toBe("live body");
  });
});

describe("resolveInlineCodexActivityMode", () => {
  it("forces live activity while a Codex turn is still generating", () => {
    expect(
      resolveInlineCodexActivityMode({
        showCodexActivity: true,
        generating: true,
        expandedCompletedActivity: false,
      }),
    ).toBe("live");
  });

  it("shows completed activity only when explicitly expanded", () => {
    expect(
      resolveInlineCodexActivityMode({
        showCodexActivity: true,
        generating: false,
        expandedCompletedActivity: true,
      }),
    ).toBe("completed");

    expect(
      resolveInlineCodexActivityMode({
        showCodexActivity: true,
        generating: false,
        expandedCompletedActivity: false,
      }),
    ).toBe("hidden");
  });

  it("stays hidden for non-Codex rows", () => {
    expect(
      resolveInlineCodexActivityMode({
        showCodexActivity: false,
        generating: true,
        expandedCompletedActivity: true,
      }),
    ).toBe("hidden");
  });
});

describe("trimCompletedCachedCodexActivityBlocks", () => {
  it("keeps commentary when the final response shares its streamed block", () => {
    expect(
      trimCompletedCachedCodexActivityBlocks(
        [{ kind: "agent", text: "hello\n\ndone", time: 123 }],
        "done",
      ),
    ).toEqual([{ kind: "agent", text: "hello", time: 123 }]);
  });

  it("does not remove commentary that merely mentions the final response", () => {
    const blocks = [{ kind: "agent" as const, text: "I will say done later." }];
    expect(trimCompletedCachedCodexActivityBlocks(blocks, "done")).toBe(blocks);
  });

  it("does not remove commentary that is only a substring of the final response", () => {
    const blocks = [{ kind: "agent" as const, text: "hello" }];
    expect(
      trimCompletedCachedCodexActivityBlocks(blocks, "Said hello; done."),
    ).toBe(blocks);
  });

  it("drops the trailing cached agent block when it duplicates the final response", () => {
    expect(
      trimCompletedCachedCodexActivityBlocks(
        [
          { kind: "agent", text: "first step" },
          { kind: "guidance", text: "please check tests" },
          { kind: "agent", text: "Implemented in `abc123`." },
        ],
        "Implemented in `abc123`.",
      ),
    ).toEqual([
      { kind: "agent", text: "first step" },
      { kind: "guidance", text: "please check tests" },
    ]);
  });

  it("keeps cached blocks when the final response does not match the trailing agent block", () => {
    expect(
      trimCompletedCachedCodexActivityBlocks(
        [
          { kind: "agent", text: "first step" },
          { kind: "agent", text: "I reran the focused test." },
        ],
        "Fixed the selector regression in the chat header.",
      ),
    ).toEqual([
      { kind: "agent", text: "first step" },
      { kind: "agent", text: "I reran the focused test." },
    ]);
  });

  it("returns nothing when the only cached block duplicates the final response", () => {
    expect(
      trimCompletedCachedCodexActivityBlocks(
        [{ kind: "agent", text: "Implemented in `abc123`." }],
        "Implemented in `abc123`.",
      ),
    ).toBeUndefined();
  });
});

describe("shouldLoadCodexPreviewBody", () => {
  it("does not load completed Codex activity during passive rendering", () => {
    expect(
      shouldLoadCodexPreviewBody({
        showCodexActivity: true,
        projectId: "project-id",
        generating: false,
        interrupted: false,
        allowAsyncCompletedCodexActivityLoad: false,
        rowMessageValue: "durable summary",
      }),
    ).toBe(false);
  });

  it("allows async completed Codex activity loading only after explicit expansion", () => {
    expect(
      shouldLoadCodexPreviewBody({
        showCodexActivity: true,
        projectId: "project-id",
        generating: false,
        interrupted: false,
        allowAsyncCompletedCodexActivityLoad: true,
        rowMessageValue: "durable summary",
      }),
    ).toBe(true);
  });

  it("still loads when the durable row body is blank", () => {
    expect(
      shouldLoadCodexPreviewBody({
        showCodexActivity: true,
        projectId: "project-id",
        generating: false,
        interrupted: false,
        allowAsyncCompletedCodexActivityLoad: false,
        rowMessageValue: "   ",
      }),
    ).toBe(true);
  });
});

describe("shouldShowCodexShowActivityButton", () => {
  it("hides the button for the currently running turn", () => {
    expect(
      shouldShowCodexShowActivityButton({
        showCodexActivity: true,
        expandedCodexActivity: false,
        hasVisibleCompletedActivity: false,
        canToggle: true,
        effectiveGenerating: true,
        isLastMessageInThread: true,
      }),
    ).toBe(false);
  });

  it("shows the button for older Codex turns even while another turn is running", () => {
    expect(
      shouldShowCodexShowActivityButton({
        showCodexActivity: true,
        expandedCodexActivity: false,
        hasVisibleCompletedActivity: false,
        canToggle: true,
        effectiveGenerating: true,
        isLastMessageInThread: false,
      }),
    ).toBe(true);
  });

  it("shows the button when a completed row is marked expanded but has no visible cached activity", () => {
    expect(
      shouldShowCodexShowActivityButton({
        showCodexActivity: true,
        expandedCodexActivity: true,
        hasVisibleCompletedActivity: false,
        canToggle: true,
        effectiveGenerating: false,
        isLastMessageInThread: true,
      }),
    ).toBe(true);
  });

  it("hides the button when completed activity is already visible inline", () => {
    expect(
      shouldShowCodexShowActivityButton({
        showCodexActivity: true,
        expandedCodexActivity: true,
        hasVisibleCompletedActivity: true,
        canToggle: true,
        effectiveGenerating: false,
        isLastMessageInThread: true,
      }),
    ).toBe(false);
  });
});

describe("resolveCodexShowActivityButtonState", () => {
  it("shows a loading state after explicit expansion while activity is being fetched", () => {
    expect(
      resolveCodexShowActivityButtonState({
        allowAsyncCompletedCodexActivityLoad: true,
        hasVisibleCompletedActivity: false,
        hasLoadedActivityEvents: false,
        hasLogRef: true,
        loadState: "loading",
      }),
    ).toEqual({
      label: "Loading activity...",
      loading: true,
      disabled: true,
    });
  });

  it("marks missing completed activity as unavailable after a completed fetch", () => {
    expect(
      resolveCodexShowActivityButtonState({
        allowAsyncCompletedCodexActivityLoad: true,
        hasVisibleCompletedActivity: false,
        hasLoadedActivityEvents: false,
        hasLogRef: true,
        loadState: "loaded",
      }),
    ).toEqual({
      label: "Activity not available",
      loading: false,
      disabled: true,
    });
  });

  it("keeps the normal label before an explicit load starts", () => {
    expect(
      resolveCodexShowActivityButtonState({
        allowAsyncCompletedCodexActivityLoad: false,
        hasVisibleCompletedActivity: false,
        hasLoadedActivityEvents: false,
        hasLogRef: true,
        loadState: "idle",
      }),
    ).toEqual({
      label: "Show activity",
      loading: false,
      disabled: false,
    });
  });

  it("shows a distinct label when the log loaded but there is no separate pre-summary activity", () => {
    expect(
      resolveCodexShowActivityButtonState({
        allowAsyncCompletedCodexActivityLoad: true,
        hasVisibleCompletedActivity: false,
        hasLoadedActivityEvents: true,
        hasLogRef: true,
        loadState: "loaded",
      }),
    ).toEqual({
      label: "No separate activity",
      loading: false,
      disabled: true,
    });
  });
});

describe("canUseCompletedCachedCodexActivity", () => {
  it("rejects cached completed activity after a reconnecting stream state", () => {
    expect(
      canUseCompletedCachedCodexActivity({
        liveStatus: "reconnecting",
      }),
    ).toBe(false);
  });

  it("rejects cached completed activity after a stream error", () => {
    expect(
      canUseCompletedCachedCodexActivity({
        liveStatus: "error",
      }),
    ).toBe(false);
  });

  it("allows cached completed activity for stable live states", () => {
    expect(
      canUseCompletedCachedCodexActivity({
        liveStatus: "connected",
      }),
    ).toBe(true);
    expect(
      canUseCompletedCachedCodexActivity({
        liveStatus: "idle",
      }),
    ).toBe(true);
  });
});
