/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM with a cloud /home that can't be started, or no longer has one.

import { randomUUID } from "node:crypto";
import { getPool } from "@cocalc/server/test";
import {
  r2,
  cloud,
  alerts,
  newVm,
  read,
  work,
  until,
  ask,
  running,
  server,
  charges,
  setConfigured,
  whilePlacing,
  expectLoss,
} from "./cloud-home/__tests__/fake-worker";
import { setVolume, volumeOf } from "./cloud-home/__tests__/fake-vm";
import { CloudVolumePlacementError } from "./cloud-home/buckets";
import {
  beginDelete,
  deleteCanBeCancelled,
  unconfirmedDelete,
} from "./contract";
import { updateComputeVm } from "./db";
import { ComputeCapacityError } from "./providers/types";
import {
  deleteCloudVolumesOfAccount,
  decideCloudHomeOfDeletedVm,
} from "./cloud-home/deletion-request";

describe("a start that fails", () => {
  it("in the restore: the VM is stopped with the reason, and its files are safe", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    r2.say({ pull: { exit: 1, stdout: '{"error":"broken"}' } });
    await ask(vm, "running");
    await until(vm, "stopped");
    const stopped = await read(vm);
    expect(stopped.desired_state).toBe("stopped");
    expect(stopped.error).toBeTruthy();
    expect(stopped.metadata.provision_failures).toBeUndefined();
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    expect(r2.files).toEqual(["a"]);
    r2.say({});
    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
    expect((await read(vm)).error).toBeNull();
  });

  it("is stopped during the restore: that ends soon, and nothing is saved from it", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    const saved = r2.head;
    r2.say({ pull: { sleep: 20 } });
    await ask(vm, "running");
    const starting = until(vm, "ready").catch(() => {});
    while (!r2.runs.some(({ op }) => op === "pull")) {
      await new Promise((done) => setTimeout(done, 50));
    }
    const asked = Date.now();
    await ask(vm, "stopped");
    await starting;
    r2.say({});
    await until(vm, "stopped");
    expect(Date.now() - asked).toBeLessThan(15_000);
    expect(r2.head).toEqual(saved);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
  });

  it("the last step of its restore fails each time: it is stopped, and admins are told", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    const saved = r2.head;
    cloud.onCreate = ({ on }) => {
      on.intercept = (command) =>
        command.includes('"action":"finish"') ? { exit_code: 1 } : undefined;
    };
    await ask(vm, "running");
    await work(vm, "start");
    // (a reconcile makes each further try)
    for (let i = 0; i < 6; i++) await work(vm);
    expect(await read(vm)).toMatchObject({ desired_state: "running" });
    await setVolume(
      vm,
      `not_exchanged=jsonb_set(not_exchanged,'{since}',to_jsonb('${new Date(Date.now() - 3 * 3_600_000).toISOString()}'::text))`,
    );
    await until(vm, "stopped");
    expect((await read(vm)).error).toMatch(/couldn't be put in their place/);
    expect(alerts).toEqual([
      expect.stringContaining("restored /home can't be put in its place"),
    ]);
    expect(r2.head).toEqual(saved);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
  });

  it("the site isn't set up: nothing is made, and admins are told", async () => {
    const vm = await newVm();
    setConfigured(false);
    await until(vm, "stopped", "provision");
    expect(cloud.calls).toEqual([]);
    expect((await read(vm)).error).toMatch(/Its files are safe/);
    expect(alerts).toEqual(["VMs with a cloud /home can't be started"]);
    setConfigured(true);
    await ask(vm, "running");
    await until(vm, "ready");
  });

  it("is deleted while its /home is prepared: it stays deleted", async () => {
    const vm = await newVm();
    whilePlacing(async () => {
      await updateComputeVm(vm.id, {
        desired_state: "deleted",
        state: "deleting",
      });
    });
    expect(await work(vm, "provision")).toMatch(/no longer wants this start/);
    expect(await read(vm)).toMatchObject({
      desired_state: "deleted",
      state: "deleting",
      error: null,
    });
    await until(vm, "deleted", "delete");
    expect(cloud.calls).toEqual([]);
  });

  it("is stopped and started again before the site's error comes: that start goes on", async () => {
    const vm = await newVm();
    whilePlacing(async () => {
      await ask(vm, "stopped");
      await ask(vm, "running");
      throw new CloudVolumePlacementError("no bucket");
    });
    expect(await work(vm, "provision")).toMatch(/no longer wants this start/);
    expect(await read(vm)).toMatchObject({
      desired_state: "running",
      error: null,
    });
    await until(vm, "ready");
    expect(cloud.made).toHaveLength(1);
  });

  it("no capacity: the disk that was made for it is deleted, too", async () => {
    const vm = await newVm();
    cloud.createFails = {
      error: new ComputeCapacityError("no capacity"),
      when: "disk",
    };
    await until(vm, "stopped", "provision");
    expect(cloud.disks.size).toBe(0);
    await ask(vm, "running");
    await until(vm, "ready");
  });

  it("is deleted after it left a disk without a server", async () => {
    const vm = await newVm();
    cloud.createFails = { error: new Error("lost"), when: "disk" };
    await expect(work(vm, "provision")).rejects.toThrow("lost");
    expect(cloud.disks.size).toBe(1);
    await updateComputeVm(vm.id, { desired_state: "deleted" });
    await until(vm, "deleted", "delete");
    expect(cloud.disks.size).toBe(0);
  });
});

