/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM with a cloud /home whose last save can't be made, or not at once.

import { getPool } from "@cocalc/server/test";
import {
  r2,
  cloud,
  letIn,
  alerts,
  read,
  work,
  until,
  ask,
  running,
  server,
  charges,
  failing,
  unanswered,
  expectLoss,
} from "./cloud-home/__tests__/fake-worker";
import { elapse, volumeOf } from "./cloud-home/__tests__/fake-vm";
import { runCloudHomeSaves } from "./cloud-home/lifecycle";
import {
  cloudHomeStatuses,
  requestCloudHomeSave,
  stopCloudHomeWithoutSave,
} from "./cloud-home/status";
import { updateComputeVm } from "./db";
import { alertUnconfirmedComputeStops } from "./worker";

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
  /** Its user shut it down, and one look, before anybody asked for a stop, has seen it. */
  const shutDown = async () => {
    const vm = await running("a");
    cloud.of(vm)!.status = "stopped";
    await work(vm);
    expect((await read(vm)).public_ip).toBeNull();
    return vm;
  };

  it.each(["stopped", "deleted"] as const)(
    "is saved where it is now, when it is to be %s",
    async (state) => {
      const vm = await shutDown();
      if (state === "stopped") await ask(vm, state);
      else {
        await updateComputeVm(vm.id, {
          desired_state: state,
          state: "deleting",
        });
      }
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

describe("admins are told of a stop that isn't confirmed for an hour", () => {
  /** The worker's look and its maintenance pass, every 5 minutes. */
  const pass = async (vm: { id: string }, minutes: number) => {
    for (let n = 0; n < minutes; n += 5) {
      await work(vm).catch(() => {});
      await alertUnconfirmedComputeStops();
      await elapse(vm, 5 * 60_000);
      await getPool().query(
        `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{unconfirmed_stop,since}',
           to_jsonb((metadata#>>'{unconfirmed_stop,since}')::timestamptz - interval '5 minutes'))
          WHERE id=$1 AND metadata ? 'unconfirmed_stop'`,
        [vm.id],
      );
    }
    const alerts = (await read(vm)).metadata.pending_alerts ?? [];
    return alerts.filter(({ subject }: any) => /not confirmed/.test(subject));
  };

  it("if it doesn't get as far as the last save, though /home was saved before", async () => {
    const vm = await running("a");
    await elapse(vm, 24 * 60 * 60_000);
    await runCloudHomeSaves({ look_ms: 50 });
    unanswered.add(vm.id);
    await ask(vm, "stopped");
    expect(await pass(vm, 50)).toEqual([]);
    expect(await pass(vm, 25)).toHaveLength(1);
    expect((await volumeOf(vm)).stop_instance).toBeNull();
  });

  it("if the last save has begun, and every look after it fails", async () => {
    const vm = await running("a");
    r2.say(failing);
    await ask(vm, "stopped");
    expect(await pass(vm, 90)).toEqual([]);
    unanswered.add(vm.id);
    expect(await pass(vm, 50)).toEqual([]);
    expect(await pass(vm, 25)).toHaveLength(1);
  });

  it("if /home is saved, and the server can't be deleted", async () => {
    const vm = await running("a");
    const { deleteForGood } = cloud;
    cloud.deleteForGood = () => {
      throw new Error("the server still exists");
    };
    await ask(vm, "stopped");
    expect(await pass(vm, 50)).toEqual([]);
    expect(await pass(vm, 25)).toHaveLength(1);
    expect(r2.files).toEqual(["a"]);
    cloud.deleteForGood = deleteForGood;
    await until(vm, "stopped", "reconcile");
  });

  it("not while it waits for that save", async () => {
    const vm = await running("a");
    r2.say(failing);
    await ask(vm, "stopped");
    expect(await pass(vm, 180)).toEqual([]);
    // (that is told by itself: cloud-home/notices.ts)
    const status = (await cloudHomeStatuses([await read(vm)])).get(vm.id);
    expect(status).toMatchObject({ lasting: true, stop: { fails: true } });
    r2.say({});
    await elapse(vm, 60 * 60_000);
    await until(vm, "stopped");
  });

  it("nor during one that takes long", async () => {
    const vm = await running("a");
    r2.say({ push: { sleep: 3 } });
    await ask(vm, "stopped");
    const timers = jest.spyOn(globalThis, "setInterval");
    const stopping = until(vm, "stopped");
    while (!r2.runs.some(({ op }) => op === "push")) {
      await new Promise((done) => setTimeout(done, 50));
    }
    const [goesOn] = timers.mock.calls.find(([, ms]) => ms === 10 * 60_000)!;
    timers.mockRestore();
    await getPool().query(
      `UPDATE compute_vms SET metadata=metadata ||
         jsonb_build_object('unconfirmed_stop', jsonb_build_object('since', NOW() - interval '59 minutes'))
        WHERE id=$1`,
      [vm.id],
    );
    goesOn();
    const since = async () =>
      Date.parse((await read(vm)).metadata.unconfirmed_stop.since);
    for (let n = 0; n < 20 && Date.now() - (await since()) > 60_000; n += 1) {
      await new Promise((done) => setTimeout(done, 50));
    }
    expect(Date.now() - (await since())).toBeLessThan(60_000);
    await stopping;
  });
});
