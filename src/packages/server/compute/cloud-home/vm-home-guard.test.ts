/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Runs the real commands a VM gets (restore, mark, push), with the VM's paths
// replaced by ones in a temporary directory and a fake sb-cloud that records
// each run: a push must reach sb-cloud only from the restored folder.

import { spawnSync } from "node:child_process";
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
import {
  classifySbCloudResult,
  markRestoredCommand,
  sbCloudCommand,
  sbCloudPushCommand,
} from "./sb-cloud";
import { markFolderCommand } from "./vm-home-guard";
import { cloudVolumePushStarted } from "./volume-start";

const VM = "11111111-2222-4333-8444-555555555555";
const volume = {
  role: "home" as const,
  bucket: "b",
  name: "vol-1",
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
const pushCommand = (v: typeof volume & { instance: string }) =>
  sbCloudPushCommand({
    ...v,
    start: cloudVolumePushStarted({
      id: v.name,
      push_started_at: new Date(),
      restored_instance: v.instance,
    }),
  });
const push = (v: Partial<typeof volume> = {}, instance = `${VM}:g1`) =>
  classifySbCloudResult(sh(pushCommand({ ...volume, ...v, instance })));

function pushes(): number {
  const runs = join(dir, "runs");
  if (!existsSync(runs)) return 0;
  return readFileSync(runs, "utf8")
    .split("\n")
    .filter((l) => l === "push").length;
}

/** The push is refused for this reason, without running sb-cloud. */
function expectRefused(reason: string, outcome = push()) {
  expect(outcome).toEqual({ kind: "folder-refused", reason });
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

test("the restored folder is pushed, again and again, and nothing is added to it", () => {
  restore();
  expect(push()).toEqual({ kind: "ok", head: HEAD });
  // the user's own changes don't matter, deleting everything but one included
  writeFileSync(join(home, "new"), "");
  rmSync(join(home, "thesis.tex"));
  expect(push()).toEqual({ kind: "ok", head: HEAD });
  expect(pushes()).toBe(2);
  expect(readdirSync(home)).toEqual(["new"]);
});

test("nothing is pushed before this server's restore is complete", () => {
  expectRefused("not-marked");
  restore();
  // a later restore that fails halfway takes the earlier mark with it
  writeFileSync(join(dir, "fail-pull"), "");
  expect(pull().exit_code).toBe(1);
  expectRefused("not-marked");
});

test("a mark of another server or volume doesn't count", () => {
  restore();
  expectRefused("other-restore", push({}, `${VM}:g2`));
  expectRefused("other-restore", push({ name: "vol-2" }));
});

test("a missing folder is not pushed", () => {
  restore();
  renameSync(home, join(dir, "elsewhere"));
  expectRefused("missing");
});

test("an emptied folder is not pushed", () => {
  restore();
  rmSync(join(home, "thesis.tex"));
  expectRefused("empty");
});

test("another folder at the same path is not pushed, not even with a copy of the files", () => {
  restore();
  // what an unmounted /home shows: the directory below it, maybe with a
  // stray file
  const restored = join(dir, "restored");
  renameSync(home, restored);
  mkdirSync(home);
  writeFileSync(join(home, "stray"), "");
  expectRefused("other-folder");
  rmSync(home, { recursive: true });
  cpSync(restored, home, { recursive: true });
  expectRefused("other-folder");
  // a symlink, even to the restored folder
  rmSync(home, { recursive: true });
  symlinkSync(restored, home);
  expectRefused("not-a-folder");
  // (control) the folder itself, back in place
  rmSync(home);
  renameSync(restored, home);
  expect(push().kind).toBe("ok");
});

test("filesystem, inode and creation time must each match", () => {
  restore();
  const good = JSON.parse(readFileSync(mark, "utf8"));
  const withMark = (change: object) => {
    writeFileSync(mark, JSON.stringify({ ...good, ...change }));
    return push();
  };
  expectRefused("other-folder", withMark({ filesystem: "0" }));
  expectRefused("other-folder", withMark({ inode: good.inode + 1 }));
  if (good.born) {
    // the inode number, reused by a folder made later
    expectRefused("other-folder", withMark({ born: good.born - 60 }));
  }
  // a filesystem that doesn't know creation times
  expect(withMark({ born: 0 }).kind).toBe("ok");
});

test("a damaged mark, or a check that can't run, refuses", () => {
  restore();
  for (const text of ["", "null", "[]", '{"volume": ']) {
    writeFileSync(mark, text);
    expectRefused("not-marked");
  }
  // no python3 at all
  const command = pushCommand({
    ...volume,
    instance: `${VM}:g1`,
  });
  expectRefused(
    "error",
    classifySbCloudResult(sh(command.replace(/^python3 /, "no-such-python "))),
  );
});

test("the mark must be outside the folder", () => {
  const f = { folder: "/home/user", volume: "v", instance: "i" };
  expect(() =>
    markFolderCommand({ ...f, mark: "/home/user/.restored" }),
  ).toThrow("outside the folder");
});
