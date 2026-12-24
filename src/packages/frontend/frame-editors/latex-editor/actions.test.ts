import { fromJS, List, Map } from "immutable";
import * as CodeMirror from "codemirror";
import { Actions } from "./actions";
import * as synctex from "./synctex";
import * as fileSummaries from "./file-summaries";
import { EventEmitter } from "events";
import { ChatMarkerManager } from "./chat-marker-manager";

// The chat markers/bookmarks live in a delegate (chat-marker-manager.ts).
// These tests build Actions with Object.create, so no field initializers run;
// wire up an equally bare manager and the closed-state helper by hand.
function createActionsFixture(): any {
  const actions: any = Object.create(Actions.prototype);
  const chat: any = Object.create(ChatMarkerManager.prototype);
  chat.actions = actions;
  actions.chat = chat;
  actions.isClosed = () => false;
  return actions;
}

describe("LaTeX persisted source change builds", () => {
  function createActions() {
    const build = jest.fn(async () => undefined);
    const parentBuild = jest.fn(async () => undefined);
    const actions: any = createActionsFixture();
    actions.redux = {
      getStore: () =>
        Map({
          editor_settings: Map({
            build_on_save: true,
          }),
        }),
      getEditorActions: jest.fn(() => ({
        build: parentBuild,
      })),
    };
    actions._syncstring = {
      to_str: () => "\\documentclass{article}\\n\\begin{document}Hi\\n",
    };
    actions.not_ready = () => false;
    actions.parent_file = null;
    actions.path = "paper.tex";
    actions.project_id = "project-1";
    actions._last_syncstring_hash = undefined;
    actions.is_likely_master = () => true;
    actions.build = build;
    return { actions, build, parentBuild };
  }

  it("builds once for a filesystem-originated persisted change", async () => {
    const { actions, build } = createActions();
    await (actions as any).maybeBuildAfterPersistedSourceChange();
    await (actions as any).maybeBuildAfterPersistedSourceChange();
    expect(build).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith(
      "",
      false,
      expect.stringMatching(/^save:paper\.tex:-?\d+$/),
    );
  });

  it("builds the parent master file for included documents", async () => {
    const { actions, build, parentBuild } = createActions();
    actions.parent_file = "master.tex";
    await (actions as any).maybeBuildAfterPersistedSourceChange();
    expect(parentBuild).toHaveBeenCalledTimes(1);
    expect(parentBuild).toHaveBeenCalledWith(
      "",
      false,
      expect.stringMatching(/^save:paper\.tex:-?\d+$/),
    );
    expect(build).not.toHaveBeenCalled();
  });

  it("coalesces a newer persisted change instead of dropping it", async () => {
    const { actions, build } = createActions();
    let value = "first";
    actions._syncstring.to_str = () => value;
    let release!: () => void;
    build.mockImplementationOnce(
      async () => await new Promise<void>((resolve) => (release = resolve)),
    );

    const first = (Actions.prototype as any).handlePersistedSourceChange.call(
      actions,
    );
    await Promise.resolve();
    value = "second";
    await (Actions.prototype as any).handlePersistedSourceChange.call(actions);
    release();
    await first;

    expect(build).toHaveBeenCalledTimes(2);
  });
});

describe("LaTeX included-file chat ownership", () => {
  it("yields standalone marker rendering to the parent editor", () => {
    const actions: any = createActionsFixture();
    actions.path = "chapter.tex";
    actions.parent_file = undefined;
    actions.chat.ownedByParent = false;
    actions.chat.yieldToParent = jest.fn();

    actions.set_parent_file("master.tex");

    expect(actions.parent_file).toBe("master.tex");
    expect(actions.chat.yieldToParent).toHaveBeenCalledTimes(1);
  });

  it("keeps marker ownership when the file is its own parent", () => {
    const actions: any = createActionsFixture();
    actions.path = "master.tex";
    actions.chat.yieldToParent = jest.fn();

    actions.set_parent_file("master.tex");

    expect(actions.chat.yieldToParent).not.toHaveBeenCalled();
  });
});

describe("LaTeX empty anchor reconciliation", () => {
  it("follows an edited marker using the frame-tree thread selection", () => {
    const setThreadAnchor = jest.fn(() => true);
    const renameThread = jest.fn();
    const frameTreeActions = {
      _get_frame_data: jest.fn((_frameId: string, key: string) =>
        key === "selectedThreadKey" ? "thread-1" : undefined,
      ),
    };
    const chatActions = {
      frameId: "chat-frame",
      frameTreeActions,
      store: Map(),
      listThreadConfigRows: () => [
        {
          thread_id: "thread-1",
          anchor: { id: "old-hash", path: "123.tex" },
        },
      ],
      getThreadIndex: () =>
        new globalThis.Map([["thread-1", { messageCount: 0 }]]),
      setThreadAnchor,
      renameThread,
    };
    const actions: any = createActionsFixture();
    actions.path = "main.tex";
    actions.chat._getChatActionsForMarkerReconciliation = () => chatActions;

    actions.chat._reconcileEmptyAnchorThread(
      "123.tex",
      [{ hash: "old-hash", line: 0, col: 0 }],
      [{ hash: "new-hash", line: 0, col: 0 }],
    );

    expect(frameTreeActions._get_frame_data).toHaveBeenCalledWith(
      "chat-frame",
      "selectedThreadKey",
    );
    expect(setThreadAnchor).toHaveBeenCalledWith("thread-1", {
      id: "new-hash",
      path: "123.tex",
    });
    expect(renameThread).toHaveBeenCalledWith(
      "thread-1",
      "new-hash (123.tex:1)",
    );
  });
});

