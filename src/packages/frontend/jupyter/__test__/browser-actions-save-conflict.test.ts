/** @jest-environment jsdom */

/*
C3: an open notebook never saves over a change another writer (Sagebrush,
JupyterLab, a terminal) made to its file since the notebook loaded or saved
it.  The save is refused and the user chooses: Overwrite, Reload, Cancel or
Save as copy.  The filesystem here makes the same conditional write as the
project host (jupyter/ipynb/filesystem.ts, tested there on the real sandbox).
*/

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {},
}));

jest.mock("../widgets/frame/relay", () => ({
  WidgetRelay: class WidgetRelay {},
}));

import { createHash } from "node:crypto";
import { sha1 } from "@cocalc/util/misc";
import { JupyterActions } from "../browser-actions";

const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

const notebook = (source: string) => ({
  cells: [{ cell_type: "code", source, metadata: {}, outputs: [] }],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5,
});
const serialize = (ipynb: object) => JSON.stringify(ipynb, undefined, 2);

// A directory of files with the project host's conditional notebook save.
function filesystem(files: { [path: string]: string }) {
  const unconditional: string[] = [];
  const jupyterSaveIpynb = jest.fn(
    async (path: string, ipynb: object, condition?: any) => {
      const current = files[path];
      if (condition == null) {
        unconditional.push(path);
      } else if (condition.createOnly && condition.ifDiskSha256 != null) {
        throw Object.assign(new Error("invalid"), { code: "EINVAL" });
      } else if (condition.createOnly && current != null) {
        throw Object.assign(new Error("exists"), {
          code: "ETAG_MISMATCH",
          exists: true,
          diskSha256: sha256(current),
        });
      } else if (current == null) {
        if (!condition.createOnly) {
          throw Object.assign(new Error("changed on disk"), {
            code: "ETAG_MISMATCH",
          });
        }
      } else if (!condition.ifDiskSha256?.includes(sha256(current))) {
        throw Object.assign(new Error("changed on disk"), {
          code: "ETAG_MISMATCH",
          exists: true,
          diskSha256: sha256(current),
        });
      }
      const text = serialize(ipynb);
      files[path] = text;
      return {
        ipynb,
        bytes: text.length,
        converted: false,
        sha1: sha1(text),
        sha256: sha256(text),
      };
    },
  );
  return {
    files,
    // paths written without any condition: C3 never does that
    unconditional,
    jupyterSaveIpynb,
    readFile: jest.fn(async (path: string): Promise<Buffer> => {
      if (files[path] == null) {
        throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      }
      return Buffer.from(files[path]);
    }),
    jupyterImportIpynb: jest.fn(async (ipynb: object) => ({ ipynb })),
  };
}

function createActions(fs: ReturnType<typeof filesystem>) {
  const actions: any = new JupyterActions("jupyter-save-conflict-test", {
    getStore: jest.fn(() => undefined),
    removeActions: jest.fn(),
  } as any);
  actions._state = "ready";
  actions.path = "hw/a.ipynb";
  actions.isClosed = jest.fn(() => false);
  actions.runDebug = jest.fn();
  actions.setState = jest.fn();
  actions.refreshKernelStatus = jest.fn(async () => {});
  actions.store = { emit: jest.fn(), get: jest.fn() };
  actions.getIpynbSaves = jest.fn(() => []);
  actions.recordIpynbSave = jest.fn();
  // the live notebook: what setToIpynb loads, what toIpynb exports
  let live: object = notebook("");
  actions.setToIpynb = jest.fn(async (ipynb: object) => {
    live = ipynb;
  });
  actions.toIpynb = jest.fn(async () => live);
  actions.editLive = (source: string) => {
    live = notebook(source);
    actions.hasUnsavedChanges = true;
  };
  actions.syncdb = {
    fs,
    get_state: () => "ready",
    has_uncommitted_changes: () => false,
    newestVersion: () => "v1",
  };
  actions.resolveInitialSource();
  return actions;
}

// A notebook open in CoCalc, loaded from its file.
async function opened(path = "hw/a.ipynb") {
  const fs = filesystem({ [path]: serialize(notebook("as loaded")) });
  const actions = createActions(fs);
  await actions.loadFromDisk();
  return { fs, actions };
}

