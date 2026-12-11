import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import { make_patch } from "@cocalc/util/dmp";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  PathLockTimeoutError,
  pathLockCount,
  withPathLocks,
} from "./path-lock";

const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

describe("withPathLocks", () => {
  it("runs holders of the same key one at a time, in order", async () => {
    const events: string[] = [];
    const hold = (name: string, ms: number) =>
      withPathLocks(["/a"], async () => {
        events.push(`${name}:start`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        events.push(`${name}:end`);
      });
    await Promise.all([hold("one", 20), hold("two", 1), hold("three", 1)]);
    expect(events).toEqual([
      "one:start",
      "one:end",
      "two:start",
      "two:end",
      "three:start",
      "three:end",
    ]);
    expect(pathLockCount()).toBe(0);
  });

  it("lets different keys run at the same time", async () => {
    let active = 0;
    let maxActive = 0;
    const hold = (key: string) =>
      withPathLocks([key], async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
      });
    await Promise.all([hold("/a"), hold("/b"), hold("/c")]);
    expect(maxActive).toBe(3);
  });

  it("takes several keys in a fixed order, so crossed renames don't deadlock", async () => {
    const done: string[] = [];
    await Promise.all([
      withPathLocks(["/x", "/y"], async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        done.push("x->y");
      }),
      withPathLocks(["/y", "/x"], async () => {
        done.push("y->x");
      }),
    ]);
    expect(done.sort()).toEqual(["x->y", "y->x"]);
    expect(pathLockCount()).toBe(0);
  });

  it("releases the lock when the holder throws", async () => {
    await expect(
      withPathLocks(["/a"], async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(withPathLocks(["/a"], async () => "next")).resolves.toBe(
      "next",
    );
    expect(pathLockCount()).toBe(0);
  });
});

describe("bounded lock wait", () => {
  it("gives up with EBUSY behind a stuck holder, without blocking later waiters", async () => {
    let unstick!: () => void;
    const stuck = withPathLocks(
      ["/s"],
      () => new Promise<void>((resolve) => (unstick = resolve)),
    );
    await expect(
      withPathLocks(["/s"], async () => "never", { wait_ms: 20 }),
    ).rejects.toBeInstanceOf(PathLockTimeoutError);
    await expect(
      withPathLocks(["/s"], async () => "x", { wait_ms: 20 }),
    ).rejects.toMatchObject({ code: "EBUSY" });
    // the waiters that gave up don't hold up the next one
    const next = withPathLocks(["/s"], async () => "next");
    unstick();
    await stuck;
    await expect(next).resolves.toBe("next");
    expect(pathLockCount()).toBe(0);
  });
});

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

describe("sandbox mutations hold the path lock (G6)", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "cocalc-path-lock-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("lets only one of two patch writes on the same base succeed, across sandbox instances", async () => {
    const base = "line one\nline two\n";
    await writeFile(join(home, "a.txt"), base);
    // Two instances for the same project, as the fs service and the edit
    // journal each create one.
    const fs1 = new SandboxedFilesystem(home);
    const fs2 = new SandboxedFilesystem(home);
    const write = (fs: SandboxedFilesystem, text: string) =>
      fs.writeFile("a.txt", {
        patch: make_patch(base, text),
        sha256: sha256(base),
      });
    const results = await Promise.allSettled([
      write(fs1, `${base}from tab 1\n`),
      write(fs2, `${base}from tab 2\n`),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.code).toBe("ETAG_MISMATCH");
    const onDisk = await readFile(join(home, "a.txt"), "utf8");
    expect([`${base}from tab 1\n`, `${base}from tab 2\n`]).toContain(onDisk);
  });

  it("orders a patch write against a concurrent plain write, rename and unlink", async () => {
    const base = "base\n";
    const fs = new SandboxedFilesystem(home);
    for (const other of ["writeFile", "rename", "unlink"] as const) {
      await writeFile(join(home, "b.txt"), base);
      await rm(join(home, "c.txt"), { force: true });
      const patchWrite = fs.writeFile("b.txt", {
        patch: make_patch(base, `${base}patched\n`),
        sha256: sha256(base),
      });
      const otherOp =
        other === "writeFile"
          ? fs.writeFile("b.txt", "plain\n")
          : other === "rename"
            ? fs.rename("b.txt", "c.txt")
            : fs.unlink("b.txt");
      const [patchResult, otherResult] = await Promise.allSettled([
        patchWrite,
        otherOp,
      ]);
      // Whichever ran first, the patch write either saw the base or was
      // refused; it never applied over a file another mutation had changed.
      expect(otherResult.status).toBe("fulfilled");
      if (patchResult.status === "rejected") {
        expect(patchResult.reason.code).toBe("ETAG_MISMATCH");
        continue;
      }
      if (other === "writeFile") {
        expect(await readFile(join(home, "b.txt"), "utf8")).toBe("plain\n");
      } else if (other === "rename") {
        expect(await readFile(join(home, "c.txt"), "utf8")).toBe(
          `${base}patched\n`,
        );
      }
    }
    expect(pathLockCount()).toBe(0);
  });

  // Hostile: hold a path's lock from outside (as a patch write between its
  // check and its write does), start a mutation, and prove it doesn't touch
  // the file until the lock is released.
  async function provesSerialized(
    lockPath: string,
    op: () => Promise<unknown>,
    unchanged: () => Promise<void>,
  ) {
    let release!: () => void;
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const key = join(await realpath(dirname(lockPath)), basename(lockPath));
    const holder = withPathLocks([key], async () => {
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await isHeld;
    let done = false;
    const running = op().finally(() => (done = true));
    await tick();
    expect(done).toBe(false);
    await unchanged();
    release();
    await holder;
    await running;
  }

  it("serializes appendFile, truncate, copyFile, move, rm, rmdir and symlink with a write", async () => {
    const fs = new SandboxedFilesystem(home);
    const b = join(home, "b.txt");
    const same = async () => expect(await readFile(b, "utf8")).toBe("base\n");
    const cases: [string, () => Promise<unknown>][] = [
      ["appendFile", () => fs.appendFile("b.txt", "appended\n")],
      ["truncate", () => fs.truncate("b.txt", 0)],
      [
        "copyFile",
        async () => {
          await writeFile(join(home, "src.txt"), "copied\n");
          return await fs.copyFile("src.txt", "b.txt");
        },
      ],
      ["move", () => fs.move("b.txt", "moved.txt", { overwrite: true })],
      ["rm", () => fs.rm("b.txt")],
    ];
    for (const [name, op] of cases) {
      await writeFile(b, "base\n");
      await provesSerialized(b, op, same).catch((err) => {
        throw new Error(`${name}: ${err}`);
      });
    }
    // rmdir and symlink on paths of their own
    await mkdir(join(home, "d"));
    await provesSerialized(
      join(home, "d"),
      () => fs.rmdir("d"),
      async () => expect((await fs.stat("d")).isDirectory()).toBe(true),
    );
    await writeFile(b, "base\n");
    await provesSerialized(
      join(home, "l"),
      () =>
        new SandboxedFilesystem(home, { unsafeMode: true }).symlink(
          "b.txt",
          "l",
        ),
      async () =>
        expect(fs.lstat("l")).rejects.toMatchObject({ code: "ENOENT" }),
    );
    expect(pathLockCount()).toBe(0);
  });

  it("doesn't let an append made during a patch write's check be lost", async () => {
    const base = "base\n";
    await writeFile(join(home, "e.txt"), base);
    const fs = new SandboxedFilesystem(home);
    const [patch, append] = await Promise.allSettled([
      fs.writeFile("e.txt", {
        patch: make_patch(base, `${base}patched\n`),
        sha256: sha256(base),
      }),
      fs.appendFile("e.txt", "appended\n"),
    ]);
    expect(append.status).toBe("fulfilled");
    const onDisk = await readFile(join(home, "e.txt"), "utf8");
    // either order is fine; dropping the append is not
    expect(onDisk).toContain("appended\n");
    if (patch.status === "fulfilled") {
      expect(onDisk).toBe(`${base}patched\nappended\n`);
    } else {
      expect(patch.reason.code).toBe("ETAG_MISMATCH");
    }
  });

  it("takes the same lock through a symlinked folder", async () => {
    await mkdir(join(home, "real"));
    await writeFile(join(home, "real", "f.txt"), "base\n");
    await symlink("real", join(home, "alias"));
    const fs = new SandboxedFilesystem(home);
    await provesSerialized(
      join(home, "real", "f.txt"),
      () => fs.writeFile("alias/f.txt", "via alias\n").catch(() => {}),
      async () =>
        expect(await readFile(join(home, "real", "f.txt"), "utf8")).toBe(
          "base\n",
        ),
    );
  });
});

describe("a sandbox whose home vanished (a deleted project)", () => {
  it("fails writes and folder creation, and never recreates the home", async () => {
    const parent = await mkdtemp(join(tmpdir(), "cocalc-vanished-"));
    const home = join(parent, "home");
    try {
      await mkdir(home);
      await writeFile(join(home, "a.txt"), "x");
      const fs = new SandboxedFilesystem(home);
      await fs.readFile("a.txt");
      await rm(home, { recursive: true });
      for (const op of [
        () => fs.mkdir("d/e", { recursive: true }),
        () => fs.writeFile("b.txt", "y"),
        () => fs.appendFile("c.txt", "y"),
        () => fs.cp("a.txt", "z.txt"),
      ]) {
        await expect(op()).rejects.toBeDefined();
      }
      await expect(readFile(join(home, "b.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(mkdtemp(join(home, "probe-"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