describe("LaTeX included-file table of contents", () => {
  function createDiskScanActions({
    readFile,
    rows = [],
  }: {
    readFile: jest.Mock;
    rows?: any[];
  }) {
    const main = "/home/user/project/main.tex";
    const subfile = "/home/user/project/123.tex";
    let state = Map({
      switch_to_files: List([main, subfile]),
    });
    const actions: any = createActionsFixture();
    actions.path = main;
    actions.project_id = "project-1";
    actions.canonical_paths = {};
    actions._state = "open";
    actions.chat._chatMarkerScanners = {};
    actions.store = {
      get: (key: string) => state.get(key),
    };
    actions.setState = jest.fn((update) => {
      state = state.merge(update);
    });
    actions.updateTableOfContents = jest.fn();
    actions.redux = {
      getEditorActions: jest.fn(() => undefined),
      getProjectActions: jest.fn(() => ({
        fs: () => ({ readFile }),
      })),
    };
    actions.chat.getAnchoredThreadRows = () => rows;
    return {
      actions,
      main,
      subfile,
      getState: () => state,
      setState: (update: any) => {
        state = state.merge(update);
      },
    };
  }

  it("lists build-discovered subfiles even without headings or annotations", () => {
    const actions: any = createActionsFixture();
    actions.path = "/home/user/project/main.tex";
    actions.project_id = "project-1";
    actions.canonical_paths = {};
    actions.store = Map({
      switch_to_files: List([
        "/home/user/project/main.tex",
        "/home/user/project/123.tex",
        "/home/user/project/456.tex",
      ]),
    });
    actions.redux = {
      getEditorActions: jest.fn(() => undefined),
    };
    const entries: any[] = [{ id: "2", value: "After", level: 1 }];

    actions._appendSubfileTocEntries(
      entries,
      "\\include{123}\n\\section{After}",
    );

    expect(entries.map(({ value }) => value)).toEqual([
      "**123.tex**",
      "After",
      "**456.tex**",
    ]);
    expect(entries[0].extra).toEqual(
      expect.objectContaining({
        kind: "line",
        path: "/home/user/project/123.tex",
        line: 0,
      }),
    );
  });

  it("scans unopened source and suppresses stale thread-config anchors", async () => {
    const readFile = jest.fn(async () =>
      [
        "\\section{Disk section}",
        "% chat: live-one",
        "middle",
        "% chat: live-two",
      ].join("\n"),
    );
    const { actions, subfile, getState } = createDiskScanActions({
      readFile,
      rows: [
        {
          thread_id: "thread-live",
          anchor: {
            id: "live-one",
            path: "/home/user/project/123.tex",
          },
        },
        {
          thread_id: "thread-stale",
          anchor: {
            id: "deleted-marker",
            path: "/home/user/project/123.tex",
          },
        },
        {
          thread_id: "thread-archived",
          archived: true,
          anchor: {
            id: "archived-marker",
            path: "/home/user/project/123.tex",
          },
        },
      ],
    });

    await actions.chat._scanDiskChatSubfiles();

    expect(readFile).toHaveBeenCalledTimes(1);
    expect(getState().getIn(["chat_markers", subfile]).toJS()).toEqual([
      {
        hash: "live-one",
        line: 1,
        col: 0,
      },
      {
        hash: "live-two",
        line: 3,
        col: 0,
      },
    ]);
    const entries: any[] = [{ id: "2", value: "After", level: 1 }];

    actions._appendSubfileTocEntries(
      entries,
      "\\include{123}\n\\section{After}",
    );

    expect(entries.map(({ value }) => value)).toEqual([
      "**123.tex**",
      "Disk section",
      "Chat live-one (line 2)",
      "Chat live-two (line 4)",
      "After",
    ]);
    expect(entries[2].extra).toEqual(
      expect.objectContaining({
        kind: "chat",
        hash: "live-one",
        path: "/home/user/project/123.tex",
        line: 1,
      }),
    );
  });

  it("prefers live subfile headings over disk-scanned headings", async () => {
    const { actions, subfile } = createDiskScanActions({
      readFile: jest.fn(async () => "\\section{Disk section}"),
    });
    await actions.chat._scanDiskChatSubfiles();
    actions.redux.getEditorActions.mockReturnValue({
      _syncstring: {
        to_str: () => "\\section{Live section}",
      },
    });

    const entries: any[] = [];
    actions._appendSubfileTocEntries(entries, "\\include{123}");

    expect(entries.map(({ value }) => value)).toEqual([
      "**123.tex**",
      "Live section",
    ]);
    expect(entries[1].extra).toEqual(
      expect.objectContaining({
        kind: "line",
        path: subfile,
        line: 0,
      }),
    );
  });

  it("drops a disk result when a live scanner attaches in flight", async () => {
    let finishRead!: (value: string) => void;
    const readFile = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          finishRead = resolve;
        }),
    );
    const { actions, subfile, getState } = createDiskScanActions({ readFile });

    const scan = actions.chat._scanDiskChatSubfiles();
    await Promise.resolve();
    actions.chat._chatMarkerScanners[subfile] = {
      dispose: jest.fn(),
      rescan: jest.fn(),
    };
    finishRead("% chat: disk-result");
    await scan;

    expect(getState().get("chat_markers")).toBeUndefined();
    expect(actions.chat.diskSubfileHeadings?.has(subfile) ?? false).toBe(false);
  });

  it("keeps a failed disk read header-only", async () => {
    const { actions } = createDiskScanActions({
      readFile: jest.fn(async () => {
        throw Error("missing");
      }),
      rows: [
        {
          thread_id: "thread-stale",
          anchor: {
            id: "stale",
            path: "/home/user/project/123.tex",
          },
        },
      ],
    });

    await actions.chat._scanDiskChatSubfiles();
    const entries: any[] = [];
    actions._appendSubfileTocEntries(entries, "\\include{123}");

    expect(entries.map(({ value }) => value)).toEqual(["**123.tex**"]);
  });

  it("removes disk-derived state when a path leaves the candidates", async () => {
    const { actions, main, subfile, getState, setState } =
      createDiskScanActions({
        readFile: jest.fn(async () => "% chat: live-one"),
      });
    await actions.chat._scanDiskChatSubfiles();
    expect(getState().hasIn(["chat_markers", subfile])).toBe(true);

    setState({ switch_to_files: List([main]) });
    await actions.chat._scanDiskChatSubfiles();

    expect(getState().hasIn(["chat_markers", subfile])).toBe(false);
    expect(getState().hasIn(["chat_bookmarks", subfile])).toBe(false);
    expect(actions.chat.diskSubfileHeadings.has(subfile)).toBe(false);
  });

  it("trusts a loaded subfile scan over remote thread metadata", () => {
    const actions: any = createActionsFixture();
    actions.path = "/home/user/project/main.tex";
    actions.project_id = "project-1";
    actions.canonical_paths = {};
    actions.store = Map({
      switch_to_files: List([
        "/home/user/project/main.tex",
        "/home/user/project/123.tex",
      ]),
      chat_markers: Map({
        "/home/user/project/123.tex": List(),
      }),
    });
    actions.redux = {
      getEditorActions: jest.fn(() => undefined),
    };
    actions.chat.getAnchoredThreadRows = () => [
      {
        thread_id: "thread-1",
        anchor: {
          id: "removed-chat",
          path: "/home/user/project/123.tex",
        },
      },
    ];
    const entries: any[] = [];

    actions._appendSubfileTocEntries(entries, "\\include{123}");

    expect(entries.map(({ value }) => value)).toEqual(["**123.tex**"]);
  });
});

