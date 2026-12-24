/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What the VM's page gets about a cloud /home, and the owner's two actions there, through
// the public API and on a real database.

import {
  listVms,
  saveVmHome,
  stopVm,
  stopVmWithoutSaving,
} from "@cocalc/server/conat/api/compute";
import { getPool } from "@cocalc/server/test";
import { randomUUID } from "node:crypto";
import {
  FakeR2,
  FakeServer,
  firstServer,
  nextServer,
  placement,
  setVolume,
  useCloudHomeDatabase,
  volumeOf,
} from "./__tests__/fake-vm";
import { finalSaveCloudHome } from "./final-save";
import { nextSaveAt } from "./policy";
import { restoreCloudHome, saveCloudHome } from "./run";
import { requestCloudHomeSave } from "./status";
import { releaseCloudVolumeInstance } from "./volumes";

jest.mock("@cocalc/server/messages/admin-alert");

useCloudHomeDatabase();

type Vm = { id: string; owner: string };
const FAILS = { push: { exit: 1, stdout: "{}", stderr: "no route to host\n" } };

async function publicVm(vm: Vm) {
  // (what makes it a VM of today for the API)
  await getPool().query(
    `UPDATE compute_vms SET public_hostname=id::text || '.example.com', bootstrap_revision='1',
            funding_mode='account-prepaid', name='gpu-1', provider='nebius' WHERE id=$1`,
    [vm.id],
  );
}

async function saved() {
  const s = await firstServer(new FakeR2());
  await publicVm(s.vm);
  await restoreCloudHome(s.server, placement);
  s.server.write("notes.txt", "hello");
  expect(await saveCloudHome(s.server, "timer")).toEqual({ kind: "saved" });
  return s;
}

const seen = async (vm: Vm) => {
  const vms = await listVms({ account_id: vm.owner });
  expect(vms).toHaveLength(1);
  return vms[0].cloud_home;
};

const save = (vm: Vm, account_id = vm.owner) =>
  saveVmHome({ account_id, id_or_name: vm.id });

const finalSave = (server: FakeServer) =>
  finalSaveCloudHome(server, {
    controllerPublicKey: `ssh-ed25519 ${"A".repeat(68)} hub`,
    usd_per_hour: 2,
    paidTimeLeft: async () => Infinity,
    stillWanted: async () => true,
  });

const work = async (vm: Vm) =>
  (
    await getPool().query(
      "SELECT action FROM compute_resource_work WHERE resource_id=$1 ORDER BY created_at",
      [vm.id],
    )
  ).rows.map(({ action }) => action);

test("a VM without a cloud /home has nothing about one", async () => {
  const { vm } = await firstServer();
  await publicVm(vm);
  expect(await seen(vm)).toBeUndefined();
  await expect(save(vm)).rejects.toThrow("no cloud /home");
});

test("the list of VMs works also if this can't be read", async () => {
  const { vm } = await saved();
  const rename = (from: string, to: string) =>
    getPool().query(`ALTER TABLE ${from} RENAME TO ${to}`);
  await rename("compute_cloud_volumes", "volumes_away");
  try {
    expect(await seen(vm)).toBeUndefined();
  } finally {
    await rename("volumes_away", "compute_cloud_volumes");
  }
  expect(await seen(vm)).toBeDefined();
});

test("the state of the saves, and nothing secret", async () => {
  const { vm, volume, server } = await saved();
  const { last_push_at } = await volumeOf(vm);
  const well = {
    last_good_save_at: last_push_at,
    on_server: true,
    failing_since: null,
    why: null,
    waits_for: null,
    lasting: false,
    save_requested: false,
    next_save_at: expect.any(Date),
    stop: null,
    changes_lost: false,
    needs_larger_disk: null,
  };
  expect(await seen(vm)).toEqual(well);
  volume.say(FAILS);
  await saveCloudHome(server, "timer");
  expect(await seen(vm)).toEqual({
    ...well,
    failing_since: expect.any(Date),
    why: expect.stringContaining("no route to host"),
  });
  // stopped, by the owner's agreement, or because nobody paid
  for (const because of ["discarded", "no-credit"] as const) {
    const next = await nextServer(vm, volume);
    // (the last server's failures aren't about this one)
    expect(await seen(vm)).toMatchObject({ on_server: false, why: null });
    await restoreCloudHome(next, placement);
    expect(await seen(vm)).toMatchObject({ changes_lost: false });
    await releaseCloudVolumeInstance(next.instance, because);
    expect(await seen(vm)).toEqual({
      ...well,
      on_server: false,
      next_save_at: null,
      changes_lost: true,
    });
  }
  await setVolume(
    vm,
    `state='deleting', password_encrypted=NULL, delete_requested_at=NOW(),
     delete_reason='volume-delete', delete_requested_by=owner_account_id`,
  );
  expect(await seen(vm)).toBeUndefined();
});