const external = serialize(notebook("written by Sagebrush"));
const conflictShown = (actions) =>
  actions.setState.mock.calls.some(
    ([state]) =>
      state.ipynb_save_conflict != null &&
      state.ipynb_save_conflict.dismissed === false,
  );

describe("conditional notebook save (C3)", () => {
  it("saves CoCalc's own edits, again and again, without any prompt", async () => {
    const { fs, actions } = await opened();
    actions.editLive("first edit");
    await actions.saveIpynb();
    actions.editLive("second edit");
    await actions.saveIpynb();
    expect(fs.files["hw/a.ipynb"]).toContain("second edit");
    expect(conflictShown(actions)).toBe(false);
  });

  it("never overwrites an external write made since the load: it asks instead", async () => {
    const { fs, actions } = await opened();
    actions.editLive("edited in CoCalc");
    // e.g. Sagebrush's save, which this tab's watcher may never import
    fs.files["hw/a.ipynb"] = external;
    await actions.saveIpynb();
    expect(fs.files["hw/a.ipynb"]).toBe(external);
    expect(conflictShown(actions)).toBe(true);
    expect(actions.hasUnsavedChanges).toBe(true);
  });

  it("accepts the newest save another CoCalc tab recorded", async () => {
    const { fs, actions } = await opened();
    const theirs = serialize(notebook("another CoCalc tab's save"));
    fs.files["hw/a.ipynb"] = theirs;
    actions.getIpynbSaves.mockReturnValue([
      { sha1: sha1(theirs), sha256: sha256(theirs), savedAt: Date.now() },
    ]);
    actions.editLive("mine, after theirs");
    await actions.saveIpynb();
    expect(fs.files["hw/a.ipynb"]).toContain("mine, after theirs");
    expect(conflictShown(actions)).toBe(false);
  });

  describe("the four choices", () => {
    async function inConflict() {
      const opened0 = await opened();
      opened0.actions.editLive("edited in CoCalc");
      opened0.fs.files["hw/a.ipynb"] = external;
      await opened0.actions.saveIpynb();
      expect(conflictShown(opened0.actions)).toBe(true);
      opened0.actions.setState.mockClear();
      return opened0;
    }

    it("Overwrite: the file becomes this notebook", async () => {
      const { fs, actions } = await inConflict();
      await actions.resolveIpynbSaveConflict("overwrite");
      expect(fs.files["hw/a.ipynb"]).toContain("edited in CoCalc");
      expect(actions.setState).toHaveBeenCalledWith({
        ipynb_save_conflict: undefined,
      });
    });

    it("Overwrite refuses again if the file changed once more meanwhile", async () => {
      const { fs, actions } = await inConflict();
      const again = serialize(notebook("changed again"));
      // between the user's click and the write
      fs.readFile.mockImplementationOnce(async () => Buffer.from(external));
      fs.files["hw/a.ipynb"] = again;
      await actions.resolveIpynbSaveConflict("overwrite");
      expect(fs.files["hw/a.ipynb"]).toBe(again);
      expect(conflictShown(actions)).toBe(true);
    });

    it("Reload: this notebook becomes the file, its unsaved changes dropped", async () => {
      const { fs, actions } = await inConflict();
      await actions.resolveIpynbSaveConflict("reload");
      expect(fs.files["hw/a.ipynb"]).toBe(external);
      expect(JSON.stringify(await actions.toIpynb())).toContain(
        "written by Sagebrush",
      );
      expect(actions.hasUnsavedChanges).toBe(false);
      // and its next save is over that file, without a prompt
      actions.editLive("after reload");
      await actions.saveIpynb();
      expect(fs.files["hw/a.ipynb"]).toContain("after reload");
    });

    it("Cancel: nothing is saved, then or later, until a choice is made", async () => {
      const { fs, actions } = await inConflict();
      await actions.resolveIpynbSaveConflict("cancel");
      expect(actions.setState).toHaveBeenCalledWith({
        ipynb_save_conflict: { disk_sha256: sha256(external), dismissed: true },
      });
      actions.editLive("more edits");
      await actions.saveIpynb();
      expect(fs.files["hw/a.ipynb"]).toBe(external);
      expect(actions.hasUnsavedChanges).toBe(true);
    });

    it("Save as copy: a new file, never replacing one, then the file reloaded", async () => {
      const { fs, actions } = await inConflict();
      // a copy from an earlier conflict is kept
      fs.files["hw/a (copy).ipynb"] = "an earlier copy";
      const path = await actions.resolveIpynbSaveConflict("copy");
      expect(path).toBe("hw/a (copy 2).ipynb");
      expect(fs.files["hw/a (copy 2).ipynb"]).toContain("edited in CoCalc");
      expect(fs.files["hw/a (copy).ipynb"]).toBe("an earlier copy");
      expect(fs.files["hw/a.ipynb"]).toBe(external);
      expect(JSON.stringify(await actions.toIpynb())).toContain(
        "written by Sagebrush",
      );
    });
  });

  it("a conflict clears itself once another CoCalc tab overwrote the file", async () => {
    const { fs, actions } = await opened();
    actions.editLive("edited in CoCalc");
    fs.files["hw/a.ipynb"] = external;
    await actions.saveIpynb();
    expect(conflictShown(actions)).toBe(true);
    // another tab chose Overwrite: its save is now the newest recorded
    const theirs = serialize(notebook("edited in CoCalc"));
    fs.files["hw/a.ipynb"] = theirs;
    actions.getIpynbSaves.mockReturnValue([
      { sha1: sha1(theirs), sha256: sha256(theirs), savedAt: Date.now() },
    ]);
    actions.editLive("and more");
    await actions.saveIpynb();
    expect(fs.files["hw/a.ipynb"]).toContain("and more");
  });

  describe("review follow-ups", () => {
    // A notebook opened from its live history (newer than the file), which
    // therefore isn't loaded from the file: watchIpynb's no-load branch.
    async function openedFromLiveHistory(files: { [path: string]: string }) {
      const fs: any = filesystem(files);
      let closed = false;
      fs.watch = jest.fn(async () => {
        closed = true;
        throw new Error("not watching in this test");
      });
      const actions = createActions(fs);
      actions.isClosed = jest.fn(() => closed);
      actions.getDiskMtimeMs = jest.fn(async () => 1000);
      actions.getRtcLastChangedMs = jest.fn(() => 2000);
      actions.syncdb.get_one = jest.fn(() => ({ type: "cell" }));
      actions.initKernel = jest.fn();
      actions.signalIfFileDeleted = jest.fn(async () => {});
      actions.settleInitialSource = jest.fn();
      await actions.watchIpynb(2000);
      closed = false;
      return { fs, actions };
    }

    it("a notebook opened from its live history saves only over the file as it was then", async () => {
      // no recorded save has a sha256 (e.g. recorded before this existed)
      const { fs, actions } = await openedFromLiveHistory({
        "hw/a.ipynb": serialize(notebook("on disk at open")),
      });
      expect(fs.jupyterImportIpynb).not.toHaveBeenCalled();
      fs.files["hw/a.ipynb"] = external;
      actions.editLive("edited in CoCalc");
      await actions.saveIpynb();
      expect(fs.files["hw/a.ipynb"]).toBe(external);
      expect(conflictShown(actions)).toBe(true);
      expect(fs.unconditional).toEqual([]);
    });

    it("...and saves normally when the file didn't change", async () => {
      const { fs, actions } = await openedFromLiveHistory({
        "hw/a.ipynb": serialize(notebook("on disk at open")),
      });
      actions.editLive("edited in CoCalc");
      await actions.saveIpynb();
      expect(fs.files["hw/a.ipynb"]).toContain("edited in CoCalc");
    });

    it("a file absent at open is created, never replacing one that appeared meanwhile", async () => {
      const { fs, actions } = await openedFromLiveHistory({});
      fs.files["hw/a.ipynb"] = external;
      actions.editLive("edited in CoCalc");
      await actions.saveIpynb();
      expect(fs.files["hw/a.ipynb"]).toBe(external);
      expect(conflictShown(actions)).toBe(true);

      const fresh = await openedFromLiveHistory({});
      fresh.actions.editLive("first save");
      await fresh.actions.saveIpynb();
      expect(fresh.fs.files["hw/a.ipynb"]).toContain("first save");
      expect(fresh.fs.unconditional).toEqual([]);
    }, 20000);

    it("a new notebook (no file, empty live notebook) creates its file on the first save, without asking", async () => {
      const fs: any = filesystem({});
      let closed = false;
      fs.watch = jest.fn(async () => {
        closed = true;
        throw new Error("not watching");
      });
      const actions = createActions(fs);
      actions.isClosed = jest.fn(() => closed);
      actions.getDiskMtimeMs = jest.fn(async () => undefined);
      actions.getRtcLastChangedMs = jest.fn(() => undefined);
      actions.syncdb.get_one = jest.fn(() => null);
      actions.initKernel = jest.fn();
      actions.signalIfFileDeleted = jest.fn(async () => {});
      actions.settleInitialSource = jest.fn();
      await actions.watchIpynb(2000);
      closed = false;
      actions.editLive("first cell");
      await actions.saveIpynb();
      expect(fs.jupyterSaveIpynb.mock.calls.map(([, , c]) => c)).toEqual([
        { createOnly: true },
      ]);
      expect(fs.files["hw/a.ipynb"]).toContain("first cell");
      expect(conflictShown(actions)).toBe(false);
    }, 20000);

    it("adopts another tab's newest save as the base at most once per flush", async () => {
      const { fs, actions } = await opened();
      // every save attempt races a save from another tab, recorded as newest
      const save = fs.jupyterSaveIpynb.getMockImplementation()!;
      let n = 0;
      fs.jupyterSaveIpynb.mockImplementation(async (...args: any[]) => {
        const theirs = serialize(notebook(`another tab's save ${++n}`));
        fs.files["hw/a.ipynb"] = theirs;
        actions.getIpynbSaves.mockReturnValue([
          { sha1: sha1(theirs), sha256: sha256(theirs), savedAt: Date.now() },
        ]);
        return await (save as any)(...args);
      });
      actions.editLive("mine");
      await actions.saveIpynb();
      expect(fs.jupyterSaveIpynb).toHaveBeenCalledTimes(2);
      expect(fs.files["hw/a.ipynb"]).toContain("another tab's save 2");
      expect(conflictShown(actions)).toBe(true);
    });

    it("a disk state that couldn't be read means the first save asks, writing nothing", async () => {
      const fs: any = filesystem({ "hw/a.ipynb": serialize(notebook("x")) });
      let closed = false;
      fs.watch = jest.fn(async () => {
        closed = true;
        throw new Error("not watching");
      });
      fs.readFile.mockRejectedValueOnce(
        Object.assign(new Error("I/O error"), { code: "EIO" }),
      );
      const actions = createActions(fs);
      actions.isClosed = jest.fn(() => closed);
      actions.getDiskMtimeMs = jest.fn(async () => 1000);
      actions.getRtcLastChangedMs = jest.fn(() => 2000);
      actions.syncdb.get_one = jest.fn(() => ({ type: "cell" }));
      actions.initKernel = jest.fn();
      actions.signalIfFileDeleted = jest.fn(async () => {});
      actions.settleInitialSource = jest.fn();
      await actions.watchIpynb(2000);
      closed = false;
      actions.editLive("edited");
      await actions.saveIpynb();
      expect(fs.files["hw/a.ipynb"]).toContain('"x"');
      expect(conflictShown(actions)).toBe(true);
      expect(fs.unconditional).toEqual([]);
    });

    async function inConflict(files?: { [path: string]: string }) {
      const opened0 = await opened();
      opened0.actions.editLive("edited in CoCalc");
      opened0.fs.files["hw/a.ipynb"] = external;
      await opened0.actions.saveIpynb();
      Object.assign(opened0.fs.files, files ?? {});
      opened0.actions.setState.mockClear();
      return opened0;
    }

    it("Overwrite of a malformed file is still conditional on its bytes", async () => {
      const { fs, actions } = await inConflict({ "hw/a.ipynb": "{ not json" });
      await actions.resolveIpynbSaveConflict("overwrite");
      expect(fs.files["hw/a.ipynb"]).toContain("edited in CoCalc");
      expect(fs.unconditional).toEqual([]);
    });

    it("Overwrite with an unreadable file leaves the conflict and writes nothing", async () => {
      const { fs, actions } = await inConflict();
      fs.readFile.mockRejectedValueOnce(
        Object.assign(new Error("I/O error"), { code: "EIO" }),
      );
      await expect(
        actions.resolveIpynbSaveConflict("overwrite"),
      ).rejects.toThrow("I/O error");
      expect(fs.files["hw/a.ipynb"]).toBe(external);
      expect(actions.setState).not.toHaveBeenCalledWith({
        ipynb_save_conflict: undefined,
      });
      actions.editLive("later");
      await actions.saveIpynb();
      expect(fs.files["hw/a.ipynb"]).toBe(external);
    });

    it("Overwrite of a deleted file creates it again (exclusively)", async () => {
      const { fs, actions } = await inConflict();
      delete fs.files["hw/a.ipynb"];
      await actions.resolveIpynbSaveConflict("overwrite");
      expect(fs.files["hw/a.ipynb"]).toContain("edited in CoCalc");
      expect(fs.unconditional).toEqual([]);
    });

    it("Reload of an empty file gives an empty notebook, and drops the edits", async () => {
      const { fs, actions } = await inConflict({ "hw/a.ipynb": "" });
      await actions.resolveIpynbSaveConflict("reload");
      expect((await actions.toIpynb()).cells).toEqual([]);
      expect(actions.hasUnsavedChanges).toBe(false);
      expect(fs.files["hw/a.ipynb"]).toBe("");
    });

    it("Save as copy, then reload of an empty file, keeps only the copy of the edits", async () => {
      const { fs, actions } = await inConflict({ "hw/a.ipynb": "" });
      const path = await actions.resolveIpynbSaveConflict("copy");
      expect(fs.files[path]).toContain("edited in CoCalc");
      expect((await actions.toIpynb()).cells).toEqual([]);
      expect(fs.files["hw/a.ipynb"]).toBe("");
    });

    it("Reload of a deleted file leaves the conflict, with a reason", async () => {
      const { fs, actions } = await inConflict();
      delete fs.files["hw/a.ipynb"];
      await expect(actions.resolveIpynbSaveConflict("reload")).rejects.toThrow(
        /deleted/,
      );
      expect(actions.setState).not.toHaveBeenCalledWith({
        ipynb_save_conflict: undefined,
      });
    });

    it("Overwrite of a file deleted at the click and recreated before the write keeps the new file, and asks again", async () => {
      const { fs, actions } = await inConflict();
      const recreated = serialize(notebook("recreated meanwhile"));
      // gone when Overwrite reads the disk...
      fs.readFile.mockImplementationOnce(async () => {
        throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      });
      // ...and written again before the save lands
      const save = fs.jupyterSaveIpynb.getMockImplementation()!;
      fs.jupyterSaveIpynb.mockImplementationOnce(async (...args) => {
        fs.files["hw/a.ipynb"] = recreated;
        return await save(...args);
      });
      await actions.resolveIpynbSaveConflict("overwrite");
      expect(fs.jupyterSaveIpynb).toHaveBeenLastCalledWith(
        "hw/a.ipynb",
        expect.anything(),
        { createOnly: true },
      );
      expect(fs.files["hw/a.ipynb"]).toBe(recreated);
      expect(conflictShown(actions)).toBe(true);
      expect(fs.unconditional).toEqual([]);
    });

    it("a file absent at open that another CoCalc tab created is saved over without asking", async () => {
      const { fs, actions } = await openedFromLiveHistory({});
      const theirs = serialize(notebook("another tab's first save"));
      fs.files["hw/a.ipynb"] = theirs;
      actions.getIpynbSaves.mockReturnValue([
        { sha1: sha1(theirs), sha256: sha256(theirs), savedAt: Date.now() },
      ]);
      actions.editLive("mine");
      await actions.saveIpynb();
      expect(fs.files["hw/a.ipynb"]).toContain("mine");
      expect(conflictShown(actions)).toBe(false);
    }, 20000);
  });
});
