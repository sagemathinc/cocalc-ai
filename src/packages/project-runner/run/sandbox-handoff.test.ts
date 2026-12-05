/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Handing a run's private directory to a separate sandbox run's ids: real
// files in a temporary directory; podman unshare and the ownership it makes
// are simulated (the test can't chown to another uid).

import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkRunDir,
  handOffRunDir,
  removeHandedOffRunDir,
  type HandoffDeps,
} from "./sandbox-handoff";

const UID = process.getuid!();
const IDS = {
  uid: 1073741824,
  gid: 1073741824,
  innerUid: 4194305,
  innerGid: 4194305,
};

describe("sandbox run directory handoff", () => {
  let root: string;
  let dir: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "handoff-"));
    await chmod(root, 0o700);
    dir = join(root, "run");
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(dir, "token"), "secret\n", { mode: 0o600 });
    await mkdir(join(dir, "cli", "bin"), { recursive: true, mode: 0o700 });
    await writeFile(join(dir, "cli", "bin", "gh"), "#!/bin/sh\n", {
      mode: 0o700,
    });
  });
  afterEach(async () => {
    // the test made dirs 0500: give them back to remove them
    for (const d of [join(dir, "cli", "bin"), join(dir, "cli"), dir])
      await chmod(d, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  // podman unshare chown, as the host would show it: the run dir's owner
  // becomes the separate ids
  const deps = (
    chowned = true,
    calls: string[][] = [],
  ): HandoffDeps & { calls: string[][] } => {
    let done = false;
    return {
      calls,
      daemonUid: UID,
      podman: async (args) => {
        calls.push(args);
        if (args[1] === "chown") done = chowned;
        if (args[1] === "rm")
          await rm(args.at(-1)!, { recursive: true, force: true });
        return { stdout: "" };
      },
      lstat: (async (path: string) => {
        const info = await lstat(path);
        if (done && path === dir) {
          return Object.assign(
            Object.create(Object.getPrototypeOf(info)),
            info,
            {
              uid: IDS.uid,
              gid: IDS.gid,
            },
          );
        }
        return info;
      }) as any,
    };
  };

  it("makes the tree read-only, chowns it to the inner ids, and checks the host owner", async () => {
    const d = deps();
    await handOffRunDir(dir, IDS, d);
    expect(d.calls).toEqual([
      ["unshare", "chown", "-R", "-P", "-h", "--", "4194305:4194305", dir],
    ]);
    expect((await stat(join(dir, "token"))).mode & 0o7777).toBe(0o400);
    expect((await stat(join(dir, "cli", "bin", "gh"))).mode & 0o7777).toBe(
      0o500,
    );
    expect((await stat(join(dir, "cli"))).mode & 0o7777).toBe(0o500);
    expect((await stat(dir)).mode & 0o7777).toBe(0o500);
  });

  it("refuses when the host doesn't show the run's ids afterwards", async () => {
    await expect(handOffRunDir(dir, IDS, deps(false))).rejects.toThrow(
      `not the run's ${IDS.uid}:${IDS.gid}`,
    );
  });

  it("refuses symlinks and other entries, before any podman call", async () => {
    await symlink("/etc/passwd", join(dir, "link"));
    const d = deps();
    await expect(handOffRunDir(dir, IDS, d)).rejects.toThrow(
      "not a file or a directory",
    );
    expect(d.calls).toEqual([]);
  });

  it("refuses a directory that isn't private, or a parent others can write", async () => {
    await chmod(dir, 0o750);
    await expect(handOffRunDir(dir, IDS, deps())).rejects.toThrow(
      "not private",
    );
    await chmod(dir, 0o700);
    await chmod(root, 0o777);
    await expect(checkRunDir(dir, deps())).rejects.toThrow("not private");
    await chmod(root, 0o700);
    await expect(checkRunDir(dir, deps())).resolves.toBeUndefined();
    // a symlink to a private dir is not one
    await symlink(dir, join(root, "alias"));
    await expect(checkRunDir(join(root, "alias"), deps())).rejects.toThrow(
      "not private",
    );
  });

  it("refuses unknown ids, the daemon's own uid and bad paths", async () => {
    await expect(
      handOffRunDir(dir, { ...IDS, innerUid: undefined as any }, deps()),
    ).rejects.toThrow("ids are unknown");
    await expect(
      handOffRunDir(dir, { ...IDS, uid: UID }, deps()),
    ).rejects.toThrow("daemon's");
    for (const bad of ["relative/run", `${dir}/`, `${root}/x/../run`, "/"]) {
      await expect(handOffRunDir(bad, IDS, deps())).rejects.toThrow(
        "not a run directory path",
      );
    }
  });

  it("removes exactly the run directory through podman unshare", async () => {
    const d = deps();
    await removeHandedOffRunDir(dir, d);
    expect(d.calls).toEqual([
      ["unshare", "rm", "-rf", "--one-file-system", "--", dir],
    ]);
    await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports a run directory that is still there after removal", async () => {
    const d = deps();
    d.podman = async () => ({ stdout: "" });
    await expect(removeHandedOffRunDir(dir, d)).rejects.toThrow("still there");
  });
});
