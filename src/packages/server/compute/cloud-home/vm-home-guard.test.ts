/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Runs the real commands a VM gets (mark, push), with the VM's paths replaced by ones in
// a temporary directory and a fake sb-cloud that records each run: a push must reach
// sb-cloud only from the marked folder. (Each push has its record on a real database:
// none can be built without. How a restore gets to the mark: restore.postgres.test.ts.)

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, getPool } from "@cocalc/server/test";
import { classifySbCloudResult } from "./sb-cloud";
import { sbCloudPushCommand } from "./vm-commands";
import { ifMarkedFolderCommand } from "./vm-home-guard";
import { adoptHomeCommand } from "./vm-restore";
import { startCloudVolumeSave } from "./volumes";

beforeAll(async () => {
  await before({ noConat: true });
}, 60_000);
afterAll(after);

const VM = randomUUID();
const volume = {
  role: "home" as const,
  bucket: "b",
  name: randomUUID(),
  vmId: VM,
  keyFile: null,
};
const HEAD = { generation: 2, snapshot: "ab".repeat(32) };

let dir: string;
let home: string;
let mark: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vm-home-guard-"));
  home = join(dir, "home", "user");
  mark = join(dir, "state", "restored-home.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(dir, "state"));
  writeFileSync(join(home, "thesis.tex"), "years of work");
  const bin = join(dir, "sb-cloud");
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$1" >> '${dir}/runs'
echo '${JSON.stringify({ head: HEAD })}'
`,
  );
  chmodSync(bin, 0o755);
  // (a container's file system may have no UUID)
  mkdirSync(join(dir, "bin"));
  setFilesystem("uuid-1");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const setFilesystem = (uuid: string) =>
  writeFileSync(join(dir, "bin", "findmnt"), `#!/bin/sh\necho ${uuid}\n`, {
    mode: 0o755,
  });

function sh(command: string) {
  const r = spawnSync(
    "/bin/sh",
    [
      "-c",
      command
        .replaceAll("/home/user", home)
        .replaceAll("/var/lib/sb-cloud", join(dir, "state"))
        .replaceAll("/usr/local/bin/sb-cloud", join(dir, "sb-cloud"))
        .replace(/^sudo -n (?=python3 )/, ""),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    },
  );
  return {
    exit_code: r.status!,
    stdout: r.stdout,
    stdout_cut: false,
    stderr: r.stderr,
  };
}

const markRestored = (instance = `${VM}:g1`) =>
  sh(
    adoptHomeCommand(
      {
        volume: { ...volume, id: volume.name },
        instance,
        snapshot: HEAD.snapshot,
        number: 1,
      },
      10,
    ),
  );
/** the VM's present server and volume, which has restored it */
async function pushCommand(name = volume.name, generation = 1) {
  const db = getPool();
  await db.query("DELETE FROM compute_cloud_volumes WHERE vm_id=$1", [VM]);
  await db.query("DELETE FROM compute_vms WHERE id=$1", [VM]);
  await db.query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, desired_state, instance_generation)
     VALUES ($1, $1, 'bay-0', 'running', $2)`,
    [VM, generation],
  );
  const instance = `${VM}:g${generation}`;
  await db.query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, region, state,
        restored_instance)
     VALUES ($1, $2, $2, 'bay-0', 'home', 'b', 'enam', 'ready', $3)`,
    [name, VM, instance],
  );
  return sbCloudPushCommand((await startCloudVolumeSave(name, instance))!);
}
const push = async (...args: Parameters<typeof pushCommand>) =>
  classifySbCloudResult(sh(await pushCommand(...args)));

function pushes(): number {
  const runs = join(dir, "runs");
  if (!existsSync(runs)) return 0;
  return readFileSync(runs, "utf8")
    .split("\n")
    .filter((l) => l === "push").length;
}

