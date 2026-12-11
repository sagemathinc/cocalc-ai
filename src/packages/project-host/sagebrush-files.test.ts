/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import { SAGEBRUSH_FILES_PROTOCOL } from "@cocalc/conat/files/sagebrush-client";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkFacadePath,
  createSagebrushFilesHandler,
  projectIdOfFacadeSubject,
} from "./sagebrush-files";

const PROJECT = "00000000-0000-4000-8000-0000000000aa";
const SUBJECT = `files.project-${PROJECT}`;

describe("facade path rules", () => {
  it("allows plain relative paths and Sagebrush's own dot folder", () => {
    for (const path of [
      "a.ipynb",
      "hw/1/a.ipynb",
      ".local/share/sagebrush/history/x.json",
      ".local/share/sagebrush/trash/.hidden",
    ]) {
      expect(checkFacadePath(path)).toBe(path);
    }
    expect(checkFacadePath("", { root: true })).toBe("");
  });

  it("refuses everything else with EACCES", () => {
    for (const path of [
      "",
      "/etc/passwd",
      "../x",
      "a/../b",
      "a/./b",
      "a//b",
      "a/",
      "a\0b",
      ".ssh/id_rsa",
      "hw/.git/config",
      ".local/share/other",
      ".local",
      7,
      undefined,
    ]) {
      expect(() => checkFacadePath(path)).toThrow(
        expect.objectContaining({ code: "EACCES" }),
      );
    }
  });

  it("serves only files.project-<uuid> subjects", () => {
    expect(projectIdOfFacadeSubject(SUBJECT)).toBe(PROJECT);
    for (const subject of [
      "files.project-nope",
      `fs.project-${PROJECT}`,
      `files.project-${PROJECT}.x`,
      "files.*",
    ]) {
      expect(() => projectIdOfFacadeSubject(subject)).toThrow(
        expect.objectContaining({ code: "EACCES" }),
      );
    }
  });
});