describe("LaTeX initial build", () => {
  it("saves explicit build command changes to the aux syncdb file", async () => {
    const syncdb = {
      set: jest.fn(),
      commit: jest.fn(),
      save_to_disk: jest.fn(async () => undefined),
    };
    const actions: any = createActionsFixture();
    actions._syncdb = syncdb;
    actions._state = "open";
    actions.isClosed = () => false;
    actions.is_read_only_preview = () => false;
    actions.path = "a.tex";
    actions.setState = jest.fn();
    actions.set_error = jest.fn();

    await actions.set_build_command("pdflatex a.tex");

    expect(syncdb.set).toHaveBeenCalledWith({
      key: "build_command",
      value: "pdflatex a.tex",
    });
    expect(syncdb.commit).toHaveBeenCalled();
    expect(syncdb.save_to_disk).toHaveBeenCalled();
    expect(actions.setState).toHaveBeenCalledWith({
      build_command: "pdflatex a.tex",
    });
  });

  it("does not persist the fallback default build command", () => {
    const syncdb = {
      set: jest.fn(),
      commit: jest.fn(),
    };
    const actions: any = createActionsFixture();
    actions._syncdb = syncdb;
    actions.path = "paper.tex";
    actions.knitr = false;
    actions.output_directory = "build-dir";
    actions.engine_config = undefined;
    actions.setState = jest.fn();

    const command = (actions as any).set_default_build_command();

    expect(command).toEqual([
      "latexmk",
      "-pdf",
      "-f",
      "-g",
      "-bibtex",
      "-deps",
      "-synctex=1",
      "-interaction=nonstopmode",
      "-output-directory=build-dir",
      "paper.tex",
    ]);
    expect(actions.setState).toHaveBeenCalledWith({
      build_command: List(command),
    });
    expect(syncdb.set).not.toHaveBeenCalled();
    expect(syncdb.commit).not.toHaveBeenCalled();
  });

  it("waits for the source syncstring before deciding whether to build on open", async () => {
    const syncstring = new EventEmitter() as any;
    let syncState = "loading";
    syncstring.is_fake = false;
    syncstring.get_state = () => syncState;
    syncstring.to_str = () =>
      syncState === "ready"
        ? "\\documentclass{article}\n\\begin{document}Hi\n\\end{document}\n"
        : "";

    const syncdb = new EventEmitter() as any;
    syncdb.is_fake = false;
    syncdb.get_state = () => "ready";
    syncdb.get_one = jest.fn(() => undefined);
    syncdb.on = jest.fn();

    const forceBuild = jest.fn(async () => undefined);
    const actions: any = createActionsFixture();
    actions._state = "open";
    actions._syncstring = syncstring;
    actions._syncdb = syncdb;
    actions._init_syncdb = jest.fn();
    actions.isClosed = () => false;
    actions.is_read_only_preview = () => false;
    actions.setState = jest.fn();
    actions.set_default_build_command = jest.fn(() => ["latexmk"]);
    actions.force_build = forceBuild;
    actions.path = "paper.tex";
    actions.knitr = false;
    // account settings loaded, build-on-save enabled, and no paper.pdf yet
    actions.redux = {
      getStore: () => ({
        waitUntilReady: async () => true,
        getIn: () => true,
      }),
    };
    actions.fs = () => ({ exists: async () => false });

    const promise = (actions as any).init_config();
    await Promise.resolve();
    expect(forceBuild).not.toHaveBeenCalled();

    syncState = "ready";
    syncstring.emit("ready");
    await promise;

    expect(forceBuild).toHaveBeenCalledTimes(1);
  });

  it("does not build on open when the pdf already exists", async () => {
    const syncstring = new EventEmitter() as any;
    syncstring.is_fake = false;
    syncstring.get_state = () => "ready";
    syncstring.to_str = () =>
      "\\documentclass{article}\n\\begin{document}Hi\n\\end{document}\n";

    const syncdb = new EventEmitter() as any;
    syncdb.is_fake = false;
    syncdb.get_state = () => "ready";
    syncdb.get_one = jest.fn(() => undefined);
    syncdb.on = jest.fn();

    const forceBuild = jest.fn(async () => undefined);
    const actions: any = createActionsFixture();
    actions._state = "open";
    actions._syncstring = syncstring;
    actions._syncdb = syncdb;
    actions._init_syncdb = jest.fn();
    actions.isClosed = () => false;
    actions.is_read_only_preview = () => false;
    actions.setState = jest.fn();
    actions.set_default_build_command = jest.fn(() => ["latexmk"]);
    actions.force_build = forceBuild;
    actions.path = "paper.tex";
    actions.knitr = false;
    actions.redux = {
      getStore: () => ({
        waitUntilReady: async () => true,
        getIn: () => true,
      }),
    };
    actions.fs = () => ({ exists: async () => true });

    await (actions as any).init_config();

    expect(forceBuild).not.toHaveBeenCalled();
  });
});