/** The push is refused for this reason, without running sb-cloud. */
async function expectRefused(reason: string, outcome = push()) {
  expect(await outcome).toEqual({ kind: "folder-refused", reason });
  expect(pushes()).toBe(0);
}

function restore() {
  expect(markRestored()).toMatchObject({
    exit_code: 0,
    stdout: '{"state": "finished"}\n',
    stderr: "",
  });
}

test("the restored folder is pushed, again and again, and nothing is added to it", async () => {
  restore();
  expect(await push()).toEqual({ kind: "ok", head: HEAD });
  // the user's own changes don't matter, deleting everything but one included
  writeFileSync(join(home, "new"), "");
  rmSync(join(home, "thesis.tex"));
  expect(await push()).toEqual({ kind: "ok", head: HEAD });
  expect(pushes()).toBe(2);
  expect(readdirSync(home)).toEqual(["new"]);
});

test("nothing is pushed before this server's restore is complete", async () => {
  await expectRefused("not-marked");
});

test("a mark of another server or volume doesn't count", async () => {
  restore();
  await expectRefused("other-restore", push(volume.name, 2));
  await expectRefused("other-restore", push(randomUUID()));
});

test("a missing folder is not pushed", async () => {
  restore();
  renameSync(home, join(dir, "elsewhere"));
  await expectRefused("missing");
});

test("an emptied folder is not pushed", async () => {
  restore();
  rmSync(join(home, "thesis.tex"));
  await expectRefused("empty");
});

test("another folder at the same path is not pushed, not even with a copy of the files", async () => {
  restore();
  // what an unmounted /home shows: the directory below it, maybe with a
  // stray file
  const restored = join(dir, "restored");
  renameSync(home, restored);
  mkdirSync(home);
  writeFileSync(join(home, "stray"), "");
  await expectRefused("other-folder");
  rmSync(home, { recursive: true });
  cpSync(restored, home, { recursive: true });
  await expectRefused("other-folder");
  // a symlink, even to the restored folder
  rmSync(home, { recursive: true });
  symlinkSync(restored, home);
  await expectRefused("not-a-folder");
  // (control) the folder itself, back in place
  rmSync(home);
  renameSync(restored, home);
  expect((await push()).kind).toBe("ok");
});

test("filesystem, inode and creation time must each match", async () => {
  restore();
  const good = JSON.parse(readFileSync(mark, "utf8"));
  const { inode, born } = good.folder;
  const withMark = async (change: object) => {
    const folder = { ...good.folder, ...change };
    writeFileSync(mark, JSON.stringify({ ...good, folder }));
    return await push();
  };
  await expectRefused("other-folder", withMark({ filesystem: "0" }));
  await expectRefused("other-folder", withMark({ inode: inode + 1 }));
  // the inode number, reused by a folder made later
  await expectRefused("other-folder", withMark({ born: born - 60 }));
  // none of them is optional
  for (const part of ["filesystem", "inode", "born"]) {
    await expectRefused("other-folder", withMark({ [part]: undefined }));
  }
  // nobody knows if it is the same folder
  setFilesystem("");
  await expectRefused("unreadable", withMark({}));
  // (control)
  setFilesystem("uuid-1");
  expect((await withMark({})).kind).toBe("ok");
});

test("a damaged mark, or a check that can't run, refuses", async () => {
  restore();
  for (const text of ["", "null", "[]", "7", '{"volume": ']) {
    writeFileSync(mark, text);
    await expectRefused("not-marked");
  }
  // no python3 at all
  const command = await pushCommand();
  await expectRefused(
    "error",
    Promise.resolve(
      classifySbCloudResult(
        sh(command.replace(/^python3 /, "no-such-python ")),
      ),
    ),
  );
});

test("the mark must be outside the folder", () => {
  const f = { folder: "/home/user", volume: "v", instance: "i" };
  expect(() =>
    ifMarkedFolderCommand({ ...f, mark: "/home/user/.restored" }, "true"),
  ).toThrow("outside the folder");
});
