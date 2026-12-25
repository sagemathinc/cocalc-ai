/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM whose server has files that aren't as CoCalc has recorded: it is switched off, and
// nothing that the worker does may touch its files before an admin has looked.

import { randomUUID } from "node:crypto";
import type { PoolClient } from "@cocalc/database/pool";
import { getPool } from "@cocalc/server/test";
import {
  alerts,
  alertTexts,
  ask,
  askToDelete,
  charges,
  cloud,
  expectLoss,
  r2,
  read,
  running,
  server,
  until,
  work,
} from "./cloud-home/__tests__/fake-worker";
import { setVolume, volumeOf } from "./cloud-home/__tests__/fake-vm";
import {
  decideCloudHomeOfDeletedVm,
  deleteCloudVolumesOfAccount,
} from "./cloud-home/deletion-request";
import {
  alertHeldServers,
  decideHeldServer,
  HELD_SERVERS_SUBJECT,
  listHeldServers,
} from "./cloud-home/held-servers";
import { holdServer } from "./cloud-home/restore-grant";
import { HELD_SERVER_MESSAGE } from "./cloud-home/run";
import { updateComputeVm } from "./db";

const transaction = async (act: (db: PoolClient) => Promise<unknown>) => {
  const db = await getPool().connect();
  try {
    await db.query("BEGIN");
    await act(db);
    await db.query("COMMIT");
  } finally {
    db.release();
  }
};

const admin = randomUUID();
beforeAll(() =>
  getPool().query(
    "INSERT INTO accounts (account_id, email_address, groups) VALUES ($1, 'admin@example.com', ARRAY['admin'])",
    [admin],
  ),
);
const decide = (vm: { id: string }, decision: "keep" | "give-up") =>
  decideHeldServer({ vm_id: vm.id, decision, account_id: admin });

/** "a" is saved, "b" isn't. */
async function inUse() {
  const vm = await running("a");
  await ask(vm, "stopped");
  await until(vm, "stopped");
  await ask(vm, "running");
  await until(vm, "ready");
  server(vm).write("b");
  return vm;
}

/** And what the server says about its /home is wrong. */
async function held() {
  const vm = await inUse();
  expect(await holdServer((await volumeOf(vm)).id, `${vm.id}:g2`, "mark")).toBe(
    true,
  );
  return vm;
}

/** Whatever is tried, its files stay as they are, and it is off. */
async function staysUntouched(vm: { id: string }) {
  const { commands } = server(vm);
  const before = commands.length;
  const calls = cloud.calls.length;
  for (let i = 0; i < 3; i++) await work(vm).catch(() => {});
  expect(cloud.of(vm)?.on.files).toEqual(["a", "b"]);
  expect(commands).toHaveLength(before);
  expect(r2.files).toEqual(["a"]);
  expect(cloud.of(vm)!.status).toBe("stopped");
  // (it was at most switched off)
  expect(cloud.calls.slice(calls).filter((call) => call !== "stop")).toEqual(
    [],
  );
  // (and it isn't taken for lost, or for one that its user shut down)
  expect(cloud.made).toHaveLength(2);
  expect((await volumeOf(vm)).restored_instance).toBe(`${vm.id}:g2`);
  expect((await charges(vm)).pop()).not.toBe("running...");
}

it("a stop waits: the server is switched off with its files, and its owner isn't charged", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await staysUntouched(vm);
  expect(await read(vm)).toMatchObject({
    state: "stopping",
    error: HELD_SERVER_MESSAGE,
  });
  expect((await charges(vm)).pop()).toBe("stopped...");
  const list = await listHeldServers();
  expect(list.filter(({ vm_id }) => vm_id === vm.id)).toEqual([
    expect.objectContaining({
      instance: `${vm.id}:g2`,
      why: "mark",
      decided: null,
      off: true,
      usd_per_hour: expect.any(Number),
    }),
  ]);
});

it("a server in use whose note isn't right any more is held by the next start, and switched off", async () => {
  const vm = await inUse();
  const { mark } = server(vm);
  server(vm).mark = { ...mark, snapshot: "0".repeat(64) };
  await ask(vm, "stopped");
  await ask(vm, "running");
  for (let i = 0; i < 3; i++) await work(vm).catch(() => {});
  await staysUntouched(vm);
  expect(await read(vm)).toMatchObject({ error: HELD_SERVER_MESSAGE });
  // (the same once it is right again: only an admin ends it)
  server(vm).mark = mark;
  await staysUntouched(vm);
  // (its start was given up)
  await decide(vm, "keep");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
  expect((await read(vm)).error).toContain("You can start the VM again");
  await ask(vm, "running");
  await until(vm, "ready");
  expect(server(vm).files).toEqual(["a", "b"]);
  expect((await read(vm)).error).toBeNull();
});