describe("LaTeX chat marker resolution", () => {
  function createResolutionActions(chatActions: any) {
    const actions: any = createActionsFixture();
    actions._state = "open";
    actions.path = "paper.tex";
    actions.project_id = "project-1";
    actions.chat.getAnchorLabel = () => "anchor (paper.tex:4)";
    actions.chat._waitForReadyChatActions = jest.fn(async () => chatActions);
    actions.store = {
      get: (key: string) =>
        key === "chat_markers"
          ? Map({
              "paper.tex": List([Map({ hash: "anchor-1", line: 3, col: 0 })]),
            })
          : undefined,
    };
    actions.chat._removeChatMarkersForHash = jest.fn(async () => true);
    return actions;
  }

  it("resolves a hydrated thread before removing its marker", async () => {
    let liveKeys = ["thread-1"];
    let resolvedRows: any[] = [];
    const resolveAnchoredThread = jest.fn(() => {
      liveKeys = [];
      resolvedRows = [
        {
          thread_id: "thread-1",
          resolved: {
            account_id: "user-1",
            at: "now",
            anchorId: "anchor-1",
          },
        },
      ];
      return true;
    });
    const chatActions = {
      listAnchoredThreadKeys: jest.fn(() => liveKeys),
      listThreadConfigRows: jest.fn(() => resolvedRows),
      resolveAnchoredThread,
    };
    const actions = createResolutionActions(chatActions);

    await actions.resolveChatMarker("anchor-1", true);

    expect(resolveAnchoredThread).toHaveBeenCalledWith("thread-1", {
      label: "anchor (paper.tex:4)",
    });
    expect(actions.chat._removeChatMarkersForHash).toHaveBeenCalledWith(
      "paper.tex",
      "anchor-1",
    );
    expect(
      actions.chat._removeChatMarkersForHash.mock.invocationCallOrder[0],
    ).toBeLessThan(resolveAnchoredThread.mock.invocationCallOrder[0]);
  });

  it("allows removing a marker that has no chat thread", async () => {
    const chatActions = {
      listAnchoredThreadKeys: jest.fn(() => []),
      listThreadConfigRows: jest.fn(() => []),
      resolveAnchoredThread: jest.fn(),
    };
    const actions = createResolutionActions(chatActions);

    await actions.resolveChatMarker("anchor-1", false);

    expect(chatActions.resolveAnchoredThread).not.toHaveBeenCalled();
    expect(actions.chat._removeChatMarkersForHash).toHaveBeenCalledWith(
      "paper.tex",
      "anchor-1",
    );
  });

  it("does not resolve the thread when its source marker cannot be removed", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const chatActions = {
      listAnchoredThreadKeys: jest.fn(() => ["thread-1"]),
      listThreadConfigRows: jest.fn(() => []),
      resolveAnchoredThread: jest.fn(),
    };
    const actions = createResolutionActions(chatActions);
    actions.chat._removeChatMarkersForHash.mockResolvedValue(false);

    await actions.resolveChatMarker("anchor-1", true);

    expect(chatActions.resolveAnchoredThread).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("removes markers from unopened disk-scanned subfiles", async () => {
    const path = "/home/user/project/chapter.tex";
    let diskText = ["intro", "% chat: anchor-1", "outro"].join("\n");
    const readFile = jest.fn(async () => diskText);
    const writeFileIfUnchanged = jest.fn(async (_path, text, _base) => {
      diskText = text;
    });
    let state = Map({
      chat_markers: Map({
        [path]: List([Map({ hash: "anchor-1", line: 1, col: 0 })]),
      }),
      chat_bookmarks: Map(),
    });
    const actions: any = createActionsFixture();
    actions.path = "/home/user/project/main.tex";
    actions.project_id = "project-1";
    actions.redux = {
      getEditorActions: jest.fn(() => undefined),
    };
    actions._get_project_actions = () => ({
      fs: () => ({ readFile, writeFileIfUnchanged }),
    });
    actions.store = { get: (key: string) => state.get(key) };
    actions.setState = jest.fn((update) => {
      state = state.merge(update);
    });
    actions.updateTableOfContents = jest.fn();

    await expect(
      actions.chat._removeChatMarkersForHash(path, "anchor-1"),
    ).resolves.toBe(true);

    expect(writeFileIfUnchanged).toHaveBeenCalledWith(
      path,
      ["intro", "outro"].join("\n"),
      ["intro", "% chat: anchor-1", "outro"].join("\n"),
    );
    expect(diskText).not.toContain("% chat: anchor-1");
    expect(state.getIn(["chat_markers", path]).size).toBe(0);
    expect(actions.updateTableOfContents).toHaveBeenCalledTimes(1);
  });

  it("keeps the marker of an unopened subfile that is changed meanwhile", async () => {
    const path = "/home/user/project/chapter.tex";
    const diskText = ["intro", "% chat: anchor-1", "outro"].join("\n");
    const actions: any = createActionsFixture();
    actions.path = "/home/user/project/main.tex";
    actions.project_id = "project-1";
    actions.redux = { getEditorActions: jest.fn(() => undefined) };
    actions._get_project_actions = () => ({
      fs: () => ({
        readFile: async () => diskText,
        writeFileIfUnchanged: async () => {
          throw Object.assign(new Error("changed"), { code: "ETAG_MISMATCH" });
        },
      }),
    });
    await expect(
      actions.chat._removeChatMarkersForHash(path, "anchor-1"),
    ).resolves.toBe(false);
  });

  it("preserves live CodeMirror edits that are ahead of the syncstring", async () => {
    const path = "paper.tex";
    let syncText = ["stale", "% chat: anchor-1"].join("\n");
    let liveText = ["pending local edit", "% chat: anchor-1"].join("\n");
    const cm = {
      getValue: jest.fn(() => liveText),
      getWrapperElement: jest.fn(() => ({ isConnected: true })),
      setValueNoJump: jest.fn((value: string) => {
        liveText = value;
      }),
    };
    const olderCm = {
      getValue: jest.fn(() => syncText),
      getWrapperElement: jest.fn(() => ({ isConnected: true })),
      setValueNoJump: jest.fn(),
    };
    const actions: any = createActionsFixture();
    actions.path = path;
    actions._syncstring = {
      to_str: jest.fn(() => syncText),
    };
    actions._cm = { older: olderCm, "cm-1": cm };
    actions._get_cm = jest.fn(() => cm);
    actions.chat._chatMarkerScanners = {};
    actions.chat._clearChatTextDecorations = jest.fn();
    actions.set_value = jest.fn((value: string) => {
      syncText = value;
      liveText = value;
    });
    actions.syncstring_commit = jest.fn();

    await expect(
      actions.chat._removeChatMarkersForHash(path, "anchor-1"),
    ).resolves.toBe(true);

    expect(actions.set_value).toHaveBeenCalledWith("pending local edit");
    expect(syncText).toBe("pending local edit");
    expect(liveText).toBe("pending local edit");
  });
});

describe("LaTeX anchor pane targeting", () => {
  it("switches the last focused subfile pane back to the master", async () => {
    const actions: any = createActionsFixture();
    actions.path = "main.tex";
    actions._get_most_recent_active_frame_id_of_type = jest.fn(() => "cm-1");
    actions._get_frame_node = jest.fn(() => Map({ path: "123.tex" }));
    actions.switch_to_file = jest.fn(async () => "cm-1");
    actions.chat._waitForSourcePane = jest.fn();

    const frameId = await actions.chat.switchFocusedSourceTo("main.tex");

    expect(frameId).toBe("cm-1");
    expect(actions.switch_to_file).toHaveBeenCalledWith("main.tex", "cm-1");
    expect(actions.chat._waitForSourcePane).toHaveBeenCalledWith(
      "main.tex",
      "cm-1",
    );
  });

  it("reuses the focused pane when it already shows the target file", async () => {
    const actions: any = createActionsFixture();
    actions.path = "main.tex";
    actions._get_most_recent_active_frame_id_of_type = jest.fn(() => "cm-1");
    actions._get_frame_node = jest.fn(() => Map({ path: "main.tex" }));
    actions.switch_to_file = jest.fn();
    actions.chat._waitForSourcePane = jest.fn();

    const frameId = await actions.chat.switchFocusedSourceTo("main.tex");

    expect(frameId).toBe("cm-1");
    expect(actions.switch_to_file).not.toHaveBeenCalled();
    expect(actions.chat._waitForSourcePane).toHaveBeenCalledWith(
      "main.tex",
      "cm-1",
    );
  });
});

describe("LaTeX TOC pane targeting", () => {
  it("switches a subfile pane to the master for a master bookmark", async () => {
    const actions: any = createActionsFixture();
    actions.path = "main.tex";
    actions.chat.switchFocusedSourceTo = jest.fn(async () => "cm-1");
    actions.chat.gotoSourceLine = jest.fn();

    await actions.scrollToHeading({
      id: "12-bookmark-review",
      value: "review",
      level: 6,
    });

    expect(actions.chat.switchFocusedSourceTo).toHaveBeenCalledWith("main.tex");
    expect(actions.chat.gotoSourceLine).toHaveBeenCalledWith(
      "main.tex",
      12,
      "cm-1",
    );
  });

  it("targets the same focused pane for a subfile bookmark", async () => {
    const actions: any = createActionsFixture();
    actions.path = "main.tex";
    actions.chat.switchFocusedSourceTo = jest.fn(async () => "cm-1");
    actions.chat.gotoSourceLine = jest.fn();

    await actions.scrollToHeading({
      id: "sub:123.tex:5-bookmark-review",
      value: "review",
      level: 6,
      extra: { kind: "line", path: "123.tex", line: 4 },
    });

    expect(actions.chat.switchFocusedSourceTo).toHaveBeenCalledWith("123.tex");
    expect(actions.chat.gotoSourceLine).toHaveBeenCalledWith(
      "123.tex",
      5,
      "cm-1",
    );
  });

  it("moves and focuses through the actions that own the target file", async () => {
    const targetActions = {
      programmatically_goto_line: jest.fn(async () => undefined),
    };
    const actions: any = createActionsFixture();
    actions.chat._actionsForChatPath = jest.fn(() => targetActions);
    actions.set_active_id = jest.fn();

    await actions.chat.gotoSourceLine("123.tex", 5, "cm-1");

    expect(actions.set_active_id).toHaveBeenCalledWith("cm-1", true);
    expect(targetActions.programmatically_goto_line).toHaveBeenCalledWith(
      5,
      true,
      true,
      "cm-1",
    );
  });
});

describe("LaTeX invalid chat marker timing", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("does not inject a new invalid diagnostic while an id is being typed", () => {
    jest.useFakeTimers();
    let text = "";
    let state = Map();
    const syncstring = new EventEmitter() as EventEmitter & {
      get_state: () => string;
      to_str: () => string;
    };
    syncstring.get_state = () => "ready";
    syncstring.to_str = () => text;

    const actions: any = createActionsFixture();
    actions._state = "open";
    actions.path = "123.tex";
    actions._syncstring = syncstring;
    actions.store = { get: (key: string) => state.get(key) };
    actions.setState = (updates: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(updates)) {
        state = state.set(key, value);
      }
    };
    actions.chat._chatMarkerScanners = {};
    actions.chat._reconcileEmptyAnchorThread = jest.fn();
    actions.chat._updateChatGutters = jest.fn();
    actions.chat._refreshChatMarkerText = jest.fn();
    actions.chat._refreshCursorInsert = jest.fn();
    actions.chat._ensureChatGutterUI = jest.fn();
    const invalidMarkers = () =>
      state.get("invalid_chat_markers")?.get("123.tex") ?? List();

    actions.chat._attachChatMarkerScanner(actions, "123.tex");

    text = "% chat: su";
    syncstring.emit("change");
    jest.advanceTimersByTime(300);
    expect(invalidMarkers().size).toBe(0);

    jest.advanceTimersByTime(900);
    expect(invalidMarkers().toJS()).toEqual([{ text: "su", line: 0, col: 0 }]);

    text = "% chat: subfile-123";
    syncstring.emit("change");
    jest.advanceTimersByTime(300);
    expect(invalidMarkers().size).toBe(0);
    expect(state.getIn(["chat_markers", "123.tex"]).toJS()).toEqual([
      { hash: "subfile-123", line: 0, col: 0 },
    ]);

    actions.chat._chatMarkerScanners["123.tex"].dispose();
  });

  it("scans the mounted CodeMirror buffer instead of a stale syncstring", () => {
    let state = Map();
    const syncstring = new EventEmitter() as EventEmitter & {
      get_state: () => string;
      to_str: () => string;
    };
    syncstring.get_state = () => "ready";
    syncstring.to_str = () => "% chat: stale-anchor";
    const cm = {
      getValue: () => "\n% chat: live-anchor",
      getWrapperElement: () => ({ isConnected: true }),
    };

    const actions: any = createActionsFixture();
    actions._state = "open";
    actions.path = "123.tex";
    actions._syncstring = syncstring;
    actions._cm = { "cm-1": cm };
    actions.store = { get: (key: string) => state.get(key) };
    actions.setState = (updates: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(updates)) {
        state = state.set(key, value);
      }
    };
    actions.chat._chatMarkerScanners = {};
    actions.chat._reconcileEmptyAnchorThread = jest.fn();
    actions.chat._updateChatGutters = jest.fn();
    actions.chat._refreshChatMarkerText = jest.fn();
    actions.chat._refreshCursorInsert = jest.fn();
    actions.chat._ensureChatGutterUI = jest.fn();

    actions.chat._attachChatMarkerScanner(actions, "123.tex");

    expect(state.getIn(["chat_markers", "123.tex"]).toJS()).toEqual([
      { hash: "live-anchor", line: 1, col: 0 },
    ]);
    actions.chat._chatMarkerScanners["123.tex"].dispose();
  });
});

