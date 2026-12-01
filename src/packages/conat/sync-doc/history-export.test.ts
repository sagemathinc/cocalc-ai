/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

let configuration: jest.Mock;
let isReady: jest.Mock;
jest.mock("@cocalc/conat/project/api", () => ({
  projectApiClient: () => ({
    isReady: () => isReady(),
    system: { configuration: (aspect) => configuration(aspect) },
  }),
}));

import {
  absoluteDocumentPath,
  fileEditHistory,
  historyDocument,
  openHistoryDoc,
  projectHomeDirectory,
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
      historyReadOnly: true,
      noSaveToDisk: true,
      noBackendFsWatch: true,
      document_activity_interval: 0,
    });
  });
});

describe("openHistoryDoc timeout", () => {
  afterEach(() => jest.useRealTimers());

  it("closes a document that never becomes ready", async () => {
    jest.useFakeTimers();
    const close = jest.fn(async () => undefined);
    const doc = { get_state: () => "init", once: jest.fn(), close };
    const client = { sync: { string: () => doc, db: jest.fn() } };
    const opened = openHistoryDoc({
      client,
      project_id: "p",
      doc: { history_path: "/h/a.md", doctype: "syncstring" },
    });
    const failed = expect(opened).rejects.toThrow("timed out opening");
    await jest.advanceTimersByTimeAsync(60_000);
    await failed;
    expect(close).toHaveBeenCalled();
  });
});

describe("projectHomeDirectory", () => {
  const client: any = {};
  it("is the home the project's runtime reports", async () => {
    isReady = jest.fn(async () => true);
    configuration = jest.fn(async () => ({
      capabilities: { homeDirectory: "/srv/student/" },
    }));
    expect(await projectHomeDirectory({ client, project_id: "p" })).toEqual({
      home: "/srv/student",
      reported: true,
    });
    expect(configuration).toHaveBeenCalledWith("main");
  });

  it("is the project hosts' home, marked as not reported, if the project can't say", async () => {
    isReady = jest.fn(async () => false);
    configuration = jest.fn();
    expect(await projectHomeDirectory({ client, project_id: "p" })).toEqual({
      home: "/home/user",
      reported: false,
    });
    expect(configuration).not.toHaveBeenCalled();
    isReady = jest.fn(async () => true);
    configuration = jest.fn(async () => {
      throw Error("timeout");
    });
    expect(
      (await projectHomeDirectory({ client, project_id: "p" })).reported,
    ).toBe(false);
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
