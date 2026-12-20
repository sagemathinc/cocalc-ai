/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { EventEmitter } from "events";

const calls: string[] = [];
const mockFs = {
  exists: jest.fn(),
  cp: jest.fn(),
  rm: jest.fn(),
  lstat: jest.fn(),
};
const mockProjectActions = {
  fs: () => mockFs,
  open_file: jest.fn(),
};
const mockGetEditorActions = jest.fn();
const mockWriteTextFile = jest.fn();

jest.mock("@cocalc/frontend/app-framework", () => ({
  redux: {
    getProjectActions: () => mockProjectActions,
    getEditorActions: (...args) => mockGetEditorActions(...args),
  },
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    project_client: {
      write_text_file: (opts) => mockWriteTextFile(opts),
    },
  },
}));

import {
  canSaveVersionAs,
  defaultSaveVersionAsInput,
  defaultSaveVersionAsPath,
  formatVersionStamp,
  resolveSaveVersionAsPath,
  saveVersionAs,
  SaveVersionAsNotSavedError,
  SaveVersionAsRestoreError,
  SaveVersionAsTargetExistsError,
} from "./save-version-as";

const TIME = new Date(2026, 11, 18, 13, 42, 59);

function fakeDoc(str: string) {
  return { to_str: () => str } as any;
}

beforeEach(() => {
  calls.length = 0;
  jest.clearAllMocks();
  mockFs.exists.mockResolvedValue(false);
  mockFs.lstat.mockResolvedValue({ isFile: () => true });
  mockFs.cp.mockImplementation(async (src, dest) => {
    calls.push(`cp ${src} ${dest}`);
  });
  mockWriteTextFile.mockImplementation(async ({ path }) => {
    calls.push(`write ${path}`);
  });
  mockProjectActions.open_file.mockImplementation(async (opts) => {
    calls.push(`open ${opts.path} ${opts.foreground ? "fg" : "bg"}`);
  });
});

describe("default file name", () => {
  it("formats the version time as YYYY-MM-DD-HHMM in local time", () => {
    expect(formatVersionStamp(TIME)).toBe("2026-12-18-1342");
    expect(formatVersionStamp(new Date(2026, 0, 2, 3, 4).valueOf())).toBe(
      "2026-01-02-0304",
    );
  });

  it("inserts the stamp before the extension", () => {
    expect(defaultSaveVersionAsPath("/home/user/hw/hw1.ipynb", TIME)).toBe(
      "/home/user/hw/hw1-2026-12-18-1342.ipynb",
    );
    expect(defaultSaveVersionAsPath("/home/user/a.tar.gz", TIME)).toBe(
      "/home/user/a.tar-2026-12-18-1342.gz",
    );
  });

  it("appends the stamp to names without an extension", () => {
    expect(defaultSaveVersionAsPath("/home/user/Makefile", TIME)).toBe(
      "/home/user/Makefile-2026-12-18-1342",
    );
    expect(defaultSaveVersionAsPath("/home/user/.bashrc", TIME)).toBe(
      "/home/user/.bashrc-2026-12-18-1342",
    );
  });

  it("shows paths in the home directory relative to ~", () => {
    expect(
      defaultSaveVersionAsInput({
        docpath: "/home/user/hw1.ipynb",
        time: TIME,
        home: "/home/user",
      }),
    ).toBe("~/hw1-2026-12-18-1342.ipynb");
  });
});

describe("resolveSaveVersionAsPath", () => {
  const resolve = (input: string, docpath = "/home/user/hw/hw1.md") =>
    resolveSaveVersionAsPath({ input, docpath, home: "/home/user" });

  it("resolves relative, ~ and absolute paths", () => {
    expect(resolve("old.md")).toEqual({ path: "/home/user/hw/old.md" });
    expect(resolve("  ~/x/old.md ")).toEqual({ path: "/home/user/x/old.md" });
    expect(resolve("/home/user/old.md")).toEqual({
      path: "/home/user/old.md",
    });
    expect(resolve("../old.md")).toEqual({ path: "/home/user/old.md" });
  });

  it("rejects empty names, directories and the original file", () => {
    expect(resolve("  ").error).toMatch(/Enter a name/);
    expect(resolve("sub/").error).toMatch(/not a directory/);
    expect(resolve("~").error).toMatch(/not a directory/);
    expect(resolve("hw1.md").error).toMatch(/different from the original/);
  });

  it("rejects paths outside of the home directory", () => {
    expect(resolve("../../other/x.md").error).toMatch(/home directory/);
    expect(resolve("/etc/passwd").error).toMatch(/home directory/);
    // files outside of home may be saved next to the original
    expect(resolve("y.txt", "/tmp/work/x.txt")).toEqual({
      path: "/tmp/work/y.txt",
    });
  });

  it("requires the same extension for structured documents", () => {
    expect(resolve("x.txt", "/home/user/hw1.ipynb").error).toMatch(
      /end in \.ipynb/,
    );
    expect(resolve("x.ipynb", "/home/user/hw1.ipynb")).toEqual({
      path: "/home/user/x.ipynb",
    });
    // text documents can be saved under any name
    expect(resolve("x.txt", "/home/user/a.py")).toEqual({
      path: "/home/user/x.txt",
    });
  });
});

