/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY } from "@cocalc/util/project-access";
import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import type { Filesystem } from "@cocalc/conat/files/fs";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertViewerCanonicalPathAllowed,
  createViewerReadOnlyFilesystem,
  VIEWER_READ_MAX_BYTES,
  VIEWER_READ_MAX_FILE_BYTES,
} from "./viewer-read-only-filesystem";
import { FILE_CHUNK_MAX_BYTES } from "@cocalc/conat/files/chunked-transfer";

function mockFilesystem(
  overrides: Partial<Filesystem> = {},
): jest.Mocked<Filesystem> {
  const fs = {
    constants: jest.fn(async () => ({})),
    describeFile: jest.fn(async () => ({ mime: "text/plain" })),
    exists: jest.fn(async () => true),
    getListing: jest.fn(async () => ({ files: {} })),
    lstat: jest.fn(async () => ({}) as any),
    readFile: jest.fn(async () => "content"),
    readdir: jest.fn(async () => []),
    readlink: jest.fn(async () => "target"),
    realpath: jest.fn(async (path: string) => path),
    canonicalSyncIdentityPath: jest.fn(async (path: string) => path),
    stat: jest.fn(async () => ({}) as any),
    ...overrides,
  } as jest.Mocked<Filesystem>;
  (fs as any).readRegularFileAuthorized = jest.fn(async (opts) => {
    const identity = await fs.canonicalSyncIdentityPath!(opts.path);
    opts.authorizeCanonicalIdentity(identity);
    return await fs.readFile(opts.path, opts.encoding, opts.lock);
  });
  return fs;
}