describe("LaTeX chat marker locking", () => {
  it("keeps the left boundary editable and protects the right boundary", () => {
    const textMarker = {};
    const cm = {
      markText: jest.fn(() => textMarker),
    };
    const actions: any = createActionsFixture();

    const result = actions.chat._createChatTextMarker({
      cm,
      hash: "20260727-abcdefgh",
      path: "123.tex",
      from: { line: 4, ch: 0 },
      to: { line: 4, ch: 29 },
      locked: true,
    });

    expect(result).toBe(textMarker);
    expect(cm.markText).toHaveBeenCalledWith(
      { line: 4, ch: 0 },
      { line: 4, ch: 29 },
      expect.objectContaining({
        readOnly: true,
        atomic: true,
        inclusiveLeft: false,
        inclusiveRight: true,
      }),
    );
  });

  it("allows insertion before a locked marker but rejects its right edge", () => {
    const doc = new (CodeMirror as any).Doc("x% chat: HASH");
    const cm = {
      markText: doc.markText.bind(doc),
    };
    const actions: any = createActionsFixture();

    actions.chat._createChatTextMarker({
      cm,
      hash: "HASH",
      path: "123.tex",
      from: { line: 0, ch: 1 },
      to: { line: 0, ch: 13 },
      locked: true,
    });

    doc.replaceRange("y", { line: 0, ch: 1 });
    expect(doc.getValue()).toBe("xy% chat: HASH");

    doc.replaceRange("z", { line: 0, ch: 14 });
    expect(doc.getValue()).toBe("xy% chat: HASH");
  });

  it("leaves both boundaries editable before the first message", () => {
    const cm = {
      markText: jest.fn(() => ({})),
    };
    const actions: any = createActionsFixture();

    actions.chat._createChatTextMarker({
      cm,
      hash: "draft-anchor",
      path: "123.tex",
      from: { line: 4, ch: 0 },
      to: { line: 4, ch: 20 },
      locked: false,
    });

    expect(cm.markText).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        readOnly: false,
        atomic: false,
        inclusiveLeft: false,
        inclusiveRight: false,
      }),
    );
  });
});

