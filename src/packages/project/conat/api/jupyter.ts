export { jupyter_strip_notebook as stripNotebook } from "@cocalc/jupyter/nbgrader/jupyter-parse";
export { jupyter_run_notebook as runNotebook } from "@cocalc/jupyter/nbgrader/jupyter-run";
export { nbconvert } from "../../jupyter/convert";
export { formatString } from "../../formatters";
export { logo as kernelLogo } from "@cocalc/jupyter/kernel/logo";
export { get_kernel_data as kernels } from "@cocalc/jupyter/kernel/kernel-data";
import { getClient } from "@cocalc/project/client";
import { project_id } from "@cocalc/project/data";
import * as control from "@cocalc/jupyter/control";
import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import { type ServerSocket } from "@cocalc/conat/socket";
import type { JupyterSaveOptions } from "@cocalc/conat/project/api/jupyter";
import {
  restartHistoryFromIpynb as restartHistory,
  seedOversizedHistory as seedHistory,
} from "@cocalc/jupyter/history-restart";
import { SyncClient } from "@cocalc/conat/sync-doc/sync-client";

let fs: SandboxedFilesystem | null = null;
function projectFs(): SandboxedFilesystem {
  fs ??= new SandboxedFilesystem(process.env.HOME ?? "/tmp", {
    unsafeMode: true,
    // Workspace processes use a real directory as HOME while notebook paths
    // retain the canonical home advertised to clients.
    homeAliases: process.env.COCALC_RUNTIME_HOME
      ? [process.env.COCALC_RUNTIME_HOME]
      : undefined,
  });
  return fs;
}

export async function start(path: string) {
  if (control.isRunning(path)) {
    return;
  }
  await control.start({
    project_id,
    path,
    client: getClient(),
    fs: projectFs(),
  });
}

// Not start(): the notebook's history cannot load, and this never needs it.
export async function restartHistoryFromIpynb(opts: {
  path: string;
  epoch: number;
  revision: { seq: number; count: number };
}) {
  return await restartHistory({
    ...opts,
    project_id,
    client: getClient().conat(),
    fs: control.createJupyterSyncFilesystem(projectFs()),
  });
}

// IMPORTANT: run is NOT used directly by the API, but instead by packages/project/conat/jupyter.ts
// It is convenient to have it here so it can call start above, etc.  The reason is because
// this returns an async iterator managed using a dedicated socket, and the api is request/response,
// so it can't just be part of the normal api.
export async function run(opts: {
  path: string;
  cells: { id: string; input: string }[];
  socket: ServerSocket;
}) {
  await start(opts.path);
  return await control.run(opts);
}

export async function stop(path: string) {
  await control.stop({ path });
}

export async function getKernelStatus(opts: { path: string }) {
  return await control.getKernelStatus(opts);
}

export async function save(opts: JupyterSaveOptions) {
  await start(opts.path);
  await control.save(opts);
}

export async function load(opts: { path: string }) {
  await start(opts.path);
  await control.load(opts);
}

export async function set(opts: { path: string; ipynb: object }) {
  await start(opts.path);
  await control.set(opts);
}

export async function introspect(opts) {
  await start(opts.path);
  return await control.introspect(opts);
}

export async function complete(opts) {
  await start(opts.path);
  return await control.complete(opts);
}

export async function getConnectionFile(opts) {
  await start(opts.path);
  return await control.getConnectionFile(opts);
}

export async function signal(opts) {
  if (!control.isRunning(opts.path)) {
    return;
  }
  return await control.signal(opts);
}

// (never starts anything)
export async function haltKernelIf(opts: {
  path: string;
  identity: string;
  kernel: string;
}) {
  return await control.haltKernelIf(opts);
}

export async function sendCommMessageToKernel(opts) {
  await start(opts.path);
  await control.sendCommMessageToKernel(opts);
}

export async function ipywidgetsGetBuffer(opts) {
  await start(opts.path);
  return await control.ipywidgetsGetBuffer(opts);
}

import apiExecute from "@cocalc/jupyter/stateless-api/execute";
export { apiExecute };

// The live-writer seed (option A): only from a notebook this backend has open
// and ready; never starts one.
// One SyncClient per request, released however the request ends: each
// listens to the long-lived conat client until released (LIMIT-H1B3C-1).
export async function seedOversizedHistory(opts: {
  path: string;
  epoch: number;
  oversizedSeq: number;
}) {
  const syncClient = new SyncClient(getClient().conat());
  try {
    return await seedHistory({
      ...opts,
      project_id,
      syncdbOf: (path) => control.liveSyncdb(path),
      syncClient,
    });
  } finally {
    syncClient.release();
  }
}
