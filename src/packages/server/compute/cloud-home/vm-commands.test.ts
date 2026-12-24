/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The commands a VM gets. Init and push are built from real permits: from what
// volumes.ts writes on a real database.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { CLOUD_HOME_FOLDER } from "./sb-cloud";
import {
  markRestoredCommand,
  sbCloudCommand,
  sbCloudInitCommand,
  sbCloudPushCommand,
} from "./vm-commands";
import { startCloudVolumeInit, startCloudVolumeSave } from "./volumes";

beforeAll(async () => {
  await before({ noConat: true });
}, 60_000);
afterAll(after);

const KEY_FILE = "0123456789abcdef".repeat(4);

/** a VM's volume: new, or restored on its server */
async function makeVolume(state: "new" | "ready", keyFile: string | null) {
  const [vmId, name] = [randomUUID(), randomUUID()];
  const instance = `${vmId}:g3`;
  await getPool().query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, state, desired_state,
        instance_generation, created_at)
     VALUES ($1, $1, 'bay-0', 'ready', 'running', 3, NOW())`,
    [vmId],
  );
  await getPool().query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, region, state,
        key_file, restored_instance, created_at)
     VALUES ($1, $2, $2, 'bay-0', 'home', 'cocalc-home', 'enam', $3, $4, $5,
             NOW())`,
    [name, vmId, state, keyFile, state === "ready" ? instance : null],
  );
  return {
    role: "home" as const,
    bucket: "cocalc-home",
    name,
    vmId,
    keyFile,
    instance,
  };
}
type Volume = Awaited<ReturnType<typeof makeVolume>>;

const initOf = async (v: Volume) => {
  const start = await startCloudVolumeInit(v.name, v.instance, async () => ({
    kind: "none",
  }));
  if (start.kind !== "permitted") throw new Error(start.kind);
  return start.init;
};
const pushOf = async (v: Volume) =>
  (await startCloudVolumeSave(v.name, v.instance))!;

/** every command sb-cloud runs with on a VM, each with its volume */
async function allCommands(
  keyFile: string | null,
): Promise<[string, Volume][]> {
  const v = await makeVolume("ready", keyFile);
  const fresh = await makeVolume("new", null);
  return [
    ...(["pull", "status", "head"] as const).map((op): [string, Volume] => [
      sbCloudCommand({ op, ...v }),
      v,
    ]),
    [sbCloudPushCommand(await pushOf(v)), v],
    [sbCloudInitCommand(await initOf(fresh)), fresh],
  ];
}

test("pass secrets only as files, keep state off /home, and never force anything", async () => {
  for (const [cmd, v] of await allCommands(null)) {
    expect(cmd).toContain("SBCLOUD_CREDS=/dev/shm/sb-cloud/home/creds");
    expect(cmd).toContain(
      "SBCLOUD_PASSWORD_FILE=/dev/shm/sb-cloud/home/password",
    );
    expect(cmd).toContain("SBCLOUD_NO_KEY_CACHE=1");
    // sb-cloud's state and cache: the same for every command, never inside /home
    for (const [name, dir] of [
      ["HOME", "/var/lib/sb-cloud/home"],
      ["XDG_CACHE_HOME", "/var/lib/sb-cloud/home/.cache"],
    ]) {
      const dirs = [...cmd.matchAll(/(?:^| )(\w+)=(\S+)/g)]
        .filter((m) => m[1] === name)
        .map((m) => m[2]);
      expect(dirs).toEqual([dir]);
      expect(`${dir}/`.startsWith(`${CLOUD_HOME_FOLDER}/`)).toBe(false);
    }
    expect(cmd).not.toContain("--force");
    expect(cmd).not.toContain("--delete-gone");
    expect(cmd).not.toMatch(/sb-cloud sync/);
    // of this very volume, and its writer is the VM's id, never a hostname
    expect(cmd).toContain(` SBCLOUD_NAME='${v.name}' `);
    expect(cmd).toContain(" SBCLOUD_BUCKET='cocalc-home' ");
    expect(cmd).toContain(`SBCLOUD_HOST=vm-${v.vmId} `);
    expect(cmd).not.toContain("SBCLOUD_KEY_FILE");
  }
});