describe("LaTeX chat tail tracking", () => {
  it("realigns after the complete CodeMirror operation", () => {
    let eventName: string | undefined;
    let onChanges:
      | ((editor: unknown, changes: Record<string, any>[]) => void)
      | undefined;
    const cm = {
      on: jest.fn((name, callback) => {
        eventName = name;
        onChanges = callback;
      }),
    };
    const actions: any = createActionsFixture();
    actions.chat._chatTailTrackingInstalled = new WeakSet();
    actions.chat._syncChatTailPositions = jest.fn();

    actions.chat._ensureChatTailTracking(cm, "123.tex");

    expect(eventName).toBe("changes");
    onChanges?.(cm, [
      {
        from: { line: 8, ch: 0 },
        to: { line: 8, ch: 0 },
        text: ["", "", ""],
      },
      {
        from: { line: 3, ch: 0 },
        to: { line: 4, ch: 0 },
        text: [""],
      },
    ]);
    expect(actions.chat._syncChatTailPositions).toHaveBeenCalledWith(
      "123.tex",
      cm,
      3,
    );
  });

  it("reuses decorations when typing only moves unchanged markers", () => {
    const actions: any = createActionsFixture();
    actions.chat._anchorHasMessages = jest.fn(() => true);
    const existing = [
      {
        chatHash: "20260727-abcdefgh",
        chatPath: "123.tex",
        chatLocked: true,
        find: () => ({
          from: { line: 20, ch: 0 },
          to: { line: 20, ch: 29 },
        }),
      },
      {
        invalidChatMarker: true,
        invalidChatText: "bad id",
        find: () => ({
          from: { line: 24, ch: 0 },
          to: { line: 24, ch: 14 },
        }),
      },
    ];

    expect(
      actions.chat._canReuseChatTextDecorations({
        existing,
        // Scanned line numbers changed after inserting text above, but the
        // live TextMarkers have already tracked those movements.
        markers: [{ hash: "20260727-abcdefgh", line: 20, col: 0 }],
        invalidMarkers: [{ text: "bad id", line: 24, col: 0 }],
        path: "123.tex",
      }),
    ).toBe(true);

    expect(
      actions.chat._canReuseChatTextDecorations({
        existing,
        markers: [{ hash: "20260727-abcdefgh", line: 20, col: 0 }],
        invalidMarkers: [{ text: "different id", line: 24, col: 0 }],
        path: "123.tex",
      }),
    ).toBe(false);
  });

  it("sweeps obsolete hosts even when decorations are otherwise reusable", () => {
    const liveHost = { parentNode: { removeChild: jest.fn() } };
    const staleParent = { removeChild: jest.fn() };
    const staleHost = { parentNode: staleParent };
    const cm = {
      getWrapperElement: () => ({
        querySelectorAll: () => [liveHost, staleHost],
      }),
    };
    const actions: any = createActionsFixture();

    actions.chat._sweepStaleChatTailHosts(cm, [{ host: liveHost }]);

    expect(liveHost.parentNode.removeChild).not.toHaveBeenCalled();
    expect(staleParent.removeChild).toHaveBeenCalledWith(staleHost);
  });
});

describe("LaTeX chat gutter movement", () => {
  it("does not clear a line that already received a moved surviving icon", () => {
    const host1 = {};
    const host2 = {};
    const root1 = { render: jest.fn(), unmount: jest.fn() };
    const root2 = { render: jest.fn(), unmount: jest.fn() };
    const cm = { setGutterMarker: jest.fn() };
    const cache = {
      "123.tex": new globalThis.Map([
        [
          cm,
          [
            { host: host1, root: root1, line: 5 },
            { host: host2, root: root2, line: 10 },
          ],
        ],
      ]),
    };
    const actions: any = createActionsFixture();

    actions.chat._updateNativeGutterHosts({
      path: "123.tex",
      cms: [cm],
      targets: [{ line: 10 }, { line: 15 }],
      cache,
      protectedLines: new Set([10, 15]),
      render: jest.fn(),
    });

    expect(cm.setGutterMarker).toHaveBeenCalledWith(
      5,
      "CodeMirror-latex-chat",
      null,
    );
    expect(cm.setGutterMarker).not.toHaveBeenCalledWith(
      10,
      "CodeMirror-latex-chat",
      null,
    );
    expect(cm.setGutterMarker).toHaveBeenCalledWith(
      10,
      "CodeMirror-latex-chat",
      host1,
    );
    expect(cm.setGutterMarker).toHaveBeenCalledWith(
      15,
      "CodeMirror-latex-chat",
      host2,
    );
  });
});

describe("LaTeX marker insertion", () => {
  it("does not report success when CodeMirror rejects a read-only edit", () => {
    const ownerActions = {
      set_syncstring_to_codemirror: jest.fn(),
      syncstring_commit: jest.fn(),
    };
    const cm = {
      getValue: jest.fn(() => "% chat: locked-anchor"),
      getCursor: jest.fn(() => ({ line: 0, ch: 0 })),
      getLine: jest.fn(() => "% chat: locked-anchor"),
      replaceRange: jest.fn(),
    };
    const actions: any = createActionsFixture();
    actions.chat._activeSourceTarget = jest.fn(() => ({
      cm,
      actions: ownerActions,
      path: "123.tex",
      frameId: "cm-1",
    }));

    expect(
      actions.chat._insertMarkerText(
        "% chat: new-anchor",
        "  % chat: new-anchor",
      ),
    ).toBeUndefined();
    expect(cm.replaceRange).toHaveBeenCalled();
    expect(ownerActions.set_syncstring_to_codemirror).not.toHaveBeenCalled();
    expect(ownerActions.syncstring_commit).not.toHaveBeenCalled();
  });
});