describe("a VM that must not have a cloud /home", () => {
  it.each([
    ["Spot", { desired: "spot", effective: "spot" }],
    ["Spot that has fallen back", { desired: "spot", effective: "on_demand" }],
    ["one not back from Spot yet", { desired: "on_demand", effective: "spot" }],
  ])("%s: nothing is made", async (_, { desired, effective }) => {
    const vm = await newVm({
      desired_pricing_model: desired as any,
      effective_pricing_model: effective as any,
    });
    await until(vm, "stopped", "provision");
    expect(cloud.calls).toEqual([]);
    expect(await volumeOf(vm)).toBeUndefined();
    expect((await read(vm)).error).toMatch(/can't use Spot/);
    expect(alerts).toEqual([]);
  });

  it("a stopped one that was changed to Spot: its files stay as they are", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    const change = async (model: "spot" | "on_demand") =>
      await getPool().query(
        `UPDATE compute_vms SET desired_pricing_model=$2,
                effective_pricing_model=$2 WHERE id=$1`,
        [vm.id, model],
      );
    await change("spot");
    await ask(vm, "running");
    await until(vm, "stopped");
    expect(cloud.made).toHaveLength(1);
    expect((await read(vm)).error).toMatch(/can't use Spot/);
    await change("on_demand");
    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
  });

  it("at a provider that keeps the disk of a deleted server: nothing is made, and admins are told", async () => {
    const vm = await newVm({ provider: "gcp" });
    await until(vm, "stopped", "provision");
    expect(cloud.calls).toEqual([]);
    expect(await volumeOf(vm)).toBeUndefined();
    expect((await read(vm)).error).toMatch(/can't provide the VM's \/home/);
    expect(alerts).toEqual(["VMs with a cloud /home can't be started"]);
  });
});

describe("the /home of a VM that still has a server is deleted", () => {
  const db = async <T>(fn: (client: any) => Promise<T>): Promise<T> => {
    const client = await getPool().connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  };
  /** It has a server with "a" on it. */
  const ofDeletedAccount = async () => {
    const vm = await running("a");
    const { owner_account_id: account_id } = await read(vm);
    await db((client) =>
      deleteCloudVolumesOfAccount(client, {
        account_id,
        actor_account_id: account_id,
        initiator: "test",
      }),
    );
    expect(await volumeOf(vm)).toMatchObject({
      state: "deleting",
      restored_instance: `${vm.id}:g1`,
    });
    return vm;
  };
  const nothingLeft = () => {
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    expect(cloud.made).toHaveLength(1);
    expectLoss("a");
  };

  it("by its owner, together with the VM", async () => {
    const vm = await running("a");
    await updateComputeVm(vm.id, {
      desired_state: "deleted",
      state: "deleting",
    });
    await db(async (client) =>
      decideCloudHomeOfDeletedVm(client, {
        vm_id: vm.id,
        delete_home: true,
        actor_account_id: (await read(vm)).owner_account_id,
        actor_kind: "human",
        idempotency_key: randomUUID(),
      }),
    );
    await until(vm, "deleted", "delete");
    nothingLeft();
    expect((await read(vm)).deleted_at).toBeTruthy();
    expect(await charges(vm)).toEqual(["running", "stopped"]);
  });

  it("by its owner, and its provider refuses that at first: it can't be started any more", async () => {
    const vm = await running("a");
    await updateComputeVm(vm.id, beginDelete(await read(vm)));
    await db(async (client) =>
      decideCloudHomeOfDeletedVm(client, {
        vm_id: vm.id,
        delete_home: true,
        actor_account_id: (await read(vm)).owner_account_id,
        actor_kind: "human",
        idempotency_key: randomUUID(),
      }),
    );
    cloud.stopFails = true;
    for (let n = 0; n < 2; n += 1) {
      await expect(work(vm, "delete")).rejects.toThrow("the stop is refused");
      const row = await read(vm);
      expect(unconfirmedDelete(row)).toBeTruthy();
      expect(row.metadata).not.toHaveProperty("delete_unsent");
      expect(deleteCanBeCancelled(row)).toBe(false);
      // (nor if an earlier version left the mark)
      const marked = { ...row.metadata, delete_unsent: true };
      expect(deleteCanBeCancelled({ ...row, metadata: marked })).toBe(false);
      await expect(ask(vm, "running")).rejects.toThrow("can't be undone");
      expect((await read(vm)).desired_state).toBe("deleted");
      expect(await volumeOf(vm)).toMatchObject({ state: "deleting" });
    }
    cloud.stopFails = false;
    await until(vm, "deleted", "delete");
    nothingLeft();
  });

  it("with its owner's account: the VM can be stopped, and deleted", async () => {
    const vm = await ofDeletedAccount();
    await ask(vm, "stopped");
    await until(vm, "stopped");
    nothingLeft();
    await updateComputeVm(vm.id, { desired_state: "deleted" });
    await until(vm, "deleted", "delete");
    expect((await read(vm)).deleted_at).toBeTruthy();
  });

  it("with its owner's account, and the VM is deleted at once", async () => {
    const vm = await ofDeletedAccount();
    await updateComputeVm(vm.id, { desired_state: "deleted" });
    await until(vm, "deleted", "delete");
    nothingLeft();
  });

  it("and its server is gone, though it is meant to run: it stops, with the reason", async () => {
    const vm = await ofDeletedAccount();
    cloud.drop(cloud.of(vm)!);
    await until(vm, "stopped");
    nothingLeft();
    expect(await read(vm)).toMatchObject({
      desired_state: "stopped",
      error: expect.stringMatching(/account is deleted|is being deleted/),
    });
  });
});