test("name the key file to open with, once it is known", async () => {
  // (before init there is none)
  for (const [cmd] of (await allCommands(KEY_FILE)).slice(0, 4)) {
    expect(cmd).toContain(` SBCLOUD_KEY_FILE=${KEY_FILE} `);
  }
});

test("a push checks the folder first, and refuses an empty one and skipped files", async () => {
  const v = await makeVolume("ready", null);
  const push = sbCloudPushCommand(await pushOf(v));
  expect(push).toMatch(
    / push --json --progress --fail-on-empty --fail-on-skip '\/home\/user'$/,
  );
  expect(push).toMatch(/^python3 /);
  expect(push).toContain(`'${v.instance}'`);
});

test("init and push are built only from a permit, one each", async () => {
  const fresh = await makeVolume("new", null);
  const v = await makeVolume("ready", null);
  const init = await initOf(fresh);
  const push = await pushOf(v);
  const plain = {
    ...v,
    id: v.name,
    volume_id: v.name,
    push_started_at: new Date(),
  };
  for (const other of [
    undefined,
    plain,
    { ...init },
    { ...push },
    push,
  ] as any[]) {
    expect(() => sbCloudInitCommand(other)).toThrow("wasn't permitted");
  }
  for (const other of [undefined, plain, { ...push }, init] as any[]) {
    expect(() => sbCloudPushCommand(other)).toThrow(
      "no push was recorded as started",
    );
  }
  expect(sbCloudInitCommand(init)).toMatch(/ init --json$/);
  expect(() => sbCloudInitCommand(init)).toThrow("used already");
  expect(sbCloudPushCommand(push)).toContain(" push --json ");
  expect(() => sbCloudPushCommand(push)).toThrow("used already");
  // the same again needs another one
  expect(sbCloudInitCommand(await initOf(fresh))).toMatch(/ init --json$/);
  expect(sbCloudPushCommand(await pushOf(v))).toContain(" push --json ");
});

const vol = {
  role: "home" as const,
  bucket: "cocalc-home",
  name: "vol-1",
  vmId: "227ea2aa-d229-41cb-8830-8f4f35379c5a",
  keyFile: null,
};
const instance = `${vol.vmId}:g3`;

test("restores into the very folder that is pushed later, never renaming it", () => {
  const pull = sbCloudCommand({ op: "pull", ...vol });
  expect(pull).toMatch(/ pull --json --progress --to '\/home\/user'$/);
  expect(pull).not.toMatch(/\bmv\b/);
  // sb-cloud's own check of the space is left out only after the hub's
  expect(sbCloudCommand({ op: "pull", ...vol, fits: true })).toMatch(
    / pull --json --progress --no-space-check --to '\/home\/user'$/,
  );
  expect(sbCloudCommand({ op: "status", ...vol })).toMatch(
    / status --json '\/home\/user'$/,
  );
  expect(sbCloudCommand({ op: "head", ...vol })).toMatch(
    /sb-cloud status --json$/,
  );
});

test("refuses any role but home, and odd names", () => {
  for (const role of ["ckpt", "base", "", "../x"] as any[]) {
    for (const command of [
      ...(["pull", "status", "head"] as const).map(
        (op) => () => sbCloudCommand({ op, ...vol, role }),
      ),
      () => markRestoredCommand({ ...vol, role, instance }),
    ]) {
      expect(command).toThrow("unsupported cloud volume role");
    }
  }
  expect(() =>
    sbCloudCommand({ op: "pull", ...vol, name: "x; rm -rf /" }),
  ).toThrow("invalid sb-cloud volume name");
  expect(() => sbCloudCommand({ op: "pull", ...vol, vmId: "a/b" })).toThrow(
    "invalid VM id",
  );
});

test("a folder is marked for a server of this very VM", () => {
  const mark = (i: string) => () =>
    markRestoredCommand({ ...vol, instance: i });
  expect(mark(instance)()).toContain(`'${instance}'`);
  for (const bad of [
    "",
    vol.vmId,
    `${vol.vmId}:g`,
    `${vol.vmId}:gx`,
    "other:g3",
  ]) {
    expect(mark(bad)).toThrow("invalid cloud /home VM instance");
  }
});
