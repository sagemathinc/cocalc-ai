/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What cloud /home keeps in the database, on a real one with the real schema:
// the volume's row, password and key file, the audit rows, and the pinned SSH
// host key.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, getPool } from "@cocalc/server/test";
import { recordCloudVolumeEvent } from "./audit";
import {
  cloudVolumePasswordAad,
  decryptCloudVolumePassword,
  learnCloudVolumeKeyFile,
  newCloudVolumePassword,
} from "./volume-keys";
import { dbHostKeyStore } from "./vm-ssh";

const OWNER = randomUUID();
const KEY_1 = "1".repeat(64);
const KEY_2 = "2".repeat(64);

// a master key of its own, never this machine's
const secrets = mkdtempSync(join(tmpdir(), "cloud-home-secrets-"));
const originalKeyPath = process.env.COCALC_SITE_MASTER_KEY_PATH;

beforeAll(async () => {
  process.env.COCALC_SITE_MASTER_KEY_PATH = join(secrets, "site-master-key");
  await before({ noConat: true });
}, 60_000);
afterAll(async () => {
  if (originalKeyPath == null) delete process.env.COCALC_SITE_MASTER_KEY_PATH;
  else process.env.COCALC_SITE_MASTER_KEY_PATH = originalKeyPath;
  rmSync(secrets, { recursive: true, force: true });
  await after();
});

async function insertVolume(vm_id: string | null, role = "home") {
  const row = { id: randomUUID(), role, owning_bay_id: "bay-0" };
  await getPool().query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, region,
        password_encrypted, state, created_at)
     VALUES ($1, $2, $3, $4, $5, 'b', 'wnam', $6, 'new', NOW())`,
    [
      row.id,
      vm_id,
      OWNER,
      row.owning_bay_id,
      role,
      await newCloudVolumePassword(row),
    ],
  );
  return row;
}

async function column(id: string, name: "key_file" | "password_encrypted") {
  const { rows } = await getPool().query(
    `SELECT ${name} AS value FROM compute_cloud_volumes WHERE id=$1`,
    [id],
  );
  return rows[0].value;
}

test("a VM has one volume; detached ones don't count", async () => {
  const vm = randomUUID();
  await insertVolume(vm);
  await expect(insertVolume(vm)).rejects.toThrow(/duplicate key/);
  await insertVolume(null);
  await insertVolume(null);
});

test("a volume with any role but home gets no password", async () => {
  await expect(insertVolume(randomUUID(), "ckpt")).rejects.toThrow(
    "unsupported cloud volume role",
  );
});

test("a password is random, stored encrypted, and opens only from its own row", async () => {
  const a = await insertVolume(randomUUID());
  const b = await insertVolume(randomUUID());
  // the master-key migration's scanner builds the same string
  expect(cloudVolumePasswordAad(a)).toBe(
    `sb-cloud-volume:v1:${a.id}:home:bay-0`,
  );
  const stored = await column(a.id, "password_encrypted");
  const password = await decryptCloudVolumePassword(a, stored);
  expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(stored).not.toContain(password);
  expect(
    await decryptCloudVolumePassword(
      b,
      await column(b.id, "password_encrypted"),
    ),
  ).not.toBe(password);
  for (const other of [
    b,
    { ...a, role: "ckpt" },
    { ...a, owning_bay_id: "bay-1" },
  ]) {
    await expect(decryptCloudVolumePassword(other, stored)).rejects.toThrow();
  }
  // none (the volume is being deleted), or one that isn't encrypted
  for (const value of [null, "", "plain"]) {
    await expect(decryptCloudVolumePassword(a, value)).rejects.toThrow(
      "no encrypted password",
    );
  }
});

test("the key file is learned from the first command, replaced when another is reported, and kept otherwise", async () => {
  const { id } = await insertVolume(randomUUID());
  const learn = (key_file: string | null, json: object) =>
    learnCloudVolumeKeyFile(
      { id, key_file },
      {
        stdout: JSON.stringify(json),
        stdout_cut: false,
      },
    );
  // not before the volume has a save: it would look like one (volume-start.ts)
  expect(await learn(null, { key_file: KEY_1 })).toBe(KEY_1);
  expect(await column(id, "key_file")).toBeNull();
  await getPool().query(
    "UPDATE compute_cloud_volumes SET head_generation=1 WHERE id=$1",
    [id],
  );
  // an sb-cloud that doesn't report it
  expect(await learn(null, { head: null })).toBeNull();
  expect(await column(id, "key_file")).toBeNull();
  expect(await learn(null, { key_file: KEY_1 })).toBe(KEY_1);
  expect(await column(id, "key_file")).toBe(KEY_1);
  expect(await learn(KEY_1, { key_file: KEY_2 })).toBe(KEY_2);
  expect(await column(id, "key_file")).toBe(KEY_2);
  for (const json of [
    {},
    { key_file: "bad" },
    { key_problem: "none-opens", key_file: KEY_1 },
  ]) {
    expect(await learn(KEY_2, json)).toBe(KEY_2);
    expect(await column(id, "key_file")).toBe(KEY_2);
  }
});

test("a key file that can't be stored doesn't fail the command", async () => {
  expect(
    await learnCloudVolumeKeyFile(
      { id: "not-a-uuid", key_file: null },
      { stdout: JSON.stringify({ key_file: KEY_1 }), stdout_cut: false },
    ),
  ).toBe(KEY_1);
});

test("audit rows name the volume's owner; sampled ones are kept to one per window", async () => {
  const { id } = await insertVolume(randomUUID());
  const save = (sampled: boolean) =>
    recordCloudVolumeEvent({
      volume_id: id,
      action: "cloud_home_saved",
      status: "success",
      sampled,
      details: { ms: 5, bytes_added: undefined },
    });
  expect(await save(true)).toBe(true);
  expect(await save(true)).toBe(false);
  expect(await save(false)).toBe(true);
  // another action, or another volume, has a window of its own
  expect(
    await recordCloudVolumeEvent({
      volume_id: id,
      action: "cloud_home_save_failed",
      status: "failure",
      sampled: true,
      details: {},
    }),
  ).toBe(true);
  await getPool().query(
    "UPDATE compute_resource_events SET created_at=NOW() - interval '16 minutes' WHERE resource_id=$1",
    [id],
  );
  expect(await save(true)).toBe(true);
  const { rows } = await getPool().query(
    `SELECT resource_kind, owner_account_id, actor_kind, details
       FROM compute_resource_events
      WHERE resource_id=$1 AND action='cloud_home_saved'`,
    [id],
  );
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    expect(row).toEqual({
      resource_kind: "cloud_volume",
      owner_account_id: OWNER,
      actor_kind: "worker",
      details: { ms: 5 },
    });
  }
});

test("the first SSH host key recorded for a server wins, each generation its own", async () => {
  const vm = randomUUID();
  await expect(dbHostKeyStore.pin(vm, 1, "a")).rejects.toThrow("missing");
  for (const generation of [1, 2]) {
    await getPool().query(
      `INSERT INTO compute_vm_instances (id, vm_id, generation)
       VALUES ($1, $2, $3)`,
      [randomUUID(), vm, generation],
    );
  }
  expect(await dbHostKeyStore.get(vm, 1)).toBeNull();
  expect(await dbHostKeyStore.pin(vm, 1, "first")).toBe("first");
  expect(await dbHostKeyStore.pin(vm, 1, "second")).toBe("first");
  expect(await dbHostKeyStore.get(vm, 1)).toBe("first");
  expect(await dbHostKeyStore.get(vm, 2)).toBeNull();
});
