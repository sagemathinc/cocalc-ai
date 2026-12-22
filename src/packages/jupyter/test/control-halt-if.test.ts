/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { haltKernelIf } from "@cocalc/jupyter/control";
import { JupyterKernel } from "@cocalc/jupyter/kernel/kernel";

const path = "/home/user/halt-if.ipynb";
const open: JupyterKernel[] = [];

function kernel(name: string) {
  const k = new JupyterKernel(name, path, undefined, undefined);
  open.push(k);
  return k;
}

afterEach(async () => {
  for (const k of open.splice(0)) {
    k.close();
    await k.waitUntilClosed();
  }
});

it("halts the kernel that is meant", async () => {
  const old = kernel("reflect-vm");
  await expect(
    haltKernelIf({ path, identity: old.identity, kernel: "reflect-vm" }),
  ).resolves.toEqual({ halted: true });
  expect(old.isClosed()).toBe(true);
  // (once)
  await expect(
    haltKernelIf({ path, identity: old.identity, kernel: "reflect-vm" }),
  ).resolves.toEqual({ halted: false });
});

it("does nothing to a kernel started since, also a local one, or without a kernel", async () => {
  await expect(
    haltKernelIf({ path, identity: "x", kernel: "reflect-vm" }),
  ).resolves.toEqual({ halted: false });
  const old = kernel("reflect-vm");
  // another browser restarted it, then chose a local kernel
  for (const name of ["reflect-vm", "python3"]) {
    const current = kernel(name);
    for (const target of ["reflect-vm", name]) {
      await expect(
        haltKernelIf({ path, identity: old.identity, kernel: target }),
      ).resolves.toEqual({ halted: false });
    }
    // the right identity, but of a kernel that is not the target's
    await expect(
      haltKernelIf({ path, identity: current.identity, kernel: "reflect-x" }),
    ).resolves.toEqual({ halted: false });
    expect(current.isClosed()).toBe(false);
  }
});
