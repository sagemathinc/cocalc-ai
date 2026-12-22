/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Through the notebook's real session, actions and kernel objects; only the
// document's storage is faked.

import { EventEmitter } from "node:events";
import { Map as iMap } from "immutable";

class MockSyncDB extends EventEmitter {
  closed = false;
  ipywidgets_state = new EventEmitter();
  init_ipywidgets = () => {};
  runtime: any = {};
  project_id: string;
  constructor(private opts: any) {
    super();
    this.project_id = opts.project_id;
    syncdbs.push(this);
    this.setMaxListeners(100);
  }
  get_path = () => this.opts.path;
  get_state = () => (this.closed ? "closed" : "ready");
  isReady = () => !this.closed;
  isClosed = () => this.closed;
  get_settings = () => iMap();
  get_doc = () => undefined;
  get = () => ({ size: 1, toJS: () => [], forEach: () => {} }) as any;
  get_one = () => undefined;
  set = () => {};
  commit = () => {};
  save = async () => {};
  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.emit("closed");
  };
}
jest.mock("@cocalc/sync/editor/db/sync", () => ({
  SyncDB: jest.fn().mockImplementation((opts) => new MockSyncDB(opts)),
}));
jest.mock("@cocalc/jupyter/kernel/kernel-data", () => ({
  get_kernel_data: jest.fn(async () => []),
}));

jest.mock("@cocalc/jupyter/redux/runtime-state", () => ({
  ...jest.requireActual("@cocalc/jupyter/redux/runtime-state"),
  openJupyterRuntimeState: async () => undefined,
}));
jest.mock("@cocalc/conat/sync/akv", () => ({
  akv: () => ({ close: () => {} }),
}));

// (the test setup has already loaded the real modules)
jest.resetModules();
const { getKernelStatus, haltKernelIf, start, stop } =
  require("@cocalc/jupyter/control") as typeof import("@cocalc/jupyter/control");
const { getJupyterRedux, kernels } = {
  ...(require("@cocalc/jupyter/kernel") as typeof import("@cocalc/jupyter/kernel")),
  ...(require("@cocalc/jupyter/kernel/kernels") as typeof import("@cocalc/jupyter/kernel/kernels")),
};

const path = "/home/user/halt-if.ipynb";
const syncdbs: MockSyncDB[] = [];
const client = {
  is_project: () => true,
  is_browser: () => false,
  is_compute_server: () => false,
  dbg: () => () => {},
  conat: () => ({}),
};

/** the notebook is open, with this kernel chosen */
async function choose(kernel: string) {
  const { actions } = await getJupyterRedux(syncdbs[0] as any);
  actions.setState({ kernel });
  actions.ensureKernelIsReady();
  const { identity } = await getKernelStatus({ path });
  return { identity: identity!, kernel: actions.jupyter_kernel! };
}

beforeEach(async () => {
  await start({ path, project_id: "p", client: client as any, fs: {} as any });
});
afterEach(() => {
  stop({ path });
  syncdbs.length = 0;
});

it("halts the kernel whose identity the status gave out", async () => {
  const old = await choose("reflect-vm");
  const meant = { path, identity: old.identity, kernel: "reflect-vm" };
  await expect(haltKernelIf(meant)).resolves.toEqual({ halted: true });
  expect(old.kernel.isClosed()).toBe(true);
  // the notebook's next kernel is another one
  await expect(haltKernelIf(meant)).resolves.toEqual({ halted: false });
  const next = await choose("reflect-vm");
  expect(next.identity).not.toBe(old.identity);
  await expect(haltKernelIf(meant)).resolves.toEqual({ halted: false });
  expect(next.kernel.isClosed()).toBe(false);
});

it("does nothing to another kernel chosen since, for another target, or when the notebook isn't open", async () => {
  const old = await choose("reflect-vm");
  const local = await choose("python3");
  for (const [identity, kernel] of [
    [old.identity, "reflect-vm"],
    [old.identity, "python3"],
    [local.identity, "reflect-vm"],
  ]) {
    await expect(haltKernelIf({ path, identity, kernel })).resolves.toEqual({
      halted: false,
    });
  }
  expect(local.kernel.isClosed()).toBe(false);
  stop({ path });
  await expect(
    haltKernelIf({ path, identity: local.identity, kernel: "python3" }),
  ).resolves.toEqual({ halted: false });
});

it("means the kernel of the open notebook, as the status does, not one that another object holds for the path", async () => {
  const current = await choose("reflect-vm");
  // the registry of kernel objects by path moves on to another object
  kernels.delete(path);
  expect((await getKernelStatus({ path })).identity).toBe(current.identity);
  await expect(
    haltKernelIf({
      path,
      identity: current.identity,
      kernel: "reflect-vm",
    }),
  ).resolves.toEqual({ halted: true });
});
