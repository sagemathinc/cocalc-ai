/** @jest-environment jsdom */

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { message } from "antd";
import { ChatRoomModals, getDefaultForkName } from "../chatroom-modals";
import userEvent from "@testing-library/user-event";

jest.mock("@cocalc/frontend/app-framework", () => {
  const React = require("react");
  return {
    useCallback: React.useCallback,
    useEffect: React.useEffect,
    useMemo: React.useMemo,
    useState: React.useState,
    redux: { getActions: () => ({ erase_active_key_handler: jest.fn() }) },
  };
});

jest.mock("@cocalc/frontend/project/workspaces/chat-defaults", () => ({
  defaultWorkingDirectoryForChat: () => "/home/wstein",
  useWorkspaceChatWorkingDirectory: () => undefined,
}));

jest.mock("@cocalc/frontend/frame-editors/frame-tree/frame-context", () => ({
  useFrameContext: () => ({ project_id: "project-1" }),
}));

jest.mock("@cocalc/frontend/components", () => ({
  ThemeEditorModal: () => null,
}));

jest.mock("@cocalc/frontend/components/help-icon", () => ({
  HelpIcon: ({ children }) => <>{children}</>,
}));

jest.mock("../thread-image-upload", () => ({
  ThreadImageUpload: () => null,
}));

