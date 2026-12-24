/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { createHash } from "node:crypto";
import { SyncDB } from "@cocalc/sync/editor/db";

let documentMock: any;
const saveJupyterIpynbMock = jest.fn();
const jupyterNotebookContentsMock = jest.fn();

jest.mock("@cocalc/sync/editor/db", () => ({
  SyncDB: jest.fn(() => documentMock),
}));

jest.mock("./jupyter-ipynb", () => ({
  portableJupyterIpynb: async ({ ipynb }: any) => ipynb,
  saveJupyterIpynb: (...args: any[]) => saveJupyterIpynbMock(...args),
}));

// (pictures and the comparison with the file: see the integration test)
jest.mock("./jupyter-notebook-pictures", () => ({
  ...jest.requireActual("./jupyter-notebook-pictures"),
  loadNotebookPictures: async () => ({ blob_store: {}, missing: [] }),
}));

jest.mock("./jupyter-notebook-contents", () => ({
  isSavedNotebook: () => false,
  jupyterNotebookContents: (...args: any[]) =>
    jupyterNotebookContentsMock(...args),
}));

function stat(kind: "file" | "directory" | "symlink") {
  return {
    isFile: () => kind === "file",
    isDirectory: () => kind === "directory",
    isSymbolicLink: () => kind === "symlink",
  };
}