/** Its silence began so long ago. */
const silentFor = (vm: { id: string }, minutes: number) =>
  setVolume(
    vm,
    `no_answer=jsonb_set(no_answer,'{since}',to_jsonb('${new Date(Date.now() - minutes * 60_000).toISOString()}'::text))`,
  );

it("a server that gives no answer about its files isn't waited for without end: it is held, and off", async () => {
  const vm = await inUse();
  await updateComputeVm(vm.id, { state: "starting" });
  server(vm).intercept = (command) =>
    command.includes('"action":"look"') ? { exit_code: 255 } : undefined;
  const look = async (minutes: number) => {
    await silentFor(vm, minutes);
    await work(vm).catch(() => {});
    return (await read(vm)).state;
  };
  expect(await look(0)).toBe("starting");
  expect(await look(29)).toBe("starting");
  expect(cloud.of(vm)!.status).toBe("running");
  await look(31);
  await staysUntouched(vm);
  expect(await read(vm)).toMatchObject({ error: HELD_SERVER_MESSAGE });
  // an admin finds that all is well
  server(vm).intercept = undefined;
  await decide(vm, "keep");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("it can't be switched off: that is tried again, and admins read it", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  cloud.stopFails = true;
  for (let i = 0; i < 2; i++) await work(vm).catch(() => {});
  expect(cloud.of(vm)).toMatchObject({ status: "running" });
  // (as for any stop: the charge ends with it, not before)
  expect((await charges(vm)).pop()).toBe("running...");
  alertTexts.length = 0;
  await alertHeldServers();
  expect(alertTexts.join()).toContain("IT ISN'T OFF YET");
  cloud.stopFails = false;
  await staysUntouched(vm);
  await alertHeldServers();
  expect(alertTexts.pop()).toContain("It is off");
});

it("one that is off isn't started for its last save", async () => {
  const vm = await held();
  cloud.of(vm)!.status = "stopped";
  await ask(vm, "stopped");
  const calls = cloud.calls.length;
  await staysUntouched(vm);
  expect(cloud.calls).toHaveLength(calls);
  expect(cloud.of(vm)!.status).toBe("stopped");
});

it("a start that is asked for meanwhile doesn't get it either", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await ask(vm, "running");
  await staysUntouched(vm);
  expect((await read(vm)).state).not.toBe("ready");
});

it.each(["start", "reconcile, start"])(
  "it is off, and its owner starts the VM (%s): nothing is changed or switched on at the provider",
  async (actions) => {
    const vm = await held();
    await ask(vm, "stopped");
    await work(vm);
    expect(cloud.of(vm)!.status).toBe("stopped");
    await ask(vm, "running");
    const calls = cloud.calls.length;
    // (a reconcile only queues the start)
    for (const action of actions.split(", ")) await work(vm, action);
    expect(cloud.calls).toHaveLength(calls);
    expect(await read(vm)).toMatchObject({
      desired_state: "stopped",
      error: HELD_SERVER_MESSAGE,
    });
    await staysUntouched(vm);
  },
);

it("keep: its files are saved by the stop that waited, before it is deleted", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "keep");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
  expect(cloud.machines.size).toBe(0);
  expect(await volumeOf(vm)).toMatchObject({
    server_hold: null,
    released_because: "saved",
  });
  expect((await read(vm)).error).toBeNull();
  await ask(vm, "running");
  await until(vm, "ready");
  expect(server(vm).files).toEqual(["a", "b"]);
});

