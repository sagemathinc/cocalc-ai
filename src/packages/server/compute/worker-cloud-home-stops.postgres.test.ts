/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM with a cloud /home whose last save can't be made, or not at once.

import { getPool } from "@cocalc/server/test";
import {
  alerts,
  allowBuild,
  r2,
  cloud,
  letIn,
  read,
  work,
  until,
  ask,
  running,
  server,
  charges,
  failing,
  expectLoss,
  shutDown,
  askToDelete,
} from "./cloud-home/__tests__/fake-worker";
import { elapse, volumeOf } from "./cloud-home/__tests__/fake-vm";
import { runCloudHomeSaves } from "./cloud-home/lifecycle";
import {
  cloudHomeStatuses,
  requestCloudHomeSave,
  stopCloudHomeWithoutSave,
} from "./cloud-home/status";
import { updateComputeVm } from "./db";

describe("a stop whose save fails", () => {
  let before = 0;
  /** "a" is saved, and "b" isn't */
  const waiting = async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    await ask(vm, "running");
    await until(vm, "ready");
    server(vm).write("b");
    before = letIn.length;
    r2.say(failing);
    await ask(vm, "stopped");
    await work(vm);
    return vm;
  };

  /** The owner saw when the last good save was, and gives up what came after it. */
  const agree = async (vm: { id: string }) => {
    const row = await read(vm);
    const status = (await cloudHomeStatuses([row])).get(vm.id)!;
    await stopCloudHomeWithoutSave(row, {
      account_id: row.owner_account_id,
      stop_id: status.stop!.id,
      last_good_save_at: new Date(status.last_good_save_at!),
    });
  };

  it("leaves the VM running, with its users let in, until a save succeeds", async () => {
    const vm = await waiting();
    expect(cloud.of(vm)?.status).toBe("running");
    expect(server(vm).quiesced).toBeGreaterThan(0);
    expect(letIn.length).toBeGreaterThan(before);
    expect(await read(vm)).toMatchObject({
      state: "stopping",
      desired_state: "stopped",
    });
    expect((await charges(vm)).slice(2)).toEqual(["running..."]);
    // (no try before its time)
    const { length } = r2.runs;
    await work(vm);
    expect(r2.runs).toHaveLength(length);
    r2.say({});
    await elapse(vm, 60 * 60_000);
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b"]);
    expect((await charges(vm)).slice(2)).toEqual(["running", "stopped..."]);
  });

  it("ends if its owner starts the VM: the same server goes on", async () => {
    const vm = await waiting();
    r2.say({});
    await ask(vm, "running");
    await until(vm, "ready");
    expect(cloud.made).toHaveLength(2);
    expect(server(vm).files).toEqual(["a", "b"]);
    const { stop_instance, restored_instance } = await volumeOf(vm);
    expect(stop_instance).toBeNull();
    expect(restored_instance).toBe(`${vm.id}:g2`);
    expect((await charges(vm)).slice(2)).toEqual(["running..."]);
  });

  it("a start during the last save, once the users are out: gets a new server, with an address of its own", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    server(vm).write("b");
    const { deleteForGood } = cloud;
    cloud.deleteForGood = async (...args) => {
      cloud.deleteForGood = deleteForGood;
      await ask(vm, "running");
      return deleteForGood.apply(cloud, args);
    };
    await until(vm, "ready");
    expect(cloud.made).toHaveLength(2);
    expect(server(vm).files).toEqual(["a", "b"]);
    expect(await read(vm)).toMatchObject({
      public_ip: "192.0.2.2",
      instance_generation: 2,
      error: null,
    });
  });

  it("goes on without a save if its owner agrees to that", async () => {
    const vm = await waiting();
    await agree(vm);
    await until(vm, "stopped");
    expectLoss("b");
    r2.say({});
    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
  });

  it("a start that comes too late, once that was agreed: gets a new server", async () => {
    const vm = await waiting();
    await agree(vm);
    r2.say({});
    // the stop let go of the server, and its worker was lost before it was deleted
    const { deleteForGood } = cloud;
    cloud.deleteForGood = () => {
      throw new Error("the worker is lost");
    };
    await expect(work(vm)).rejects.toThrow("the worker is lost");
    cloud.deleteForGood = deleteForGood;
    expect(cloud.of(vm)).toBeDefined();
    await ask(vm, "running");
    await until(vm, "ready");
    expectLoss("b");
    expect(cloud.made).toHaveLength(3);
    expect(server(vm).files).toEqual(["a"]);
  });
});