describe("LaTeX marker/tail pairing", () => {
  it("drops the paired inline tail when a TextMarker auto-clears", () => {
    const deadMarker = {
      find: jest.fn(() => undefined),
      clear: jest.fn(),
    };
    const liveMarker = {
      invalidChatMarker: true,
      find: jest.fn(() => ({
        from: { line: 2, ch: 0 },
        to: { line: 2, ch: 12 },
      })),
      clear: jest.fn(),
    };
    const deadTail = {
      bookmark: { clear: jest.fn() },
      root: { unmount: jest.fn() },
      host: {},
    };
    const liveTail = {
      bookmark: { clear: jest.fn() },
      root: { unmount: jest.fn() },
      host: {},
    };
    const cm = {};
    const markerMap = new globalThis.Map([[cm, [deadMarker, liveMarker]]]);
    const tailMap = new globalThis.Map([[cm, [deadTail, liveTail]]]);
    const actions: any = createActionsFixture();
    actions.chat._chatTextMarkers = { "123.tex": markerMap };
    actions.chat._chatTailHosts = { "123.tex": tailMap };

    actions.chat._refreshChatMarkerLocks();

    expect(markerMap.get(cm)).toEqual([liveMarker]);
    expect(tailMap.get(cm)).toEqual([liveTail]);
    expect(deadMarker.clear).toHaveBeenCalled();
    expect(deadTail.bookmark.clear).toHaveBeenCalled();
    expect(deadTail.root.unmount).toHaveBeenCalled();
    expect(liveTail.bookmark.clear).not.toHaveBeenCalled();
  });
});

describe("LaTeX fatal build error toast", () => {
  // check_for_fatal_error logs the same warning it may toast; keep it out of
  // the test output.
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  const FATAL_BUILD_LOGS = {
    latex: {
      parse: {
        errors: [
          {
            message: "Fatal error occurred, no output PDF file produced!",
            content: "! Undefined control sequence.",
          },
        ],
      },
    },
  };

  function createActions(frame_tree: any, local_view_state: any = {}) {
    const actions: any = createActionsFixture();
    actions._state = "ready";
    actions.store = Map({
      build_logs: fromJS(FATAL_BUILD_LOGS),
      local_view_state: fromJS(local_view_state),
    });
    const tree = fromJS(frame_tree);
    actions._get_tree = () => tree;
    actions.toasted_build_ids = new Set();
    actions.set_error = jest.fn();
    return actions;
  }

  const SOURCE_AND_OUTPUT = {
    id: "root",
    type: "node",
    direction: "col",
    children: [
      { id: "cm", type: "cm" },
      { id: "out", type: "output" },
    ],
  };

  it("stays quiet when the output frame is on screen", () => {
    const actions = createActions(SOURCE_AND_OUTPUT);
    actions.check_for_fatal_error();
    expect(actions.set_error).not.toHaveBeenCalled();
  });

  it("stays quiet for the build and errors frames too", () => {
    for (const type of ["build", "error"]) {
      const actions = createActions({
        id: "root",
        type: "node",
        direction: "col",
        children: [
          { id: "cm", type: "cm" },
          { id: "other", type },
        ],
      });
      actions.check_for_fatal_error();
      expect(actions.set_error).not.toHaveBeenCalled();
    }
  });

  it("toasts when the editor is the only frame", () => {
    const actions = createActions({ id: "cm", type: "cm" });
    actions.check_for_fatal_error();
    const [{ text }] = actions.set_error.mock.calls[0];
    expect(text).toContain("not possible to generate a useful PDF file");
  });

  it("does not repeat the missing-PDF complaint as its own cause", () => {
    // the fixture has exactly one error: latex saying it produced no PDF
    const actions = createActions({ id: "cm", type: "cm" });
    actions.check_for_fatal_error();
    const [{ text }] = actions.set_error.mock.calls[0];
    expect(text).toBe("It is not possible to generate a useful PDF file.");
    expect(text).not.toContain("Fatal error occurred");
  });

  it("names the first error, not just the missing-PDF complaint", () => {
    const actions = createActions({ id: "cm", type: "cm" });
    actions.store = actions.store.set(
      "build_logs",
      fromJS({
        latex: {
          parse: {
            errors: [
              { message: "Runaway argument?", content: "" },
              {
                message: "Fatal error occurred, no output PDF file produced!",
                content: "",
              },
            ],
          },
        },
      }),
    );
    actions.check_for_fatal_error();
    const [{ text }] = actions.set_error.mock.calls[0];
    expect(text).toContain("Runaway argument?");
    expect(text).toContain("not possible to generate a useful PDF file");
    expect(text).not.toContain("Fatal error occurred");
  });

  it("toasts at most once per build id", () => {
    const actions = createActions({ id: "cm", type: "cm" });
    actions.check_for_fatal_error("build-1");
    actions.check_for_fatal_error("build-1");
    expect(actions.set_error).toHaveBeenCalledTimes(1);
    actions.check_for_fatal_error("build-2");
    expect(actions.set_error).toHaveBeenCalledTimes(2);
  });

  it("toasts when the output frame is hidden behind a maximized editor", () => {
    const actions = createActions(SOURCE_AND_OUTPUT, { full_id: "cm" });
    actions.check_for_fatal_error();
    expect(actions.set_error).toHaveBeenCalledTimes(1);
  });

  it("toasts when the output frame is an inactive tab", () => {
    const actions = createActions({
      id: "root",
      type: "tabs",
      activeTab: 0,
      children: [
        { id: "cm", type: "cm" },
        { id: "out", type: "output" },
      ],
    });
    actions.check_for_fatal_error();
    expect(actions.set_error).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when the output tab is the active tab", () => {
    const actions = createActions({
      id: "root",
      type: "tabs",
      activeTab: 1,
      children: [
        { id: "cm", type: "cm" },
        { id: "out", type: "output" },
      ],
    });
    actions.check_for_fatal_error();
    expect(actions.set_error).not.toHaveBeenCalled();
  });

  it("ignores build logs without a fatal error", () => {
    const actions = createActions(SOURCE_AND_OUTPUT);
    actions.store = actions.store.set(
      "build_logs",
      fromJS({
        latex: {
          parse: {
            errors: [{ message: "Overfull \\hbox", content: "" }],
          },
        },
      }),
    );
    actions.check_for_fatal_error();
    expect(actions.set_error).not.toHaveBeenCalled();
  });
});

