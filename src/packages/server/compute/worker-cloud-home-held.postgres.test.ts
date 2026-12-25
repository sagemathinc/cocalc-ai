/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM whose server has files that aren't as CoCalc has recorded: nothing that the worker
// does may touch it before an admin has looked.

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
import { volumeOf } from "./cloud-home/__tests__/fake-vm";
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
const decide = (vm: { id: string }, decision: "keep" | "give-up") =>
  decideHeldServer({ vm_id: vm.id, decision, account_id: admin });

/** "a" is saved, "b" isn't, and what the server says about its /home is wrong. */
async function held() {
  const vm = await running("a");
  await ask(vm, "stopped");
  await until(vm, "stopped");
  await ask(vm, "running");
  await until(vm, "ready");
  server(vm).write("b");
  expect(await holdServer((await volumeOf(vm)).id, `${vm.id}:g2`, "mark")).toBe(
    true,
  );
  return vm;
}

/** Whatever is tried, the server stays as it is. */
async function staysUntouched(vm: { id: string }) {
  const { commands } = server(vm);
  const before = commands.length;
  for (let i = 0; i < 3; i++) await work(vm).catch(() => {});
  expect(cloud.of(vm)?.on.files).toEqual(["a", "b"]);
  expect(commands).toHaveLength(before);
  expect(r2.files).toEqual(["a"]);
}

it("a stop waits: the server isn't touched, and its owner isn't charged for it", async () => {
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
      usd_per_hour: expect.any(Number),
      usd_so_far: expect.any(Number),
    }),
  ]);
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
  await getPool().query(
    "INSERT INTO accounts (account_id, email_address, groups) VALUES ($1, 'admin@example.com', ARRAY['admin'])",
    [admin],
  );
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
