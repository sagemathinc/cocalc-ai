/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import { FILE_CHUNK_MAX_BYTES } from "@cocalc/conat/files/chunked-transfer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const describeIfLinux = process.platform === "linux" ? describe : describe.skip;

describe.each([
  ["default", false],
  ["without openat2", true],
])("sandbox chunked transfer (%s)", (_label, disableOpenAt2) => {
  let root: string;
  let outside: string;
  let fs: SandboxedFilesystem;

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), "cocalc-chunked-"));
    root = join(base, "home");
    outside = join(base, "outside");
    await mkdir(root);
    await mkdir(outside);
    fs = new SandboxedFilesystem(root, { disableOpenAt2 });
  });

  afterEach(async () => {
    fs.close();
    await rm(join(root, ".."), { recursive: true, force: true });
  });

  it("reads bounded ranges, with short or empty data past the end", async () => {
    await writeFile(join(root, "a.txt"), "0123456789");
    await expect(
      fs.readFileRange("a.txt", { offset: 2, length: 3 }),
    ).resolves.toEqual({ data: Buffer.from("234"), size: 10, eof: false });
    await expect(
      fs.readFileRange("a.txt", { offset: 8, length: 5 }),
    ).resolves.toEqual({ data: Buffer.from("89"), size: 10, eof: true });
    await expect(
      fs.readFileRange("a.txt", { offset: 10, length: 5 }),
    ).resolves.toEqual({ data: Buffer.alloc(0), size: 10, eof: true });
    await expect(
      fs.readFileRange("a.txt", { offset: 1000, length: 5 }),
    ).resolves.toEqual({ data: Buffer.alloc(0), size: 10, eof: true });
  });

  it("refuses out-of-bounds ranges", async () => {
    await writeFile(join(root, "a.txt"), "abc");
    for (const range of [
      { offset: 0, length: FILE_CHUNK_MAX_BYTES + 1 },
      { offset: -1, length: 1 },
      { offset: NaN, length: 1 },
      { offset: 0, length: NaN },
      { offset: "0", length: 1 },
      { offset: Number.MAX_SAFE_INTEGER, length: 2 },
    ]) {
      await expect(
        fs.readFileRange("a.txt", range as any),
      ).rejects.toMatchObject({ code: "EINVAL" });
    }
  });

  it("reads only regular files inside the sandbox", async () => {
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(join(outside, "secret.txt"), join(root, "escape"));
    await mkdir(join(root, "dir"));
    await expect(
      fs.readFileRange("escape", { offset: 0, length: 6 }),
    ).rejects.toThrow();
    await expect(
      fs.readFileRange("dir", { offset: 0, length: 6 }),
    ).rejects.toMatchObject({ code: "EACCES" });
    await expect(fs.sha256File("escape")).rejects.toThrow();
  });

  describeIfLinux("special files", () => {
    it("refuses FIFOs for ranged reads, hashes and chunk writes", async () => {
      execFileSync("mkfifo", [join(root, "pipe")]);
      await expect(
        fs.readFileRange("pipe", { offset: 0, length: 1 }),
      ).rejects.toMatchObject({ code: "EACCES" });
      await expect(fs.sha256File("pipe")).rejects.toMatchObject({
        code: "EACCES",
      });
      await expect(
        fs.writeFileChunk("pipe", { offset: 0, data: Buffer.from("x") }),
      ).rejects.toThrow();
    });
  });

  it("applies the per-file cap and the authorization to each ranged read", async () => {
    await writeFile(join(root, "a.txt"), "abcdef");
    const seen: string[] = [];
    const read = (maxFileBytes?: number) =>
      fs.readFileRangeAuthorized({
        path: "a.txt",
        offset: 0,
        length: 3,
        maxFileBytes,
        authorizeCanonicalIdentity: (identity) => {
          seen.push(identity);
        },
      });
    await expect(read(6)).resolves.toMatchObject({ size: 6 });
    await expect(read(5)).rejects.toMatchObject({ code: "EFBIG" });
    expect(seen).toHaveLength(2);
    await expect(
      fs.readFileRangeAuthorized({
        path: "a.txt",
        offset: 0,
        length: 3,
        authorizeCanonicalIdentity: () => {
          throw new Error("denied");
        },
      }),
    ).rejects.toThrow("denied");
  });

  it("writes chunks in order, refuses gaps and oversized chunks, and tolerates a repeated chunk", async () => {
    await expect(
      fs.writeFileChunk("new.bin", { offset: 0, data: Buffer.from("abc") }),
    ).resolves.toEqual({ size: 3 });
    // a retried chunk rewrites the same bytes
    await expect(
      fs.writeFileChunk("new.bin", { offset: 0, data: Buffer.from("abc") }),
    ).resolves.toEqual({ size: 3 });
    await expect(
      fs.writeFileChunk("new.bin", { offset: 3, data: Buffer.from("de") }),
    ).resolves.toEqual({ size: 5 });
    await expect(
      fs.writeFileChunk("new.bin", { offset: 7, data: Buffer.from("x") }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    await expect(
      fs.writeFileChunk("new.bin", {
        offset: 5,
        data: Buffer.alloc(FILE_CHUNK_MAX_BYTES + 1),
      }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    await expect(
      fs.writeFileChunk("new.bin", { offset: -1, data: Buffer.from("x") }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    await expect(
      fs.writeFileChunk("new.bin", { offset: 0, data: "text" as any }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    // only a chunk at offset 0 creates the file
    await expect(
      fs.writeFileChunk("missing.bin", { offset: 1, data: Buffer.from("x") }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, "new.bin"), "utf8")).toBe("abcde");
    await expect(fs.sha256File("new.bin")).resolves.toEqual({
      sha256: createHash("sha256").update("abcde").digest("hex"),
      size: 5,
    });
  });

  it("does not write through a symlink out of the sandbox", async () => {
    await writeFile(join(outside, "target.txt"), "keep");
    await symlink(join(outside, "target.txt"), join(root, "link"));
    await expect(
      fs.writeFileChunk("link", { offset: 0, data: Buffer.from("evil") }),
    ).rejects.toThrow();
    expect(await readFile(join(outside, "target.txt"), "utf8")).toBe("keep");
  });

  it("a read-only sandbox refuses chunk writes", async () => {
    const ro = new SandboxedFilesystem(root, {
      readonly: true,
      disableOpenAt2,
    });
    await expect(
      ro.writeFileChunk("x.bin", { offset: 0, data: Buffer.from("x") }),
    ).rejects.toThrow(/read only filesystem/);
    await expect(readFile(join(root, "x.bin"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    ro.close();
  });
});