describe("facade read path over a real sandbox", () => {
  let home: string;
  let handler: ReturnType<typeof createSagebrushFilesHandler>;
  let refuseProject = false;
  const call = (m: string, ...a: unknown[]) =>
    handler({ p: SAGEBRUSH_FILES_PROTOCOL, m, a }, { subject: SUBJECT }).then(
      (x) => x.r as any,
    );

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "cocalc-sb-facade-"));
    await writeFile(join(home, "a.ipynb"), '{"cells":[]}');
    await mkdir(join(home, "hw"));
    await writeFile(join(home, "hw", "b.py"), "print(1)\n");
    await writeFile(join(home, ".secret"), "no");
    await mkdir(join(home, ".local/share/sagebrush/trash"), {
      recursive: true,
    });
    await writeFile(join(home, ".local/share/sagebrush/state.json"), "{}");
    await symlink("a.ipynb", join(home, "link.ipynb"));
    await symlink("/etc", join(home, "escape"));
    const sandbox = new SandboxedFilesystem(home);
    refuseProject = false;
    handler = createSagebrushFilesHandler({
      filesystemOf: async (project_id) => {
        expect(project_id).toBe(PROJECT);
        if (refuseProject) {
          throw Object.assign(new Error("archived"), {
            code: "PROJECT_NOT_RESIDENT",
          });
        }
        return sandbox;
      },
    });
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("lists a folder without dot entries, reporting symlinks", async () => {
    const { entries } = await call("list", "");
    const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
    expect(Object.keys(byName).sort()).toEqual([
      "a.ipynb",
      "escape",
      "hw",
      "link.ipynb",
    ]);
    expect(byName["a.ipynb"]).toMatchObject({
      isDir: false,
      isSymlink: false,
      size: 12,
    });
    expect(byName["a.ipynb"].version).toMatch(/^12:\d+:\d+$/);
    expect(byName.hw).toMatchObject({ isDir: true, size: 0 });
    expect(byName.hw.version).toMatch(/^0:\d+:\d+$/);
    expect(byName["link.ipynb"]).toMatchObject({ isSymlink: true });
    expect(byName.escape).toMatchObject({ isSymlink: true });
    // inside Sagebrush's own folder, dot entries are shown
    const own = await call("list", ".local/share/sagebrush");
    expect(own.entries.map((e) => e.name).sort()).toEqual([
      "state.json",
      "trash",
    ]);
  });

  it("reads bytes with their version and sha256", async () => {
    const r = await call("read", "hw/b.py");
    expect(Buffer.from(r.bytes).toString()).toBe("print(1)\n");
    expect(r.sha256).toBe(
      createHash("sha256").update("print(1)\n").digest("hex"),
    );
    const [v] = await call("versions", ["hw/b.py"]);
    expect(v).toMatchObject({ path: "hw/b.py", size: 9 });
    expect(r.version).toBe(v.version);
    expect(v.version).toBe(`9:${v.mtime_ns}:${v.ino}`);
    expect(typeof v.mtime_ns).toBe("string");
    expect(typeof v.ino).toBe("string");
  });

  it("changes a file's version when its bytes change", async () => {
    const [before] = await call("versions", ["a.ipynb"]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(join(home, "a.ipynb"), '{"cells":[1]}');
    const [after] = await call("versions", ["a.ipynb"]);
    expect(after.version).not.toBe(before.version);
  });

  it("never follows a symlink", async () => {
    await expect(call("read", "link.ipynb")).rejects.toMatchObject({
      code: "SYMLINK",
    });
    // a symlink leading out of the home is a path-rule refusal
    await expect(call("read", "escape")).rejects.toMatchObject({
      code: "EACCES",
    });
    await expect(call("list", "escape")).rejects.toMatchObject({
      code: expect.stringMatching(/^(EACCES|SYMLINK|ENOENT)$/),
    });
    // through a symlinked folder: refused, never read outside the home
    await expect(call("read", "escape/hostname")).rejects.toMatchObject({
      code: expect.stringMatching(/^(EACCES|SYMLINK|ENOENT)$/),
    });
    expect(
      await call("versions", ["link.ipynb", "escape", "nope", "hw"]),
    ).toEqual([
      { path: "link.ipynb", missing: true },
      { path: "escape", missing: true },
      { path: "nope", missing: true },
      { path: "hw", missing: true },
    ]);
  });

  it("refuses a path through a symlinked folder, so dot data stays out of reach", async () => {
    await mkdir(join(home, ".ssh"));
    await writeFile(join(home, ".ssh", "id_rsa"), "secret");
    await symlink(".ssh", join(home, "notes"));
    await symlink("hw", join(home, "work"));
    await expect(call("list", "notes")).rejects.toMatchObject({
      code: "SYMLINK",
    });
    await expect(call("read", "notes/id_rsa")).rejects.toMatchObject({
      code: "SYMLINK",
    });
    // also to a plain folder: every path names where it really is
    await expect(call("read", "work/b.py")).rejects.toMatchObject({
      code: "SYMLINK",
    });
    expect(await call("versions", ["notes/id_rsa", "work/b.py"])).toEqual([
      { path: "notes/id_rsa", missing: true },
      { path: "work/b.py", missing: true },
    ]);
  });

  const itOnLinux = process.platform === "linux" ? it : it.skip;
  itOnLinux("refuses a FIFO without blocking", async () => {
    execFileSync("mkfifo", [join(home, "pipe")]);
    await expect(call("read", "pipe")).rejects.toMatchObject({
      code: "EACCES",
    });
  });

  it("maps missing files, folders and size", async () => {
    await expect(call("read", "nope.py")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(call("read", "a.ipynb/x")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(call("read", "hw")).rejects.toMatchObject({ code: "EACCES" });
    await expect(call("list", "nope")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("refuses a listing too large for one message with TOO_LARGE", async () => {
    const small = createSagebrushFilesHandler({
      filesystemOf: async () => new SandboxedFilesystem(home),
      maxListEntries: 3,
    });
    await expect(
      small(
        { p: SAGEBRUSH_FILES_PROTOCOL, m: "list", a: [""] },
        { subject: SUBJECT },
      ),
    ).rejects.toMatchObject({ code: "TOO_LARGE" });
    await expect(
      small(
        { p: SAGEBRUSH_FILES_PROTOCOL, m: "list", a: ["hw"] },
        { subject: SUBJECT },
      ),
    ).resolves.toMatchObject({ r: { entries: [{ name: "b.py" }] } });
  });

  it("refuses more than 64 paths in one versions call", async () => {
    const paths = Array.from({ length: 65 }, (_, i) => `f${i}`);
    await expect(call("versions", paths)).rejects.toMatchObject({
      code: "EACCES",
    });
  });

  it("refuses every write in the read-only phase, before touching anything", async () => {
    for (const [m, args] of [
      ["writeIfUnchanged", ["a.ipynb", Buffer.from("x"), "0"]],
      ["create", ["new.py", Buffer.from("x")]],
      ["rename", ["a.ipynb", "b.ipynb", {}]],
      ["trash", ["a.ipynb", {}]],
      ["mkdir", ["d"]],
      ["unlink", [".local/share/sagebrush/trash/x"]],
    ] as const) {
      await expect(call(m, ...args)).rejects.toMatchObject({
        code: "READ_ONLY",
      });
    }
  });

  it("refuses another protocol, an unknown method, and a non-resident project", async () => {
    await expect(
      handler(
        { p: "sagebrush-files-v0", m: "list", a: [""] },
        {
          subject: SUBJECT,
        },
      ),
    ).rejects.toMatchObject({ code: "PROTOCOL_MISMATCH" });
    await expect(call("chmod", "a.ipynb")).rejects.toMatchObject({
      code: "EACCES",
    });
    // nothing inherited from Object.prototype is a method
    for (const m of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      "valueOf",
    ]) {
      await expect(call(m, "a.ipynb")).rejects.toMatchObject({
        code: "EACCES",
      });
    }
    refuseProject = true;
    await expect(call("list", "")).rejects.toMatchObject({
      code: "PROJECT_NOT_RESIDENT",
    });
  });
});