describe("viewer read-only filesystem boundary", () => {
  const itOnLinux = process.platform === "linux" ? it : it.skip;
  itOnLinux("rejects a FIFO through the real viewer read path", async () => {
    const root = await mkdtemp(join(tmpdir(), "cocalc-viewer-"));
    try {
      await writeFile(join(root, "ok.txt"), "visible");
      execFileSync("mkfifo", [join(root, "pipe")]);
      const viewerFs = createViewerReadOnlyFilesystem({
        fs: new SandboxedFilesystem(root),
        readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
      });
      await expect(viewerFs.readFile("ok.txt", "utf8")).resolves.toBe(
        "visible",
      );
      await expect(viewerFs.readFile("pipe")).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads files up to the viewer limit, which covers large notebooks", async () => {
    const root = await mkdtemp(join(tmpdir(), "cocalc-viewer-"));
    try {
      const viewerFs = createViewerReadOnlyFilesystem({
        fs: new SandboxedFilesystem(root),
        readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
      });
      expect(VIEWER_READ_MAX_BYTES).toBe(20 * 1024 * 1024);
      // above the sandbox's 8 MiB default
      await writeFile(join(root, "big.ipynb"), "");
      await truncate(join(root, "big.ipynb"), 14 * 1024 * 1024);
      await expect(viewerFs.readFile("big.ipynb")).resolves.toHaveLength(
        14 * 1024 * 1024,
      );
      await writeFile(join(root, "at-limit"), "");
      await truncate(join(root, "at-limit"), VIEWER_READ_MAX_BYTES);
      await expect(viewerFs.readFile("at-limit")).resolves.toHaveLength(
        VIEWER_READ_MAX_BYTES,
      );
      await writeFile(join(root, "too-big"), "");
      await truncate(join(root, "too-big"), VIEWER_READ_MAX_BYTES + 1);
      await expect(viewerFs.readFile("too-big")).rejects.toMatchObject({
        code: "EFBIG",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("authorizes the canonical identity supplied by an opened handle", () => {
    expect(
      assertViewerCanonicalPathAllowed({
        canonicalIdentity: "/home/user/public/a.pdf",
        readPolicy: { rules: [{ action: "include", path: "public/**" }] },
        path: "/home/user/public/a.pdf",
      }),
    ).toBe("public/a.pdf");

    expect(() =>
      assertViewerCanonicalPathAllowed({
        canonicalIdentity: "/home/user/private/a.pdf",
        readPolicy: { rules: [{ action: "include", path: "public/**" }] },
        path: "/home/user/public/link.pdf",
      }),
    ).toThrow("viewer read policy");
  });

  it("allows included project-home files using canonical identity paths", async () => {
    const fs = mockFilesystem({
      canonicalSyncIdentityPath: jest.fn(async () => "/home/user/docs/a.txt"),
      readFile: jest.fn(async () => "allowed"),
    });
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: { rules: [{ action: "include", path: "docs/**" }] },
    });

    await expect(
      viewerFs.readFile("/home/user/docs/a.txt", "utf8"),
    ).resolves.toBe("allowed");
    expect(fs.readFile).toHaveBeenCalledWith(
      "/home/user/docs/a.txt",
      "utf8",
      undefined,
    );
  });

  it("rejects non-home absolute canonical paths even with full-project access", async () => {
    const fs = mockFilesystem({
      canonicalSyncIdentityPath: jest.fn(async () => "/tmp/runtime-token"),
    });
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
    });

    await expect(viewerFs.readFile("/tmp/runtime-token")).rejects.toMatchObject(
      {
        code: "EACCES",
      },
    );
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it("rejects symlink-style escapes based on the resolved canonical path", async () => {
    const fs = mockFilesystem({
      canonicalSyncIdentityPath: jest.fn(async (path: string) =>
        path === "public/link" ? "/home/user/private/secret.txt" : path,
      ),
    });
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: { rules: [{ action: "include", path: "public/**" }] },
    });

    await expect(viewerFs.readFile("public/link")).rejects.toMatchObject({
      code: "EACCES",
    });
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it("filters directory entries whose resolved child paths are denied", async () => {
    const fs = mockFilesystem({
      canonicalSyncIdentityPath: jest.fn(async (path: string) =>
        path === "public/private-link" ? "/home/user/private/secret.txt" : path,
      ),
      readdir: jest.fn(async () => ["ok.txt", "private-link"]),
    });
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: { rules: [{ action: "include", path: "public/**" }] },
    });

    await expect(viewerFs.readdir("public")).resolves.toEqual(["ok.txt"]);
  });

  it("filters getListing results through the viewer read policy", async () => {
    const fs = mockFilesystem({
      canonicalSyncIdentityPath: jest.fn(async (path: string) =>
        path === "public/private-link" ? "/home/user/private/secret.txt" : path,
      ),
      getListing: jest.fn(async () => ({
        files: {
          "ok.txt": { type: "f", size: 1, mtime: 1 },
          "private-link": { type: "l", size: 1, mtime: 1 },
        },
      })),
    });
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: { rules: [{ action: "include", path: "public/**" }] },
    });

    await expect(viewerFs.getListing("public")).resolves.toMatchObject({
      files: {
        "ok.txt": { type: "f" },
      },
    });
    await expect(viewerFs.getListing("public")).resolves.not.toHaveProperty([
      "files",
      "private-link",
    ]);
  });

  it("shows only navigable ancestors when listing above allowed viewer paths", async () => {
    const fs = mockFilesystem({
      canonicalSyncIdentityPath: jest.fn(async (path: string) =>
        path === "/home/user" ? "/home/user" : path,
      ),
      getListing: jest.fn(async () => ({
        files: {
          foo: { type: "d", isDir: true, size: 0, mtime: 1 },
          private: { type: "d", isDir: true, size: 0, mtime: 1 },
          "README.md": { type: "f", size: 1, mtime: 1 },
        },
      })),
    });
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: { rules: [{ action: "include", path: "foo/bar/**" }] },
    });

    await expect(viewerFs.getListing("/home/user")).resolves.toMatchObject({
      files: {
        foo: { type: "d" },
      },
    });
    await expect(viewerFs.getListing("/home/user")).resolves.not.toHaveProperty(
      ["files", "private"],
    );
    await expect(viewerFs.getListing("/home/user")).resolves.not.toHaveProperty(
      ["files", "README.md"],
    );
  });

  it("allows navigation to a shared descendant without allowing sibling reads", async () => {
    const fs = mockFilesystem({
      canonicalSyncIdentityPath: jest.fn(async (path: string) => path),
      getListing: jest.fn(async () => ({
        files: {
          x: { type: "d", isDir: true, size: 0, mtime: 1 },
          sibling: { type: "d", isDir: true, size: 0, mtime: 1 },
          "root.txt": { type: "f", size: 1, mtime: 1 },
        },
      })),
      readFile: jest.fn(async () => "shared"),
    });
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: { rules: [{ action: "include", path: "share/x/**" }] },
    });

    await expect(viewerFs.getListing("share")).resolves.toMatchObject({
      files: {
        x: { type: "d" },
      },
    });
    await expect(viewerFs.getListing("share")).resolves.not.toHaveProperty([
      "files",
      "sibling",
    ]);
    await expect(viewerFs.getListing("share")).resolves.not.toHaveProperty([
      "files",
      "root.txt",
    ]);
    await expect(viewerFs.readFile("share/x/y.txt")).resolves.toBe("shared");
    await expect(
      viewerFs.readFile("share/sibling/y.txt"),
    ).rejects.toMatchObject({
      code: "EACCES",
    });
  });

  it("rejects listings outside allowed paths and their ancestors", async () => {
    const fs = mockFilesystem();
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: { rules: [{ action: "include", path: "foo/bar/**" }] },
    });

    await expect(viewerFs.getListing("private")).rejects.toMatchObject({
      code: "EACCES",
    });
    expect(fs.getListing).not.toHaveBeenCalled();
  });

  it("enforces full-project default sensitive-path excludes at the project-host boundary", async () => {
    const fs = mockFilesystem();
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
    });

    await expect(viewerFs.readFile("README.md")).resolves.toBe("content");
    await expect(viewerFs.readFile(".snapshots/a")).rejects.toMatchObject({
      code: "EACCES",
    });
    await expect(viewerFs.readFile(".ssh/id_ed25519")).rejects.toMatchObject({
      code: "EACCES",
    });
    await expect(
      viewerFs.readFile(".local/share/cocalc/state.json"),
    ).rejects.toMatchObject({ code: "EACCES" });
  });

  it("rejects recursive directory listings", async () => {
    const fs = mockFilesystem();
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
    });

    await expect(
      viewerFs.readdir(".", { recursive: true } as any),
    ).rejects.toThrow("recursive viewer directory listing is not supported");
    expect(fs.readdir).not.toHaveBeenCalled();
  });

  it("does not expose mutating filesystem methods", () => {
    const viewerFs = createViewerReadOnlyFilesystem({
      fs: mockFilesystem(),
      readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
    }) as any;

    expect(viewerFs.writeFile).toBeUndefined();
    expect(viewerFs.mkdir).toBeUndefined();
    expect(viewerFs.rm).toBeUndefined();
    expect(viewerFs.rename).toBeUndefined();
    // chunked transfer: ranged reads only
    expect(typeof viewerFs.readFileRange).toBe("function");
    expect(viewerFs.writeFileChunk).toBeUndefined();
    expect(viewerFs.sha256File).toBeUndefined();
    expect(viewerFs.appendFile).toBeUndefined();
    expect(viewerFs.truncate).toBeUndefined();
  });
});

