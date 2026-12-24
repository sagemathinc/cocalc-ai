/** @jest-environment jsdom */

// A customer report: while a notebook's initial load from
// its .ipynb was still pending, an autosave wrote the empty live notebook over
// the file (a 99-byte save), and the editable preview let a user's typing
// become the notebook's only cell.  Neither may happen before the initial
// source has settled.

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {},
}));

jest.mock("../widgets/frame/relay", () => ({
  WidgetRelay: class WidgetRelay {},
}));

import { JupyterActions } from "../browser-actions";

function createActions({
  realSetToIpynb = false,
}: { realSetToIpynb?: boolean } = {}) {
  const actions: any = new JupyterActions("jupyter-initial-load-guard-test", {
    getStore: jest.fn(() => undefined),
    removeActions: jest.fn(),
  } as any);
  actions._state = "ready";
  actions.path = "lab.ipynb";
  actions.isClosed = jest.fn(() => actions._state === "closed");
  actions.runDebug = jest.fn();
  if (!realSetToIpynb) {
    actions.setToIpynb = jest.fn(async () => {});
  }
  actions.refreshKernelStatus = jest.fn(async () => {});
  const state: Record<string, any> = {};
  actions.store = {
    emit: jest.fn(),
    get: jest.fn((key: string) => state[key]),
  };
  actions.setState = jest.fn((obj: Record<string, any>) => {
    Object.assign(state, obj);
  });
  actions.set_cm_options = jest.fn();
  return actions;
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("Jupyter browser actions before the initial load settles", () => {
  it("does not save the live notebook to disk until the initial source settled", async () => {
    const actions = createActions();
    const jupyterSaveIpynb = jest.fn(async () => ({
      bytes: 99,
      converted: false,
      ipynb: { cells: [] },
    }));
    actions.syncdb = {
      fs: { jupyterSaveIpynb },
      get_state: () => "ready",
      has_uncommitted_changes: () => false,
      newestVersion: () => "v1",
    };
    actions.toIpynb = jest.fn(async () => ({ cells: [] }));
    // what the initial source found on disk (see the conditional save)
    actions.ipynbDiskState = { sha256: "a".repeat(64) };
    // A metadata patch (e.g. a presence heartbeat) marked the notebook dirty.
    actions.hasUnsavedChanges = true;

    const saving = actions.saveIpynb();
    await flush();
    expect(jupyterSaveIpynb).not.toHaveBeenCalled();

    // Once the file has been loaded, the save writes what was loaded.
    actions.settleInitialSource();
    await saving;
    expect(jupyterSaveIpynb).toHaveBeenCalledTimes(1);
  });

  it("keeps the notebook read-only until the initial source settled", () => {
    const actions = createActions();
    actions.syncdb = { is_read_only: () => false };

    actions.sync_read_only();
    expect(actions.store.get("read_only")).toBe(true);

    actions.settleInitialSource();
    expect(actions.store.get("read_only")).toBe(false);
  });

  it("stays read-only after settling when the document itself is read-only", () => {
    const actions = createActions();
    actions.syncdb = { is_read_only: () => true };
    actions.settleInitialSource();
    expect(actions.store.get("read_only")).toBe(true);
  });

  describe("initial loads into an empty notebook (a doubled notebook, a customer report)", () => {
    function hydrationActions({
      peerCellsAfterImport,
    }: {
      peerCellsAfterImport: boolean;
    }) {
      const actions = createActions();
      actions.settleInitialSource = jest.fn();
      let liveCell: any = null;
      const jupyterImportIpynb = jest.fn(async (ipynb) => {
        // While this client's import RPC is in flight, another client loads
        // the same file into the live notebook.
        if (peerCellsAfterImport) liveCell = { type: "cell", id: "peer" };
        return { ipynb };
      });
      actions.syncdb = {
        fs: { jupyterImportIpynb },
        get_one: jest.fn(() => liveCell),
        has_uncommitted_changes: () => false,
        newestVersion: () => "v1",
      };
      actions.diskIsIpynbSave = jest.fn(async () => false);
      actions.markIpynbSaved = jest.fn();
      return actions;
    }
    const diskRead = {
      bytes: 100,
      text: "{}",
      ipynb: { cells: [{ cell_type: "code", source: "1" }] },
    };

    it("does not replace another client's load, or edits made since, with an older read", async () => {
      // A and B both found the notebook empty.  While B's import runs, A
      // loads the file and the user edits it there; B must keep that.
      const actions = hydrationActions({ peerCellsAfterImport: true });
      await actions.watchLoadFromDisk({
        diskRead,
        initial: true,
        intoEmptyRtc: true,
      });
      expect(actions.setToIpynb).not.toHaveBeenCalled();
    });

    it("clears the deleted flag when another client's load completes the initial load", async () => {
      const actions = hydrationActions({ peerCellsAfterImport: false });
      actions.isIpynbDeleted = true; // a previous attempt failed
      actions.syncdb.get_one = jest.fn(() => ({ type: "cell", id: "peer" }));
      await actions.watchLoadFromDisk({
        diskRead,
        initial: true,
        intoEmptyRtc: true,
      });
      expect(actions.setToIpynb).not.toHaveBeenCalled();
      expect(actions.isIpynbDeleted).toBe(false);
    });

    it("imports when nobody else loaded the notebook", async () => {
      const actions = hydrationActions({ peerCellsAfterImport: false });
      await actions.watchLoadFromDisk({
        diskRead,
        initial: true,
        intoEmptyRtc: true,
      });
      expect(actions.setToIpynb).toHaveBeenCalledTimes(1);
    });

    it("loads an empty notebook with the same cell ids in every client", async () => {
      const actions = hydrationActions({ peerCellsAfterImport: false });
      await actions.watchLoadFromDisk({
        diskRead,
        initial: true,
        intoEmptyRtc: true,
      });
      const [ipynb] = actions.setToIpynb.mock.calls[0];
      expect(typeof ipynb.cells[0].id).toBe("string");
      expect(ipynb.cells[0].id.length).toBeGreaterThan(0);
    });

    it("still imports a file newer than a live notebook that has cells", async () => {
      const actions = hydrationActions({ peerCellsAfterImport: true });
      await actions.watchLoadFromDisk({ diskRead, initial: true });
      expect(actions.setToIpynb).toHaveBeenCalledTimes(1);
    });
  });

  describe("the raw JSON editor before the initial load settles", () => {
    it("ignores a raw edit, so it cannot pass for another client's load", async () => {
      const actions = createActions();
      actions.settleInitialSource = jest.fn();
      let liveCell: any = null;
      // A raw edit would replace the cells through setToIpynb.
      actions.setToIpynb = jest.fn(async () => {
        liveCell = { type: "cell", id: "raw-edit" };
      });
      const jupyterImportIpynb = jest.fn(async (ipynb) => {
        // While the slow initial import runs, the user edits the raw JSON.
        if (jupyterImportIpynb.mock.calls.length === 1) {
          await actions.setIpynbFromRawEditor({ cells: [{ source: "typed" }] });
        }
        return { ipynb };
      });
      actions.syncdb = {
        fs: { jupyterImportIpynb },
        get_one: jest.fn(() => liveCell),
        has_uncommitted_changes: () => false,
        newestVersion: () => "v1",
      };
      actions.diskIsIpynbSave = jest.fn(async () => false);
      actions.markIpynbSaved = jest.fn();

      await actions.watchLoadFromDisk({
        diskRead: {
          bytes: 100,
          text: "{}",
          ipynb: { cells: [{ cell_type: "code", source: "from disk" }] },
        },
        initial: true,
        intoEmptyRtc: true,
      });

      // Only the load from disk replaced the cells; the raw edit did not.
      expect(actions.setToIpynb).toHaveBeenCalledTimes(1);
      const [ipynb] = actions.setToIpynb.mock.calls[0];
      expect(ipynb.cells[0].source).toBe("from disk");
    });

    it("applies raw edits once settled, unless read-only", async () => {
      const actions = createActions();
      const jupyterImportIpynb = jest.fn(async (ipynb) => ({ ipynb }));
      actions.syncdb = {
        fs: { jupyterImportIpynb },
        is_read_only: () => false,
      };
      actions.settleInitialSource();
      await actions.setIpynbFromRawEditor({ cells: [] });
      expect(actions.setToIpynb).toHaveBeenCalledTimes(1);

      actions.setState({ read_only: true });
      await actions.setIpynbFromRawEditor({ cells: [] });
      expect(actions.setToIpynb).toHaveBeenCalledTimes(1);
    });
  });

  describe("a program adds cells to the file of an open notebook", () => {
    // What one tab writes to the live notebook, which has these cells.
    const load = async (liveIds: string[], cells: object[], opts = {}) => {
      const actions = createActions({ realSetToIpynb: true });
      const written: any[] = [];
      actions.store.get_cell_list = () => ({ toJS: () => liveIds });
      actions.clear_all_runtime_cell_state = jest.fn();
      actions.ensure_backend_kernel_setup = jest.fn();
      actions.syncdb = {
        fs: { jupyterImportIpynb: jest.fn(async (ipynb) => ({ ipynb })) },
        get_one: jest.fn(() => ({ type: "cell" })),
        delete: jest.fn(),
        set: jest.fn((obj) => {
          if (obj.type === "cell") written.push(obj);
        }),
        commit: jest.fn(),
        save: jest.fn(async () => {}),
        has_uncommitted_changes: () => false,
        newestVersion: () => "v1",
      };
      actions.diskContentMatchesRtc = jest.fn(async (diskRead) => ({
        matches: false,
        diskRead,
      }));
      actions.diskIsIpynbSave = jest.fn(async () => false);
      actions.markIpynbSaved = jest.fn();
      await actions.watchLoadFromDisk({
        diskRead: {
          bytes: 100,
          text: "{}",
          ipynb: { nbformat: 4, nbformat_minor: 4, metadata: {}, cells },
        },
        ...opts,
      });
      return written.map(({ id, input }) => [id, input]);
    };
    const cell = (source: string, id?: string) => ({
      cell_type: "code",
      metadata: {},
      outputs: [],
      source,
      ...(id != null ? { id } : {}),
    });

    it.each([
      ["while it is open", {}],
      ["before it is opened", { initial: true }],
    ])("they get the same ids in every tab: %s", async (_when, opts) => {
      const file = [cell("1"), cell("2"), cell("new"), cell("new")];
      const a = await load(["one", "two"], file, opts);
      const b = await load(["one", "two"], file, opts);
      expect(a).toEqual(b);
      expect(a.map(([, input]) => input)).toEqual(["1", "2", "new", "new"]);
      // the cells that were there keep their ids
      expect(a.slice(0, 2).map(([id]) => id)).toEqual(["one", "two"]);
      expect(new Set(a.map(([id]) => id)).size).toBe(4);
    });

    it("ids in the file are kept, wherever the new cell is", async () => {
      const cells = await load(
        ["one", "two"],
        [cell("1", "one"), cell("new"), cell("2", "two")],
      );
      expect(cells[0]).toEqual(["one", "1"]);
      expect(cells[2]).toEqual(["two", "2"]);
      expect(cells).toEqual(
        await load(
          ["one", "two"],
          [cell("1", "one"), cell("new"), cell("2", "two")],
        ),
      );
    });

    it("an added cell keeps its id when the file changes again", async () => {
      const file = [cell("1"), cell("new")];
      const first = (await load(["one"], file)).map(([id]) => id);
      const again = await load(first, [...file, cell("newer")]);
      expect(again.slice(0, 2).map(([id]) => id)).toEqual(first);
      expect(new Set(again.map(([id]) => id)).size).toBe(3);
    });
  });

  it("does not undo or redo before the initial source settled", () => {
    const actions = createActions();
    const undo = jest.fn();
    const redo = jest.fn();
    actions.syncdb = {
      isReady: () => true,
      is_read_only: () => false,
      undo,
      redo,
    };
    actions.sync_read_only();
    expect(actions.undo()).toBe(false);
    expect(actions.redo()).toBe(false);
    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();

    actions.settleInitialSource();
    expect(actions.undo()).toBe(true);
    expect(actions.redo()).toBe(true);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(1);
  });

  it("does not change a cell id while read-only", () => {
    const actions = createActions();
    const del = jest.fn();
    const set = jest.fn();
    actions.syncdb = { delete: del, set, is_read_only: () => false };
    actions.store.getIn = jest.fn(() => ({
      toJS: () => ({ id: "a", type: "cell" }),
    }));
    actions.sync_read_only();
    actions.setCellId("a", "b");
    expect(del).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it("does not apply an older read when another client loads during setToIpynb's own async step", async () => {
    const actions = createActions({ realSetToIpynb: true });
    actions.settleInitialSource = jest.fn();
    let liveCell: any = null;
    let resumePrepare!: () => void;
    actions.prepareIpynbForSyncdoc = jest.fn(
      (ipynb: any) =>
        new Promise((resolve) => {
          resumePrepare = () => resolve(ipynb);
        }),
    );
    const syncdbDelete = jest.fn();
    const syncdbSet = jest.fn();
    actions.syncdb = {
      fs: { jupyterImportIpynb: jest.fn(async (ipynb) => ({ ipynb })) },
      get_one: jest.fn(() => liveCell),
      delete: syncdbDelete,
      set: syncdbSet,
      commit: jest.fn(),
      save: jest.fn(async () => {}),
      has_uncommitted_changes: () => false,
      newestVersion: () => "v1",
    };
    actions.diskIsIpynbSave = jest.fn(async () => false);
    actions.markIpynbSaved = jest.fn();

    const loading = actions.watchLoadFromDisk({
      diskRead: {
        bytes: 100,
        text: "{}",
        ipynb: { cells: [{ cell_type: "code", source: "from disk" }] },
      },
      initial: true,
      intoEmptyRtc: true,
    });
    // The outer checks passed; setToIpynb is in its attachment step.
    await flush();
    expect(actions.prepareIpynbForSyncdoc).toHaveBeenCalledTimes(1);
    // Another client loads the notebook and the user edits it there.
    liveCell = { type: "cell", id: "peer", input: "edited" };
    resumePrepare();
    await loading;

    expect(syncdbDelete).not.toHaveBeenCalled();
    expect(syncdbSet).not.toHaveBeenCalled();
    expect(actions.markIpynbSaved).not.toHaveBeenCalled();
  });
});
