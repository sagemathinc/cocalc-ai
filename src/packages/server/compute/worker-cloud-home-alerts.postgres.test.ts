/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stop or a delete of a VM with a cloud /home that hangs: who is told, and when.

import { getPool } from "@cocalc/server/test";
import {
  r2,
  cloud,
  read,
  work,
  until,
  ask,
  running,
  failing,
  loseStartAnswer,
  unanswered,
  unknownPayers,
  shutDown,
  askToDelete,
} from "./cloud-home/__tests__/fake-worker";
import { elapse, volumeOf } from "./cloud-home/__tests__/fake-vm";
import { runCloudHomeSaves } from "./cloud-home/lifecycle";
import { cloudHomeStatuses } from "./cloud-home/status";
import { deleteCanBeCancelled, unconfirmedDelete } from "./contract";
import { updateComputeVm } from "./db";
import { alertUnconfirmedComputeStops } from "./worker";

/** Its time is over. */
const expire = async (vm: { id: string }) =>
  await updateComputeVm(vm.id, { expires_at: new Date(Date.now() - 1000) });

describe("admins are told of a stop that isn't confirmed for an hour", () => {
  /** The worker's look and its maintenance pass, every 5 minutes. */
  const pass = async (vm: { id: string }, minutes: number, action?: string) => {
    for (let n = 0; n < minutes; n += 5) {
      await work(vm, action).catch(() => {});
      await alertUnconfirmedComputeStops();
      await elapse(vm, 5 * 60_000);
      for (const note of ["unconfirmed_stop", "unconfirmed_delete"]) {
        await getPool().query(
          `UPDATE compute_vms SET metadata=jsonb_set(metadata,ARRAY[$2,'since'],
             to_jsonb((metadata#>>ARRAY[$2,'since'])::timestamptz - interval '5 minutes'))
            WHERE id=$1 AND metadata ? $2`,
          [vm.id, note],
        );
      }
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

  /** One alert after the hour and none before; it says what is asked for. */
  const oneAlert = async (vm: { id: string }, action?: string) => {
    expect(await pass(vm, 50, action)).toEqual([]);
    const alerts = await pass(vm, 60, action);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toMatch(
      action === "delete"
        ? /is to be deleted\. Before that, its cloud \/home has to be saved/
        : /was asked to stop\. Before that, its cloud \/home has to be saved/,
    );
    expect(cloud.machines.size).toBe(1);
  };

  it("if the server was shut down, and the provider doesn't answer from the first look on", async () => {
    const vm = await shutDown();
    unanswered.add(vm.id);
    await ask(vm, "stopped");
    expect(await pass(vm, 50)).toEqual([]);
    expect(await pass(vm, 60)).toHaveLength(1);
  });

  it.each(["then", "to that start"])(
    "if it was shut down and is started for the save, and the provider doesn't answer %s",
    async (when) => {
      const vm = await shutDown();
      if (when !== "then") loseStartAnswer();
      await ask(vm, "stopped");
      await work(vm).catch(() => {});
      expect(cloud.of(vm)!.status).toBe("running");
      unanswered.add(vm.id);
      await oneAlert(vm);
    },
  );

  it.each([
    ["its owner deletes it and keeps /home", askToDelete],
    ["its time is over", expire],
  ])("if %s, and the provider doesn't answer", async (_, act) => {
    const vm = await running("a");
    unanswered.add(vm.id);
    await act(vm);
    await oneAlert(vm, "delete");
    // (the provider was never asked to delete it, so it didn't refuse)
    const row = await read(vm);
    expect(unconfirmedDelete(row)).toBeUndefined();
    expect(deleteCanBeCancelled(row)).toBe(false);
    unanswered.clear();
    await until(vm, "deleted", "delete");
    expect(r2.files).toEqual(["a"]);
  });

  it.each(["stop", "delete"])(
    "if it was shut down, and nobody knows who pays: %s",
    async (action) => {
      const vm = await shutDown();
      unknownPayers.add((await read(vm)).owner_account_id);
      if (action === "stop") await ask(vm, "stopped");
      else await askToDelete(vm);
      await oneAlert(vm, action === "stop" ? undefined : action);
      expect(cloud.calls).not.toContain("start");
    },
  );

  it("a time that runs already is kept", async () => {
    const vm = await running("a");
    unanswered.add(vm.id);
    await ask(vm, "stopped");
    expect(await pass(vm, 50)).toEqual([]);
    await askToDelete(vm);
    expect(await pass(vm, 25, "delete")).toHaveLength(1);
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

  it("not of a delete that is past that save: it has an alert of its own", async () => {
    const vm = await running("a");
    const { deleteForGood } = cloud;
    cloud.deleteForGood = () => {
      throw new Error("refused");
    };
    cloud.stopFails = true;
    await askToDelete(vm);
    await work(vm, "delete").catch(() => {});
    expect(r2.files).toEqual(["a"]);
    expect(unconfirmedDelete(await read(vm))).toBeDefined();
    expect(await pass(vm, 110, "delete")).toEqual([]);
    const { pending_alerts } = (await read(vm)).metadata;
    // (it is keyed by its beginning, which this test moves)
    expect(pending_alerts.length).toBeGreaterThan(0);
    for (const { subject } of pending_alerts) {
      expect(subject).toMatch(/not deleted by its provider/);
    }
    cloud.deleteForGood = deleteForGood;
    await until(vm, "deleted", "delete");
  });

  it.each(["stop", "delete"])(
    "not while a %s waits for that save",
    async (action) => {
      const vm = await running("a");
      r2.say(failing);
      if (action === "stop") await ask(vm, "stopped");
      else await askToDelete(vm);
      expect(await pass(vm, 180, action)).toEqual([]);
      // (that is told by itself: cloud-home/notices.ts)
      const status = (await cloudHomeStatuses([await read(vm)])).get(vm.id);
      expect(status).toMatchObject({ lasting: true, stop: { fails: true } });
      r2.say({});
      await elapse(vm, 60 * 60_000);
      await until(vm, action === "stop" ? "stopped" : "deleted", action);
    },
  );

  it.each(["stop", "delete"])(
    "nor during one that takes long: %s",
    async (action) => {
      const vm = await running("a");
      r2.say({ push: { sleep: 3 } });
      if (action === "stop") await ask(vm, "stopped");
      else await askToDelete(vm);
      const timers = jest.spyOn(globalThis, "setInterval");
      const stopping = until(
        vm,
        action === "stop" ? "stopped" : "deleted",
        action,
      );
      while (!r2.runs.some(({ op }) => op === "push")) {
        await new Promise((done) => setTimeout(done, 50));
      }
      const [goesOn] = timers.mock.calls.find(([, ms]) => ms === 10 * 60_000)!;
      timers.mockRestore();
      await getPool().query(
        `UPDATE compute_vms SET metadata=metadata ||
         jsonb_build_object('unconfirmed_stop', jsonb_build_object('home', true, 'since', NOW() - interval '59 minutes'))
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
    },
  );
});