describe("collaborative Jupyter collection flush", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jupyterNotebookContentsMock.mockReturnValue(
      '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}\n',
    );
  });

  it("finds notebooks recursively without following links or checkpoints", async () => {
    const lstat = jest.fn(async (value: string) => {
      const kinds: Record<string, "file" | "directory" | "symlink"> = {
        assignment: "directory",
        "assignment/a.ipynb": "file",
        "assignment/notes.txt": "file",
        "assignment/nested": "directory",
        "assignment/nested/b.ipynb": "file",
        "assignment/link": "symlink",
      };
      if (!kinds[value]) throw new Error(`unexpected path ${value}`);
      return stat(kinds[value]);
    });
    const readdir = jest.fn(async (value: string) => {
      if (value === "assignment") {
        return [
          { name: "a.ipynb" },
          { name: "notes.txt" },
          { name: "nested" },
          { name: "link" },
          { name: ".ipynb_checkpoints" },
        ];
      }
      if (value === "assignment/nested") {
        return [{ name: "b.ipynb" }];
      }
      throw new Error(`unexpected directory ${value}`);
    });
    const { findJupyterNotebooks } =
      await import("./jupyter-collaborative-flush");

    await expect(
      findJupyterNotebooks({
        filesystem: { lstat, readdir } as any,
        paths: ["assignment"],
      }),
    ).resolves.toEqual(["assignment/a.ipynb", "assignment/nested/b.ipynb"]);
    expect(lstat).not.toHaveBeenCalledWith("assignment/.ipynb_checkpoints");
  });

  const HOUR = 3600_000;
  const NOW = 100 * HOUR;
  const sha1Hex = (text: string) =>
    createHash("sha1").update(text).digest("hex");

  // A live history whose versions have these wall times; newestVersion is the
  // last.  onRead runs on each read of the file (to change things meanwhile).
  function setup({
    walls,
    disk,
    mtimeMs,
    recorded,
    onRead,
  }: {
    walls: number[];
    disk: string;
    mtimeMs?: number;
    // recorded saves: a sha1, or a sha1 with the file's time after the save
    recorded?: (string | { sha1: string; mtimeMs?: number })[];
    onRead?: () => void;
  }) {
    const versions = walls.map((_, i) => `v${i}`);
    documentMock = {
      wait_until_ready: jest.fn(async () => undefined),
      newestVersion: jest.fn(() => versions.at(-1)),
      versions: jest.fn(() => versions),
      wallTime: jest.fn((v: string) => walls[versions.indexOf(v)]),
      patchTime: jest.fn(() => 0),
      get_doc: jest.fn(() => ({})),
      close: jest.fn(async () => undefined),
      addVersion: (wall: number) => {
        walls.push(wall);
        versions.push(`v${versions.length}`);
      },
    };
    let text = disk;
    const readFile = jest.fn(async () => {
      onRead?.();
      return Buffer.from(text);
    });
    const stat = jest.fn(async () => {
      if (mtimeMs == null) throw new Error("no stat");
      return { mtimeMs };
    });
    saveJupyterIpynbMock.mockImplementation(async () => {
      text = "saved by CoCalc";
      return { sha1: sha1Hex(text), mtimeMs: NOW };
    });
    const ipynbSaves = {
      saves: jest.fn(async () =>
        recorded?.map((save) =>
          typeof save == "string" ? { sha1: save } : save,
        ),
      ),
      record: jest.fn(async () => undefined),
    };
    return { filesystem: { readFile, stat } as any, ipynbSaves };
  }

  async function flush({ filesystem, ipynbSaves }) {
    const { flushJupyterNotebook } =
      await import("./jupyter-collaborative-flush");
    return await flushJupyterNotebook({
      project_id: "project",
      notebook_path: "assignment/work.ipynb",
      actor_account_id: "instructor",
      filesystem,
      syncClient: {} as any,
      ipynbSaves,
    });
  }

  it("saves newer live edits over CoCalc's own save, and records the save", async () => {
    const env = setup({
      walls: [NOW - HOUR, NOW],
      disk: "an earlier save",
      mtimeMs: NOW - HOUR,
      recorded: [sha1Hex("an earlier save")],
    });
    const result = await flush(env);
    expect(saveJupyterIpynbMock).toHaveBeenCalledTimes(1);
    expect(env.ipynbSaves.record).toHaveBeenCalledWith({
      sha1: sha1Hex("saved by CoCalc"),
      mtimeMs: NOW,
    });
    expect(SyncDB).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/home/user/assignment/.work.ipynb.sage-jupyter2",
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        path: "assignment/work.ipynb",
        version: "v1",
        bytes: Buffer.byteLength("saved by CoCalc"),
        sha256: createHash("sha256").update("saved by CoCalc").digest("hex"),
      }),
    );
    expect(result?.from_disk).toBeUndefined();
    expect(documentMock.close).toHaveBeenCalled();
  });

  it("never saves over a file CoCalc didn't write, whatever the clocks say", async () => {
    // the author's clock is an hour ahead: by time the history looks newer
    const env = setup({
      walls: [NOW + HOUR],
      disk: "edited in JupyterLab",
      mtimeMs: NOW,
      recorded: [sha1Hex("an earlier save")],
    });
    await expect(flush(env)).rejects.toThrow(
      "open it in CoCalc, which reconciles the two, then collect again",
    );
    expect(saveJupyterIpynbMock).not.toHaveBeenCalled();
  });

  it("collects as it is a file CoCalc didn't write, modified well after the newest edit", async () => {
    const env = setup({
      walls: [NOW - HOUR],
      disk: "edited in JupyterLab",
      mtimeMs: NOW,
      recorded: [sha1Hex("an earlier save")],
    });
    const result = await flush(env);
    expect(saveJupyterIpynbMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      path: "assignment/work.ipynb",
      sync_path: "/home/user/assignment/.work.ipynb.sage-jupyter2",
      version: "v0",
      sha256: createHash("sha256").update("edited in JupyterLab").digest("hex"),
      bytes: Buffer.byteLength("edited in JupyterLab"),
      saved_at: new Date(NOW).toISOString(),
      from_disk: true,
    });
  });

  it("decides again when the live history changes while the file is read", async () => {
    // a live edit arrives while the file is read: the save is of that edit
    let first = true;
    const env = setup({
      walls: [NOW - HOUR],
      disk: "an earlier save",
      mtimeMs: NOW - HOUR,
      recorded: [sha1Hex("an earlier save")],
      onRead: () => {
        if (first) documentMock.addVersion(NOW);
        first = false;
      },
    });
    const result = await flush(env);
    expect(saveJupyterIpynbMock).toHaveBeenCalledTimes(1);
    expect(result?.version).toBe("v1");
  });

  it("saves only over exactly the file it decided on, and decides again if it changed", async () => {
    // the file is changed outside CoCalc while the save is under way: the
    // save, only over the bytes decided on, writes nothing
    let disk = "an earlier save";
    let mtimeMs = NOW - HOUR;
    documentMock = {
      wait_until_ready: jest.fn(async () => undefined),
      newestVersion: jest.fn(() => "v0"),
      versions: jest.fn(() => ["v0"]),
      wallTime: jest.fn(() => NOW - HOUR + 1),
      patchTime: jest.fn(() => 0),
      get_doc: jest.fn(() => ({})),
      close: jest.fn(async () => undefined),
    };
    const filesystem: any = {
      readFile: jest.fn(async () => Buffer.from(disk)),
      stat: jest.fn(async () => ({ mtimeMs })),
    };
    saveJupyterIpynbMock.mockImplementationOnce(async ({ baseContents }) => {
      expect(baseContents).toBe("an earlier save");
      disk = "edited in a terminal, meanwhile";
      mtimeMs = NOW;
      throw Object.assign(new Error("changed"), { code: "ETAG_MISMATCH" });
    });
    const ipynbSaves = {
      saves: jest.fn(async () => [{ sha1: sha1Hex("an earlier save") }]),
      record: jest.fn(async () => undefined),
    };
    const result = await flush({ filesystem, ipynbSaves });
    expect(saveJupyterIpynbMock).toHaveBeenCalledTimes(1);
    expect(disk).toBe("edited in a terminal, meanwhile");
    expect(result).toMatchObject({ from_disk: true, version: "v0" });
    expect(ipynbSaves.record).not.toHaveBeenCalled();
  });

  it("retries when the live history changes during a save", async () => {
    const env = setup({
      walls: [NOW - HOUR],
      disk: "an earlier save",
      mtimeMs: NOW - HOUR,
      recorded: [sha1Hex("an earlier save")],
    });
    saveJupyterIpynbMock.mockImplementationOnce(async () => {
      documentMock.addVersion(NOW);
      return {};
    });
    const result = await flush(env);
    expect(saveJupyterIpynbMock).toHaveBeenCalledTimes(2);
    expect(result?.version).toBe("v1");
  });

  describe("the bytes of an older save written again later", () => {
    // e.g. a git checkout or a copy of an old file: the bytes match a
    // recorded save, but the file was modified after the newest save
    const older = { sha1: "", mtimeMs: NOW - 3 * HOUR };
    const newest = { sha1: "", mtimeMs: NOW - 2 * HOUR };
    const recorded = () => [
      { ...older, sha1: sha1Hex("an older save") },
      { ...newest, sha1: sha1Hex("the newest save") },
    ];

    it("collects as it is, without saving over it, when well after the newest edit", async () => {
      const env = setup({
        walls: [NOW - 2 * HOUR],
        disk: "an older save",
        mtimeMs: NOW,
        recorded: recorded(),
      });
      const result = await flush(env);
      expect(saveJupyterIpynbMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ from_disk: true });
    });

    it("refuses, rather than losing either, when too close to the newest edit", async () => {
      const env = setup({
        walls: [NOW - 60_000],
        disk: "an older save",
        mtimeMs: NOW,
        recorded: recorded(),
      });
      await expect(flush(env)).rejects.toThrow(/changed both in CoCalc/);
      expect(saveJupyterIpynbMock).not.toHaveBeenCalled();
    });

    it("is still CoCalc's own save when not modified after the newest save", async () => {
      const env = setup({
        walls: [NOW],
        disk: "an older save",
        mtimeMs: NOW - 3 * HOUR,
        recorded: recorded(),
      });
      await flush(env);
      expect(saveJupyterIpynbMock).toHaveBeenCalledTimes(1);
    });
  });

  it("decides by bytes alone only when the times can't be used", async () => {
    const { isRecordedSave } = await import("./jupyter-collaborative-flush");
    const diskSha1 = sha1Hex("an older save");
    const saves = [
      { sha1: diskSha1, mtimeMs: NOW - 3 * HOUR },
      { sha1: sha1Hex("the newest save"), mtimeMs: NOW - 2 * HOUR },
    ];
    expect(isRecordedSave({ diskSha1, diskModifiedMs: NOW, saves })).toBe(
      false,
    );
    // the file's time is unknown
    expect(isRecordedSave({ diskSha1, saves })).toBe(true);
    // the matching save has no time
    expect(
      isRecordedSave({
        diskSha1,
        diskModifiedMs: NOW,
        saves: [{ sha1: diskSha1 }, saves[1]],
      }),
    ).toBe(true);
    // bytes CoCalc never saved, however old
    expect(
      isRecordedSave({
        diskSha1: sha1Hex("never saved"),
        diskModifiedMs: NOW - 4 * HOUR,
        saves,
      }),
    ).toBe(false);
  });

  describe("without recorded saves, by time with a margin for clock skew", () => {
    it("collects as it is a file modified well after the newest edit", async () => {
      // e.g., the notebook was closed earlier and then edited elsewhere: no
      // saves are recorded any more
      const env = setup({ walls: [NOW], disk: "unknown", mtimeMs: NOW + HOUR });
      expect((await flush(env))?.from_disk).toBe(true);
      expect(saveJupyterIpynbMock).not.toHaveBeenCalled();
    });

    it("refuses, rather than losing either, when the file and the newest edit are too close", async () => {
      // just after, or 4 minutes before it; or a live edit not yet saved, a
      // minute newer than the file
      for (const mtimeMs of [NOW + 1, NOW - 4 * 60_000, NOW - 60_000]) {
        jest.clearAllMocks();
        const env = setup({ walls: [NOW], disk: "unknown", mtimeMs });
        await expect(flush(env)).rejects.toThrow(/changed both in CoCalc/);
        expect(saveJupyterIpynbMock).not.toHaveBeenCalled();
      }
    });

    it("saves live edits well after the file, or when the file's time is unknown", async () => {
      for (const mtimeMs of [NOW - HOUR, undefined]) {
        jest.clearAllMocks();
        const env = setup({ walls: [NOW], disk: "unknown", mtimeMs });
        expect((await flush(env))?.from_disk).toBeUndefined();
        expect(saveJupyterIpynbMock).toHaveBeenCalledTimes(1);
      }
    });

    it("compares with the latest edit of any version, not only the newest", async () => {
      // two heads: the newest version's author clock is behind
      const env = setup({
        walls: [NOW, NOW - 10 * HOUR],
        disk: "unknown",
        mtimeMs: NOW - 5 * HOUR,
      });
      expect((await flush(env))?.from_disk).toBeUndefined();
      expect(saveJupyterIpynbMock).toHaveBeenCalledTimes(1);
    });
  });

  it("does not overwrite a disk-only notebook with an empty sync document", async () => {
    documentMock = {
      wait_until_ready: jest.fn(async () => undefined),
      newestVersion: jest.fn(() => undefined),
      get_doc: jest.fn(() => ({})),
      close: jest.fn(async () => undefined),
    };
    const { flushJupyterNotebook } =
      await import("./jupyter-collaborative-flush");

    await expect(
      flushJupyterNotebook({
        project_id: "project",
        notebook_path: "assignment/work.ipynb",
        actor_account_id: "instructor",
        filesystem: {} as any,
        syncClient: {} as any,
      }),
    ).resolves.toBeUndefined();
    expect(saveJupyterIpynbMock).not.toHaveBeenCalled();
  });
});
