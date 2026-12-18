import {
  isSameOrWithin,
  relativePathWithin,
  SandboxedFilesystem,
} from "@cocalc/backend/sandbox";
import {
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  readdir,
  realpath,
  rm,
  rename,
  readFile,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import {
  linkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { make_patch } from "@cocalc/util/dmp";
import { delay } from "awaiting";

let tempDir;
beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "cocalc"));
});

async function expectRejectsWithError(
  promise: Promise<unknown>,
): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error("Expected promise to reject with Error");
}

const describeIfLinux = process.platform === "linux" ? describe : describe.skip;

describeIfLinux("authorized regular-file reads", () => {
  it("reads the authorized opened file after its path is replaced", async () => {
    const root = await mkdtemp(join(tmpdir(), "cocalc-viewer-read-"));
    try {
      writeFileSync(join(root, "approved.txt"), "approved");
      writeFileSync(join(root, "private.txt"), "private");
      const fs = new SandboxedFilesystem(root);
      const content = await fs.readRegularFileAuthorized({
        path: "approved.txt",
        encoding: "utf8",
        authorizeCanonicalIdentity: (identity) => {
          expect(identity).toContain("approved.txt");
          renameSync(join(root, "approved.txt"), join(root, "old.txt"));
          symlinkSync("private.txt", join(root, "approved.txt"));
        },
      });
      expect(content).toBe("approved");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects FIFOs and oversized regular files before reading", async () => {
    const root = await mkdtemp(join(tmpdir(), "cocalc-viewer-read-"));
    try {
      execFileSync("mkfifo", [join(root, "pipe")]);
      writeFileSync(join(root, "large.txt"), "abcd");
      const fs = new SandboxedFilesystem(root);
      await expect(
        fs.readRegularFileAuthorized({
          path: "pipe",
          authorizeCanonicalIdentity: () => {},
        }),
      ).rejects.toMatchObject({ code: "EACCES" });
      await expect(
        fs.readRegularFileAuthorized({
          path: "large.txt",
          maxBytes: 3,
          authorizeCanonicalIdentity: () => {},
        }),
      ).rejects.toMatchObject({ code: "EFBIG" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("sandbox path containment", () => {
  it("recognizes Windows descendants without treating siblings as contained", () => {
    const base = "C:\\Users\\user\\CoCalc";
    expect(
      relativePathWithin(
        "C:\\Users\\user\\CoCalc\\docs\\a.md",
        base,
        path.win32,
      ),
    ).toBe("docs\\a.md");
    expect(
      relativePathWithin(
        "C:\\Users\\user\\CoCalc-other\\a.md",
        base,
        path.win32,
      ),
    ).toBeUndefined();
    expect(
      relativePathWithin("D:\\Users\\user\\CoCalc\\a.md", base, path.win32),
    ).toBeUndefined();
  });

  it("isSameOrWithin compares by segments, including a root base", () => {
    expect(isSameOrWithin("/x/y", "/")).toBe(true);
    expect(isSameOrWithin("/", "/")).toBe(true);
    expect(isSameOrWithin("/a/b", "/a")).toBe(true);
    expect(isSameOrWithin("/a", "/a")).toBe(true);
    expect(isSameOrWithin("/ab", "/a")).toBe(false);
    expect(isSameOrWithin("/a", "/a/b")).toBe(false);
  });
});

describeIfLinux(
  "test using the filesystem sandbox to do a few standard things",
  () => {
    let fs;
    it("creates and reads file", async () => {
      await mkdir(join(tempDir, "test-1"));
      fs = new SandboxedFilesystem(join(tempDir, "test-1"));
      await fs.writeFile("a", "hi");
      const r = await fs.readFile("a", "utf8");
      expect(r).toEqual("hi");
      expect(fs.unsafeMode).toBe(false);
    });

    it("truncate file", async () => {
      await fs.writeFile("b", "hello");
      await fs.truncate("b", 4);
      const r = await fs.readFile("b", "utf8");
      expect(r).toEqual("hell");
    });
  },
);

describeIfLinux("baseline mutator parity behavior", () => {
  let fs;
  it("creates sandbox", async () => {
    await mkdir(join(tempDir, "test-mutators"));
    fs = new SandboxedFilesystem(join(tempDir, "test-mutators"));
  });

  it("supports write overwrite and append", async () => {
    await fs.writeFile("a.txt", "alpha");
    expect(await fs.readFile("a.txt", "utf8")).toBe("alpha");

    await fs.writeFile("a.txt", "beta");
    expect(await fs.readFile("a.txt", "utf8")).toBe("beta");

    await fs.appendFile("a.txt", "-tail");
    expect(await fs.readFile("a.txt", "utf8")).toBe("beta-tail");
  });

  it("supports copy, rename, move and unlink", async () => {
    await fs.copyFile("a.txt", "copy.txt");
    expect(await fs.readFile("copy.txt", "utf8")).toBe("beta-tail");

    await fs.rename("copy.txt", "renamed.txt");
    expect(await fs.exists("copy.txt")).toBe(false);
    expect(await fs.readFile("renamed.txt", "utf8")).toBe("beta-tail");

    await fs.mkdir("dst");
    await fs.move("renamed.txt", "dst/moved.txt");
    expect(await fs.exists("renamed.txt")).toBe(false);
    expect(await fs.readFile("dst/moved.txt", "utf8")).toBe("beta-tail");

    await fs.unlink("dst/moved.txt");
    expect(await fs.exists("dst/moved.txt")).toBe(false);
  });

  it("move defaults to no-overwrite behavior", async () => {
    await fs.writeFile("move-src.txt", "new");
    await fs.writeFile("move-dest.txt", "old");
    await expect(
      fs.move("move-src.txt", "move-dest.txt"),
    ).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(await fs.readFile("move-src.txt", "utf8")).toBe("new");
    expect(await fs.readFile("move-dest.txt", "utf8")).toBe("old");
  });

  it("supports cp for single files and arrays", async () => {
    await fs.writeFile("cp-source.txt", "cp-data");
    await fs.cp("cp-source.txt", "cp-target.txt");
    expect(await fs.readFile("cp-target.txt", "utf8")).toBe("cp-data");

    await fs.mkdir("cp-dir");
    await fs.cp(["cp-source.txt"], "cp-dir");
    expect(await fs.readFile("cp-dir/cp-source.txt", "utf8")).toBe("cp-data");
  });

  it("does not overwrite regular files when cp force is false", async () => {
    await fs.writeFile("cp-no-clobber-source.txt", "new");
    await fs.writeFile("cp-no-clobber-target.txt", "existing");

    await fs.cp("cp-no-clobber-source.txt", "cp-no-clobber-target.txt", {
      force: false,
    });

    expect(await fs.readFile("cp-no-clobber-target.txt", "utf8")).toBe(
      "existing",
    );
  });

  it("does not stage data when a no-clobber destination already exists", async () => {
    await fs.writeFile("cp-fast-path-source.txt", "new");
    await fs.writeFile("cp-fast-path-target.txt", "existing");
    const copyFile = fs.copyFile;
    fs.copyFile = jest.fn(copyFile);

    try {
      await fs.cp("cp-fast-path-source.txt", "cp-fast-path-target.txt", {
        force: false,
      });
      expect(fs.copyFile).not.toHaveBeenCalled();
    } finally {
      fs.copyFile = copyFile;
    }
  });

  it("rejects a no-clobber copy onto the same inode", async () => {
    await fs.writeFile("cp-same-file.txt", "data");

    await expect(
      fs.cp("cp-same-file.txt", "cp-same-file.txt", {
        force: false,
      }),
    ).rejects.toMatchObject({ code: "ERR_FS_CP_EINVAL" });
  });

  it("treats a destination symlink as an existing entry", async () => {
    await fs.writeFile("cp-symlink-source.txt", "data");
    await symlink(
      "cp-symlink-source.txt",
      join(tempDir, "test-mutators", "cp-symlink-target.txt"),
    );

    await fs.cp("cp-symlink-source.txt", "cp-symlink-target.txt", {
      force: false,
    });
    expect(await fs.readlink("cp-symlink-target.txt")).toBe(
      "cp-symlink-source.txt",
    );

    await expect(
      fs.cp("cp-symlink-source.txt", "cp-symlink-target.txt", {
        force: false,
        errorOnExist: true,
      }),
    ).rejects.toMatchObject({ code: "ERR_FS_CP_EEXIST" });
  });

  it("supports a no-clobber destination at NAME_MAX", async () => {
    const destination = "d".repeat(255);
    await fs.writeFile("cp-name-max-source.txt", "data");

    await fs.cp("cp-name-max-source.txt", destination, { force: false });

    expect(await fs.readFile(destination, "utf8")).toBe("data");
  });

  it("does not overwrite nested regular files during recursive cp", async () => {
    await fs.mkdir("cp-no-clobber-source/nested", { recursive: true });
    await fs.mkdir("cp-no-clobber-target/nested", { recursive: true });
    await fs.writeFile("cp-no-clobber-source/nested/existing.txt", "new");
    await fs.writeFile("cp-no-clobber-source/nested/added.txt", "added");
    await fs.writeFile("cp-no-clobber-target/nested/existing.txt", "existing");

    await fs.cp("cp-no-clobber-source", "cp-no-clobber-target", {
      recursive: true,
      force: false,
    });

    expect(
      await fs.readFile("cp-no-clobber-target/nested/existing.txt", "utf8"),
    ).toBe("existing");
    expect(
      await fs.readFile("cp-no-clobber-target/nested/added.txt", "utf8"),
    ).toBe("added");
  });

  it("reports existing regular files when cp errorOnExist is set", async () => {
    await fs.writeFile("cp-existing-source.txt", "new");
    await fs.writeFile("cp-existing-target.txt", "existing");

    await expect(
      fs.cp("cp-existing-source.txt", "cp-existing-target.txt", {
        force: false,
        errorOnExist: true,
      }),
    ).rejects.toMatchObject({ code: "ERR_FS_CP_EEXIST" });
    expect(await fs.readFile("cp-existing-target.txt", "utf8")).toBe(
      "existing",
    );
  });

  it("does not overwrite a file created concurrently with force false", async () => {
    await fs.writeFile("cp-race-source.txt", "source");
    const target = await fs.getOpenAt2DualPathTarget(
      "cp-race-source.txt",
      "cp-race-target.txt",
    );
    expect(target).not.toBeNull();
    const copyFileNoReplace = target.root.copyFileNoReplace;
    target.root.copyFileNoReplace = (src: string, dest: string) => {
      writeFileSync(join(fs.path, dest), "user-data");
      return copyFileNoReplace.call(target.root, src, dest);
    };

    try {
      await fs.cp("cp-race-source.txt", "cp-race-target.txt", {
        force: false,
      });
    } finally {
      target.root.copyFileNoReplace = copyFileNoReplace;
    }

    expect(await fs.readFile("cp-race-target.txt", "utf8")).toBe("user-data");
  });

  it("rejects a destination raced into a hard link to the source", async () => {
    await fs.writeFile("cp-race-hardlink-source.txt", "source");
    const target = await fs.getOpenAt2DualPathTarget(
      "cp-race-hardlink-source.txt",
      "cp-race-hardlink-target.txt",
    );
    expect(target).not.toBeNull();
    const copyFileNoReplace = target.root.copyFileNoReplace;
    target.root.copyFileNoReplace = (src: string, dest: string) => {
      linkSync(join(fs.path, src), join(fs.path, dest));
      return copyFileNoReplace.call(target.root, src, dest);
    };

    try {
      await expect(
        fs.cp("cp-race-hardlink-source.txt", "cp-race-hardlink-target.txt", {
          force: false,
        }),
      ).rejects.toMatchObject({ code: "ERR_FS_CP_EINVAL" });
    } finally {
      target.root.copyFileNoReplace = copyFileNoReplace;
    }
  });

  it("fails closed when atomic no-replace copy is unavailable", async () => {
    await fs.writeFile("cp-no-replace-source.txt", "source");
    const getTarget = fs.getOpenAt2DualPathTarget;
    fs.getOpenAt2DualPathTarget = async () => null;

    try {
      await expect(
        fs.cp("cp-no-replace-source.txt", "cp-no-replace-target.txt", {
          force: false,
        }),
      ).rejects.toMatchObject({ code: "ENOTSUP" });
    } finally {
      fs.getOpenAt2DualPathTarget = getTarget;
    }

    expect(await fs.exists("cp-no-replace-target.txt")).toBe(false);
  });

  it("does not expose staging entries during a no-clobber copy", async () => {
    await fs.writeFile("cp-atomic-source.txt", "source");
    const sandboxRoot = join(tempDir, "test-mutators");
    const initialEntries = new Set(await readdir(sandboxRoot));
    await fs.cp("cp-atomic-source.txt", "cp-atomic-target.txt", {
      force: false,
    });

    expect(await fs.readFile("cp-atomic-target.txt", "utf8")).toBe("source");
    expect(
      (await readdir(sandboxRoot)).filter(
        (name) => !initialEntries.has(name) && name !== "cp-atomic-target.txt",
      ),
    ).toEqual([]);
  });

  it("rejects copying a file onto an existing directory", async () => {
    await fs.writeFile("cp-file-to-dir-source.txt", "source");
    await fs.mkdir("cp-file-to-dir-target");

    await expect(
      fs.cp("cp-file-to-dir-source.txt", "cp-file-to-dir-target", {
        force: false,
      }),
    ).rejects.toMatchObject({ code: "ERR_FS_CP_NON_DIR_TO_DIR" });
  });

  it("preserves dangling symlinks during recursive cp", async () => {
    await fs.mkdir("cp-links");
    await symlink("missing-target", join(fs.path, "cp-links", "doc"));

    await fs.cp("cp-links", "copied-links", { recursive: true });

    expect((await fs.lstat("copied-links/doc")).isSymbolicLink()).toBe(true);
    expect(await fs.readlink("copied-links/doc")).toBe("missing-target");
  });

  it("overwrites an existing dangling symlink during recursive cp", async () => {
    await fs.mkdir("cp-links-source");
    await fs.mkdir("cp-links-dest");
    await symlink(
      "new-missing-target",
      join(fs.path, "cp-links-source", "doc"),
    );
    await symlink("old-missing-target", join(fs.path, "cp-links-dest", "doc"));

    await fs.cp("cp-links-source", "cp-links-dest", {
      recursive: true,
      force: true,
    });

    expect(await fs.readlink("cp-links-dest/doc")).toBe("new-missing-target");
  });

  it("supports rm for single path and array path arguments", async () => {
    await fs.writeFile("x.txt", "x");
    await fs.writeFile("y.txt", "y");
    await fs.rm(["x.txt", "y.txt"]);
    expect(await fs.exists("x.txt")).toBe(false);
    expect(await fs.exists("y.txt")).toBe(false);

    await fs.mkdir("tmp");
    await fs.writeFile("tmp/z.txt", "z");
    await fs.rm("tmp", { recursive: true });
    expect(await fs.exists("tmp")).toBe(false);
  });
});

describe("rm and rmdir never remove the sandbox root", () => {
  // Each resolves to the home itself ("/" is the home when there is no rootfs).
  const roots = ["", ".", "./", "/", "..", "a/..", "a/b/../..", "a/b/../../.."];
  let home: string;
  let fs: SandboxedFilesystem;
  beforeEach(async () => {
    home = await mkdtemp(join(tempDir, "rm-root-"));
    await mkdir(join(home, "a", "b"), { recursive: true });
    await writeFile(join(home, "a", "b", "f.txt"), "f");
    await writeFile(join(home, "keep.txt"), "k");
    fs = new SandboxedFilesystem(home);
  });

  it.each(roots)("refuses rm -r of %j and keeps the home", async (p) => {
    await expect(fs.rm(p, { recursive: true, force: true })).rejects.toThrow(
      /cannot remove the root/,
    );
    await expect(
      fs.rm([p, "keep.txt"], { recursive: true, force: true }),
    ).rejects.toThrow(/cannot remove the root/);
    expect((await readdir(home)).sort()).toEqual(["a", "keep.txt"]);
    expect(await readFile(join(home, "a", "b", "f.txt"), "utf8")).toBe("f");
  });

  it.each(roots)("refuses rmdir of %j", async (p) => {
    await expect(fs.rmdir(p, { recursive: true })).rejects.toThrow(
      /cannot remove the root/,
    );
    expect((await readdir(home)).sort()).toEqual(["a", "keep.txt"]);
  });

  it("checks the root before read-only, in rm and rmdir alike", async () => {
    const ro = new SandboxedFilesystem(home, { readonly: true });
    await expect(ro.rm("", { recursive: true })).rejects.toThrow(
      /cannot remove the root/,
    );
    await expect(ro.rmdir("")).rejects.toThrow(/cannot remove the root/);
    await expect(ro.rm("a", { recursive: true })).rejects.toThrow(/read only/);
    await expect(ro.rmdir("a")).rejects.toThrow(/read only/);
  });

  it("refuses the rootfs, /tmp, /scratch and home-alias roots but not their children", async () => {
    const base = await mkdtemp(join(tempDir, "rm-roots-"));
    const dirs = {
      rootfs: join(base, "rootfs"),
      scratch: join(base, "scratch"),
      sharedScratch: join(base, "shared"),
    };
    for (const d of Object.values(dirs)) {
      await mkdir(join(d, "child"), { recursive: true });
    }
    await mkdir(join(home, "child"));
    const fs = new SandboxedFilesystem(home, {
      ...dirs,
      homeAliases: ["/home/user"],
    });
    for (const p of [
      "/",
      "/tmp",
      "/tmp/",
      "/tmp/child/..",
      "/scratch",
      "/scratch/.",
      "/home/user",
      "/home/user/",
      "/home/user/child/..",
    ]) {
      await expect(fs.rm(p, { recursive: true, force: true })).rejects.toThrow(
        /cannot remove the root/,
      );
      await expect(fs.rmdir(p, { recursive: true })).rejects.toThrow(
        /cannot remove the root/,
      );
    }
    for (const d of Object.values(dirs)) {
      expect(await readdir(d)).toEqual(["child"]);
    }
    expect(await readdir(home)).toContain("child");

    await fs.rm("/child", { recursive: true });
    await fs.rm("/tmp/child", { recursive: true });
    await fs.rm("/scratch/child", { recursive: true });
    await fs.rm("/home/user/child", { recursive: true });
    for (const d of Object.values(dirs)) {
      expect(await readdir(d)).toEqual([]);
    }
    expect(await readdir(home)).not.toContain("child");
  });

  it("still removes a subfolder, including one named with spaces", async () => {
    await mkdir(join(home, "Lab 1 2026", "Student Notebooks"), {
      recursive: true,
    });
    await fs.rm("Lab 1 2026/Student Notebooks", {
      recursive: true,
      force: true,
    });
    expect((await readdir(home)).sort()).toEqual([
      "Lab 1 2026",
      "a",
      "keep.txt",
    ]);
    await fs.rm("a/b/", { recursive: true, force: true });
    expect(await readdir(join(home, "a"))).toEqual([]);
  });
});

describeIfLinux("authorized read streams", () => {
  it("authorizes the canonical identity of the opened handle and preserves ranges", async () => {
    const home = join(tempDir, "authorized-read-stream");
    await mkdir(join(home, "docs"), { recursive: true });
    await writeFile(join(home, "docs", "a.txt"), "hello");
    const fs = new SandboxedFilesystem(home, {
      homeAliases: ["/home/user"],
    });
    let canonicalIdentity: string | undefined;

    const stream = await fs.createAuthorizedReadStream(
      "/home/user/docs/a.txt",
      { start: 1, end: 3 },
      (openedIdentity) => {
        canonicalIdentity = openedIdentity;
      },
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }

    expect(canonicalIdentity).toBe("/home/user/docs/a.txt");
    expect(Buffer.concat(chunks).toString()).toBe("ell");
  });

  it("closes the opened handle when authorization fails", async () => {
    const home = join(tempDir, "denied-read-stream");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "private.txt"), "secret");
    const fs = new SandboxedFilesystem(home, {
      homeAliases: ["/home/user"],
    });

    await expect(
      fs.createAuthorizedReadStream("/home/user/private.txt", {}, () => {
        throw new Error("denied");
      }),
    ).rejects.toThrow("denied");
  });
});

describeIfLinux("descriptor-anchored streamed writes and subtrees", () => {
  it("keeps a streamed write on the opened inode after its path is replaced", async () => {
    const home = await mkdtemp(join(tempDir, "streamed-write-home-"));
    const outside = await mkdtemp(join(tempDir, "streamed-write-outside-"));
    await mkdir(join(home, "upload"));
    await writeFile(join(home, "upload", "target.txt"), "inside");
    await writeFile(join(outside, "target.txt"), "outside");
    const fs = new SandboxedFilesystem(home);

    const stream = await fs.createWriteStream("upload/target.txt");
    await rename(join(home, "upload"), join(home, "opened-upload"));
    await symlink(outside, join(home, "upload"));
    const closed = once(stream, "close");
    stream.end("replacement");
    await closed;

    expect(
      await readFile(join(home, "opened-upload", "target.txt"), "utf8"),
    ).toBe("replacement");
    expect(await readFile(join(outside, "target.txt"), "utf8")).toBe("outside");
  });

  it("rejects a streamed write through an escaping parent symlink", async () => {
    const home = await mkdtemp(join(tempDir, "streamed-write-denied-home-"));
    const outside = await mkdtemp(
      join(tempDir, "streamed-write-denied-outside-"),
    );
    await writeFile(join(outside, "target.txt"), "outside");
    await symlink(outside, join(home, "upload"));
    const fs = new SandboxedFilesystem(home);

    await expect(fs.createWriteStream("upload/target.txt")).rejects.toThrow();
    expect(await readFile(join(outside, "target.txt"), "utf8")).toBe("outside");
  });

  it("keeps an opened read-only subtree anchored after its path is replaced", async () => {
    const home = await mkdtemp(join(tempDir, "subtree-home-"));
    const outside = await mkdtemp(join(tempDir, "subtree-outside-"));
    await mkdir(join(home, "public"));
    await writeFile(join(home, "public", "index.html"), "inside");
    await writeFile(join(outside, "index.html"), "outside");
    const fs = new SandboxedFilesystem(home);
    const subtree = await fs.openReadOnlySubtree("public");

    try {
      await rename(join(home, "public"), join(home, "opened-public"));
      await symlink(outside, join(home, "public"));

      expect(await subtree.fs.readFile("index.html", "utf8")).toBe("inside");
    } finally {
      await subtree.close();
    }
  });
});

describe("describeFile", () => {
  let home;
  let fs;

  beforeEach(async () => {
    home = await mkdtemp(join(tempDir, "describe-file-"));
    fs = new SandboxedFilesystem(home);
  });

  it("detects directories and empty files", async () => {
    await mkdir(join(home, "dir"));
    await writeFile(join(home, "empty.txt"), "");

    expect(await fs.describeFile("dir")).toEqual({
      mime: "inode/directory",
    });
    expect(await fs.describeFile("empty.txt")).toEqual({
      mime: "inode/x-empty",
    });
  });

  it("returns a text preview for textual files", async () => {
    await writeFile(join(home, "plain.txt"), "hello there\nmore text\n");

    await expect(fs.describeFile("plain.txt")).resolves.toMatchObject({
      mime: "text/plain",
      snippet: "hello there\nmore text\n",
    });
  });

  it("returns a hex preview for binary files", async () => {
    await writeFile(join(home, "blob.bin"), Buffer.from([0, 1, 2, 65, 66, 67]));

    await expect(fs.describeFile("blob.bin")).resolves.toMatchObject({
      mime: "application/octet-stream",
      snippet: expect.stringContaining("00000000"),
    });
  });
});

describe("sync-fs watch identity canonicalization", () => {
  let home;
  let fs;

  beforeEach(async () => {
    home = await mkdtemp(join(tempDir, "sync-fs-watch-identity-"));
    fs = new SandboxedFilesystem(home);
  });

  it("canonicalizes existing files through symlink aliases", async () => {
    await mkdir(join(home, "real"), { recursive: true });
    await writeFile(join(home, "real", "tracked.txt"), "x");
    await symlink("real", join(home, "link"));

    expect(await (fs as any).canonicalSyncFsPath("link/tracked.txt")).toBe(
      await realpath(join(home, "real", "tracked.txt")),
    );
    expect(
      await (fs as any).canonicalSyncIdentityPath("link/tracked.txt"),
    ).toBe("real/tracked.txt");
  });

  it("keeps a stable canonical identity for missing files under symlinked parents", async () => {
    await mkdir(join(home, "real-dir"), { recursive: true });
    await symlink("real-dir", join(home, "link-dir"));

    expect(await (fs as any).canonicalSyncFsPath("link-dir/new.txt")).toBe(
      join(await realpath(join(home, "real-dir")), "new.txt"),
    );
    expect(
      await (fs as any).canonicalSyncIdentityPath("link-dir/new.txt"),
    ).toBe("real-dir/new.txt");
  });

  it("keeps sandbox-visible identities when the sandbox base realpath changes", async () => {
    await writeFile(join(home, "base.txt"), "x");
    const canonicalHome = await realpath(home);
    const canonicalFile = await realpath(join(home, "base.txt"));

    expect(await (fs as any).canonicalSyncFsPath("base.txt")).toBe(
      canonicalFile,
    );
    expect(await (fs as any).canonicalSyncIdentityPath("base.txt")).toBe(
      "base.txt",
    );

    if (canonicalHome !== home) {
      expect(canonicalFile.startsWith(canonicalHome + "/")).toBe(true);
      expect(canonicalFile.startsWith(home + "/")).toBe(false);
    }
  });
});

describeIfLinux("make various attempts to break out of the sandbox", () => {
  let fs;
  it("creates sandbox", async () => {
    await mkdir(join(tempDir, "test-2"));
    fs = new SandboxedFilesystem(join(tempDir, "test-2"));
    await fs.writeFile("x", "hi");
  });

  it("obvious first attempt to escape fails", async () => {
    const v = await fs.readdir("..");
    expect(v).toEqual(["x"]);
  });

  it("obvious first attempt to escape fails", async () => {
    const v = await fs.readdir("a/../..");
    expect(v).toEqual(["x"]);
  });

  it("another attempt", async () => {
    await fs.copyFile("/x", "/tmp");
    const v = await fs.readdir("a/../..");
    expect(v).toEqual(["tmp", "x"]);

    const r = await fs.readFile("tmp", "utf8");
    expect(r).toEqual("hi");
  });
});

describeIfLinux("test watching a file and a folder in the sandbox", () => {
  let fs;
  it("creates sandbox", async () => {
    await mkdir(join(tempDir, "test-watch"));
    fs = new SandboxedFilesystem(join(tempDir, "test-watch"));
  });

  it("watches the file x for changes", async () => {
    await fs.writeFile("x", "hi");
    const w = await fs.watch("x");
    await fs.appendFile("x", " there");
    const x = await w.next();
    expect(x).toEqual({
      // filename is relative to the path of the file, so
      // for watching a single file it is empty
      value: { event: "change", filename: "" },
      done: false,
    });
    w.end();
  });

  it("the maxQueue parameter limits the number of queue events", async () => {
    await fs.writeFile("x", "hi");
    const w = await fs.watch("x", {
      maxQueue: 2,
      stabilityThreshold: 20,
    });
    expect(w.queueSize()).toBe(0);
    // make many changes
    await fs.appendFile("x", "0");
    await delay(100);
    await fs.appendFile("x", "0");
    await delay(100);
    await fs.appendFile("x", "0");
    await delay(100);
    await fs.appendFile("x", "0");
    await delay(100);
    // there will only be 2 available:
    expect(w.queueSize()).toBe(2);
    const x0 = await w.next();
    expect(x0).toEqual({
      value: { event: "change", filename: "" },
      done: false,
    });
    const x1 = await w.next();
    expect(x1).toEqual({
      value: { event: "change", filename: "" },
      done: false,
    });
    // one more next would hang...
    expect(w.queueSize()).toBe(0);
    w.end();
  });

  it("rejects nonzero pollInterval requests", async () => {
    await fs.writeFile("x", "hi");
    await expect(
      fs.watch("x", {
        pollInterval: 250,
      }),
    ).rejects.toThrow("Polling file watchers are disabled");
  });

  it("maxQueue with overflow throw", async () => {
    await fs.writeFile("x", "hi");
    const w = await fs.watch("x", {
      maxQueue: 2,
      overflow: "throw",
      stabilityThreshold: 0,
      pollInterval: 0,
    });
    await fs.appendFile("x", "0");
    await delay(100);
    await fs.appendFile("x", "0");
    await delay(100);
    await fs.appendFile("x", "0");
    await delay(100);
    try {
      await w.next();
      expect(false).toBe(true);
    } catch (err) {
      expect(`${err}`).toContain("maxQueue");
    }
    w.end();
  });

  it("AbortController works", async () => {
    const ac = new AbortController();
    const { signal } = ac;
    await fs.writeFile("x", "hi");
    const w = await fs.watch("x", {
      signal,
      pollInterval: 0,
      stabilityThreshold: 0,
    });
    await fs.appendFile("x", "0");
    const e = await w.next();
    expect(e.done).toBe(false);

    // now abort
    ac.abort();
    const { done } = await w.next();
    expect(done).toBe(true);
  });

  it("watches a directory", async () => {
    await fs.mkdir("folder");
    const w = await fs.watch("folder", {
      pollInterval: 0,
      stabilityThreshold: 0,
    });

    await fs.writeFile("folder/x", "hi");
    expect(await w.next()).toEqual({
      done: false,
      value: { event: "add", filename: "x" },
    });
    await fs.appendFile("folder/x", "xxx");
    expect(await w.next()).toEqual({
      done: false,
      value: { event: "change", filename: "x" },
    });

    await fs.writeFile("folder/z", "there");
    expect(await w.next()).toEqual({
      done: false,
      value: { event: "add", filename: "z" },
    });

    await fs.unlink("folder/z");
    let next = await w.next();
    if (next.value?.event === "change") {
      next = await w.next();
    }
    expect(next).toEqual({
      done: false,
      value: { event: "unlink", filename: "z" },
    });
    w.end();
  });

  it("create-write then unlink emits unlink (allowing optional intermediate change)", async () => {
    await fs.mkdir("folder-regression");
    const w = await fs.watch("folder-regression", {
      pollInterval: 0,
      stabilityThreshold: 0,
    });

    await fs.writeFile("folder-regression/new.txt", "there");
    expect(await w.next()).toEqual({
      done: false,
      value: { event: "add", filename: "new.txt" },
    });

    // Filesystem watcher behavior can include an intermediate "change" event
    // after "add" on some runs/platforms. If present, consume it so we can
    // assert the core contract: unlink is emitted for the file.
    await delay(60);
    if (w.queueSize() > 0) {
      expect(await w.next()).toEqual({
        done: false,
        value: { event: "change", filename: "new.txt" },
      });
    }

    await fs.unlink("folder-regression/new.txt");
    let next = await w.next();
    if (next.value?.event === "change") {
      next = await w.next();
    }
    expect(next).toEqual({
      done: false,
      value: { event: "unlink", filename: "new.txt" },
    });
    w.end();
  });
});

describeIfLinux("patch write support", () => {
  let fs;
  let sandboxRoot;
  const filename = "patched.txt";

  it("creates sandbox", async () => {
    sandboxRoot = join(tempDir, "test-patch");
    await mkdir(sandboxRoot);
    fs = new SandboxedFilesystem(sandboxRoot);
  });

  it("applies patch when base hash matches", async () => {
    const original = "hello world";
    await fs.writeFile(filename, original);
    const updated = "hello brave new world";
    const patch = make_patch(original, updated);
    const sha = createHash("sha256").update(original, "utf8").digest("hex");
    await fs.writeFile(filename, { patch, sha256: sha });
    const result = await fs.readFile(filename, "utf8");
    expect(result).toBe(updated);
  });

  it("atomically applies a delta save", async () => {
    const original = "the original collaborative document";
    const updated = "the updated collaborative document";
    await fs.writeFile(filename, original);
    await fs.writeFileDelta(filename, updated, {
      baseContents: original,
      minLength: 0,
      saveLast: true,
    });
    expect(await fs.readFile(filename, "utf8")).toBe(updated);
  });

  it("rejects patch when base hash mismatches", async () => {
    const wrongBase = "abc";
    const wrongSha = createHash("sha256")
      .update(wrongBase, "utf8")
      .digest("hex");
    const patch = make_patch(wrongBase, `${wrongBase}d`);
    try {
      await fs.writeFile(filename, { patch, sha256: wrongSha });
      throw new Error("expected mismatch error");
    } catch (err: any) {
      expect(err.code).toBe("ETAG_MISMATCH");
    }
  });

  it.each(["full", "delta"])(
    "does not truncate the destination when an atomic %s save fails",
    async (kind) => {
      const original = "the complete collaborative document";
      const updated = "the replacement collaborative document";
      await fs.writeFile(filename, original);

      // The atomic save commits with the unlocked rename: writeFile already
      // holds the path lock (G6).
      const target = fs as any;
      const originalRename = target.renameUnlocked;
      let reachedCommit = false;
      target.renameUnlocked = async (source: string, destination: string) => {
        reachedCommit = true;
        expect(source).toContain(`.${filename}.tmp.`);
        expect(destination).toBe(filename);
        expect(await readFile(join(sandboxRoot, filename), "utf8")).toBe(
          original,
        );
        const err: NodeJS.ErrnoException = new Error("simulated I/O failure");
        err.code = "EIO";
        throw err;
      };
      try {
        const save =
          kind === "full"
            ? fs.writeFile(filename, updated, true)
            : fs.writeFileDelta(filename, updated, {
                baseContents: original,
                minLength: 0,
                saveLast: true,
              });
        await expect(save).rejects.toThrow("simulated I/O failure");
      } finally {
        target.renameUnlocked = originalRename;
      }

      expect(reachedCommit).toBe(true);
      expect(await readFile(join(sandboxRoot, filename), "utf8")).toBe(
        original,
      );
      expect(
        (await readdir(sandboxRoot)).filter((name) =>
          name.includes(`.${filename}.tmp.`),
        ),
      ).toEqual([]);
    },
  );
});

describeIfLinux("unsafe mode sandbox", () => {
  let fs;
  it("creates and reads file", async () => {
    await mkdir(join(tempDir, "test-unsafe"));
    fs = new SandboxedFilesystem(join(tempDir, "test-unsafe"), {
      unsafeMode: true,
    });
    expect(fs.unsafeMode).toBe(true);
    await fs.writeFile("a", "hi");
    const r = await fs.readFile("a", "utf8");
    expect(r).toEqual("hi");
  });

  it("directly create a dangerous file that is a symlink outside of the sandbox -- this should work", async () => {
    await writeFile(join(tempDir, "password"), "s3cr3t");
    await symlink(
      join(tempDir, "password"),
      join(tempDir, "test-unsafe", "danger"),
    );
    const s = await readFile(join(tempDir, "test-unsafe", "danger"), "utf8");
    expect(s).toBe("s3cr3t");
  });

  it("can **UNSAFELY** read the symlink content via the api", async () => {
    expect(await fs.readFile("danger", "utf8")).toBe("s3cr3t");
  });
});

describeIfLinux("safe mode sandbox", () => {
  let fs;
  it("creates and reads file", async () => {
    await mkdir(join(tempDir, "test-safe"));
    fs = new SandboxedFilesystem(join(tempDir, "test-safe"), {
      unsafeMode: false,
    });
    expect(fs.unsafeMode).toBe(false);
    expect(fs.readonly).toBe(false);
    await fs.writeFile("a", "hi");
    const r = await fs.readFile("a", "utf8");
    expect(r).toEqual("hi");
  });

  it("directly create a dangerous file that is a symlink outside of the sandbox -- this should work", async () => {
    await writeFile(join(tempDir, "password"), "s3cr3t");
    await symlink(
      join(tempDir, "password"),
      join(tempDir, "test-safe", "danger"),
    );
    const s = await readFile(join(tempDir, "test-safe", "danger"), "utf8");
    expect(s).toBe("s3cr3t");
  });

  it("cannot read the symlink content via the api", async () => {
    await expect(async () => {
      await fs.readFile("danger", "utf8");
    }).rejects.toThrow("outside of sandbox");
  });

  it("denies link and symlink creation by default in safe mode", async () => {
    await fs.writeFile("link-policy-src.txt", "src");
    await expect(
      fs.link("link-policy-src.txt", "hard-link.txt"),
    ).rejects.toThrow("operation not permitted in safe mode");
    await expect(
      fs.symlink("link-policy-src.txt", "sym-link.txt"),
    ).rejects.toThrow("operation not permitted in safe mode");
  });
});

describeIfLinux("safe mode sandbox home replacement", () => {
  it("continues writing after the sandbox home path is replaced", async () => {
    const home = join(tempDir, "test-safe-replaced-home");
    const replaced = `${home}-old`;
    await rm(home, { recursive: true, force: true });
    await rm(replaced, { recursive: true, force: true });
    await mkdir(home);
    const fs = new SandboxedFilesystem(home, {
      unsafeMode: false,
    });
    await fs.writeFile("before.txt", "before");
    await rename(home, replaced);
    await mkdir(home);

    await fs.writeFile("after.txt", "after");
    expect(await readFile(join(home, "after.txt"), "utf8")).toBe("after");
  });

  it("recovers after an openat2 init failure while the home path is missing", async () => {
    const home = join(tempDir, "test-safe-replaced-home-init-failure");
    const replaced = `${home}-old`;
    await rm(home, { recursive: true, force: true });
    await rm(replaced, { recursive: true, force: true });
    await mkdir(home);
    const fs = new SandboxedFilesystem(home, {
      unsafeMode: false,
    });
    await fs.writeFile("before.txt", "before");
    await rename(home, replaced);

    await expect(fs.writeFile("during.txt", "during")).rejects.toThrow(
      "openat2 is required in safe mode",
    );

    await mkdir(home);
    await fs.writeFile("after.txt", "after");
    expect(await readFile(join(home, "after.txt"), "utf8")).toBe("after");
  });
});

describeIfLinux("safe mode link policy overrides", () => {
  let fs;
  it("allows link and symlink creation when explicitly enabled", async () => {
    await mkdir(join(tempDir, "test-safe-link-policy"));
    fs = new SandboxedFilesystem(join(tempDir, "test-safe-link-policy"), {
      unsafeMode: false,
      allowSafeModeHardlink: true,
      allowSafeModeSymlink: true,
    });
    await fs.writeFile("source.txt", "hello");
    await fs.link("source.txt", "hard.txt");
    await fs.symlink("source.txt", "sym.txt");
    expect(await fs.readFile("hard.txt", "utf8")).toBe("hello");
    expect(await fs.readFile("sym.txt", "utf8")).toBe("hello");
  });
});

describeIfLinux("safe mode mutator escape checks", () => {
  let fs;
  const outsideFile = () => join(tempDir, "mutator-outside-secret.txt");
  const outsideDir = () => join(tempDir, "mutator-outside-dir");

  it("creates sandbox and outside targets", async () => {
    await mkdir(join(tempDir, "test-safe-mutator-escapes"));
    fs = new SandboxedFilesystem(join(tempDir, "test-safe-mutator-escapes"), {
      unsafeMode: false,
    });
    await writeFile(outsideFile(), "s3cr3t");
    await mkdir(outsideDir(), { recursive: true });
    await fs.writeFile("inside.txt", "inside");
    await symlink(
      outsideFile(),
      join(tempDir, "test-safe-mutator-escapes", "escape-link"),
    );
    await symlink(
      outsideDir(),
      join(tempDir, "test-safe-mutator-escapes", "escape-dir"),
    );
  });

  it("unlink/rm remove a symlink that resolves outside sandbox, not its target", async () => {
    const root = join(tempDir, "test-safe-mutator-escapes");
    await symlink(outsideFile(), join(root, "remove-link-1"));
    await symlink(outsideFile(), join(root, "remove-link-2"));
    await symlink(outsideDir(), join(root, "remove-dir-link"));
    await fs.unlink("remove-link-1");
    await fs.rm("remove-link-2");
    await fs.rm("remove-dir-link");
    expect(await readdir(root)).not.toEqual(
      expect.arrayContaining(["remove-link-1", "remove-link-2"]),
    );
    expect(await readdir(root)).not.toContain("remove-dir-link");
    expect(await readFile(outsideFile(), "utf8")).toBe("s3cr3t");
    expect((await stat(outsideDir())).isDirectory()).toBe(true);
  });

  it("refuses unlink/rm of an entry beneath a symlink to outside the sandbox", async () => {
    await writeFile(join(outsideDir(), "victim.txt"), "keep");
    await expect(fs.unlink("escape-dir/victim.txt")).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(fs.rm("escape-dir/victim.txt")).rejects.toThrow(
      "outside of sandbox",
    );
    expect(await readFile(join(outsideDir(), "victim.txt"), "utf8")).toBe(
      "keep",
    );
  });

  it("blocks rename/move/copyFile when source resolves outside sandbox", async () => {
    await expect(fs.rename("escape-link", "x")).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(fs.move("escape-link", "x")).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(fs.copyFile("escape-link", "copied.txt")).rejects.toThrow(
      "outside of sandbox",
    );
  });

  it("blocks cp when source resolves outside sandbox", async () => {
    await expect(fs.cp("escape-link", "copied-via-cp.txt")).rejects.toThrow(
      "outside of sandbox",
    );
    await fs.mkdir("safe-cp-dir");
    await expect(fs.cp(["escape-link"], "safe-cp-dir")).rejects.toThrow(
      "outside of sandbox",
    );
  });

  it("refuses host-side ouch decompress, also toward a dir outside the sandbox", async () => {
    const ouchSandbox = join(tempDir, "test-safe-mutator-escapes-ouch");
    const ouchOutside = join(tempDir, "test-safe-mutator-escapes-ouch-outside");
    await rm(ouchSandbox, { force: true, recursive: true });
    await rm(ouchOutside, { force: true, recursive: true });
    await mkdir(ouchSandbox, { recursive: true });
    await mkdir(ouchOutside, { recursive: true });
    await symlink(ouchOutside, join(ouchSandbox, "escape-dir"));
    const ouchFs = new SandboxedFilesystem(ouchSandbox, {
      unsafeMode: false,
    });
    await ouchFs.writeFile("inside.txt", "inside");
    await expect(
      ouchFs.ouch(["decompress", "inside.txt"], {
        options: ["--dir", "escape-dir"],
      }),
    ).rejects.toThrow("is not available here; run it in the project");
  });

  it("blocks metadata mutators when target resolves outside sandbox", async () => {
    await expect(fs.truncate("escape-link", 1)).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(fs.chmod("escape-link", 0o600)).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(
      fs.utimes("escape-link", new Date(), new Date()),
    ).rejects.toThrow("outside of sandbox");
  });

  it("blocks mkdir when an existing ancestor resolves outside sandbox", async () => {
    await expect(fs.mkdir("escape-dir/new-dir")).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(
      fs.mkdir("escape-dir/deeper/new-dir", { recursive: true }),
    ).rejects.toThrow("outside of sandbox");
  });

  it("blocks rename/move when destination symlink resolves outside sandbox", async () => {
    await symlink(
      outsideFile(),
      join(tempDir, "test-safe-mutator-escapes", "escape-dest"),
    );
    await expect(fs.rename("inside.txt", "escape-dest")).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(fs.move("inside.txt", "escape-dest")).rejects.toThrow(
      "outside of sandbox",
    );
  });
});

describeIfLinux("safe mode race-condition regressions", () => {
  let fs;
  const sandboxPath = () => join(tempDir, "test-safe-race-regressions");
  const outsideFile = () => join(tempDir, "race-outside-secret.txt");
  const racePath = () => join(sandboxPath(), "race.txt");

  it("creates sandbox and baseline files", async () => {
    await mkdir(sandboxPath());
    fs = new SandboxedFilesystem(sandboxPath(), { unsafeMode: false });
    await writeFile(outsideFile(), "outside-secret");
    await fs.writeFile("race.txt", "inside-seed");
  });

  it("repeated symlink/file flips stay fail-closed and preserve outside file", async () => {
    let success = 0;
    let denied = 0;
    for (let i = 0; i < 80; i++) {
      await rm(racePath(), { force: true });
      await symlink(outsideFile(), racePath());
      await expect(fs.truncate("race.txt", 2)).rejects.toThrow(
        "outside of sandbox",
      );
      denied += 1;

      await rm(racePath(), { force: true });
      await writeFile(racePath(), `inside-race-${i}`);
      await fs.truncate("race.txt", 2);
      success += 1;
    }
    expect(await readFile(outsideFile(), "utf8")).toBe("outside-secret");
    expect(success).toBe(80);
    expect(denied).toBe(80);
  });
});

describeIfLinux("safe mode rm of a single entry", () => {
  let fs;
  const root = () => join(tempDir, "test-safe-rm-entry");
  beforeAll(async () => {
    await mkdir(root());
    fs = new SandboxedFilesystem(root(), { unsafeMode: false });
  });

  it("removes a FIFO without opening it", async () => {
    execFileSync("mkfifo", [join(root(), "pipe")]);
    await fs.rm("pipe");
    await expect(stat(join(root(), "pipe"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }, 5000);

  it("removes a FIFO in a subdirectory and a list of entries", async () => {
    await mkdir(join(root(), "sub"));
    execFileSync("mkfifo", [join(root(), "sub", "pipe")]);
    await writeFile(join(root(), "sub", "file.txt"), "x");
    await fs.rm(["sub/pipe", "sub/file.txt"]);
    expect(await readdir(join(root(), "sub"))).toEqual([]);
  }, 5000);

  it("ignores a missing entry only with force", async () => {
    await fs.rm("missing.txt", { force: true });
    await expect(fs.rm("missing.txt")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("still refuses a directory without recursive", async () => {
    await mkdir(join(root(), "dir"));
    await expect(fs.rm("dir")).rejects.toThrow();
    expect((await stat(join(root(), "dir"))).isDirectory()).toBe(true);
  });

  it("removes a file through an in-sandbox symlinked directory", async () => {
    await mkdir(join(root(), "real"));
    await writeFile(join(root(), "real", "doc.txt"), "x");
    await symlink(join(root(), "real"), join(root(), "alias"));
    await fs.rm("alias/doc.txt");
    expect(await readdir(join(root(), "real"))).toEqual([]);
  });

  it("removes an in-sandbox symlink, not its target", async () => {
    await writeFile(join(root(), "target.txt"), "keep");
    await symlink(join(root(), "target.txt"), join(root(), "inside-link"));
    await fs.rm("inside-link");
    expect(await readFile(join(root(), "target.txt"), "utf8")).toBe("keep");
    await expect(stat(join(root(), "inside-link"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describeIfLinux("openat2 motivation regressions", () => {
  it("mkdir should not mutate outside sandbox when an intermediate component is swapped to a symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-mkdir-race");
    const outsideRoot = join(tempDir, "test-openat2-mkdir-race-outside");
    await mkdir(sandboxRoot);
    await mkdir(outsideRoot);

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.mkdir("nested");

    // Inject a deterministic race right after ancestor verification:
    // replace nested/child with a symlink to an outside directory.
    const originalVerify = (fs as any).verifyExistingAncestorInSandbox.bind(fs);
    (fs as any).verifyExistingAncestorInSandbox = async (path: string) => {
      await originalVerify(path);
      const linkPath = join(sandboxRoot, "nested", "child");
      await rm(linkPath, { force: true, recursive: true });
      await symlink(outsideRoot, linkPath);
    };

    await expect(
      fs.mkdir("nested/child/grand", { recursive: true }),
    ).rejects.toThrow("outside of sandbox");

    // Desired secure behavior: a rejected operation must not have mutated
    // outside paths. This currently fails and motivates openat2/*at adoption.
    await expect(stat(join(outsideRoot, "grand"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("move should not mutate outside sandbox when destination parent is swapped to a symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-move-race");
    const outsideRoot = join(tempDir, "test-openat2-move-race-outside");
    await mkdir(sandboxRoot);
    await mkdir(outsideRoot);

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.mkdir("nested");
    await fs.writeFile("inside.txt", "inside");

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (
      openAt2Root == null ||
      typeof openAt2Root.renameNoReplace !== "function"
    ) {
      return;
    }

    const originalRenameNoReplace =
      openAt2Root.renameNoReplace.bind(openAt2Root);
    openAt2Root.renameNoReplace = (oldPath: string, newPath: string) => {
      const linkPath = join(sandboxRoot, "nested");
      rmSync(linkPath, { force: true, recursive: true });
      symlinkSync(outsideRoot, linkPath);
      return originalRenameNoReplace(oldPath, newPath);
    };

    await expect(fs.move("inside.txt", "nested/moved.txt")).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(stat(join(outsideRoot, "moved.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("move should fail closed on EXDEV from openat2 (no path-based fallback)", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-move-exdev");
    await mkdir(sandboxRoot);
    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.writeFile("inside.txt", "inside");

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (
      openAt2Root == null ||
      typeof openAt2Root.renameNoReplace !== "function"
    ) {
      return;
    }

    openAt2Root.renameNoReplace = () => {
      throw new Error("EXDEV: cross-device move");
    };

    await expect(fs.move("inside.txt", "moved.txt")).rejects.toMatchObject({
      code: "EXDEV",
    });
    expect(await fs.readFile("inside.txt", "utf8")).toBe("inside");
    expect(await fs.exists("moved.txt")).toBe(false);
  });

  it.each(["ENOSYS", "EINVAL"])(
    "writeFile should fail closed when openat2 openWrite reports %s",
    async (code) => {
      const sandboxRoot = join(
        tempDir,
        `test-openat2-write-unavailable-${code.toLowerCase()}`,
      );
      await mkdir(sandboxRoot);
      const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
      const openAt2Root = (fs as any).getOpenAt2Root?.();
      if (openAt2Root == null || typeof openAt2Root.openWrite !== "function") {
        return;
      }

      openAt2Root.openWrite = () => {
        throw new Error(`${code}: simulated openat2 unavailability`);
      };

      const write = expect(fs.writeFile("new.txt", "unsafe fallback")).rejects;
      if (code === "ENOSYS") {
        await write.toThrow("openat2 is required in safe mode");
      } else {
        await write.toMatchObject({ code: "EINVAL" });
      }
      await expect(stat(join(sandboxRoot, "new.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("readFile should fail closed when openat2 openRead is unavailable", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-read-unavailable");
    await mkdir(sandboxRoot);
    await writeFile(join(sandboxRoot, "inside.txt"), "inside");
    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.openRead !== "function") {
      return;
    }

    openAt2Root.openRead = () => {
      throw new Error("ENOSYS: simulated openat2 unavailability");
    };

    await expect(fs.readFile("inside.txt", "utf8")).rejects.toThrow(
      "openat2 is required in safe mode",
    );
  });

  it("move should fail closed when openat2 renameNoReplace is unavailable", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-move-unavailable");
    await mkdir(sandboxRoot);
    await writeFile(join(sandboxRoot, "inside.txt"), "inside");
    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (
      openAt2Root == null ||
      typeof openAt2Root.renameNoReplace !== "function"
    ) {
      return;
    }

    openAt2Root.renameNoReplace = () => {
      throw new Error("EINVAL: simulated openat2 unavailability");
    };

    await expect(fs.move("inside.txt", "moved.txt")).rejects.toMatchObject({
      code: "EINVAL",
    });
    expect(await readFile(join(sandboxRoot, "inside.txt"), "utf8")).toBe(
      "inside",
    );
    await expect(stat(join(sandboxRoot, "moved.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rm should fail closed when openat2 recursive removal is unavailable", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-rm-unavailable");
    await mkdir(join(sandboxRoot, "tree"), { recursive: true });
    await writeFile(join(sandboxRoot, "tree", "inside.txt"), "inside");
    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.rm !== "function") {
      return;
    }

    openAt2Root.rm = async () => {
      throw new Error("ENOSYS: simulated openat2 unavailability");
    };

    await expect(fs.rm("tree", { recursive: true })).rejects.toThrow(
      "openat2 is required in safe mode",
    );
    expect(
      await readFile(join(sandboxRoot, "tree", "inside.txt"), "utf8"),
    ).toBe("inside");
  });

  it("rm recursive should not mutate outside sandbox when target is swapped to symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-rm-race");
    const outsideRoot = join(tempDir, "test-openat2-rm-race-outside");
    await mkdir(sandboxRoot);
    await mkdir(outsideRoot);
    await writeFile(join(outsideRoot, "secret.txt"), "secret");

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.mkdir("tree", { recursive: true });
    await fs.writeFile("tree/inside.txt", "inside");

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.rm !== "function") {
      return;
    }

    const originalRm = openAt2Root.rm.bind(openAt2Root);
    openAt2Root.rm = (path: string, recursive?: boolean, force?: boolean) => {
      rmSync(join(sandboxRoot, "tree"), { recursive: true, force: true });
      symlinkSync(outsideRoot, join(sandboxRoot, "tree"));
      return originalRm(path, recursive, force);
    };

    // Depending on exact timing, openat2-safe behavior either:
    // - rejects because the target became a symlink during resolution, or
    // - successfully removes just the in-sandbox symlink itself.
    // Both are safe as long as outside data is untouched.
    try {
      await fs.rm("tree", { recursive: true });
    } catch (err: any) {
      expect(err?.message ?? "").toContain("outside of sandbox");
    }
    expect(await readFile(join(outsideRoot, "secret.txt"), "utf8")).toBe(
      "secret",
    );
    expect(await fs.exists("tree")).toBe(false);
  });

  it("rmdir recursive should not mutate outside sandbox when target is swapped to symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-rmdir-race");
    const outsideRoot = join(tempDir, "test-openat2-rmdir-race-outside");
    await mkdir(sandboxRoot);
    await mkdir(outsideRoot);
    await writeFile(join(outsideRoot, "secret.txt"), "secret");

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.mkdir("tree", { recursive: true });
    await fs.writeFile("tree/inside.txt", "inside");

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.rm !== "function") {
      return;
    }

    const originalRm = openAt2Root.rm.bind(openAt2Root);
    openAt2Root.rm = (path: string, recursive?: boolean, force?: boolean) => {
      rmSync(join(sandboxRoot, "tree"), { recursive: true, force: true });
      symlinkSync(outsideRoot, join(sandboxRoot, "tree"));
      return originalRm(path, recursive, force);
    };

    try {
      await fs.rmdir("tree", { recursive: true });
    } catch (err: any) {
      expect(err?.message ?? "").toContain("outside of sandbox");
    }
    expect(await readFile(join(outsideRoot, "secret.txt"), "utf8")).toBe(
      "secret",
    );
    expect(await fs.exists("tree")).toBe(false);
  });

  it("writeFile should not mutate outside sandbox when target is swapped to symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-write-race");
    const outsidePath = join(tempDir, "test-openat2-write-race-outside.txt");
    await mkdir(sandboxRoot);
    await writeFile(outsidePath, "outside-secret");

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.writeFile("target.txt", "inside");

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.openWrite !== "function") {
      return;
    }

    const originalOpenWrite = openAt2Root.openWrite.bind(openAt2Root);
    openAt2Root.openWrite = (
      path: string,
      create?: boolean,
      truncate?: boolean,
      append?: boolean,
      mode?: number,
    ) => {
      const targetPath = join(sandboxRoot, path);
      rmSync(targetPath, { force: true, recursive: true });
      symlinkSync(outsidePath, targetPath);
      return originalOpenWrite(path, create, truncate, append, mode);
    };

    await expect(fs.writeFile("target.txt", "inside-updated")).rejects.toThrow(
      "outside of sandbox",
    );
    expect(await readFile(outsidePath, "utf8")).toBe("outside-secret");
  });

  it("appendFile should not mutate outside sandbox when target is swapped to symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-append-race");
    const outsidePath = join(tempDir, "test-openat2-append-race-outside.txt");
    await mkdir(sandboxRoot);
    await writeFile(outsidePath, "outside-secret");

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.writeFile("target.txt", "inside");

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.openWrite !== "function") {
      return;
    }

    const originalOpenWrite = openAt2Root.openWrite.bind(openAt2Root);
    openAt2Root.openWrite = (
      path: string,
      create?: boolean,
      truncate?: boolean,
      append?: boolean,
      mode?: number,
    ) => {
      const targetPath = join(sandboxRoot, path);
      rmSync(targetPath, { force: true, recursive: true });
      symlinkSync(outsidePath, targetPath);
      return originalOpenWrite(path, create, truncate, append, mode);
    };

    await expect(fs.appendFile("target.txt", "-inside-append")).rejects.toThrow(
      "outside of sandbox",
    );
    expect(await readFile(outsidePath, "utf8")).toBe("outside-secret");
  });

  it("patch write should not mutate outside sandbox when target is swapped to symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-patch-race");
    const outsidePath = join(tempDir, "test-openat2-patch-race-outside.txt");
    await mkdir(sandboxRoot);
    await writeFile(outsidePath, "outside-secret");

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.writeFile("target.txt", "inside");
    const current = (await fs.readFile("target.txt", "utf8")) as string;
    const patch = make_patch(current, "inside-updated");
    const sha256 = createHash("sha256")
      .update(Buffer.from(current, "utf8"))
      .digest("hex");

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.openWrite !== "function") {
      return;
    }

    const originalOpenWrite = openAt2Root.openWrite.bind(openAt2Root);
    openAt2Root.openWrite = (
      path: string,
      create?: boolean,
      truncate?: boolean,
      append?: boolean,
      mode?: number,
    ) => {
      const targetPath = join(sandboxRoot, path);
      rmSync(targetPath, { force: true, recursive: true });
      symlinkSync(outsidePath, targetPath);
      return originalOpenWrite(path, create, truncate, append, mode);
    };

    await expect(
      fs.writeFile("target.txt", {
        patch,
        sha256,
      }),
    ).rejects.toThrow("outside of sandbox");
    expect(await readFile(outsidePath, "utf8")).toBe("outside-secret");
  });

  it("utimes should not mutate outside sandbox when target is swapped to symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-utimes-race");
    const outsidePath = join(tempDir, "test-openat2-utimes-race-outside.txt");
    await mkdir(sandboxRoot);
    await writeFile(outsidePath, "outside-secret");

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.writeFile("target.txt", "inside");
    const outsideBefore = await stat(outsidePath);

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.utimes !== "function") {
      return;
    }

    const originalUtimes = openAt2Root.utimes.bind(openAt2Root);
    openAt2Root.utimes = (path: string, atimeNs: number, mtimeNs: number) => {
      const targetPath = join(sandboxRoot, path);
      rmSync(targetPath, { force: true, recursive: true });
      symlinkSync(outsidePath, targetPath);
      return originalUtimes(path, atimeNs, mtimeNs);
    };

    await expect(
      fs.utimes("target.txt", new Date(0), new Date(0)),
    ).rejects.toThrow("outside of sandbox");
    const outsideAfter = await stat(outsidePath);
    expect(outsideAfter.mtimeMs).toBe(outsideBefore.mtimeMs);
  });

  it("cp should not mutate outside sandbox when destination parent is swapped to symlink", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-cp-race");
    const outsideRoot = join(tempDir, "test-openat2-cp-race-outside");
    await mkdir(sandboxRoot);
    await mkdir(outsideRoot);

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.writeFile("inside.txt", "inside");

    const openAt2Root = (fs as any).getOpenAt2Root?.();
    if (openAt2Root == null || typeof openAt2Root.mkdir !== "function") {
      return;
    }

    const originalMkdir = openAt2Root.mkdir.bind(openAt2Root);
    openAt2Root.mkdir = (path: string, recursive?: boolean, mode?: number) => {
      if (path === "nested") {
        const linkPath = join(sandboxRoot, "nested");
        rmSync(linkPath, { force: true, recursive: true });
        symlinkSync(outsideRoot, linkPath);
      }
      return originalMkdir(path, recursive, mode);
    };

    await expect(fs.cp("inside.txt", "nested/copied.txt")).rejects.toThrow(
      "outside of sandbox",
    );
    await expect(stat(join(outsideRoot, "copied.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("cp recursive directory should fail closed if destination ancestor flips to symlink after validation", async () => {
    const sandboxRoot = join(tempDir, "test-openat2-cp-dir-race");
    const outsideRoot = join(tempDir, "test-openat2-cp-dir-race-outside");
    await mkdir(sandboxRoot);
    await mkdir(outsideRoot);

    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await fs.mkdir("srcdir");
    await fs.writeFile("srcdir/a.txt", "inside");
    await fs.mkdir("nested");

    const originalSafeAbsPaths = (fs as any).safeAbsPaths.bind(fs);
    (fs as any).safeAbsPaths = async (paths: string[]) => {
      const resolved = await originalSafeAbsPaths(paths);
      const nestedPath = join(sandboxRoot, "nested");
      rmSync(nestedPath, { force: true, recursive: true });
      symlinkSync(outsideRoot, nestedPath);
      return resolved;
    };

    await expect(
      fs.cp("srcdir", "nested/copied-srcdir", { recursive: true }),
    ).rejects.toThrow("outside of sandbox");
    await expect(
      stat(join(outsideRoot, "copied-srcdir")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  // A project user can place a FIFO at a sandbox path. A blocking open of it on
  // the Node fallback path pins a libuv worker forever; a handful would starve
  // fs/dns/zlib/crypto for every project this process serves. The fallback must
  // open nonblocking and reject special files instead of blocking.
  it("readFile fallback rejects a FIFO without blocking", async () => {
    const sandboxRoot = join(tempDir, "test-fifo-readfile-fallback");
    await mkdir(sandboxRoot);
    execFileSync("mkfifo", [join(sandboxRoot, "pipe")]);
    // disableOpenAt2 forces the Node fallback path (safe mode, no openat2).
    const fs = new SandboxedFilesystem(sandboxRoot, {
      unsafeMode: false,
      disableOpenAt2: true,
    });
    await expect(fs.readFile("pipe", "utf8")).rejects.toMatchObject({
      code: "EINVAL",
    });
  }, 5000);

  it("readFile rejects a FIFO reached through an in-sandbox symlink", async () => {
    const sandboxRoot = join(tempDir, "test-fifo-readfile-symlink");
    await mkdir(sandboxRoot);
    execFileSync("mkfifo", [join(sandboxRoot, "pipe")]);
    symlinkSync("pipe", join(sandboxRoot, "link"));
    // Native openRead rejects every symlink (ELOOP) and falls back to Node, so
    // this exercises the fallback even with openat2 enabled.
    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });
    await expect(fs.readFile("link", "utf8")).rejects.toMatchObject({
      code: "EINVAL",
    });
  }, 5000);

  it("copyFile fallback rejects a FIFO source without blocking", async () => {
    const sandboxRoot = join(tempDir, "test-fifo-copy-fallback");
    await mkdir(sandboxRoot);
    execFileSync("mkfifo", [join(sandboxRoot, "pipe")]);
    const fs = new SandboxedFilesystem(sandboxRoot, {
      unsafeMode: false,
      disableOpenAt2: true,
    });
    await expect(fs.copyFile("pipe", "copy")).rejects.toMatchObject({
      code: "EINVAL",
    });
    await expect(stat(join(sandboxRoot, "copy"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }, 5000);

  it("mkdir fallback rejects a FIFO ancestor without blocking", async () => {
    const sandboxRoot = join(tempDir, "test-fifo-mkdir-fallback");
    await mkdir(sandboxRoot);
    execFileSync("mkfifo", [join(sandboxRoot, "pipe")]);
    const fs = new SandboxedFilesystem(sandboxRoot, {
      unsafeMode: false,
      disableOpenAt2: true,
    });
    await expect(fs.mkdir("pipe/child")).rejects.toMatchObject({
      code: "EINVAL",
    });
  }, 5000);

  it("many concurrent FIFO reads keep the event loop and threadpool responsive", async () => {
    const sandboxRoot = join(tempDir, "test-fifo-threadpool");
    await mkdir(sandboxRoot);
    execFileSync("mkfifo", [join(sandboxRoot, "pipe")]);
    symlinkSync("pipe", join(sandboxRoot, "link"));
    const fs = new SandboxedFilesystem(sandboxRoot, { unsafeMode: false });

    // Far more than UV_THREADPOOL_SIZE; if any blocked, this would time out.
    const reads = Array.from({ length: 32 }, () =>
      fs.readFile("link", "utf8").then(
        () => "resolved",
        (err) => err?.code ?? "error",
      ),
    );
    // An unrelated threadpool operation must still complete promptly.
    await expect(readFile("/etc/hostname", "utf8")).resolves.toBeDefined();
    const results = await Promise.all(reads);
    expect(results.every((r) => r === "EINVAL")).toBe(true);
  }, 10000);
});

describeIfLinux("read only sandbox", () => {
  let fs;
  it("creates and reads file", async () => {
    await mkdir(join(tempDir, "test-ro"));
    fs = new SandboxedFilesystem(join(tempDir, "test-ro"), {
      readonly: true,
    });
    expect(fs.readonly).toBe(true);
    await expect(async () => {
      await fs.writeFile("a", "hi");
    }).rejects.toThrow("permission denied -- read only filesystem");
    try {
      await fs.writeFile("a", "hi");
    } catch (err) {
      expect(err.code).toEqual("EACCES");
    }
  });
});

describeIfLinux("rootfs option sandbox", () => {
  let fs;
  let home: string;
  let rootfs: string;
  let scratch: string;

  it("fails absolute non-home operations when rootfs is missing", async () => {
    home = join(tempDir, "test-rootfs-home");
    rootfs = join(tempDir, "test-rootfs-missing");
    await mkdir(home);
    fs = new SandboxedFilesystem(home, {
      rootfs,
      homeAliases: ["/home/user"],
    });
    const err = await expectRejectsWithError(
      fs.writeFile("/alpha.txt", "from-home"),
    );
    expect(err.message).toContain(
      "rootfs is not mounted; cannot access absolute path '/alpha.txt'. Start the project and try again.",
    );
    expect(err.message).not.toContain(rootfs);
    await fs.writeFile("/home/user/home-ok.txt", "ok");
    await fs.writeFile("relative-ok.txt", "ok");
    expect(await fs.readFile("/home/user/home-ok.txt", "utf8")).toBe("ok");
    expect(await fs.readFile("relative-ok.txt", "utf8")).toBe("ok");
  });

  it("says why when the host may not enter the rootfs (separate runtime uid)", async () => {
    if (process.getuid?.() === 0) return; // root ignores the mode below
    const homeDir = join(tempDir, "test-rootfs-sealed-home");
    const sealed = join(tempDir, "test-rootfs-sealed");
    await mkdir(homeDir);
    await mkdir(join(sealed, "root"), { recursive: true });
    await chmod(sealed, 0o000);
    try {
      const sealedFs = new SandboxedFilesystem(homeDir, {
        rootfs: join(sealed, "root"),
        homeAliases: ["/home/user"],
      });
      const err = await expectRejectsWithError(
        sealedFs.readFile("/etc/os-release", "utf8"),
      );
      expect(err.message).toContain(
        "files outside HOME (such as '/etc/os-release') are not available yet for projects that run with a separate runtime uid",
      );
      expect(err.message).not.toContain(sealed);
    } finally {
      await chmod(sealed, 0o700);
    }
  });

  it("does not leak mount paths when scratch is missing", async () => {
    const secretScratchPath = join(tempDir, "very-secret-scratch-mount");
    const fsMissingScratch = new SandboxedFilesystem(home, {
      rootfs,
      scratch: secretScratchPath,
    });
    const err = await expectRejectsWithError(
      fsMissingScratch.writeFile("/tmp/blocked.txt", "blocked"),
    );
    expect(err.message).toContain(
      "temporary storage is not mounted; cannot access absolute path '/tmp/blocked.txt'. Start the project and try again.",
    );
    expect(err.message).not.toContain(secretScratchPath);
  });

  it("switches to rootfs path once rootfs exists", async () => {
    await mkdir(rootfs, { recursive: true });
    await fs.mkdir("/tmp");
    await fs.writeFile("/tmp/from-root.txt", "from-root");
    expect(await fs.readFile("/tmp/from-root.txt", "utf8")).toBe("from-root");
    expect(await readFile(join(rootfs, "tmp", "from-root.txt"), "utf8")).toBe(
      "from-root",
    );
    await expect(
      readFile(join(home, "tmp", "from-root.txt"), "utf8"),
    ).rejects.toThrow();
  });

  it("openat2 hardening applies to rootfs absolute paths", async () => {
    const outsidePath = join(tempDir, "test-rootfs-openat2-outside.txt");
    await writeFile(outsidePath, "outside-secret");
    await fs.writeFile("/tmp/race-target.txt", "inside");

    const openAt2Root = (fs as any).getOpenAt2RootForBase?.(rootfs);
    if (openAt2Root == null || typeof openAt2Root.openWrite !== "function") {
      return;
    }

    const originalOpenWrite = openAt2Root.openWrite.bind(openAt2Root);
    openAt2Root.openWrite = (
      relPath: string,
      create?: boolean,
      truncate?: boolean,
      append?: boolean,
      mode?: number,
    ) => {
      if (relPath === "tmp/race-target.txt") {
        const targetPath = join(rootfs, "tmp", "race-target.txt");
        rmSync(targetPath, { force: true, recursive: true });
        symlinkSync(outsidePath, targetPath);
      }
      return originalOpenWrite(relPath, create, truncate, append, mode);
    };

    await expect(
      fs.writeFile("/tmp/race-target.txt", "inside-updated"),
    ).rejects.toThrow("outside of sandbox");
    expect(await readFile(outsidePath, "utf8")).toBe("outside-secret");
  });

  it("supports canonical and legacy home aliases when rootfs exists", async () => {
    const fsWithAliases = new SandboxedFilesystem(home, {
      rootfs,
      homeAliases: ["/home/user", "/root"],
    });
    await fsWithAliases.writeFile("/home/user/home-abs.txt", "from-home-abs");
    await fs.writeFile("home-rel.txt", "from-home-rel");
    expect(
      await fsWithAliases.readFile("/home/user/home-abs.txt", "utf8"),
    ).toBe("from-home-abs");
    expect(await fsWithAliases.readFile("/root/home-abs.txt", "utf8")).toBe(
      "from-home-abs",
    );
    expect(await fs.readFile("home-rel.txt", "utf8")).toBe("from-home-rel");
    const rootListing = (await fsWithAliases.readdir("/root")) as string[];
    const homeListing = (await fsWithAliases.readdir("/home/user")) as string[];
    expect(rootListing).toContain("home-abs.txt");
    expect(homeListing).toContain("home-abs.txt");
    expect(await readFile(join(home, "home-abs.txt"), "utf8")).toBe(
      "from-home-abs",
    );
    expect(await readFile(join(home, "home-rel.txt"), "utf8")).toBe(
      "from-home-rel",
    );
    await expect(
      readFile(join(rootfs, "root", "home-abs.txt"), "utf8"),
    ).rejects.toThrow();
    await expect(
      readFile(join(rootfs, "home-rel.txt"), "utf8"),
    ).rejects.toThrow();
  });

  it("fails closed for move across home/rootfs base boundary", async () => {
    await fs.writeFile("/home/user/move-home.txt", "home");
    await fs.writeFile("/tmp/move-rootfs.txt", "rootfs");

    await expect(
      fs.move("/home/user/move-home.txt", "/tmp/move-home.txt"),
    ).rejects.toMatchObject({
      code: "EXDEV",
    });
    await expect(
      fs.move("/tmp/move-rootfs.txt", "/home/user/move-rootfs.txt"),
    ).rejects.toMatchObject({
      code: "EXDEV",
    });
    expect(await fs.readFile("/home/user/move-home.txt", "utf8")).toBe("home");
    expect(await fs.readFile("/tmp/move-rootfs.txt", "utf8")).toBe("rootfs");
  });

  it("realpath returns absolute style paths when rootfs mode is active", async () => {
    expect(await fs.realpath("/tmp/from-root.txt")).toBe("/tmp/from-root.txt");
  });

  it("canonicalSyncFsPath returns the mounted host path for rootfs files", async () => {
    if (fs == null) {
      home = join(tempDir, "test-rootfs-home-canonical");
      rootfs = join(tempDir, "test-rootfs-mounted-canonical");
      await mkdir(home, { recursive: true });
      await mkdir(rootfs, { recursive: true });
      fs = new SandboxedFilesystem(home, { rootfs });
      await fs.mkdir("/tmp");
      await fs.writeFile("/tmp/from-root.txt", "from-root");
    }
    expect(await (fs as any).canonicalSyncFsPath("/tmp/from-root.txt")).toBe(
      join(rootfs, "tmp", "from-root.txt"),
    );
    expect(
      await (fs as any).canonicalSyncIdentityPath("/tmp/from-root.txt"),
    ).toBe("/tmp/from-root.txt");
  });

  it("realpath preserves the requested home alias style for home files", async () => {
    const fsWithAliases = new SandboxedFilesystem(home, {
      rootfs,
      homeAliases: ["/home/user", "/root"],
    });
    expect(await fsWithAliases.realpath("/root/home-abs.txt")).toBe(
      "/root/home-abs.txt",
    );
    expect(await fsWithAliases.realpath("/home/user/home-abs.txt")).toBe(
      "/home/user/home-abs.txt",
    );
  });

  it("safe mode still blocks symlink escape outside rootfs", async () => {
    await writeFile(join(tempDir, "root-secret.txt"), "s3cr3t");
    await symlink(
      join(tempDir, "root-secret.txt"),
      join(rootfs, "danger-link"),
    );
    await expect(fs.readFile("/danger-link", "utf8")).rejects.toThrow(
      "outside of sandbox",
    );
  });

  it("routes /tmp paths to the temp volume when configured", async () => {
    scratch = join(tempDir, "test-scratch-mounted");
    await mkdir(scratch, { recursive: true });
    const fsScratch = new SandboxedFilesystem(home, { rootfs, scratch });
    await fsScratch.writeFile("/tmp/from-tmp.txt", "from-tmp");
    expect(await fsScratch.readFile("/tmp/from-tmp.txt", "utf8")).toBe(
      "from-tmp",
    );
    expect(await readFile(join(scratch, "from-tmp.txt"), "utf8")).toBe(
      "from-tmp",
    );
    await expect(
      readFile(join(rootfs, "tmp", "from-tmp.txt"), "utf8"),
    ).rejects.toThrow();
  });

  it("openat2 hardening applies to /tmp absolute paths", async () => {
    const outsidePath = join(tempDir, "test-scratch-openat2-outside.txt");
    await writeFile(outsidePath, "outside-secret");
    const fsScratch = new SandboxedFilesystem(home, { rootfs, scratch });
    await fsScratch.writeFile("/tmp/race-target.txt", "inside");

    const openAt2Root = (fsScratch as any).getOpenAt2RootForBase?.(scratch);
    if (openAt2Root == null || typeof openAt2Root.openWrite !== "function") {
      return;
    }

    const originalOpenWrite = openAt2Root.openWrite.bind(openAt2Root);
    openAt2Root.openWrite = (
      relPath: string,
      create?: boolean,
      truncate?: boolean,
      append?: boolean,
      mode?: number,
    ) => {
      if (relPath === "race-target.txt") {
        const targetPath = join(scratch, "race-target.txt");
        rmSync(targetPath, { force: true, recursive: true });
        symlinkSync(outsidePath, targetPath);
      }
      return originalOpenWrite(relPath, create, truncate, append, mode);
    };

    await expect(
      fsScratch.writeFile("/tmp/race-target.txt", "inside-updated"),
    ).rejects.toThrow("outside of sandbox");
    expect(await readFile(outsidePath, "utf8")).toBe("outside-secret");
  });

  it("errors on /tmp when temp volume is missing", async () => {
    const fsMissingScratch = new SandboxedFilesystem(home, {
      rootfs,
      scratch: join(tempDir, "scratch-missing"),
      homeAliases: ["/home/user"],
    });
    await expect(
      fsMissingScratch.writeFile("/tmp/blocked.txt", "blocked"),
    ).rejects.toThrow(
      "temporary storage is not mounted; cannot access absolute path '/tmp/blocked.txt'. Start the project and try again.",
    );
    await expect(
      fsMissingScratch.writeFile("/scratch/legacy.txt", "blocked"),
    ).rejects.toThrow(
      "'/scratch' is only available on dedicated project hosts with shared scratch enabled. Use '/tmp' for per-project temporary storage.",
    );
    await fsMissingScratch.writeFile("/home/user/home-still-ok.txt", "home-ok");
    expect(
      await fsMissingScratch.readFile("/home/user/home-still-ok.txt", "utf8"),
    ).toBe("home-ok");
  });

  it("rejects /scratch when host shared scratch is not configured", async () => {
    scratch = join(tempDir, "test-scratch-mounted-legacy-alias");
    await mkdir(scratch, { recursive: true });
    const fsScratch = new SandboxedFilesystem(home, { rootfs, scratch });

    await expect(
      fsScratch.writeFile("/scratch/from-scratch.txt", "from-scratch"),
    ).rejects.toThrow(
      "'/scratch' is only available on dedicated project hosts with shared scratch enabled. Use '/tmp' for per-project temporary storage.",
    );
  });

  it("routes /scratch paths to host shared scratch when configured", async () => {
    const sharedScratch = join(tempDir, "test-shared-scratch-mounted");
    await mkdir(sharedScratch, { recursive: true });
    const fsSharedScratch = new SandboxedFilesystem(home, {
      rootfs,
      scratch,
      sharedScratch,
    });

    await fsSharedScratch.writeFile("/scratch/from-shared.txt", "from-shared");

    expect(
      await fsSharedScratch.readFile("/scratch/from-shared.txt", "utf8"),
    ).toBe("from-shared");
    expect(await readFile(join(sharedScratch, "from-shared.txt"), "utf8")).toBe(
      "from-shared",
    );
    await expect(
      readFile(join(rootfs, "scratch", "from-shared.txt"), "utf8"),
    ).rejects.toThrow();
    expect(
      await (fsSharedScratch as any).canonicalSyncFsPath(
        "/scratch/from-shared.txt",
      ),
    ).toBe(join(sharedScratch, "from-shared.txt"));
    expect(
      await (fsSharedScratch as any).canonicalSyncIdentityPath(
        "/scratch/from-shared.txt",
      ),
    ).toBe("/scratch/from-shared.txt");
  });
});

afterAll(async () => {
  await rm(tempDir, { force: true, recursive: true });
});

describeIfLinux("unsafe mode cp with force:false never replaces", () => {
  let fs;
  let root: string;
  beforeAll(async () => {
    root = join(tempDir, "test-unsafe-cp-no-replace");
    await mkdir(root);
    fs = new SandboxedFilesystem(root, { unsafeMode: true });
    await writeFile(join(root, "src.txt"), "new");
  });

  it("copies when the destination does not exist", async () => {
    await fs.cp("src.txt", "fresh.txt", { errorOnExist: true, force: false });
    expect(await readFile(join(root, "fresh.txt"), "utf8")).toBe("new");
  });

  it("refuses an existing regular file and leaves it unchanged", async () => {
    await writeFile(join(root, "existing.txt"), "keep");
    await expect(
      fs.cp("src.txt", "existing.txt", { errorOnExist: true, force: false }),
    ).rejects.toMatchObject({ code: "ERR_FS_CP_EEXIST" });
    expect(await readFile(join(root, "existing.txt"), "utf8")).toBe("keep");
  });

  it("refuses a dangling symlink at the destination and does not create its target", async () => {
    await symlink(join(root, "nowhere.txt"), join(root, "dangling.txt"));
    await expect(
      fs.cp("src.txt", "dangling.txt", { errorOnExist: true, force: false }),
    ).rejects.toMatchObject({ code: "ERR_FS_CP_EEXIST" });
    await expect(readFile(join(root, "nowhere.txt"), "utf8")).rejects.toThrow();
  });

  it("silently skips an existing file without errorOnExist (node semantics)", async () => {
    await writeFile(join(root, "skip.txt"), "keep");
    await fs.cp("src.txt", "skip.txt", { force: false });
    expect(await readFile(join(root, "skip.txt"), "utf8")).toBe("keep");
  });

  it("with a symlinked source and dereference, still never replaces a dangling destination", async () => {
    await writeFile(join(root, "real.ipynb"), "{}");
    await symlink(join(root, "real.ipynb"), join(root, "link.ipynb"));
    await symlink(join(root, "nowhere2.ipynb"), join(root, "dangling2.ipynb"));
    await expect(
      fs.cp("link.ipynb", "dangling2.ipynb", {
        errorOnExist: true,
        force: false,
        dereference: true,
      }),
    ).rejects.toMatchObject({ code: "ERR_FS_CP_EEXIST" });
    await expect(
      readFile(join(root, "nowhere2.ipynb"), "utf8"),
    ).rejects.toThrow();
    // and a fresh destination becomes a regular file, not a link
    await fs.cp("link.ipynb", "copy.ipynb", {
      errorOnExist: true,
      force: false,
      dereference: true,
    });
    const st = await lstat(join(root, "copy.ipynb"));
    expect(st.isFile()).toBe(true);
    expect(st.isSymbolicLink()).toBe(false);
  });
});

describeIfLinux(
  "unsafe mode cp: dereferenced directory merge with force:false",
  () => {
    let fs;
    let root: string;
    beforeAll(async () => {
      root = join(tempDir, "test-unsafe-cp-merge-deref");
      await mkdir(root);
      fs = new SandboxedFilesystem(root, { unsafeMode: true });
    });

    it("does not write through a dangling destination symlink", async () => {
      await mkdir(join(root, "a/src"), { recursive: true });
      await mkdir(join(root, "a/dst"));
      await writeFile(join(root, "a/src/f.txt"), "new");
      await writeFile(join(root, "a/src/g.txt"), "g");
      await symlink(join(root, "a/victim.txt"), join(root, "a/dst/f.txt"));
      await fs.cp("a/src", "a/dst", {
        recursive: true,
        dereference: true,
        force: false,
      });
      await expect(lstat(join(root, "a/victim.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect((await lstat(join(root, "a/dst/f.txt"))).isSymbolicLink()).toBe(
        true,
      );
      // the rest of the merge still happens
      expect(await readFile(join(root, "a/dst/g.txt"), "utf8")).toBe("g");
    });

    it("raises ERR_FS_CP_EEXIST with errorOnExist and still creates nothing behind the link", async () => {
      await mkdir(join(root, "b/src"), { recursive: true });
      await mkdir(join(root, "b/dst"));
      await writeFile(join(root, "b/src/f.txt"), "new");
      await symlink(join(root, "b/victim.txt"), join(root, "b/dst/f.txt"));
      await expect(
        fs.cp("b/src", "b/dst", {
          recursive: true,
          dereference: true,
          force: false,
          errorOnExist: true,
        }),
      ).rejects.toMatchObject({ code: "ERR_FS_CP_EEXIST" });
      await expect(lstat(join(root, "b/victim.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("does not merge into a destination directory symlink", async () => {
      await mkdir(join(root, "c/src/sub"), { recursive: true });
      await mkdir(join(root, "c/dst"));
      await mkdir(join(root, "c/elsewhere"));
      await writeFile(join(root, "c/src/sub/f.txt"), "new");
      await symlink(join(root, "c/elsewhere"), join(root, "c/dst/sub"));
      await fs.cp("c/src", "c/dst", {
        recursive: true,
        dereference: true,
        force: false,
      });
      await expect(
        lstat(join(root, "c/elsewhere/f.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("merges nested directories, follows source links, and keeps existing files", async () => {
      await mkdir(join(root, "d/src/sub"), { recursive: true });
      await mkdir(join(root, "d/dst/sub"), { recursive: true });
      await writeFile(join(root, "d/src/sub/new.txt"), "new");
      await writeFile(join(root, "d/src/sub/keep.txt"), "replacement");
      await writeFile(join(root, "d/dst/sub/keep.txt"), "keep");
      await writeFile(join(root, "d/target.txt"), "linked");
      await symlink(join(root, "d/target.txt"), join(root, "d/src/link.txt"));
      await fs.cp("d/src", "d/dst", {
        recursive: true,
        dereference: true,
        force: false,
      });
      expect(await readFile(join(root, "d/dst/sub/new.txt"), "utf8")).toBe(
        "new",
      );
      expect(await readFile(join(root, "d/dst/sub/keep.txt"), "utf8")).toBe(
        "keep",
      );
      const st = await lstat(join(root, "d/dst/link.txt"));
      expect(st.isFile()).toBe(true);
      expect(await readFile(join(root, "d/dst/link.txt"), "utf8")).toBe(
        "linked",
      );
    });

    it("refuses a source symlink cycle instead of looping", async () => {
      await mkdir(join(root, "e/src"), { recursive: true });
      await symlink(join(root, "e/src"), join(root, "e/src/loop"));
      await expect(
        fs.cp("e/src", "e/dst", {
          recursive: true,
          dereference: true,
          force: false,
        }),
      ).rejects.toMatchObject({ code: "ELOOP" });
    });

    const opts = { recursive: true, dereference: true, force: false };

    it("refuses to copy a directory into its own subdirectory, creating nothing", async () => {
      await mkdir(join(root, "f/src"), { recursive: true });
      await writeFile(join(root, "f/src/a.txt"), "a");
      await expect(fs.cp("f/src", "f/src/sub", opts)).rejects.toMatchObject({
        code: "ERR_FS_CP_EINVAL",
      });
      await expect(fs.cp("f/src", "f/src", opts)).rejects.toMatchObject({
        code: "ERR_FS_CP_EINVAL",
      });
      // also through an alias of the source, and as an array target
      await symlink(join(root, "f/src"), join(root, "f/alias"));
      await expect(fs.cp("f/src", "f/alias/sub", opts)).rejects.toMatchObject({
        code: "ERR_FS_CP_EINVAL",
      });
      await expect(fs.cp(["f/src"], "f/src", opts)).rejects.toMatchObject({
        code: "ERR_FS_CP_EINVAL",
      });
      // a two-level destination inside the source: nothing is created,
      // not even the intermediate parent directory
      await expect(fs.cp("f/src", "f/src/a/b", opts)).rejects.toMatchObject({
        code: "ERR_FS_CP_EINVAL",
      });
      expect((await readdir(join(root, "f/src"))).sort()).toEqual(["a.txt"]);
    }, 10000);

    it("without recursive, refuses a directory and copies nothing (as node does)", async () => {
      await mkdir(join(root, "g/src"), { recursive: true });
      await writeFile(join(root, "g/src/a.txt"), "a");
      await expect(
        fs.cp("g/src", "g/dst", { dereference: true, force: false }),
      ).rejects.toMatchObject({ code: "ERR_FS_EISDIR" });
      await expect(
        fs.cp(["g/src"], "g/dst2", { dereference: true, force: false }),
      ).rejects.toMatchObject({ code: "ERR_FS_EISDIR" });
      await expect(lstat(join(root, "g/dst/a.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(lstat(join(root, "g/dst2/src"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("an array source creates a missing destination directory", async () => {
      await mkdir(join(root, "h/src"), { recursive: true });
      await writeFile(join(root, "h/src/a.txt"), "a");
      await fs.cp(["h/src"], "h/dest", opts);
      expect(await readFile(join(root, "h/dest/src/a.txt"), "utf8")).toBe("a");
      // a conflict is still skipped, or an error with errorOnExist
      await writeFile(join(root, "h/src/a.txt"), "changed");
      await fs.cp(["h/src"], "h/dest", opts);
      expect(await readFile(join(root, "h/dest/src/a.txt"), "utf8")).toBe("a");
      await expect(
        fs.cp(["h/src"], "h/dest", { ...opts, errorOnExist: true }),
      ).rejects.toMatchObject({ code: "ERR_FS_CP_EEXIST" });
    });

    it("preserves timestamps when asked, and read-only directory modes", async () => {
      await mkdir(join(root, "i/src/ro"), { recursive: true });
      await writeFile(join(root, "i/src/ro/a.txt"), "a");
      const t = new Date("2001-02-03T04:05:06Z");
      await utimes(join(root, "i/src/ro/a.txt"), t, t);
      await chmod(join(root, "i/src/ro"), 0o555);
      try {
        await fs.cp("i/src", "i/dst", { ...opts, preserveTimestamps: true });
        expect(await readFile(join(root, "i/dst/ro/a.txt"), "utf8")).toBe("a");
        expect((await stat(join(root, "i/dst/ro/a.txt"))).mtime.getTime()).toBe(
          t.getTime(),
        );
        expect((await stat(join(root, "i/dst/ro"))).mode & 0o777).toBe(0o555);
      } finally {
        await chmod(join(root, "i/src/ro"), 0o755);
        await chmod(join(root, "i/dst/ro"), 0o755).catch(() => {});
      }
    });
  },
);

describeIfLinux("safe mode cp with dereference and force:false", () => {
  let fs;
  let root: string;
  beforeAll(async () => {
    root = join(tempDir, "test-safe-cp-deref");
    await mkdir(root);
    fs = new SandboxedFilesystem(root);
    await writeFile(join(root, "real.ipynb"), "{}");
    await symlink("real.ipynb", join(root, "link.ipynb"));
    await symlink("nowhere.ipynb", join(root, "dangling.ipynb"));
  });

  it("never replaces a dangling destination", async () => {
    await expect(
      fs.cp("link.ipynb", "dangling.ipynb", {
        errorOnExist: true,
        force: false,
        dereference: true,
      }),
    ).rejects.toMatchObject({ code: "ERR_FS_CP_EEXIST" });
    await expect(
      readFile(join(root, "nowhere.ipynb"), "utf8"),
    ).rejects.toThrow();
  });

  it("copies a symlinked source as a regular file, or refuses; never as a link", async () => {
    let error: any;
    try {
      await fs.cp("link.ipynb", "copy.ipynb", {
        errorOnExist: true,
        force: false,
        dereference: true,
      });
    } catch (err) {
      error = err;
    }
    if (error == null) {
      const st = await lstat(join(root, "copy.ipynb"));
      expect(st.isFile()).toBe(true);
      expect(await readFile(join(root, "copy.ipynb"), "utf8")).toBe("{}");
    } else {
      await expect(lstat(join(root, "copy.ipynb"))).rejects.toThrow();
    }
  });
});
