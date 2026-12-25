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
  r2,
  read,
  running,
  work,
} from "./cloud-home/__tests__/fake-worker";
import { elapse } from "./cloud-home/__tests__/fake-vm";
import { updateComputeVm } from "./db";

describe("the worker is lost before any step", () => {
  it("of a stop", async () => {
    const steps = await atEveryStep(
      async () => await running("a"),
      async (vm) => await ask(vm, "stopped"),
      async (vm) => {
        // (a try that was begun is repeated later)
        for (let n = 0; n < 5 && (await read(vm)).state !== "stopped"; n += 1) {
          await work(vm);
          await elapse(vm, 10 * 60_000);
        }
        // (what is still owed then is settled by the next look)
        await work(vm);
        expect((await read(vm)).state).toBe("stopped");
        expect(r2.files).toEqual(["a"]);
        expect(cloud.machines.size + cloud.disks.size).toBe(0);
        expect(cloud.made).toHaveLength(1);
        expect(await charges(vm)).toEqual(["running", "stopped..."]);
      },
    );
    expect(steps).toBeGreaterThan(10);
  }, 300_000);

  it("of a delete", async () => {
    const steps = await atEveryStep(
      async () => await running("a"),
      async (vm) => {
        await updateComputeVm(vm.id, {
          desired_state: "deleted",
          state: "deleting",
        });
      },
      async (vm) => {
        // (a try that was begun is repeated later)
        for (let n = 0; n < 5 && !(await read(vm)).deleted_at; n += 1) {
          await work(vm, "delete");
          await elapse(vm, 10 * 60_000);
        }
        expect((await read(vm)).deleted_at).toBeTruthy();
        expect(r2.files).toEqual(["a"]);
        expect(cloud.machines.size + cloud.disks.size).toBe(0);
        expect(cloud.made).toHaveLength(1);
        expect((await charges(vm)).filter((c) => c.endsWith("..."))).toEqual(
          [],
        );
      },
      "delete",
    );
    expect(steps).toBeGreaterThan(10);
  }, 300_000);
});
