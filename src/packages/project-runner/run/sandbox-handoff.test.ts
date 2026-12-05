/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Handing a run's private directory to a separate sandbox run's ids: real
// files in a temporary directory; podman unshare and the ownership it makes
// are simulated (the test can't chown to another uid).

import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkRunDir,
  handOffRunDir,
  handOffWritableRunDir,
  handOffPersistentDir,
  removeHandedOffRunDir,
  takeBackPersistentDir,
  takeBackRunDir,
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

  it("hands a writable run directory over with dirs 0700 and files 0600", async () => {
    // the host shows the separate ids, and the dir's mode as made
    const d = deps();
    await handOffWritableRunDir(dir, IDS, d);
    expect(d.calls).toEqual([
      ["unshare", "chown", "-R", "-P", "-h", "--", "4194305:4194305", dir],
    ]);
    expect((await stat(join(dir, "token"))).mode & 0o7777).toBe(0o600);
    expect((await stat(join(dir, "cli", "bin", "gh"))).mode & 0o7777).toBe(
      0o600,
    );
    expect((await stat(join(dir, "cli"))).mode & 0o7777).toBe(0o700);
    expect((await stat(dir)).mode & 0o7777).toBe(0o700);
    // refused like the read-only handoff
    await expect(handOffWritableRunDir(dir, IDS, deps(false))).rejects.toThrow(
      `not the run's ${IDS.uid}:${IDS.gid}`,
    );
    await symlink("/etc/passwd", join(dir, "link"));
    const refused = deps();
    await expect(handOffWritableRunDir(dir, IDS, refused)).rejects.toThrow(
      "not a file or a directory",
    );
    expect(refused.calls).toEqual([]);
  });

  describe("taking a writable run directory back", () => {
    // podman unshare chown 0:0 makes the tree the daemon's (here it already
    // is); owners maps a path to the uid the host would still show for it
    const takeBackDeps = (owners: Record<string, number> = {}) => {
      const d = deps();
      d.lstat = (async (path: string) => {
        const info = await lstat(path);
        if (owners[path] == null) return info;
        return Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
          uid: owners[path],
        });
      }) as any;
      return d;
    };

    it("chowns it back to the daemon, then normalizes every mode", async () => {
      // what a login might leave: odd modes, a new subdirectory
      await chmod(join(dir, "token"), 0o4777);
      await mkdir(join(dir, "log"), { mode: 0o755 });
      await writeFile(join(dir, "log", "x.log"), "x", { mode: 0o644 });
      await chmod(join(dir, "cli"), 0o000);
      const d = takeBackDeps();
      await takeBackRunDir(dir, d);
      expect(d.calls).toEqual([
        ["unshare", "chown", "-R", "-P", "-h", "--", "0:0", dir],
      ]);
      for (const f of ["token", "cli/bin/gh", "log/x.log"])
        expect((await stat(join(dir, f))).mode & 0o7777).toBe(0o600);
      for (const sub of ["", "cli", "cli/bin", "log"])
        expect((await stat(join(dir, sub))).mode & 0o7777).toBe(0o700);
    });

    it("removes the symlinks a run made (never following them), keeping the rest", async () => {
      // what Codex's login leaves: helper names linked to its binary, and a
      // link an attacker might plant where the daemon later reads
      const arg0 = join(dir, "tmp", "arg0", "codex-arg0abc");
      await mkdir(arg0, { recursive: true });
      await writeFile(join(arg0, ".lock"), "");
      for (const name of ["apply_patch", "codex-linux-sandbox"])
        await symlink("/opt/codex/bin/codex", join(arg0, name));
      const outside = join(root, "outside-secret");
      await writeFile(outside, "secret", { mode: 0o640 });
      await symlink(outside, join(dir, "auth.json"));
      const d = takeBackDeps();
      await takeBackRunDir(dir, d);
      expect(d.calls).toEqual([
        ["unshare", "chown", "-R", "-P", "-h", "--", "0:0", dir],
      ]);
      for (const link of [
        join(arg0, "apply_patch"),
        join(arg0, "codex-linux-sandbox"),
        join(dir, "auth.json"),
      ])
        await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(join(arg0, ".lock"))).mode & 0o7777).toBe(0o600);
      // the link's target is untouched
      expect((await stat(outside)).mode & 0o7777).toBe(0o640);
      expect(await readFile(outside, "utf8")).toBe("secret");
    });

    it("removes a socket a run made", async () => {
      const server: Server = createServer();
      await new Promise<void>((resolve) =>
        server.listen(join(dir, "cli", "sock"), resolve),
      );
      try {
        await takeBackRunDir(dir, takeBackDeps());
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
      await expect(lstat(join(dir, "cli", "sock"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect((await lstat(dir)).isDirectory()).toBe(true);
    });

    it("fails on an entry still not the daemon's, or a hard link", async () => {
      await expect(
        takeBackRunDir(dir, takeBackDeps({ [join(dir, "token")]: IDS.uid })),
      ).rejects.toThrow("an entry is not the daemon's");
      await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });

      await mkdir(dir, { mode: 0o700 });
      await writeFile(join(dir, "a"), "x", { mode: 0o600 });
      await link(join(dir, "a"), join(dir, "b"));
      await expect(takeBackRunDir(dir, takeBackDeps())).rejects.toThrow(
        "more than one link",
      );
      await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("fails on too many entries", async () => {
      for (let i = 0; i < 300; i++)
        await writeFile(join(dir, `f${i}`), "", { mode: 0o600 });
      await expect(takeBackRunDir(dir, takeBackDeps())).rejects.toThrow(
        "too large",
      );
      await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("refuses a parent that isn't private, before any podman call", async () => {
      await chmod(root, 0o777);
      const d = takeBackDeps();
      await expect(takeBackRunDir(dir, d)).rejects.toThrow("not private");
      expect(d.calls).toEqual([]);
      await chmod(root, 0o700);
    });
  });
});

// A persistent directory (a project's browser profiles): the run writes what
// it likes there, symlinks included, so the tree is never walked; only the
// directory itself is checked, before and after the chown.
describe("persistent directory handoff", () => {
  let root: string;
  let dir: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "persistent-"));
    await chmod(root, 0o700);
    dir = join(root, "profiles");
    await mkdir(join(dir, "cocalc-browser"), {
      recursive: true,
      mode: 0o755,
    });
    // what Chromium leaves in a profile: a dangling symlink, a file
    await symlink("host-12345", join(dir, "cocalc-browser", "SingletonLock"));
    await writeFile(join(dir, "cocalc-browser", "Preferences"), "{}");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // the owner the host shows for dir: `owner` before podman unshare chown,
  // then whatever the chown makes it (unless `chowns` is false)
  const persistentDeps = ({
    owner = { uid: UID, gid: UID },
    mode,
    chowns = true,
  }: {
    owner?: { uid: number; gid: number };
    mode?: number;
    chowns?: boolean;
  } = {}): HandoffDeps & { calls: string[][] } => {
    const calls: string[][] = [];
    let shown = owner;
    return {
      calls,
      daemonUid: UID,
      podman: async (args) => {
        calls.push(args);
        if (args[1] === "chown" && chowns)
          shown =
            args.at(-2) === "0:0"
              ? { uid: UID, gid: UID }
              : { uid: IDS.uid, gid: IDS.gid };
        return { stdout: "" };
      },
      lstat: (async (path: string) => {
        const info = await lstat(path);
        if (path !== dir) return info;
        return Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
          ...shown,
          ...(mode == null ? {} : { mode: (info.mode & ~0o7777) | mode }),
        });
      }) as any,
    };
  };

  it("hands the daemon's directory over, symlinks and all, without walking it", async () => {
    const d = persistentDeps();
    await expect(handOffPersistentDir(dir, IDS, d)).resolves.toBe(
      "handed-over",
    );
    expect(d.calls).toEqual([
      ["unshare", "chown", "-R", "-P", "-h", "--", "4194305:4194305", dir],
    ]);
    expect((await stat(dir)).mode & 0o7777).toBe(0o700);
    // nothing inside was touched
    expect((await stat(join(dir, "cocalc-browser"))).mode & 0o7777).toBe(0o755);
    expect(
      (
        await lstat(join(dir, "cocalc-browser", "SingletonLock"))
      ).isSymbolicLink(),
    ).toBe(true);
  });

  it("refuses when the host doesn't show the run's ids afterwards", async () => {
    await expect(
      handOffPersistentDir(dir, IDS, persistentDeps({ chowns: false })),
    ).rejects.toThrow(`not the run's ${IDS.uid}:${IDS.gid}`);
  });

  it("uses an earlier run's directory as it is, if nobody else may write it", async () => {
    const d = persistentDeps({ owner: { uid: IDS.uid, gid: IDS.gid } });
    await expect(handOffPersistentDir(dir, IDS, d)).resolves.toBe("kept");
    expect(d.calls).toEqual([]);
    for (const mode of [0o720, 0o702, 0o777]) {
      const open = persistentDeps({
        owner: { uid: IDS.uid, gid: IDS.gid },
        mode,
      });
      await expect(handOffPersistentDir(dir, IDS, open)).rejects.toThrow(
        "others may write it",
      );
      expect(open.calls).toEqual([]);
    }
    // the run's uid, another group
    await expect(
      handOffPersistentDir(
        dir,
        IDS,
        persistentDeps({ owner: { uid: IDS.uid, gid: 4242 } }),
      ),
    ).rejects.toThrow("others may write it");
  });

  it("refuses another owner, a symlink, a parent that isn't private, and the daemon's uid, before any podman call", async () => {
    const other = persistentDeps({ owner: { uid: 12345, gid: 12345 } });
    await expect(handOffPersistentDir(dir, IDS, other)).rejects.toThrow(
      "neither the daemon's nor the run's",
    );
    expect(other.calls).toEqual([]);

    await symlink(dir, join(root, "alias"));
    const alias = persistentDeps();
    await expect(
      handOffPersistentDir(join(root, "alias"), IDS, alias),
    ).rejects.toThrow("not a directory");
    await expect(
      takeBackPersistentDir(join(root, "alias"), alias),
    ).rejects.toThrow("not a directory");
    expect(alias.calls).toEqual([]);

    for (const mode of [0o750, 0o777]) {
      await chmod(root, mode);
      const d = persistentDeps();
      await expect(handOffPersistentDir(dir, IDS, d)).rejects.toThrow(
        "parent is not private",
      );
      await expect(takeBackPersistentDir(dir, d)).rejects.toThrow(
        "parent is not private",
      );
      expect(d.calls).toEqual([]);
    }
    await chmod(root, 0o700);

    await expect(
      handOffPersistentDir(dir, { ...IDS, uid: UID }, persistentDeps()),
    ).rejects.toThrow("daemon's");
    await expect(
      handOffPersistentDir(dir, { ...IDS, innerGid: 0 }, persistentDeps()),
    ).rejects.toThrow("ids are unknown");
  });

  it("takes a directory back from the run's ids, or leaves the daemon's as it is", async () => {
    const mine = persistentDeps();
    await expect(takeBackPersistentDir(dir, mine)).resolves.toBe("kept");
    expect(mine.calls).toEqual([]);

    await chmod(dir, 0o755);
    const theirs = persistentDeps({ owner: { uid: IDS.uid, gid: IDS.gid } });
    await expect(takeBackPersistentDir(dir, theirs)).resolves.toBe(
      "taken-back",
    );
    expect(theirs.calls).toEqual([
      ["unshare", "chown", "-R", "-P", "-h", "--", "0:0", dir],
    ]);
    expect((await stat(dir)).mode & 0o7777).toBe(0o700);
    expect(
      (
        await lstat(join(dir, "cocalc-browser", "SingletonLock"))
      ).isSymbolicLink(),
    ).toBe(true);

    const stuck = persistentDeps({
      owner: { uid: IDS.uid, gid: IDS.gid },
      chowns: false,
    });
    await expect(takeBackPersistentDir(dir, stuck)).rejects.toThrow(
      `still ${IDS.uid}'s, not the daemon's`,
    );
  });
});