describe("saveVersionAs", () => {
  it("writes a text version via an exclusive create and opens it", async () => {
    await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/a.md",
      target: "/home/user/a-old.md",
      doc: fakeDoc("# old"),
    });
    const tempWrite = mockWriteTextFile.mock.calls[0][0];
    expect(tempWrite.content).toBe("# old");
    expect(tempWrite.path).toMatch(
      /^\/home\/user\/\.a-old\.md\.save-version-[a-z0-9]+\.tmp$/,
    );
    expect(mockFs.cp).toHaveBeenCalledWith(
      tempWrite.path,
      "/home/user/a-old.md",
      {
        errorOnExist: true,
        force: false,
      },
    );
    expect(mockFs.rm).toHaveBeenCalledWith(tempWrite.path, { force: true });
    expect(calls).toEqual([
      `write ${tempWrite.path}`,
      `cp ${tempWrite.path} /home/user/a-old.md`,
      "open /home/user/a-old.md fg",
    ]);
  });

  it("never overwrites a text target created after the existence check", async () => {
    mockFs.cp.mockRejectedValueOnce(
      Object.assign(new Error("exists"), { code: "EEXIST" }),
    );
    await expect(
      saveVersionAs({
        project_id: "p",
        docpath: "/home/user/a.md",
        target: "/home/user/raced.md",
        doc: fakeDoc("x"),
      }),
    ).rejects.toBeInstanceOf(SaveVersionAsTargetExistsError);
    // the temporary file is cleaned up and the target is never written directly
    expect(mockFs.rm).toHaveBeenCalled();
    expect(
      mockWriteTextFile.mock.calls.some(
        ([o]) => o.path === "/home/user/raced.md",
      ),
    ).toBe(false);
    expect(mockProjectActions.open_file).not.toHaveBeenCalled();
  });

  it("refuses course files, whose editor acts on student projects", async () => {
    await expect(
      saveVersionAs({
        project_id: "p",
        docpath: "/home/user/class.course",
        target: "/home/user/class-old.course",
        doc: fakeDoc("x"),
      }),
    ).rejects.toThrow(/cannot be saved/);
    expect(mockFs.cp).not.toHaveBeenCalled();
    expect(mockWriteTextFile).not.toHaveBeenCalled();
  });

  it("refuses to overwrite an existing file", async () => {
    mockFs.exists.mockResolvedValue(true);
    await expect(
      saveVersionAs({
        project_id: "p",
        docpath: "/home/user/a.md",
        target: "/home/user/b.md",
        doc: fakeDoc("x"),
      }),
    ).rejects.toBeInstanceOf(SaveVersionAsTargetExistsError);
    expect(mockWriteTextFile).not.toHaveBeenCalled();
    expect(mockProjectActions.open_file).not.toHaveBeenCalled();
  });

  function fakeSyncdb(state = "ready") {
    const syncdb: any = new EventEmitter();
    syncdb.get_state = () => state;
    syncdb.from_str = jest.fn((s) => calls.push(`from_str ${s}`));
    syncdb.commit = jest.fn(async (opts) =>
      calls.push(`commit ${JSON.stringify(opts)}`),
    );
    syncdb.save_to_disk = jest.fn(async () => calls.push("save_to_disk"));
    return syncdb;
  }

  it("restores a notebook version into a copy of the original", async () => {
    mockFs.exists.mockImplementation(
      async (path) => path === "/home/user/hw1.ipynb",
    );
    const syncdb = fakeSyncdb();
    const jupyter_actions = {
      wait_until_ready: jest.fn(async () => calls.push("wait_until_ready")),
      save: jest.fn(async () => calls.push("jupyter save")),
      hasPendingIpynbChanges: () => false,
      store: { get: () => undefined },
    };
    mockGetEditorActions.mockImplementation((_project_id, path) =>
      calls.some((c) => c.startsWith(`open ${path} bg`))
        ? { path, _syncstring: syncdb, jupyter_actions }
        : undefined,
    );
    await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/hw1.ipynb",
      target: "/home/user/hw1-old.ipynb",
      doc: fakeDoc('{"type":"cell"}'),
    });
    expect(mockFs.cp).toHaveBeenCalledWith(
      "/home/user/hw1.ipynb",
      "/home/user/hw1-old.ipynb",
      { errorOnExist: true, force: false, dereference: true },
    );
    expect(calls).toEqual([
      "cp /home/user/hw1.ipynb /home/user/hw1-old.ipynb",
      "open /home/user/hw1-old.ipynb bg",
      "wait_until_ready",
      'from_str {"type":"cell"}',
      'commit {"emitChangeImmediately":true}',
      "jupyter save",
      "open /home/user/hw1-old.ipynb fg",
    ]);
    expect(syncdb.save_to_disk).not.toHaveBeenCalled();
    expect(mockWriteTextFile).not.toHaveBeenCalled();
  });

  it("only offers text files and Jupyter notebooks", () => {
    expect(canSaveVersionAs("/home/user/a.py")).toBe(true);
    expect(canSaveVersionAs("/home/user/a.md")).toBe(true);
    expect(canSaveVersionAs("/home/user/hw1.ipynb")).toBe(true);
    for (const path of [
      "/home/user/class.course",
      "/home/user/t.tasks",
      "/home/user/b.board",
      "/home/user/c.chat",
    ]) {
      expect(canSaveVersionAs(path)).toBe(false);
    }
  });

  it("refuses other structured documents without touching anything", async () => {
    await expect(
      saveVersionAs({
        project_id: "p",
        docpath: "/home/user/t.tasks",
        target: "/home/user/t-old.tasks",
        doc: fakeDoc("{}"),
      }),
    ).rejects.toThrow(/cannot be saved/);
    expect(mockFs.cp).not.toHaveBeenCalled();
    expect(mockProjectActions.open_file).not.toHaveBeenCalled();
  });

  it("reports when the copy was made but the version could not be set", async () => {
    mockFs.exists.mockImplementation(
      async (path) => path === "/home/user/hw1.ipynb",
    );
    const syncdb = fakeSyncdb();
    syncdb.commit.mockRejectedValue(new Error("boom"));
    const jupyter_actions = {
      wait_until_ready: jest.fn(async () => {}),
      save: jest.fn(async () => {}),
      hasPendingIpynbChanges: () => false,
      store: { get: () => undefined },
    };
    mockGetEditorActions.mockImplementation((_p, path) =>
      path === "/home/user/hw1-old.ipynb"
        ? { path, _syncstring: syncdb, jupyter_actions }
        : undefined,
    );
    const err = await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/hw1.ipynb",
      target: "/home/user/hw1-old.ipynb",
      doc: fakeDoc("{}"),
    }).catch((err) => err);
    expect(err).toBeInstanceOf(SaveVersionAsRestoreError);
    expect(err.message).toMatch(/Created \/home\/user\/hw1-old.ipynb .*boom/);
    expect(calls).not.toContain("open /home/user/hw1-old.ipynb fg");
  });

  it("removes the temporary file even if writing it fails", async () => {
    mockWriteTextFile.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      saveVersionAs({
        project_id: "p",
        docpath: "/home/user/a.md",
        target: "/home/user/a-old.md",
        doc: fakeDoc("x"),
      }),
    ).rejects.toThrow(/disk full/);
    expect(mockFs.rm).toHaveBeenCalledWith(
      expect.stringMatching(/\.a-old\.md\.save-version-[a-z0-9]+\.tmp$/),
      { force: true },
    );
    expect(mockFs.cp).not.toHaveBeenCalled();
  });
});