describe("nobody pays", () => {
  const spend = async (vm: { id: string }) =>
    await getPool().query(
      "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,1000,'other',NOW())",
      [(await read(vm)).owner_account_id],
    );

  it("a stop saves all the same", async () => {
    const vm = await running("a");
    await spend(vm);
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files).toEqual(["a"]);
  });

  it("a stop whose save fails ends after an hour, without what isn't saved", async () => {
    const vm = await running("a");
    await spend(vm);
    r2.say(failing);
    await ask(vm, "stopped");
    let minutes = 0;
    while ((await read(vm)).state !== "stopped" && minutes < 180) {
      await work(vm);
      await elapse(vm, 5 * 60_000);
      minutes += 5;
    }
    expect(minutes).toBeGreaterThanOrEqual(60);
    expect(minutes).toBeLessThanOrEqual(75);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    expectLoss("a");
  });

  it("a server that its user shut down isn't started for a save", async () => {
    const vm = await running("a");
    await spend(vm);
    cloud.of(vm)!.status = "stopped";
    await ask(vm, "stopped");
    for (let n = 0; n < 30 && (await read(vm)).state !== "stopped"; n += 1) {
      await work(vm);
      await elapse(vm, 5 * 60_000);
    }
    expect((await read(vm)).state).toBe("stopped");
    expect(cloud.calls).not.toContain("start");
    expectLoss("a");
  });
});

describe("a server that was shut down, and has no address on its row", () => {
  it.each(["stopped", "deleted"] as const)(
    "is saved where it is now, when it is to be %s",
    async (state) => {
      const vm = await shutDown();
      if (state === "stopped") await ask(vm, state);
      else await askToDelete(vm);
      await getPool().query(
        "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
        [vm.id],
      );
      await until(vm, state, state === "stopped" ? "stop" : "delete");
      expect(r2.files).toEqual(["a"]);
      expect(cloud.made).toHaveLength(1);
      expect(cloud.machines.size + cloud.disks.size).toBe(0);
    },
  );

  it("lets its users in while the save fails, and its owner can save", async () => {
    const vm = await shutDown();
    r2.say(failing);
    await ask(vm, "stopped");
    await work(vm);
    const before = letIn.length;
    await work(vm);
    expect(letIn.length).toBeGreaterThan(before);
    expect((await read(vm)).public_ip).toBe("192.0.2.1");
    r2.say({});
    await requestCloudHomeSave(await read(vm));
    await runCloudHomeSaves({ look_ms: 50 });
    expect(r2.files).toEqual(["a"]);
  });

  it("another address than expected: the one that the provider says", async () => {
    const vm = await running("a");
    await updateComputeVm(vm.id, { public_ip: "192.0.2.200" });
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files).toEqual(["a"]);
  });

  it("none at all: that is a failed save, and its owner may give it up", async () => {
    const vm = await running("a");
    const { answer } = cloud;
    cloud.answer = (machine) => ({
      ...answer.call(cloud, machine),
      public_ip: null as any,
    });
    await ask(vm, "stopped");
    await work(vm);
    const status = (await cloudHomeStatuses([await read(vm)])).get(vm.id);
    expect(status).toMatchObject({
      why: expect.stringContaining("no address"),
      stop: { fails: true },
    });
    expect(cloud.of(vm)).toBeDefined();
    cloud.answer = answer;
    await elapse(vm, 60 * 60_000);
    await until(vm, "stopped");
    expect(r2.files).toEqual(["a"]);
  });
});

describe("while no build of sb-cloud is allowed", () => {
  const sandbox = process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
  beforeEach(() => (process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = "1"));
  afterEach(() => {
    if (sandbox == null) delete process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED;
    else process.env.COCALC_SB_CLOUD_ALLOW_UNSANDBOXED = sandbox;
  });
  const told = () =>
    alerts.filter((subject) => /can't check what is saved/.test(subject));

  it("a stop waits: nothing is deleted, admins hear of it, and later all is saved", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    await ask(vm, "running");
    await until(vm, "ready");
    server(vm).write("b");
    alerts.length = 0;
    allowBuild(false);
    await ask(vm, "stopped");
    for (let i = 0; i < 7; i++) {
      await work(vm);
      await elapse(vm, 60 * 60_000);
    }
    expect(cloud.of(vm)?.on.files).toEqual(["a", "b"]);
    expect(await read(vm)).toMatchObject({
      state: "stopping",
      desired_state: "stopped",
    });
    expect((await volumeOf(vm)).restored_instance).toBe(`${vm.id}:g2`);
    expect(told()).not.toEqual([]);
    allowBuild(true);
    await elapse(vm, 60 * 60_000);
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b"]);
  });

  it("a stopped VM isn't started, and its files stay as they are", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    allowBuild(false);
    await ask(vm, "running");
    await until(vm, "stopped", "provision");
    expect(cloud.machines.size).toBe(0);
    expect(cloud.made).toHaveLength(1);
    allowBuild(true);
    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
  });
});