it("keep, and the VM is started: the same server goes on", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "keep");
  await ask(vm, "running");
  await until(vm, "ready");
  expect(cloud.made).toHaveLength(2);
  expect(server(vm).files).toEqual(["a", "b"]);
  expect((await charges(vm)).pop()).toBe("running...");
  await ask(vm, "stopped");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("keep, but the server can't be reached: it stays until it can", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "keep");
  server(vm).intercept = () => ({ exit_code: 255, stderr: "no route" });
  for (let i = 0; i < 3; i++) await work(vm).catch(() => {});
  expect(cloud.of(vm)?.on.files).toEqual(["a", "b"]);
  server(vm).intercept = undefined;
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("keep, but its files aren't marked within 30 minutes: it is held again, and off", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "keep");
  const starts = () => cloud.calls.filter((call) => call === "start").length;
  /** Its work finds it off. */
  const look = async () => {
    cloud.of(vm)!.status = "stopped";
    const before = starts();
    await work(vm).catch(() => {});
    return starts() - before;
  };
  expect(await look()).toBe(1);
  await silentFor(vm, 29);
  expect(await look()).toBe(1);
  expect((await volumeOf(vm)).server_hold).toMatchObject({ keep: true });
  await silentFor(vm, 31);
  alerts.length = 0;
  expect(await look()).toBe(0);
  expect((await volumeOf(vm)).server_hold).toEqual({
    instance: `${vm.id}:g2`,
    since: expect.any(String),
    why: "no-answer",
  });
  // (not the text of the first time, which is sent only once a day)
  expect(alerts).toEqual([expect.stringContaining("held again")]);
  await staysUntouched(vm);
  expect(await read(vm)).toMatchObject({ error: HELD_SERVER_MESSAGE });
  // the same by a start, after a second decision
  await decide(vm, "keep");
  await silentFor(vm, 31);
  const began = starts();
  await ask(vm, "running");
  await work(vm, "start");
  expect(starts()).toBe(began);
  await staysUntouched(vm);
  // and once it stays on, all is well
  await decide(vm, "keep");
  await until(vm, "stopped");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("give-up: it is deleted, and its owner is told that changes are lost", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  await decide(vm, "give-up");
  await until(vm, "stopped");
  expectLoss("b");
  expect(cloud.machines.size).toBe(0);
  expect((await volumeOf(vm)).lost_changes).toEqual([
    expect.objectContaining({ instance: `${vm.id}:g2` }),
  ]);
  expect((await read(vm)).error).toBeNull();
  await ask(vm, "running");
  await until(vm, "ready");
  expect(server(vm).files).toEqual(["a"]);
  await expect(decide(vm, "give-up")).rejects.toThrow("no held server");
});

it("its owner deletes the VM with its /home: that needs no admin", async () => {
  const vm = await held();
  await askToDelete(vm);
  const { owner_account_id } = await read(vm);
  await transaction((db) =>
    decideCloudHomeOfDeletedVm(db, {
      vm_id: vm.id,
      delete_home: true,
      actor_account_id: owner_account_id,
      actor_kind: "human",
      idempotency_key: randomUUID(),
    }),
  );
  await until(vm, "deleted");
  expectLoss("b");
  expect(cloud.machines.size).toBe(0);
});

it("the VM is deleted by the system, as when nobody pays any more: the server stays", async () => {
  const vm = await held();
  const { owner_account_id } = await read(vm);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,1000,'credit',NOW())",
    [owner_account_id],
  );
  await updateComputeVm(vm.id, { desired_state: "deleted" });
  await staysUntouched(vm);
  expect((await charges(vm)).pop()).not.toBe("running...");
  await decide(vm, "keep");
  await until(vm, "deleted");
  expect(r2.files.sort()).toEqual(["a", "b"]);
});

it("the account is closed: the server stays, and only an admin can give it up", async () => {
  const vm = await held();
  const { owner_account_id: account_id } = await read(vm);
  await transaction((db) =>
    deleteCloudVolumesOfAccount(db, {
      account_id,
      actor_account_id: null,
      initiator: "test",
    }),
  );
  await updateComputeVm(vm.id, { desired_state: "deleted" });
  await staysUntouched(vm);
  await expect(decide(vm, "keep")).rejects.toThrow("can't be saved any more");
  await staysUntouched(vm);
  await decide(vm, "give-up");
  await until(vm, "deleted");
  expectLoss("b");
  expect(cloud.machines.size).toBe(0);
});

it("a server that vanished holds nothing up", async () => {
  const vm = await held();
  await ask(vm, "stopped");
  await work(vm);
  cloud.drop(cloud.of(vm)!);
  await until(vm, "stopped");
  expectLoss("b");
  expect((await volumeOf(vm)).server_hold).toBeNull();
});

it("admins are told every day which there are", async () => {
  const vm = await held();
  alerts.length = alertTexts.length = 0;
  expect(await alertHeldServers()).toBeGreaterThan(0);
  expect(alerts).toEqual([HELD_SERVERS_SUBJECT]);
  // (an hour later it says the same: another text would be sent at once, not once a day)
  const [text] = alertTexts.splice(0);
  expect(text).toContain(vm.id);
  const later = Date.now() + 3_600_000;
  const clock = jest.spyOn(Date, "now").mockReturnValue(later);
  await alertHeldServers();
  clock.mockRestore();
  expect(alertTexts).toEqual([text]);
  await ask(vm, "stopped");
  await decide(vm, "keep");
  await until(vm, "stopped");
});