describe("shared LaTeX file summaries", () => {
  afterEach(() => jest.restoreAllMocks());
  function fixture() {
    const actions = createActionsFixture();
    actions.project_id = "project-1";
    actions.path = "/project/main.tex";
    actions.store = Map({
      switch_to_files: List(["/project/main.tex", "/project/a.tex"]),
    });
    actions.setState = jest.fn((update) => {
      actions.store = actions.store.merge(fromJS(update));
    });
    jest
      .spyOn(fileSummaries, "getSummaryHomeDirectory")
      .mockResolvedValue("/home/user");
    return actions;
  }
  it("coalesces two mounted views and concurrent manual refreshes", async () => {
    const actions = fixture();
    let finish!: (result: Record<string, string>) => void;
    const run = jest
      .spyOn(fileSummaries, "summarizeTexFiles")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const first = actions.updateFileSummaries();
    expect(actions.updateFileSummaries()).toBe(first);
    expect(actions.updateFileSummaries(true)).toBe(first);
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    expect(actions.store.get("file_summaries_loading")).toBe(true);
    finish({ "/project/a.tex": "A" });
    await first;
    expect(actions.store.getIn(["file_summaries", "/project/a.tex"])).toBe("A");
    expect(actions.store.get("file_summaries_loading")).toBe(false);
    await actions.updateFileSummaries();
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("discards stale results and refreshes after a build or discovery update", async () => {
    const actions = fixture();
    let finish!: (result: Record<string, string>) => void;
    const run = jest
      .spyOn(fileSummaries, "summarizeTexFiles")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue({ "/project/b.tex": "B" });
    const pending = actions.updateFileSummaries();
    await Promise.resolve();
    actions.store = actions.store.set(
      "switch_to_files",
      List(["/project/main.tex", "/project/b.tex"]),
    );
    actions.invalidateFileSummaries();
    finish({ "/project/a.tex": "obsolete" });
    await pending;
    expect(run).toHaveBeenCalledTimes(2);
    expect(actions.store.get("file_summaries").toJS()).toEqual({
      "/project/b.tex": "B",
    });
    actions.invalidateFileSummaries();
    await actions.updateFileSummaries();
    expect(run).toHaveBeenCalledTimes(3);
  });
  it("clears loading on failure and permits a manual retry", async () => {
    const actions = fixture();
    jest
      .spyOn(fileSummaries, "summarizeTexFiles")
      .mockRejectedValueOnce(Error("offline"))
      .mockResolvedValue({ "/project/a.tex": "A" });
    await actions.updateFileSummaries();
    expect(actions.store.get("file_summaries_loading")).toBe(false);
    await actions.updateFileSummaries(true);
    expect(actions.store.getIn(["file_summaries", "/project/a.tex"])).toBe("A");
  });
});

describe("knitr frame-type TimeTravel", () => {
  function createActions(source: string, knitr: boolean) {
    const actions = createActionsFixture();
    actions.path = "/project/paper.tex";
    actions.filename_knitr = source;
    actions.knitr = knitr;
    let node = Map<string, any>({ id: "frame", type: "cm", path: source });
    actions._get_frame_node = () => node;
    actions._get_most_recent_active_frame_id_of_type = () => undefined;
    actions._cm = {};
    actions.terminals = { close_terminal: jest.fn() };
    actions.code_editors = { close_code_editor: jest.fn() };
    actions.store = new EventEmitter();
    actions.set_frame_tree = (update) => {
      node = node.merge(update);
    };
    return { actions, getNode: () => node };
  }

  it.each(["rnw", "Rnw", "rtex"])(
    "opens original %s source history and supports switching back",
    (ext) => {
      const source = `/project/paper.${ext}`;
      const { actions, getNode } = createActions(source, true);
      actions.set_frame_type("frame", "time_travel");
      expect(getNode().get("type")).toBe("time_travel");
      expect(getNode().get("path")).toBe(source);
      actions.set_frame_type("frame", "cm");
      expect(getNode().get("type")).toBe("cm");
      expect(getNode().get("path")).toBe(source);
      actions.set_frame_type("frame", "time_travel");
      expect(getNode().get("path")).toBe(source);
    },
  );

  it("leaves an existing Code subfile selected when choosing Code again", () => {
    const { actions, getNode } = createActions("/project/paper.rnw", true);
    actions.set_frame_tree({ path: "/project/included.tex" });
    actions.set_frame_type("frame", "cm");
    expect(getNode().get("path")).toBe("/project/included.tex");
  });

  it("keeps ordinary LaTeX history on the tex source", () => {
    const { actions, getNode } = createActions("/project/paper.tex", false);
    actions.set_frame_type("frame", "time_travel");
    expect(getNode().get("path")).toBe("/project/paper.tex");
  });
});

describe("Synctex PDF-to-source navigation", () => {
  afterEach(() => jest.restoreAllMocks());

  function createActions() {
    const actions = createActionsFixture();
    actions.path = "/project/main.tex";
    actions.project_id = "project-1";
    actions.get_output_directory = () => undefined;
    actions.is_auto_sync_in_progress = () => false;
    actions.set_auto_sync_in_progress = jest.fn();
    actions.set_status = jest.fn();
    actions.set_error = jest.fn();
    actions.goto_line_in_file = jest.fn(async () => undefined);
    return actions;
  }

  it.each([
    "tex",
    "TEX",
    "latex",
    "sty",
    "cls",
    "Rnw",
    "rtex",
    "tikz",
    "def",
    "cfg",
    "pgf",
    "bib",
    "bst",
    "bbx",
    "cbx",
    "lbx",
    "md",
    "txt",
  ])("navigates to a %s source file", async (ext) => {
    const input = `/project/chapter.${ext}`;
    jest
      .spyOn(synctex, "pdf_to_tex")
      .mockResolvedValue({ Input: input, Line: 42 });
    const actions = createActions();
    await actions.synctex_pdf_to_tex(1, 10, 20);
    expect(actions.goto_line_in_file).toHaveBeenCalledWith(42, input);
    expect(actions.set_status).toHaveBeenLastCalledWith("");
    expect(actions.set_error).not.toHaveBeenCalled();
  });

  it.each(["figure.pdf", "image.png", "main.aux", "main.log", "README"])(
    "ignores %s and releases automatic sync for the next request",
    async (file) => {
      const lookup = jest.spyOn(synctex, "pdf_to_tex");
      lookup.mockResolvedValueOnce({ Input: `/project/${file}`, Line: 1 });
      const actions = createActions();
      await actions.synctex_pdf_to_tex(1, 10, 20);
      expect(actions.goto_line_in_file).not.toHaveBeenCalled();
      expect(actions.set_auto_sync_in_progress.mock.calls).toEqual([
        [true],
        [false],
      ]);
      expect(actions.set_status).toHaveBeenLastCalledWith("");
      expect(actions.set_error).not.toHaveBeenCalled();
      lookup.mockResolvedValueOnce({ Input: "/project/main.tex", Line: 5 });
      await actions.synctex_pdf_to_tex(1, 10, 20);
      expect(actions.goto_line_in_file).toHaveBeenCalledWith(
        5,
        "/project/main.tex",
      );
    },
  );

  it("ignores non-source manual targets without changing the automatic sync flag", async () => {
    jest
      .spyOn(synctex, "pdf_to_tex")
      .mockResolvedValue({ Input: "/project/image.pdf", Line: 1 });
    const actions = createActions();
    await actions.synctex_pdf_to_tex(1, 10, 20, true);
    expect(actions.goto_line_in_file).not.toHaveBeenCalled();
    expect(actions.set_auto_sync_in_progress).not.toHaveBeenCalled();
    expect(actions.set_status).toHaveBeenLastCalledWith("");
  });
});
