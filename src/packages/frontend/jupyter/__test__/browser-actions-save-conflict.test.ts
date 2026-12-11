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
  const jupyterSaveIpynb = jest.fn(
    async (path: string, ipynb: object, condition?: any) => {
      const current = files[path];
      if (condition?.createOnly && current != null) {
        throw Object.assign(new Error("exists"), {
          code: "ETAG_MISMATCH",
          exists: true,
        });
      }
      if (
        condition?.ifDiskSha256 != null &&
        (current == null || !condition.ifDiskSha256.includes(sha256(current)))
      ) {
        throw Object.assign(new Error("changed on disk"), {
          code: "ETAG_MISMATCH",
          diskSha256: current == null ? undefined : sha256(current),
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
    jupyterSaveIpynb,
    readFile: jest.fn(async (path: string) => {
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
});
