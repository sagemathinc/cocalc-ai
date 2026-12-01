/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  absoluteDocumentPath,
  fileEditHistory,
  historyDocument,
  openHistoryDoc,
} from "./history-export";

describe("historyDocument", () => {
  it("opens each kind of document as what holds its history", () => {
    expect(historyDocument("x/a.ipynb")).toEqual({
      history_path: "x/.a.ipynb.sage-jupyter2",
      doctype: "syncdb",
      primary_keys: ["type", "id"],
      string_cols: ["input"],
    });
    expect(historyDocument("x/t.tasks")).toEqual({
      history_path: "x/t.tasks",
      doctype: "syncdb",
      primary_keys: ["task_id"],
      string_cols: ["desc"],
    });
    expect(historyDocument("a.py")).toEqual({
      history_path: "a.py",
      doctype: "syncstring",
    });
    expect(historyDocument("a.chat")).toBeUndefined();
  });
});

describe("absoluteDocumentPath", () => {
  it("finds a document's history under its absolute path", () => {
    expect(absoluteDocumentPath("hw1/a.ipynb", "/home/user")).toBe(
      "/home/user/hw1/a.ipynb",
    );
    expect(absoluteDocumentPath("/srv/a.md", "/home/user")).toBe("/srv/a.md");
    expect(absoluteDocumentPath("./x/../a.md", "/home/user/")).toBe(
      "/home/user/a.md",
    );
  });

  it("opens a notebook's history under its absolute path", async () => {
    const open = jest.fn(async () => {
      throw Error("stop");
    });
    await fileEditHistory({
      project_id: "p",
      path: "hw1/a.ipynb",
      home: "/home/user",
      open,
    });
    expect(open).toHaveBeenCalledWith({
      project_id: "p",
      doc: expect.objectContaining({
        history_path: "/home/user/hw1/.a.ipynb.sage-jupyter2",
      }),
    });
  });
});

describe("openHistoryDoc", () => {
  it("opens a document that never saves, writes to disk or records use", async () => {
    const doc = { get_state: () => "ready" };
    const client = { sync: { string: jest.fn(() => doc), db: jest.fn() } };
    expect(
      await openHistoryDoc({
        client,
        project_id: "p",
        doc: { history_path: "a.md", doctype: "syncstring" },
      }),
    ).toBe(doc);
    expect(client.sync.string).toHaveBeenCalledWith({
      project_id: "p",
      path: "a.md",
      noAutosave: true,
      noSaveToDisk: true,
      noBackendFsWatch: true,
      document_activity_interval: 0,
    });
  });
});

describe("fileEditHistory", () => {
  it("says which files' history isn't exported", async () => {
    const open = jest.fn();
    expect(
      await fileEditHistory({
        project_id: "p",
        path: "a.chat",
        home: "/h",
        open,
      }),
    ).toEqual({
      path: "a.chat",
      error: "the edit history of this type of file isn't exported",
    });
    expect(open).not.toHaveBeenCalled();
  });

  it("closes a document even when reading its history fails", async () => {
    const close = jest.fn();
    const open = async () =>
      ({
        loadMoreHistory: async () => {
          throw Error("trimmed");
        },
        close,
      }) as any;
    const result = await fileEditHistory({
      project_id: "p",
      path: "a.md",
      home: "/h",
      open,
    });
    expect(result.error).toBe("Error: trimmed");
    expect(close).toHaveBeenCalled();
  });
});
