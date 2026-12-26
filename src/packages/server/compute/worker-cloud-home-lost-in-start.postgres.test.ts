/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM with a cloud /home whose worker is lost at any point: another one goes on.

import {
  ask,
  atEveryStep,
  charges,
  cloud,
  running,
  server,
  until,
} from "./cloud-home/__tests__/fake-worker";

describe("the worker is lost before any step", () => {
  it("of a start", async () => {
    const steps = await atEveryStep(
      async () => {
        const vm = await running("a");
        await ask(vm, "stopped");
        await until(vm, "stopped");
        return vm;
      },
      async (vm) => await ask(vm, "running"),
      async (vm) => {
        await until(vm, "ready");
        expect(server(vm).files).toEqual(["a"]);
        expect(cloud.machines.size).toBe(1);
        expect(await charges(vm)).toEqual(["running", "stopped", "running..."]);
      },
    );
    expect(steps).toBeGreaterThan(10);
  }, 300_000);
});