describe("chatroom fork modal defaults", () => {
  it("offers no completion notification setting for a thread", async () => {
    const actions: any = {
      getThreadMetadata: jest.fn(() => ({
        agent_kind: "acp",
        codex_completion_notification: "on",
        acp_config: { model: "gpt-5.6-sol" },
      })),
      setCodexConfig: jest.fn(),
      setCodexCompletionNotificationOverride: jest.fn(),
    };
    let handlers: any;
    render(
      <ChatRoomModals
        actions={actions}
        path="project/chat/test.chat"
        onHandlers={(next) => {
          handlers = next;
        }}
      />,
    );
    await waitFor(() => expect(handlers?.openBehaviorModal).toBeDefined());
    act(() => handlers.openBehaviorModal("thread-1"));
    await screen.findByRole("dialog", { name: "Edit Thread Behavior" });
    expect(
      screen.queryByRole("checkbox", {
        name: "Mute completion notifications for this thread",
      }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(
      actions.setCodexCompletionNotificationOverride,
    ).not.toHaveBeenCalled();
  });
  it("builds the initial fork title without a follow-up effect", () => {
    expect(getDefaultForkName("Original chat")).toBe("Fork of Original chat");
    expect(getDefaultForkName("  Original chat  ")).toBe(
      "Fork of Original chat",
    );
    expect(getDefaultForkName("")).toBe("Fork of chat");
    expect(getDefaultForkName(undefined)).toBe("Fork of chat");
  });

  it("disables the fork confirm action while a fork is already running", async () => {
    let resolveFork: (() => void) | undefined;
    const forkPromise = new Promise<void>((resolve) => {
      resolveFork = resolve;
    });
    const actions: any = {
      forkThread: jest.fn(() => forkPromise),
      getThreadMetadata: jest.fn(() => ({})),
    };
    let handlers: any;

    render(
      <ChatRoomModals
        actions={actions}
        path="project/chat/test.chat"
        onHandlers={(next) => {
          handlers = next;
        }}
      />,
    );

    await waitFor(() => expect(handlers?.openForkModal).toBeDefined());

    act(() => {
      handlers.openForkModal("thread-1", "Original chat", true);
    });

    const forkButton = await screen.findByRole("button", { name: "Fork" });
    fireEvent.click(forkButton);

    await waitFor(() => {
      expect(actions.forkThread).toHaveBeenCalledTimes(1);
      expect((forkButton as HTMLButtonElement).disabled).toBe(true);
    });

    fireEvent.click(forkButton);
    expect(actions.forkThread).toHaveBeenCalledTimes(1);

    resolveFork?.();

    await waitFor(() => {
      expect(screen.queryByText("Fork chat")).toBeNull();
    });
  });

  it("says why a chat was not forked, and stays open", async () => {
    const error = jest
      .spyOn(message, "error")
      .mockReturnValue(undefined as any);
    const reason = "Nothing was copied: your choice could not be saved.";
    let handlers: any;
    render(
      <ChatRoomModals
        actions={
          {
            forkThread: jest.fn().mockRejectedValue(Error(reason)),
            getThreadMetadata: jest.fn(() => ({})),
          } as any
        }
        path="project/chat/test.chat"
        onHandlers={(next) => {
          handlers = next;
        }}
      />,
    );
    await waitFor(() => expect(handlers?.openForkModal).toBeDefined());
    act(() => handlers.openForkModal("thread-1", "Original chat", true));
    const button = await screen.findByRole("button", { name: "Fork" });
    fireEvent.click(button);
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(`Failed to fork chat. ${reason}`),
    );
    expect((button as HTMLButtonElement).disabled).toBe(false);
    error.mockRestore();
  });

  it("defaults Codex thread exports to including Codex context and shows a warning when disabled", async () => {
    const actions: any = {
      getThreadMetadata: jest.fn(() => ({
        agent_kind: "acp",
        acp_config: { sessionId: "session-1", model: "gpt-5.4" },
      })),
    };
    let handlers: any;

    render(
      <ChatRoomModals
        actions={actions}
        path="project/chat/test.chat"
        selectedThreadKey="thread-1"
        selectedThreadLabel="Codex Thread"
        onHandlers={(next) => {
          handlers = next;
        }}
      />,
    );

    await waitFor(() => expect(handlers?.openExportModal).toBeDefined());

    act(() => {
      handlers.openExportModal({
        scope: "current-thread",
        threadKey: "thread-1",
        label: "Codex Thread",
      });
    });

    const codexCheckbox = await screen.findByRole("checkbox", {
      name: "Include Codex context",
    });
    expect((codexCheckbox as HTMLInputElement).checked).toBe(true);
    expect(
      screen.queryByText(/will not restore resumable Codex session state/i),
    ).toBeNull();

    fireEvent.click(codexCheckbox);

    expect((codexCheckbox as HTMLInputElement).checked).toBe(false);
    expect(
      await screen.findByText(
        /will not restore resumable Codex session state/i,
      ),
    ).not.toBeNull();
  });

  it("shows a copyable CLI export command for the current export settings", async () => {
    const actions: any = {
      getThreadMetadata: jest.fn(() => ({
        agent_kind: "acp",
        acp_config: { sessionId: "session-1", model: "gpt-5.4" },
      })),
    };
    let handlers: any;

    render(
      <ChatRoomModals
        actions={actions}
        path="project/chat/test.chat"
        selectedThreadKey="thread-1"
        selectedThreadLabel="Codex Thread"
        onHandlers={(next) => {
          handlers = next;
        }}
      />,
    );

    await waitFor(() => expect(handlers?.openExportModal).toBeDefined());

    act(() => {
      handlers.openExportModal({
        scope: "current-thread",
        threadKey: "thread-1",
        label: "Codex Thread",
      });
    });

    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Show CLI command" }),
    );

    await waitFor(() => {
      const blocks = Array.from(
        document.querySelectorAll<HTMLPreElement>(
          "pre.cocalc-slate-code-block",
        ),
      );
      expect(
        blocks.some(
          (block) =>
            block.textContent?.includes(
              "cocalc export chat project/chat/test.chat",
            ) ?? false,
        ),
      ).toBe(true);
      expect(
        blocks.some(
          (block) =>
            block.textContent?.includes("--include-codex-context") ?? false,
        ),
      ).toBe(true);
    });
  });

  it("does not expose or rewrite the legacy completion notification setting", async () => {
    const actions: any = {
      getThreadMetadata: jest.fn(() => ({
        agent_kind: "acp",
        acp_config: {
          sessionId: "session-1",
          notifyOnTurnFinish: false,
        },
      })),
      setCodexConfig: jest.fn(),
    };
    let handlers: any;

    render(
      <ChatRoomModals
        actions={actions}
        path="project/chat/test.chat"
        onHandlers={(next) => {
          handlers = next;
        }}
      />,
    );

    await waitFor(() => expect(handlers?.openBehaviorModal).toBeDefined());

    act(() => {
      handlers.openBehaviorModal("thread-1");
    });

    expect(
      screen.queryByRole("checkbox", {
        name: "Notify when a Codex turn finishes",
      }),
    ).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "OK" }));

    await waitFor(() => {
      expect(actions.setCodexConfig).toHaveBeenCalledWith(
        "thread-1",
        expect.not.objectContaining({
          notifyOnTurnFinish: expect.anything(),
        }),
      );
    });
  });

  it("opens import and passes the selected zip file to importChatArchive", async () => {
    const actions: any = {
      importChatArchive: jest.fn(async () => ({
        created_thread_count: 1,
        codex_context_count: 1,
        warning_count: 0,
      })),
    };
    let handlers: any;

    render(
      <ChatRoomModals
        actions={actions}
        path="project/chat/test.chat"
        onHandlers={(next) => {
          handlers = next;
        }}
      />,
    );

    await waitFor(() => expect(handlers?.openImportModal).toBeDefined());

    act(() => {
      handlers.openImportModal();
    });

    const input = await screen.findByLabelText("Chat export zip");
    const file = new File(["zip-bytes"], "portable.cocalc-export.zip", {
      type: "application/zip",
    });
    fireEvent.change(input, {
      target: { files: [file] },
    });

    fireEvent.click(await screen.findByRole("button", { name: "Import" }));

    await waitFor(() => {
      expect(actions.importChatArchive).toHaveBeenCalledWith({ file });
    });
  });

  it("shows a copyable CLI import command for the current chat", async () => {
    const actions: any = {};
    let handlers: any;

    render(
      <ChatRoomModals
        actions={actions}
        path="project/chat/test.chat"
        onHandlers={(next) => {
          handlers = next;
        }}
      />,
    );

    await waitFor(() => expect(handlers?.openImportModal).toBeDefined());

    act(() => {
      handlers.openImportModal();
    });

    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Show CLI command" }),
    );

    await waitFor(() => {
      const blocks = Array.from(
        document.querySelectorAll<HTMLPreElement>(
          "pre.cocalc-slate-code-block",
        ),
      );
      expect(
        blocks.some(
          (block) =>
            block.textContent?.includes(
              "cocalc import chat /path/to/chat-export.zip",
            ) ?? false,
        ),
      ).toBe(true);
      expect(
        blocks.some(
          (block) =>
            block.textContent?.includes("--target project/chat/test.chat") ??
            false,
        ),
      ).toBe(true);
    });
  });
});
