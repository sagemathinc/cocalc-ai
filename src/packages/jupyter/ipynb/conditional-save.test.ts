/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
A notebook editor's save is conditional: it writes only if the file on disk
is still what the editor last loaded or saved, so that a change made by
another writer meanwhile (Sagebrush, JupyterLab, a terminal) is never
silently overwritten.  Run against the real sandboxed filesystem, which
makes the check and the write one step under its per-path lock.
*/

import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import { saveJupyterIpynb } from "./filesystem";

const project_id = "11111111-1111-4111-8111-111111111111";
const blobStore = {
  loadBlob: jest.fn(async () => undefined),
  saveBlob: jest.fn(async () => {
    throw new Error("no blobs in these notebooks");
  }),
} as any;

const sha256 = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex");

function notebook(source: string) {
  return {
    cells: [
      {
        cell_type: "code",
        id: "c1",
        metadata: {},
        execution_count: null,
        outputs: [],
        source,
      },
    ],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5,
  };
}

let dir: string;
let fs: SandboxedFilesystem;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cocalc-conditional-save-"));
  fs = new SandboxedFilesystem(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const save = (source: string, condition?: any, path = "a.ipynb") =>
  saveJupyterIpynb({
    project_id,
    path,
    ipynb: notebook(source),
    fs: fs as any,
    blobStore,
    condition,
  });
const onDisk = async (path = "a.ipynb") =>
  await readFile(join(dir, path), "utf8");

describe("conditional notebook save", () => {
  it("writes when the file is what the editor last loaded, and returns the new base", async () => {
    const first = await save("loaded");
    expect(first.sha256).toBe(sha256(await onDisk()));
    const second = await save("edited in CoCalc", {
      ifDiskSha256: [first.sha256],
    });
    expect(await onDisk()).toContain("edited in CoCalc");
    expect(second.sha256).toBe(sha256(await onDisk()));
  });

  it("refuses, writing nothing, when another writer changed the file", async () => {
    const first = await save("loaded");
    const external = JSON.stringify(notebook("written by Sagebrush"));
    await writeFile(join(dir, "a.ipynb"), external);
    await expect(
      save("edited in CoCalc", { ifDiskSha256: [first.sha256] }),
    ).rejects.toMatchObject({
      code: "ETAG_MISMATCH",
      diskSha256: sha256(external),
    });
    expect(await onDisk()).toBe(external);
  });

  it("refuses when the file was deleted meanwhile", async () => {
    const first = await save("loaded");
    await rm(join(dir, "a.ipynb"));
    await expect(
      save("edited", { ifDiskSha256: [first.sha256] }),
    ).rejects.toMatchObject({ code: "ETAG_MISMATCH", diskSha256: undefined });
  });

  it("overwrites on purpose by naming what is on disk now", async () => {
    await save("loaded");
    const external = JSON.stringify(notebook("written elsewhere"));
    await writeFile(join(dir, "a.ipynb"), external);
    await save("overwrite with CoCalc's", { ifDiskSha256: [sha256(external)] });
    expect(await onDisk()).toContain("overwrite with CoCalc's");
  });

  it("accepts any of the given bases (another CoCalc tab's newest save)", async () => {
    const mine = await save("loaded");
    const theirs = await save("another CoCalc tab's save");
    await save("mine again", { ifDiskSha256: [mine.sha256, theirs.sha256] });
    expect(await onDisk()).toContain("mine again");
  });

  it("an unconditional save still writes (no condition given)", async () => {
    await save("loaded");
    await writeFile(join(dir, "a.ipynb"), "anything");
    await save("unconditional");
    expect(await onDisk()).toContain("unconditional");
  });

  it("creates a copy only under a name that isn't taken", async () => {
    await save("a copy", { createOnly: true }, "a (copy).ipynb");
    expect(await onDisk("a (copy).ipynb")).toContain("a copy");
    await expect(
      save("another copy", { createOnly: true }, "a (copy).ipynb"),
    ).rejects.toMatchObject({ code: "ETAG_MISMATCH", exists: true });
    expect(await onDisk("a (copy).ipynb")).toContain("a copy");
  });

  it("refuses createOnly together with bases (exactly one condition)", async () => {
    await expect(
      save("x", { createOnly: true, ifDiskSha256: ["0".repeat(64)] }),
    ).rejects.toMatchObject({ code: "EINVAL" });
  });

  it("a createOnly refusal says what is there", async () => {
    const theirs = JSON.stringify(notebook("created by another tab"));
    await writeFile(join(dir, "a.ipynb"), theirs);
    await expect(save("mine", { createOnly: true })).rejects.toMatchObject({
      code: "ETAG_MISMATCH",
      exists: true,
      diskSha256: sha256(theirs),
    });
    expect(await onDisk()).toBe(theirs);
  });

  it("an exclusive create leaves no temporary file behind, on success or refusal", async () => {
    await save("a copy", { createOnly: true }, "b.ipynb");
    await writeFile(join(dir, "c.ipynb"), "taken");
    await expect(
      save("another", { createOnly: true }, "c.ipynb"),
    ).rejects.toMatchObject({ code: "ETAG_MISMATCH" });
    expect((await readdir(dir)).sort()).toEqual(["b.ipynb", "c.ipynb"]);
  });

  it("never creates a file outside the sandbox through a symlinked directory", async () => {
    const outside = await mkdtemp(join(tmpdir(), "cocalc-outside-"));
    try {
      await symlink(outside, join(dir, "linked"));
      await expect(
        save("copy", { createOnly: true }, "linked/a (copy).ipynb"),
      ).rejects.toBeTruthy();
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses an exclusive create without openat2 (never by path)", async () => {
    const plain = new SandboxedFilesystem(dir, { disableOpenAt2: true });
    await mkdir(join(dir, "sub"));
    await expect(
      saveJupyterIpynb({
        project_id,
        path: "sub/new.ipynb",
        ipynb: notebook("x"),
        fs: plain as any,
        blobStore,
        condition: { createOnly: true },
      }),
    ).rejects.toMatchObject({ code: "ENOTSUP" });
    expect(await readdir(join(dir, "sub"))).toEqual([]);
  });
});