describe("viewer ranged reads", () => {
  const withRoot = async (fn: (root: string) => Promise<void>) => {
    const root = await mkdtemp(join(tmpdir(), "cocalc-viewer-range-"));
    try {
      await fn(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it("reads a file in chunks through the viewer policy", async () => {
    await withRoot(async (root) => {
      await mkdir(join(root, "public"));
      await writeFile(join(root, "public", "a.txt"), "0123456789");
      const viewerFs = createViewerReadOnlyFilesystem({
        fs: new SandboxedFilesystem(root),
        readPolicy: { rules: [{ action: "include", path: "public/**" }] },
      });
      const chunks: string[] = [];
      for (let offset = 0; ; offset += 4) {
        const { data, size, eof } = await viewerFs.readFileRange!(
          "public/a.txt",
          { offset, length: 4 },
        );
        expect(size).toBe(10);
        chunks.push(Buffer.from(data).toString());
        if (eof) break;
      }
      expect(chunks).toEqual(["0123", "4567", "89"]);
    });
  });

  it("checks the policy on every chunk: a file swapped for a symlink to a denied path is refused on the next chunk", async () => {
    await withRoot(async (root) => {
      await mkdir(join(root, "public"));
      await mkdir(join(root, "private"));
      await writeFile(join(root, "public", "a.txt"), "public-data");
      await writeFile(join(root, "private", "secret.txt"), "secret-data");
      const viewerFs = createViewerReadOnlyFilesystem({
        fs: new SandboxedFilesystem(root),
        readPolicy: { rules: [{ action: "include", path: "public/**" }] },
      });
      await expect(
        viewerFs.readFileRange!("public/a.txt", { offset: 0, length: 4 }),
      ).resolves.toMatchObject({ size: 11, eof: false });
      // between chunks, the allowed path becomes a link to a denied file
      await rename(
        join(root, "public", "a.txt"),
        join(root, "public", "old.txt"),
      );
      await symlink(
        join(root, "private", "secret.txt"),
        join(root, "public", "a.txt"),
      );
      await expect(
        viewerFs.readFileRange!("public/a.txt", { offset: 4, length: 4 }),
      ).rejects.toMatchObject({ code: "EACCES" });
      // and denied paths are refused outright
      await expect(
        viewerFs.readFileRange!("private/secret.txt", {
          offset: 0,
          length: 4,
        }),
      ).rejects.toMatchObject({ code: "EACCES" });
    });
  });

  it("refuses a symlink escape out of the project on a later chunk", async () => {
    const outside = await mkdtemp(join(tmpdir(), "cocalc-viewer-outside-"));
    try {
      await writeFile(join(outside, "host.txt"), "host-secret");
      await withRoot(async (root) => {
        await writeFile(join(root, "a.txt"), "abcdefgh");
        const viewerFs = createViewerReadOnlyFilesystem({
          fs: new SandboxedFilesystem(root),
          readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
        });
        await expect(
          viewerFs.readFileRange!("a.txt", { offset: 0, length: 4 }),
        ).resolves.toMatchObject({ size: 8 });
        await rm(join(root, "a.txt"));
        await symlink(join(outside, "host.txt"), join(root, "a.txt"));
        await expect(
          viewerFs.readFileRange!("a.txt", { offset: 4, length: 4 }),
        ).rejects.toThrow();
      });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses default sensitive paths", async () => {
    await withRoot(async (root) => {
      await mkdir(join(root, ".ssh"));
      await writeFile(join(root, ".ssh", "id_ed25519"), "key");
      const viewerFs = createViewerReadOnlyFilesystem({
        fs: new SandboxedFilesystem(root),
        readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
      });
      await expect(
        viewerFs.readFileRange!(".ssh/id_ed25519", { offset: 0, length: 3 }),
      ).rejects.toMatchObject({ code: "EACCES" });
    });
  });

  it("caps the total file size for read-only grants, on every chunk", async () => {
    expect(VIEWER_READ_MAX_FILE_BYTES).toBe(20 * 1024 * 1024);
    await withRoot(async (root) => {
      const viewerFs = createViewerReadOnlyFilesystem({
        fs: new SandboxedFilesystem(root),
        readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
      });
      await writeFile(join(root, "at-limit"), "");
      await truncate(join(root, "at-limit"), VIEWER_READ_MAX_FILE_BYTES);
      const last = await viewerFs.readFileRange!("at-limit", {
        offset: VIEWER_READ_MAX_FILE_BYTES - 10,
        length: 100,
      });
      expect(last).toMatchObject({
        size: VIEWER_READ_MAX_FILE_BYTES,
        eof: true,
      });
      expect(last.data).toHaveLength(10);

      await writeFile(join(root, "too-big"), "");
      await truncate(join(root, "too-big"), VIEWER_READ_MAX_FILE_BYTES + 1);
      for (const offset of [0, 8 * 1024 * 1024, VIEWER_READ_MAX_FILE_BYTES]) {
        await expect(
          viewerFs.readFileRange!("too-big", { offset, length: 1024 }),
        ).rejects.toMatchObject({ code: "EFBIG" });
      }
    });
  });

  it("bounds the chunk length", async () => {
    const fs = mockFilesystem();
    (fs as any).readFileRangeAuthorized = jest.fn();
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: DEFAULT_PROJECT_VIEWER_FULL_READ_POLICY,
    });
    for (const range of [
      { offset: 0, length: FILE_CHUNK_MAX_BYTES + 1 },
      { offset: -1, length: 1 },
      { offset: NaN, length: 1 },
      { offset: "0", length: 1 },
    ]) {
      await expect(
        viewerFs.readFileRange!("README.md", range as any),
      ).rejects.toMatchObject({ code: "EINVAL" });
    }
    expect((fs as any).readFileRangeAuthorized).not.toHaveBeenCalled();
  });

  it("passes the policy check and the per-file cap with each chunk", async () => {
    const fs = mockFilesystem();
    const calls: any[] = [];
    (fs as any).readFileRangeAuthorized = jest.fn(async (opts) => {
      calls.push(opts);
      opts.authorizeCanonicalIdentity(
        await fs.canonicalSyncIdentityPath!(opts.path),
      );
      return { data: Buffer.from("x"), size: 2, eof: opts.offset >= 1 };
    });
    let allowed = true;
    fs.canonicalSyncIdentityPath = jest.fn(async () =>
      allowed ? "docs/a.txt" : "private/a.txt",
    );
    const viewerFs = createViewerReadOnlyFilesystem({
      fs,
      readPolicy: { rules: [{ action: "include", path: "docs/**" }] },
    });
    await expect(
      viewerFs.readFileRange!("docs/a.txt", { offset: 0, length: 1 }),
    ).resolves.toMatchObject({ size: 2 });
    allowed = false;
    await expect(
      viewerFs.readFileRange!("docs/a.txt", { offset: 1, length: 1 }),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(calls).toHaveLength(2);
    for (const opts of calls) {
      expect(opts.maxFileBytes).toBe(VIEWER_READ_MAX_FILE_BYTES);
    }
  });
});
