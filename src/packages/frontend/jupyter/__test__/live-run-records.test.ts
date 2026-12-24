/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** @jest-environment jsdom */

/*
The project keeps each batch of output of a run in a record of its own, and
drops the oldest ones of a very long run.
*/

import { Map } from "immutable";
import {
  jupyterLiveRunKey,
  jupyterLiveRuns,
  JupyterLiveRunWriter,
} from "@cocalc/conat/project/jupyter/live-run";

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      registerReconnectResource: jest.fn(() => ({
        requestReconnect: jest.fn(),
        close: jest.fn(),
      })),
      projectConat: jest.fn(),
    },
  },
}));

jest.mock("@cocalc/conat/project/jupyter/run-code", () => ({
  jupyterClient: jest.fn(),
}));

jest.mock("../widgets/frame/relay", () => ({
  WidgetRelay: class WidgetRelay {},
}));

import { JupyterActions } from "../browser-actions";

const path = "notebook.ipynb";
const run = { path, run_id: "run-1" };

function makeActions() {
  let state = Map<string, any>({
    runCellOverlays: Map({ c1: Map({ state: "busy", start: 1 }) }),
    cells: Map({ c1: Map({ id: "c1", state: "busy", start: 1 }) }),
  });
  const actions: any = new JupyterActions("jupyter-test", {
    getStore: jest.fn(() => undefined),
    removeActions: jest.fn(),
  } as any);
  actions._state = "ready";
  actions.liveRunPath = path;
  actions.runDebug = jest.fn();
  actions.store = {
    get: (key: string) => state.get(key),
    getIn: (path: string[]) => state.getIn(path),
    setState: (obj: any) => {
      state = state.merge(obj);
    },
  };
  const records: Record<string, any> = {};
  actions.liveRunStore = {
    getAll: () => ({ ...records }),
    get: (key: string) => records[key],
    set: (key: string, value: any) => {
      records[key] = value;
    },
    delete: (key: string) => {
      delete records[key];
    },
    has: (key: string) => records[key] !== undefined,
    on: () => {},
  };
  actions.refreshKernelStatus = jest.fn(async () => {});
  actions.scheduleKernelStatusRefresh = jest.fn();
  actions.clearStaleActiveRuntimeCellState = jest.fn();
  actions.get_runtime_setting = (key: string) =>
    key === "backend_state" ? "off" : "idle";
  // the outputs that get to the cells, in order
  const shown: string[] = [];
  actions.processOrderedSharedLiveRunBatch = (batch: any) => {
    shown.push(...batch.mesgs.map(({ content }) => content.text));
  };
  const write = (n: number, limits?: object) => {
    const writer = new JupyterLiveRunWriter(actions.liveRunStore, run, limits);
    for (let i = 1; i <= n; i++) {
      writer.add([{ id: "c1", run_id: run.run_id, content: { text: `${i}` } }]);
    }
    return writer;
  };
  const isBusy = () => state.get("runCellOverlays").has("c1");
  return { actions, records, shown, write, isBusy };
}

describe("output of a run that is kept in several records", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("is shown in order, and only once", async () => {
    const { actions, shown, write } = makeActions();
    const writer = write(12);
    await actions.replaySharedLiveRuns();
    const all = Array.from({ length: 12 }, (_, i) => `${i + 1}`);
    expect(shown).toEqual(all);
    writer.add([{ id: "c1", run_id: run.run_id, content: { text: "13" } }]);
    await actions.replaySharedLiveRuns();
    expect(shown).toEqual([...all, "13"]);
  });

  it("fills a gap", async () => {
    const { actions, shown, write } = makeActions();
    const writer = write(4);
    const last = writer.add([
      { id: "c1", run_id: run.run_id, content: { text: "5" } },
    ]);
    actions.processSharedLiveRunBatch(last, "live");
    expect(shown).toEqual([]);
    await actions.repairLiveRunGap(run.run_id);
    expect(shown).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("is taken from the notebook if some of it is not kept anymore", async () => {
    const { actions, shown, write, isBusy } = makeActions();
    actions.requireLiveRunCompletionReplay(run.run_id, ["c1"]);
    write(10, { maxBatches: 3 });
    await actions.replaySharedLiveRuns();
    expect(shown).toEqual([]);
    expect(isBusy()).toBe(false);
    expect(actions.hasCompletedLiveRunId(run.run_id)).toBe(true);
    expect(actions.liveRunsAwaitingEnd().size).toBe(0);
  });

  it("goes on if this tab has all that was dropped", async () => {
    const { actions, shown, write } = makeActions();
    const writer = write(3, { maxBatches: 3 });
    await actions.replaySharedLiveRuns();
    writer.add([{ id: "c1", run_id: run.run_id, content: { text: "4" } }]);
    await actions.replaySharedLiveRuns();
    expect(shown).toEqual(["1", "2", "3", "4"]);
    expect(actions.hasCompletedLiveRunId(run.run_id)).toBe(false);
  });

  it("doesn't end a run that this tab gets directly", async () => {
    const { actions, write, isBusy } = makeActions();
    actions.localRunIds.add(run.run_id);
    write(10, { maxBatches: 3 });
    await actions.replaySharedLiveRuns();
    expect(isBusy()).toBe(true);
    expect(actions.hasCompletedLiveRunId(run.run_id)).toBe(false);
  });

  it("is gone when nobody will finish the run", async () => {
    const now = Date.now();
    const { actions, records, write } = makeActions();
    write(5);
    // each batch, a head, and one record for older pages
    expect(Object.keys(records).length).toBe(7);
    expect(records[jupyterLiveRunKey(run)]).toBeDefined();
    jest.spyOn(Date, "now").mockImplementation(() => now + 60 * 60 * 1000);
    await actions.replaySharedLiveRuns();
    expect(records[jupyterLiveRunKey(run)]).toBeUndefined();
    expect(jupyterLiveRuns(records)).toEqual([]);
  });
});