test("only the VM's owner can have it saved, which is due then until it was tried", async () => {
  const { vm, volume, server } = await saved();
  await expect(save(vm, randomUUID())).rejects.toThrow("not found");
  expect(await seen(vm)).toMatchObject({ save_requested: false });
  expect((await save(vm)).cloud_home).toMatchObject({ save_requested: true });
  const due = async () => nextSaveAt(await volumeOf(vm))!.valueOf();
  expect(await due()).toBeLessThanOrEqual(Date.now());
  await saveCloudHome(server, "owner");
  expect(await seen(vm)).toMatchObject({ save_requested: false });
  expect(await due()).toBeGreaterThan(Date.now());
  // what waits for the owner is tried again, and only then
  await setVolume(
    vm,
    "save_waits_for='owner', save_failing_since=NOW(), error='x'",
  );
  expect(nextSaveAt(await volumeOf(vm))).toBeUndefined();
  await save(vm);
  expect(await due()).toBeLessThanOrEqual(Date.now());
  volume.say(FAILS);
  await saveCloudHome(server, "owner");
  expect(await seen(vm)).toMatchObject({
    save_requested: false,
    waits_for: null,
    why: expect.stringContaining("no route"),
  });
  // nobody but us can repair this one
  await setVolume(vm, "save_waits_for='operator'");
  await expect(save(vm)).rejects.toThrow("support request");
  // a server that has nothing to save
  await setVolume(vm, "save_waits_for=NULL");
  await nextServer(vm, volume);
  // (or that was replaced since the VM was read)
  await expect(
    requestCloudHomeSave({ id: vm.id, instance_generation: 1 }),
  ).rejects.toThrow("no /home to save now");
  await expect(save(vm)).rejects.toThrow("no /home to save now");
  expect((await volumeOf(vm)).save_requested_at!.valueOf()).toBeLessThan(
    (await volumeOf(vm)).last_push_error_at!.valueOf(),
  );
});

test("a stop goes on without the save only as the owner was shown it", async () => {
  const { vm, volume, server } = await saved();
  await stopVm({
    account_id: vm.owner,
    id_or_name: vm.id,
    idempotency_key: "stop",
  });
  expect(await seen(vm)).toMatchObject({ stop: null });
  volume.say(FAILS);
  expect(await finalSave(server)).toMatchObject({ action: "keep-running" });
  const shown = (await seen(vm))!;
  expect(shown.stop).toEqual({
    id: expect.any(String),
    fails: true,
    agreed: false,
    unpaid: false,
  });
  // (as a browser sends it)
  const at = new Date(shown.last_good_save_at!).toISOString();
  const agree = (opts: object = {}) =>
    stopVmWithoutSaving({
      account_id: vm.owner,
      id_or_name: vm.id,
      stop_id: shown.stop!.id,
      last_good_save_at: at,
      idempotency_key: "without",
      ...opts,
    });
  for (const [opts, error] of [
    [{ account_id: randomUUID() }, "not found"],
    [{ stop_id: randomUUID() }, "look again"],
    [{ last_good_save_at: null }, "look again"],
    [
      { last_good_save_at: new Date(Date.parse(at) - 1).toISOString() },
      "look again",
    ],
    [{ last_good_save_at: "yesterday" }, "must be a time"],
  ] as const) {
    await expect(agree(opts)).rejects.toThrow(error);
  }
  expect(await seen(vm)).toMatchObject({ stop: { agreed: false } });
  expect(await work(vm)).toEqual(["reconcile"]);

  await getPool().query("UPDATE compute_resource_work SET state='done'");
  expect((await agree()).cloud_home).toMatchObject({ stop: { agreed: true } });
  // (the stop is looked at again, by what the VM is meant to be by then)
  expect(await work(vm)).toEqual(["reconcile", "reconcile"]);
  expect(await finalSave(server)).toMatchObject({
    action: "stop",
    because: "discarded",
  });
  expect(await seen(vm)).toMatchObject({ stop: null, changes_lost: true });
  await expect(agree()).rejects.toThrow("no stop of this VM waits");
});

test("an agreement is over with the next good save", async () => {
  const { vm, volume, server } = await saved();
  volume.say(FAILS);
  await finalSave(server);
  const { stop, last_good_save_at } = (await seen(vm))!;
  await stopVmWithoutSaving({
    account_id: vm.owner,
    id_or_name: vm.id,
    stop_id: stop!.id,
    last_good_save_at,
    idempotency_key: "without",
  });
  // (also if what was shown isn't the last save any more for another reason)
  await setVolume(
    vm,
    "discard_shown_save_at=discard_shown_save_at-interval '1 second'",
  );
  expect((await seen(vm))!.stop).toMatchObject({ agreed: false, fails: true });
  volume.say({});
  server.write("more.txt");
  await saveCloudHome(server, "timer");
  expect((await seen(vm))!.stop).toMatchObject({ agreed: false, fails: false });
});