describe("target extension", () => {
  it("refuses a target that would open in a refused structured editor", () => {
    expect(
      resolveSaveVersionAsPath({
        input: "notes.course",
        docpath: "/home/user/notes.md",
        home: "/home/user",
      }).error,
    ).toMatch(/\.course can't be created/);
    expect(
      resolveSaveVersionAsPath({
        input: "notes.chat",
        docpath: "/home/user/notes.md",
        home: "/home/user",
      }).error,
    ).toMatch(/\.chat can't be created/);
    expect(
      resolveSaveVersionAsPath({
        input: "notes-old.md",
        docpath: "/home/user/notes.md",
        home: "/home/user",
      }).path,
    ).toBe("/home/user/notes-old.md");
  });
});

describe("notebook copy safety", () => {
  function fakeSyncdb() {
    const syncdb: any = new EventEmitter();
    syncdb.get_state = () => "ready";
    syncdb.from_str = jest.fn((x) => calls.push(`from_str ${x}`));
    syncdb.commit = jest.fn(async () => calls.push("commit"));
    return syncdb;
  }

  it("refuses to change a document that is the original's (an alias)", async () => {
    mockFs.exists.mockImplementation(async (p) => p === "/home/user/hw1.ipynb");
    const shared = fakeSyncdb();
    const jupyter_actions = {
      wait_until_ready: jest.fn(async () => {}),
      save: jest.fn(async () => {}),
      hasPendingIpynbChanges: () => false,
      store: { get: () => undefined },
    };
    // both paths resolve to the same live document
    mockGetEditorActions.mockImplementation((_p, path) => ({
      path,
      _syncstring: shared,
      jupyter_actions,
    }));
    const err = await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/hw1.ipynb",
      target: "/home/user/hw1-old.ipynb",
      doc: fakeDoc("{}"),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SaveVersionAsRestoreError);
    expect(err.message).toMatch(/opened as another document/);
    expect(shared.from_str).not.toHaveBeenCalled();
  });

  it("refuses when the copy is not a regular file", async () => {
    mockFs.exists.mockImplementation(async (p) => p === "/home/user/hw1.ipynb");
    mockFs.lstat.mockResolvedValue({ isFile: () => false });
    const err = await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/hw1.ipynb",
      target: "/home/user/hw1-old.ipynb",
      doc: fakeDoc("{}"),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SaveVersionAsRestoreError);
    expect(err.message).toMatch(/not a regular file/);
    expect(mockGetEditorActions).not.toHaveBeenCalled();
  });

  it("reports a notebook that is not saved to disk (save conflict)", async () => {
    mockFs.exists.mockImplementation(async (p) => p === "/home/user/hw1.ipynb");
    const syncdb = fakeSyncdb();
    const jupyter_actions = {
      wait_until_ready: jest.fn(async () => {}),
      // save() returns normally, but nothing was written
      save: jest.fn(async () => {}),
      hasPendingIpynbChanges: () => true,
      store: {
        get: (key) =>
          key === "ipynb_save_conflict" ? { disk_sha256: "x" } : undefined,
      },
    };
    mockGetEditorActions.mockImplementation((_p, path) =>
      path === "/home/user/hw1-old.ipynb"
        ? { path, _syncstring: syncdb, jupyter_actions }
        : undefined,
    );
    const err = await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/hw1.ipynb",
      target: "/home/user/hw1-old.ipynb",
      doc: fakeDoc("{}"),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SaveVersionAsNotSavedError);
    expect(err.message).toMatch(/not saved to disk yet .*conflict/);
    // the new notebook is shown so the user can resolve it
    expect(mockProjectActions.open_file).toHaveBeenCalledWith({
      path: "/home/user/hw1-old.ipynb",
      foreground: true,
    });
  });

  it("waits for a save that completes after a retry", async () => {
    mockFs.exists.mockImplementation(async (p) => p === "/home/user/hw1.ipynb");
    const syncdb = fakeSyncdb();
    let pending = true;
    const jupyter_actions = {
      wait_until_ready: jest.fn(async () => {}),
      save: jest.fn(async () => {
        if (jupyter_actions.save.mock.calls.length >= 2) pending = false;
      }),
      hasPendingIpynbChanges: () => pending,
      store: { get: () => undefined },
    };
    mockGetEditorActions.mockImplementation((_p, path) =>
      path === "/home/user/hw1-old.ipynb"
        ? { path, _syncstring: syncdb, jupyter_actions }
        : undefined,
    );
    await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/hw1.ipynb",
      target: "/home/user/hw1-old.ipynb",
      doc: fakeDoc("{}"),
    });
    expect(jupyter_actions.save.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mockProjectActions.open_file).toHaveBeenLastCalledWith({
      path: "/home/user/hw1-old.ipynb",
      foreground: true,
    });
  });

  it("never reports success when the save can't be confirmed", async () => {
    mockFs.exists.mockImplementation(async (p) => p === "/home/user/hw1.ipynb");
    const syncdb = fakeSyncdb();
    const jupyter_actions = {
      wait_until_ready: jest.fn(async () => {}),
      save: jest.fn(async () => {}),
      // no hasPendingIpynbChanges
      store: { get: () => undefined },
    };
    mockGetEditorActions.mockImplementation((_p, path) =>
      path === "/home/user/hw1-old.ipynb"
        ? { path, _syncstring: syncdb, jupyter_actions }
        : undefined,
    );
    const err = await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/hw1.ipynb",
      target: "/home/user/hw1-old.ipynb",
      doc: fakeDoc("{}"),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SaveVersionAsNotSavedError);
    expect(err.message).toMatch(/could not be confirmed/);
  });

  it("refuses to restore into something that did not open as a notebook", async () => {
    mockFs.exists.mockImplementation(async (p) => p === "/home/user/hw1.ipynb");
    const syncdb = fakeSyncdb();
    mockGetEditorActions.mockImplementation((_p, path) =>
      path === "/home/user/hw1-old.ipynb"
        ? { path, _syncstring: syncdb }
        : undefined,
    );
    const err = await saveVersionAs({
      project_id: "p",
      docpath: "/home/user/hw1.ipynb",
      target: "/home/user/hw1-old.ipynb",
      doc: fakeDoc("{}"),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SaveVersionAsRestoreError);
    expect(syncdb.from_str).not.toHaveBeenCalled();
  });
});
