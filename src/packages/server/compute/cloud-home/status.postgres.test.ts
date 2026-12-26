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
const SESSION = "@cocalc/server/conat/api/dangerous-session-auth";
const mockFreshAuth = jest.fn();
jest.mock("@cocalc/server/conat/api/dangerous-session-auth", () => ({
  ...jest.requireActual("@cocalc/server/conat/api/dangerous-session-auth"),
  requireDangerousSessionAuth: (opts) => mockFreshAuth(opts),
}));
let mockPrice: string | undefined;
jest.mock("./storage-price", () => ({
  ...jest.requireActual("./storage-price"),
  getCloudHomeUsdPerGbMonth: async () => mockPrice,
}));
beforeEach(() => {
  mockFreshAuth.mockReset();
  mockPrice = undefined;
});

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

const finalSave = (server: FakeServer, paid_ms = Infinity) =>
  finalSaveCloudHome(server, {
    controllerPublicKey: `ssh-ed25519 ${"A".repeat(68)} hub`,
    usd_per_hour: 2,
    paidTimeLeft: async () => paid_ms,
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
    restore: null,
    stored_bytes: null,
    stored_bytes_at: null,
    usd_per_month: null,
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
    // (while it is restored, and if that failed)
    const {
      restore_started_instance,
      restore_started_snapshot,
      restore_failed_instance,
    } = await volumeOf(vm);
    expect(await seen(vm)).toMatchObject({ restore: null });
    await setVolume(
      vm,
      `restore_started_instance='${next.instance}',restore_started_snapshot=head_snapshot`,
    );
    expect(await seen(vm)).toMatchObject({ restore: "running" });
    await setVolume(vm, `restore_failed_instance='${next.instance}'`);
    expect(await seen(vm)).toMatchObject({ restore: "failed" });
    await getPool().query(
      `UPDATE compute_cloud_volumes SET restore_started_instance=$2,
              restore_started_snapshot=$3,restore_failed_instance=$4 WHERE vm_id=$1`,
      [
        vm.id,
        restore_started_instance,
        restore_started_snapshot,
        restore_failed_instance,
      ],
    );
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

test("what is stored, and its price if there is one", async () => {
  const { vm } = await saved();
  await setVolume(vm, "stored_bytes=12500000000,stored_bytes_at=NOW()");
  expect(await seen(vm)).toMatchObject({
    stored_bytes: 12.5e9,
    stored_bytes_at: expect.any(Date),
    usd_per_month: null,
  });
  mockPrice = "0.05";
  expect(await seen(vm)).toMatchObject({ usd_per_month: "0.63" });
});

test("only the VM's owner can have it saved, which is due then until it was tried", async () => {
  const { vm, volume, server } = await saved();
  await expect(save(vm, randomUUID())).rejects.toThrow("not found");
  expect(await seen(vm)).toMatchObject({ save_requested: false });
  expect((await save(vm)).cloud_home).toMatchObject({ save_requested: true });
  // (nothing is lost by it)
  expect(mockFreshAuth).not.toHaveBeenCalled();
  const due = async () => nextSaveAt(await volumeOf(vm))!.valueOf();
  expect(await due()).toBeLessThanOrEqual(Date.now());
  await saveCloudHome(server, "owner");
  expect(await seen(vm)).toMatchObject({ save_requested: false });
  expect(await due()).toBeGreaterThan(Date.now());
  // what waits for the owner is tried again then, and not only after an hour
  await setVolume(
    vm,
    "save_waits_for='owner', save_failing_since=NOW(), last_push_error_at=NOW(), error='x'",
  );
  expect(await due()).toBeGreaterThan(Date.now() + 59 * 60_000);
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
  expect((await volumeOf(vm)).save_requested_at).toBeNull();
});

describe("the owner asks for a save while another is under way", () => {
  /** `run` is called once, just before the VM gets the first command like this */
  const during = (
    server: FakeServer,
    command: RegExp,
    run: () => Promise<unknown>,
  ) => {
    server.intercept = async (c) => {
      if (!command.test(c)) return;
      server.intercept = undefined;
      await run();
    };
  };
  const PUSH = /sb-cloud.* push /s;
  const due = async (vm: Vm) => {
    expect(await seen(vm)).toMatchObject({ save_requested: true });
    expect(nextSaveAt(await volumeOf(vm))!.valueOf()).toBeLessThanOrEqual(
      Date.now(),
    );
  };

  test.each([
    ["works", () => ({}), { kind: "saved" }, null],
    ["fails", () => FAILS, { kind: "failed" }, null],
    [
      "finds what the owner has to repair",
      ({ head }: FakeR2) => ({
        push: { exit: 0, stdout: JSON.stringify({ head, skipped_total: 3 }) },
      }),
      { kind: "failed" },
      "owner",
    ],
  ])("which %s: it is due all the same", async (_, says, result, waits_for) => {
    const { vm, volume, server } = await saved();
    volume.say(says(volume));
    during(server, PUSH, async () => {
      expect((await volumeOf(vm)).push_started_at).not.toBeNull();
      await save(vm);
    });
    expect(await saveCloudHome(server, "timer")).toMatchObject(result);
    expect(await seen(vm)).toMatchObject({ waits_for });
    await due(vm);
    volume.say({});
    server.write("repaired.txt");
    expect(await saveCloudHome(server, "owner")).toEqual({ kind: "saved" });
    expect(volume.files).toContain("repaired.txt");
    expect(await seen(vm)).toMatchObject({
      save_requested: false,
      waits_for: null,
    });
  });

  test("a try that fails before its push ends only the request it began with", async () => {
    const { vm, server } = await saved();
    const pushed = (await volumeOf(vm)).push_started_at;
    const fails = async (meanwhile?: () => Promise<unknown>) => {
      during(server, /./, async () => {
        await meanwhile?.();
        throw new Error("no route to host");
      });
      expect(await saveCloudHome(server, "owner")).toMatchObject({
        kind: "failed",
      });
      expect((await volumeOf(vm)).push_started_at).toEqual(pushed);
    };
    await save(vm);
    await fails();
    expect(await seen(vm)).toMatchObject({
      save_requested: false,
      why: expect.stringContaining("no route"),
    });
    expect(nextSaveAt(await volumeOf(vm))!.valueOf()).toBeGreaterThan(
      Date.now(),
    );
    await fails(() => save(vm));
    await due(vm);
    // (asked before, and once more meanwhile)
    await fails(async () => {
      await new Promise((done) => setTimeout(done, 5));
      await save(vm);
    });
    await due(vm);
  });

  test("a new server doesn't owe it", async () => {
    const { vm, volume } = await saved();
    await save(vm);
    const next = await nextServer(vm, volume);
    await restoreCloudHome(next, placement);
    expect(await seen(vm)).toMatchObject({
      on_server: true,
      save_requested: false,
    });
  });
});

test("a stop that hasn't failed is no stop that was repaired", async () => {
  const { vm } = await saved();
  const stop = `stop_instance=restored_instance, stop_id=gen_random_uuid(),
    stop_requested_at=NOW()`;
  await setVolume(vm, stop);
  expect((await seen(vm))!.stop).toMatchObject({ fails: false, saved: false });
  // (after one that failed, its next try has begun)
  await setVolume(vm, "stop_attempts=6, stop_attempt_at=NOW()");
  expect((await seen(vm))!.stop).toMatchObject({ saved: true });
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
    saved: false,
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
  // without a fresh sign-in, or by an agent, whatever else it says
  mockFreshAuth.mockImplementationOnce(
    jest.requireActual(SESSION).requireDangerousSessionAuth,
  );
  await expect(agree()).rejects.toMatchObject({ code: "fresh_auth_required" });
  mockFreshAuth.mockReset();
  const agent_auth = { account_id: vm.owner } as any;
  for (const agent of [{ agent_auth }, { agent_auth, account_id: undefined }]) {
    await expect(agree(agent)).rejects.toMatchObject({ code: 403 });
  }
  expect(mockFreshAuth).not.toHaveBeenCalled();
  expect(await seen(vm)).toMatchObject({ stop: { agreed: false } });
  expect(await work(vm)).toEqual(["reconcile"]);

  const agreed = await agree({ browser_id: "browser" });
  expect(agreed.cloud_home).toMatchObject({ stop: { agreed: true } });
  expect(mockFreshAuth).toHaveBeenCalledWith(
    expect.objectContaining({ account_id: vm.owner, browser_id: "browser" }),
  );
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

describe("the owner repairs what a stop waits for, and has it saved", () => {
  const pushes = (volume: FakeR2) =>
    volume.runs.filter(({ op }) => op === "push").length;

  /** its next try would be due in an hour */
  async function waiting() {
    const s = await saved();
    s.volume.say(FAILS);
    await finalSave(s.server);
    await setVolume(s.vm, "stop_attempts=5");
    expect((await seen(s.vm))!.stop).toMatchObject({
      fails: true,
      saved: false,
    });
    return s;
  }

  const later = (result: object) =>
    (result as { try_again_at: Date }).try_again_at.valueOf() - Date.now();

  test("the stop goes on at once, and the page says so", async () => {
    const { vm, volume, server } = await waiting();
    expect(later(await finalSave(server))).toBeGreaterThan(50 * 60_000);
    volume.say({});
    await save(vm);
    await saveCloudHome(server, "owner");
    expect(await seen(vm)).toMatchObject({
      failing_since: null,
      stop: { saved: true },
    });
    // (nobody has gone on with it for hours)
    await setVolume(vm, "last_push_at=NOW()-interval '3 hours'");
    expect((await seen(vm))!.stop).toMatchObject({ fails: true, saved: false });
    server.write("later.txt");
    expect(await finalSave(server)).toMatchObject({
      action: "stop",
      because: "saved",
    });
    expect(volume.files).toContain("later.txt");
  });

  test("the page says so until the stop's own save is done, or fails", async () => {
    const { vm, volume, server } = await waiting();
    volume.say({});
    const { stop_id, last_push_at } = await volumeOf(vm);
    // (its next try is due by itself: first a save that throws nobody out)
    await setVolume(vm, "stop_attempt_at=NOW()-interval '2 hours'");
    server.write("later.txt");
    const stops: object[] = [];
    server.intercept = async (command) => {
      if ((await volumeOf(vm)).last_push_at! > last_push_at!) {
        stops.push((await seen(vm))!.stop!);
        if (command.includes("quiesce:")) server.write("last.txt");
      }
    };
    expect(await finalSave(server)).toMatchObject({ because: "saved" });
    expect(volume.files).toContain("last.txt");
    expect(stops.length).toBeGreaterThan(3);
    for (const stop of stops) {
      expect(stop).toMatchObject({ id: stop_id, saved: true });
    }

    const other = await waiting();
    await setVolume(other.vm, "stop_attempt_at=NOW()-interval '2 hours'");
    other.volume.say({});
    other.server.intercept = (command) =>
      command.includes("quiesce:") ? { exit_code: 1, stderr: "no" } : undefined;
    const result = await finalSave(other.server);
    expect(result).toMatchObject({ action: "keep-running" });
    expect(later(result)).toBeGreaterThan(50 * 60_000);
    expect((await seen(other.vm))!.stop).toMatchObject({
      fails: true,
      saved: false,
    });
  });

  test("a save by the timer doesn't do that", async () => {
    const { vm, volume, server } = await waiting();
    volume.say({});
    expect(await saveCloudHome(server, "timer")).toEqual({ kind: "saved" });
    expect((await seen(vm))!.stop).toMatchObject({ fails: true, saved: false });
    const before = pushes(volume);
    expect(later(await finalSave(server))).toBeGreaterThan(50 * 60_000);
    expect(pushes(volume)).toBe(before);
  });

  test("the next try fails again: it waits as before", async () => {
    const { vm, volume, server } = await waiting();
    volume.say({});
    await saveCloudHome(server, "owner");
    volume.say(FAILS);
    const result = await finalSave(server);
    expect(result).toMatchObject({ action: "keep-running" });
    expect(later(result)).toBeGreaterThan(50 * 60_000);
    expect(await seen(vm)).toMatchObject({
      failing_since: expect.any(Date),
      stop: { fails: true, saved: false },
    });
    expect((await volumeOf(vm)).stop_attempts).toBe(6);
  });

  test("two clicks at once are one save and one try", async () => {
    const { vm, volume, server } = await waiting();
    volume.say({});
    const before = pushes(volume);
    await Promise.all([save(vm), save(vm)]);
    await saveCloudHome(server, "owner");
    expect(await seen(vm)).toMatchObject({ save_requested: false });
    expect(nextSaveAt(await volumeOf(vm))!.valueOf()).toBeGreaterThan(
      Date.now(),
    );
    volume.say(FAILS);
    await finalSave(server);
    expect(pushes(volume)).toBe(before + 2);
    expect(later(await finalSave(server))).toBeGreaterThan(50 * 60_000);
    expect(pushes(volume)).toBe(before + 2);
  });

  test("while nobody pays, it brings no more time", async () => {
    const { vm, volume, server } = await waiting();
    await finalSave(server, 0);
    const { stop_attempt_at } = await volumeOf(vm);
    expect(stop_attempt_at).not.toBeNull();
    volume.say({});
    await saveCloudHome(server, "owner");
    expect((await volumeOf(vm)).stop_attempt_at).toEqual(stop_attempt_at);
    // nor does a save without a stop begin one
    const other = await saved();
    await saveCloudHome(other.server, "owner");
    expect(await volumeOf(other.vm)).toMatchObject({
      stop_instance: null,
      stop_attempt_at: null,
    });
  });
});
