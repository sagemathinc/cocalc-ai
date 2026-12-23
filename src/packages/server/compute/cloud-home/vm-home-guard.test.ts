/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Runs the real commands a VM gets (restore, mark, push), with the VM's paths
// replaced by ones in a temporary directory and a fake sb-cloud that records
// each run: a push must reach sb-cloud only from the restored folder. (Each push
// has its record on a real database: none can be built without.)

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
import {
  markRestoredCommand,
  sbCloudCommand,
  sbCloudPushCommand,
} from "./vm-commands";
import { markFolderCommand } from "./vm-home-guard";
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
  // a pull fails while the file fail-pull exists
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$1" >> '${dir}/runs'
[ "$1" = pull ] && [ -e '${dir}/fail-pull' ] && exit 1
echo '${JSON.stringify({ head: HEAD })}'
`,
  );
  chmodSync(bin, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function sh(command: string) {
  const r = spawnSync(
    "/bin/sh",
    [
      "-c",
      command
        .replaceAll("/home/user", home)
        .replaceAll("/var/lib/sb-cloud", join(dir, "state"))
        .replaceAll("/usr/local/bin/sb-cloud", join(dir, "sb-cloud")),
    ],
    { encoding: "utf8" },
  );
  return {
    exit_code: r.status!,
    stdout: r.stdout,
    stdout_cut: false,
    stderr: r.stderr,
  };
}

const pull = () => sh(sbCloudCommand({ op: "pull", ...volume }));
const markRestored = (instance = `${VM}:g1`) =>
  sh(markRestoredCommand({ ...volume, instance }));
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
  expect(pull().exit_code).toBe(0);
  expect(markRestored()).toMatchObject({
    exit_code: 0,
    stdout: "",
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
  restore();
  // a later restore that fails halfway takes the earlier mark with it
  writeFileSync(join(dir, "fail-pull"), "");
  expect(pull().exit_code).toBe(1);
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
  const withMark = async (change: object) => {
    writeFileSync(mark, JSON.stringify({ ...good, ...change }));
    return await push();
  };
  await expectRefused("other-folder", withMark({ filesystem: "0" }));
  await expectRefused("other-folder", withMark({ inode: good.inode + 1 }));
  if (good.born) {
    // the inode number, reused by a folder made later
    await expectRefused("other-folder", withMark({ born: good.born - 60 }));
  }
  // a filesystem that doesn't know creation times
  expect((await withMark({ born: 0 })).kind).toBe("ok");
});

test("a damaged mark, or a check that can't run, refuses", async () => {
  restore();
  for (const text of ["", "null", "[]", '{"volume": ']) {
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
    markFolderCommand({ ...f, mark: "/home/user/.restored" }),
  ).toThrow("outside the folder");
});
