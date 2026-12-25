/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// When the server of a VM with a cloud /home may be deleted, on a real database. What
// happens at the provider is in ../provider-delete-for-good.test.ts.

const mockDelete = jest.fn();
jest.mock("../provider", () => ({
  ...jest.requireActual("../provider"),
  deleteProviderComputeServerForGood: (...args) => mockDelete(...args),
}));

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getComputeVmById } from "../db";
import { deleteCloudHomeServer } from "./delete-server";
import { cloudHomeInstance, releaseCloudVolumeInstance } from "./volumes";

beforeAll(async () => await before({ noConat: true }), 60_000);
afterAll(after);
beforeEach(() => {
  mockDelete.mockReset();
  mockDelete.mockResolvedValue({ boot_disk: "gone" });
});

const CREATE = {
  state: "confirmed",
  region: "eu-north1",
  zone: null,
  account: "project-1",
};
const RUNTIME = { diskIds: { boot: "d-own", data: "d-2" }, other: 1 };

async function makeVm(metadata: object = {}) {
  const id = randomUUID();
  await getPool().query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, provider, region, state,
        desired_state, instance_generation, metadata, created_at)
     VALUES ($1, $2, 'bay-0', 'nebius', 'us-central1', 'stopping', 'stopped', 2,
             $3, NOW())`,
    [
      id,
      randomUUID(),
      { provider_create: CREATE, runtime: RUNTIME, ...metadata },
    ],
  );
  return id;
}
const addVolume = async (vm_id: string, restored_instance: string | null) =>
  await getPool().query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, region,
        password_encrypted, state, restored_instance, created_at, updated_at)
     VALUES ($1, $2, $3, 'bay-0', 'home', 'b', 'enam', 'x', 'ready', $4, NOW(),
             NOW())`,
    [randomUUID(), vm_id, randomUUID(), restored_instance],
  );
const row = async (id: string) => (await getComputeVmById(id))!;
const run = deleteCloudHomeServer;

test("never while a server has /home, this one or an earlier one", async () => {
  const id = await makeVm();
  const at = (instance_generation: number) =>
    cloudHomeInstance({ id, instance_generation });
  for (const instance of [at(2), at(1)]) {
    await getPool().query("DELETE FROM compute_cloud_volumes WHERE vm_id=$1", [
      id,
    ]);
    await addVolume(id, instance);
    await expect(run(id)).rejects.toThrow("last save isn't done");
    expect(mockDelete).not.toHaveBeenCalled();
    expect(await releaseCloudVolumeInstance(instance)).toBe(true);
    expect(await run(id)).toEqual({ boot_disk: "gone" });
    mockDelete.mockClear();
  }
});

test("nor one that is held, or that may have been restored", async () => {
  const id = await makeVm();
  const instance = cloudHomeInstance({ id, instance_generation: 2 });
  await addVolume(id, null);
  const set = async (sql: string, ...values: unknown[]) =>
    await getPool().query(
      `UPDATE compute_cloud_volumes SET ${sql} WHERE vm_id=$1`,
      [id, ...values],
    );
  const hold = { instance, since: new Date().toISOString(), why: "mark" };
  const grant = { instance, snapshot: null, number: 1, stop_generation: 0 };
  const cases = [
    ["server_hold", hold, "is held"],
    ["server_hold", { ...hold, keep: true }, "aren't saved yet"],
    ["restore_grant", grant, "isn't known yet whether"],
  ] as const;
  const other = cloudHomeInstance({ id, instance_generation: 1 });
  for (const [column, value, why] of cases) {
    await set(`${column}=$2`, value);
    await expect(run(id)).rejects.toThrow(why);
    expect(mockDelete).not.toHaveBeenCalled();
    // (an earlier server's is no reason to keep this one)
    await set(`${column}=$2`, { ...value, instance: other });
    expect(await run(id)).toEqual({ boot_disk: "gone" });
    mockDelete.mockClear();
    await set(`${column}=NULL`);
  }
  // being deleted, it can't be saved any more: only a server that is held stays
  await set(
    `state='deleting', password_encrypted=NULL, delete_requested_at=NOW(),
     delete_reason='account-delete'`,
  );
  for (const [column, value, why] of cases) {
    await set(`${column}=$2`, value);
    if (why === "is held") await expect(run(id)).rejects.toThrow(why);
    else expect(await run(id)).toEqual({ boot_disk: "gone" });
    await set(`${column}=NULL`);
  }
});

test("never for a VM whose /home is on that disk", async () => {
  await expect(run(await makeVm())).rejects.toThrow("no /home in the cloud");
  expect(mockDelete).not.toHaveBeenCalled();
});

test("not a VM that doesn't exist", async () => {
  await expect(run(randomUUID())).rejects.toThrow("no such VM");
  expect(mockDelete).not.toHaveBeenCalled();
});

test("not while a create may still make a server", async () => {
  const id = await makeVm({ provider_create: { ...CREATE, state: "pending" } });
  await addVolume(id, null);
  await expect(run(id)).rejects.toThrow("isn't known yet");
  expect(mockDelete).not.toHaveBeenCalled();
});

test("where it was created; then its disk is forgotten, and only that", async () => {
  const id = await makeVm();
  await addVolume(id, null);
  const before = await row(id);
  expect(await run(id)).toEqual({ boot_disk: "gone" });
  expect(mockDelete).toHaveBeenCalledWith(before, {
    region: "eu-north1",
    zone: null,
    account: "project-1",
  });
  expect((await row(id)).metadata).toEqual({
    ...before.metadata,
    runtime: { other: 1, diskIds: { data: "d-2" } },
  });
  // again, with nothing recorded any more
  expect(await run(id)).toEqual({ boot_disk: "gone" });
});

test("a disk that is left stays recorded", async () => {
  const id = await makeVm();
  await addVolume(id, null);
  const left = { boot_disk: "left", error: "x" };
  mockDelete.mockResolvedValue(left);
  expect(await run(id)).toEqual(left);
  expect((await row(id)).metadata!.runtime).toEqual(RUNTIME);
  mockDelete.mockRejectedValue(new Error("still there"));
  await expect(run(id)).rejects.toThrow("still there");
  expect((await row(id)).metadata!.runtime).toEqual(RUNTIME);
});

test("another disk that was recorded meanwhile isn't forgotten", async () => {
  const id = await makeVm();
  await addVolume(id, null);
  mockDelete.mockImplementation(async () => {
    await getPool().query(
      `UPDATE compute_vms
          SET metadata=jsonb_set(metadata, '{runtime,diskIds,boot}', '"d-new"')
        WHERE id=$1`,
      [id],
    );
    return { boot_disk: "gone" };
  });
  await run(id);
  expect((await row(id)).metadata!.runtime.diskIds.boot).toBe("d-new");
});
