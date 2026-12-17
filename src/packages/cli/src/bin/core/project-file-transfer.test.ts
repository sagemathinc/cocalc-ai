/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createProjectFileOps } from "./project-file";
import {
  FILE_TRANSFER_MAX_IN_FLIGHT,
  type FileTransferOptions,
  type LocalFileHandle,
} from "./project-file-transfer";
import { open } from "node:fs/promises";

const CHUNK = 4;

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function errnoError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

// An in-memory project filesystem with the server's chunk rules (bounded
// chunks, no writes beyond the end, only offset 0 creates), instrumented to
// record calls and the number of chunk operations in flight.
function fakeProject({ readOnly = false }: { readOnly?: boolean } = {}) {
  const files = new Map<string, Buffer>();
  const calls: string[] = [];
  const stats = { inFlight: 0, maxInFlight: 0 };
  const hooks: {
    beforeWriteChunk?: (n: number) => void;
    beforeReadRange?: (n: number) => void;
    // runs before a rename is applied (and recorded); may throw to refuse it
    beforeRename?: () => void;
    sha256?: (path: string) => { sha256: string; size: number } | undefined;
  } = {};
  let writeChunks = 0;
  let readRanges = 0;
  const tracked = async <T>(fn: () => T): Promise<T> => {
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return fn();
    } finally {
      stats.inFlight -= 1;
    }
  };
  const fs: any = {
    getListing: async () => ({ files: {} }),
    readFile: async (path: string) => {
      const f = files.get(path);
      if (!f) throw errnoError("ENOENT");
      return f;
    },
    readFileRange: async (
      path: string,
      { offset, length }: { offset: number; length: number },
    ) =>
      await tracked(() => {
        calls.push(`readFileRange:${path}:${offset}`);
        hooks.beforeReadRange?.(readRanges++);
        const f = files.get(path);
        if (!f) throw errnoError("ENOENT");
        const data = Buffer.from(f.subarray(offset, offset + length));
        return { data, size: f.length, eof: offset + data.length >= f.length };
      }),
  };
  if (!readOnly) {
    Object.assign(fs, {
      writeFile: async (path: string, data: Buffer) => {
        calls.push(`writeFile:${path}`);
        files.set(path, Buffer.from(data));
      },
      mkdir: async (path: string) => {
        calls.push(`mkdir:${path}`);
      },
      rm: async (path: string) => {
        calls.push(`rm:${path}`);
        files.delete(path);
      },
      rename: async (from: string, to: string) => {
        hooks.beforeRename?.();
        calls.push(`rename:${from}:${to}`);
        const f = files.get(from);
        if (!f) throw errnoError("ENOENT");
        files.delete(from);
        files.set(to, f);
      },
      writeFileChunk: async (
        path: string,
        { offset, data }: { offset: number; data: Buffer },
      ) =>
        await tracked(() => {
          calls.push(`writeFileChunk:${path}:${offset}`);
          hooks.beforeWriteChunk?.(writeChunks++);
          if (data.length > CHUNK) throw errnoError("EINVAL", "too big");
          let cur = files.get(path);
          if (cur == null) {
            if (offset !== 0) throw errnoError("ENOENT");
            cur = Buffer.alloc(0);
          }
          if (offset > cur.length) throw errnoError("EINVAL", "beyond end");
          const next = Buffer.concat([
            cur.subarray(0, offset),
            data,
            cur.subarray(offset + data.length),
          ]);
          files.set(path, next);
          return { size: next.length };
        }),
      sha256File: async (path: string) => {
        calls.push(`sha256File:${path}`);
        const override = hooks.sha256?.(path);
        if (override) return override;
        const f = files.get(path);
        if (!f) throw errnoError("ENOENT");
        return { sha256: sha256(f), size: f.length };
      },
    });
  }
  return { fs, files, calls, stats, hooks, readOnly };
}

function createOps({
  maxInFlight,
  openLocal,
  onResolve,
  onSleep,
  projects = { own: fakeProject() } as Record<
    string,
    ReturnType<typeof fakeProject>
  >,
}: {
  maxInFlight?: number;
  projects?: Record<string, ReturnType<typeof fakeProject>>;
  openLocal?: FileTransferOptions["openLocal"];
  // called with the 1-based resolve count, before each resolve completes
  onResolve?: (n: number) => void;
  // called at each retry backoff
  onSleep?: () => void;
} = {}) {
  const resolver = { calls: 0, failFrom: Infinity, error: "revoked" };
  const ops = createProjectFileOps<object>({
    resolveProjectFilesystem: async (_ctx, projectIdentifier = "own") => {
      resolver.calls += 1;
      onResolve?.(resolver.calls);
      if (resolver.calls >= resolver.failFrom) {
        throw new Error(resolver.error);
      }
      const project = projects[projectIdentifier];
      if (!project) {
        throw new Error(`project ${projectIdentifier} is not granted`);
      }
      return {
        project: { project_id: projectIdentifier, title: projectIdentifier },
        fs: project.fs,
        readOnly: project.readOnly,
      };
    },
    resolveProjectFromArgOrContext: async () => ({
      project_id: "own",
      title: "own",
    }),
    asUtf8: (value) => `${value ?? ""}`,
    normalizeProcessExitCode: (raw) => Number(raw) || 0,
    normalizeBoolean: (value) => value === true,
    transfer: {
      chunkBytes: CHUNK,
      maxInFlight,
      retryBaseDelayMs: 1,
      sleep: async () => {
        onSleep?.();
      },
      openLocal,
    },
  });
  return { ops, projects, resolver };
}

async function withLocalDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "cocalc-cli-transfer-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function partials(files: Map<string, Buffer>): string[] {
  return [...files.keys()].filter((name) => name.includes(".partial-"));
}

test("put and get round-trip a multi-chunk file with matching sha256", async () => {
  await withLocalDir(async (dir) => {
    const { ops, projects } = createOps();
    const content = randomBytes(CHUNK * 5 + 3);
    await writeFile(join(dir, "src.bin"), content);
    const put = await ops.projectFilePutFileData({
      ctx: {},
      src: join(dir, "src.bin"),
      dest: "data/out.bin",
      parents: true,
    });
    assert.equal(put.status, "uploaded");
    assert.equal(put.bytes, content.length);
    assert.equal(put.sha256, sha256(content));
    assert.equal(put.chunks, 6);
    const own = projects.own;
    assert.deepEqual(own.files.get("data/out.bin"), content);
    assert.deepEqual(partials(own.files), []);
    // the rename onto dest only after the server-side hash
    const hashAt = own.calls.findIndex((c) => c.startsWith("sha256File:"));
    const renameAt = own.calls.findIndex((c) => c.startsWith("rename:"));
    assert.ok(hashAt >= 0 && renameAt > hashAt);
    assert.equal(own.stats.maxInFlight, 1);

    const got = await ops.projectFileGetFileData({
      ctx: {},
      src: "data/out.bin",
      dest: join(dir, "copy", "back.bin"),
      parents: true,
    });
    assert.equal(got.status, "downloaded");
    assert.equal(got.bytes, content.length);
    assert.equal(got.sha256, put.sha256);
    assert.equal(got.chunks, 6);
    assert.deepEqual(await readFile(join(dir, "copy", "back.bin")), content);
    assert.deepEqual(await readdir(join(dir, "copy")), ["back.bin"]);
  });
});

test("empty files and exact multiples of the chunk size round-trip", async () => {
  await withLocalDir(async (dir) => {
    const { ops, projects } = createOps();
    for (const size of [0, CHUNK, CHUNK * 3]) {
      const content = randomBytes(size);
      await writeFile(join(dir, `in-${size}`), content);
      const put = await ops.projectFilePutFileData({
        ctx: {},
        src: join(dir, `in-${size}`),
        dest: `f-${size}`,
        parents: false,
      });
      assert.equal(put.bytes, size);
      assert.deepEqual(projects.own.files.get(`f-${size}`), content);
      const got = await ops.projectFileGetFileData({
        ctx: {},
        src: `f-${size}`,
        dest: join(dir, `out-${size}`),
        parents: false,
      });
      assert.equal(got.sha256, sha256(content));
      assert.deepEqual(await readFile(join(dir, `out-${size}`)), content);
    }
  });
});

test("downloads keep at most the configured number of ranged reads in flight", async () => {
  await withLocalDir(async (dir) => {
    for (const [maxInFlight, expected] of [
      [undefined, 1],
      [1, 1],
      [3, 3],
      [100, FILE_TRANSFER_MAX_IN_FLIGHT],
    ] as const) {
      const project = fakeProject();
      const content = randomBytes(CHUNK * 20);
      project.files.set("big", content);
      const { ops } = createOps({ maxInFlight, projects: { own: project } });
      const out = join(dir, `out-${maxInFlight}`);
      await ops.projectFileGetFileData({
        ctx: {},
        src: "big",
        dest: out,
        parents: false,
      });
      assert.equal(project.stats.maxInFlight, expected, `${maxInFlight}`);
      assert.deepEqual(await readFile(out), content);
    }
  });
});

test("busy refusals are retried with backoff, then fail and clean up", async () => {
  await withLocalDir(async (dir) => {
    const content = randomBytes(CHUNK * 3);
    await writeFile(join(dir, "src"), content);

    const { ops, projects } = createOps();
    const own = projects.own;
    own.hooks.beforeWriteChunk = (n) => {
      if (n === 1 || n === 2) throw errnoError("EBUSY", "file transfer busy");
    };
    const ok = await ops.projectFilePutFileData({
      ctx: {},
      src: join(dir, "src"),
      dest: "a",
      parents: false,
    });
    assert.equal(ok.sha256, sha256(content));
    assert.deepEqual(own.files.get("a"), content);

    own.hooks.beforeWriteChunk = (n) => {
      if (n >= 1) throw errnoError("EBUSY", "file transfer busy");
    };
    await assert.rejects(
      ops.projectFilePutFileData({
        ctx: {},
        src: join(dir, "src"),
        dest: "b",
        parents: false,
      }),
      /busy/,
    );
    assert.equal(own.files.has("b"), false);
    assert.deepEqual(partials(own.files), []);
  });
});

test("a transient disconnect retries the chunk on a freshly resolved filesystem", async () => {
  await withLocalDir(async (dir) => {
    const content = randomBytes(CHUNK * 3);
    await writeFile(join(dir, "src"), content);
    const { ops, projects, resolver } = createOps();
    projects.own.hooks.beforeWriteChunk = (n) => {
      if (n === 1) throw errnoError("CONNECTION_LOST", "connection lost");
    };
    await ops.projectFilePutFileData({
      ctx: {},
      src: join(dir, "src"),
      dest: "a",
      parents: false,
    });
    assert.deepEqual(projects.own.files.get("a"), content);
    // one resolve per chunk operation (3 chunks + 1 retry + hash + rename)
    assert.equal(resolver.calls, 6);
  });
});

test("a failing chunk leaves no destination and removes the partial file", async () => {
  await withLocalDir(async (dir) => {
    await writeFile(join(dir, "src"), randomBytes(CHUNK * 4));
    const { ops, projects } = createOps();
    const own = projects.own;
    own.files.set("dest", Buffer.from("old"));
    own.hooks.beforeWriteChunk = (n) => {
      if (n === 2) throw errnoError("ENOSPC", "no space left");
    };
    await assert.rejects(
      ops.projectFilePutFileData({
        ctx: {},
        src: join(dir, "src"),
        dest: "dest",
        parents: false,
      }),
      /no space left/,
    );
    assert.deepEqual(own.files.get("dest"), Buffer.from("old"));
    assert.deepEqual(partials(own.files), []);
    assert.ok(own.calls.some((c) => c.startsWith("rm:dest.partial-")));
    assert.ok(!own.calls.some((c) => c.startsWith("rename:")));
  });
});

test("a size or sha256 mismatch refuses the rename", async () => {
  await withLocalDir(async (dir) => {
    const content = randomBytes(CHUNK * 2 + 1);
    await writeFile(join(dir, "src"), content);
    for (const wrong of [
      { sha256: "0".repeat(64), size: content.length },
      { sha256: sha256(content), size: content.length + 1 },
    ]) {
      const { ops, projects } = createOps();
      const own = projects.own;
      own.hooks.sha256 = () => wrong;
      await assert.rejects(
        ops.projectFilePutFileData({
          ctx: {},
          src: join(dir, "src"),
          dest: "dest",
          parents: false,
        }),
        /verification failed/,
      );
      assert.equal(own.files.has("dest"), false);
      assert.deepEqual(partials(own.files), []);
      assert.ok(!own.calls.some((c) => c.startsWith("rename:")));
    }
  });
});

test("a read-only grant can get but put is refused before any write", async () => {
  await withLocalDir(async (dir) => {
    const viewer = fakeProject({ readOnly: true });
    viewer.files.set("r.txt", Buffer.from("read-only data"));
    const { ops } = createOps({ projects: { viewer } });
    const got = await ops.projectFileGetFileData({
      ctx: {},
      projectIdentifier: "viewer",
      src: "r.txt",
      dest: join(dir, "r.txt"),
      parents: false,
    });
    assert.equal(got.sha256, sha256(Buffer.from("read-only data")));
    assert.equal(await readFile(join(dir, "r.txt"), "utf8"), "read-only data");

    await writeFile(join(dir, "up"), "x");
    await assert.rejects(
      ops.projectFilePutFileData({
        ctx: {},
        projectIdentifier: "viewer",
        src: join(dir, "up"),
        dest: "up",
        parents: true,
      }),
      /read-only/,
    );
    assert.deepEqual(
      viewer.calls.filter((c) => !c.startsWith("readFileRange:")),
      [],
    );
  });
});

test("a read-only grant's per-file cap refusal fails the download cleanly", async () => {
  await withLocalDir(async (dir) => {
    const viewer = fakeProject({ readOnly: true });
    viewer.files.set("big", randomBytes(CHUNK * 3));
    viewer.hooks.beforeReadRange = () => {
      throw errnoError("EFBIG", "EFBIG: file exceeds read limit");
    };
    const { ops } = createOps({ projects: { viewer } });
    await assert.rejects(
      ops.projectFileGetFileData({
        ctx: {},
        projectIdentifier: "viewer",
        src: "big",
        dest: join(dir, "big"),
        parents: false,
      }),
      /EFBIG/,
    );
    assert.deepEqual(await readdir(dir), []);
  });
});

test("an ungranted project is refused for chunked get and put", async () => {
  await withLocalDir(async (dir) => {
    const { ops, projects } = createOps();
    await writeFile(join(dir, "src"), "x");
    await assert.rejects(
      ops.projectFileGetFileData({
        ctx: {},
        projectIdentifier: "other",
        src: "a",
        dest: join(dir, "a"),
        parents: false,
      }),
      /not granted/,
    );
    await assert.rejects(
      ops.projectFilePutFileData({
        ctx: {},
        projectIdentifier: "other",
        src: join(dir, "src"),
        dest: "a",
        parents: true,
      }),
      /not granted/,
    );
    assert.deepEqual(projects.own.calls, []);
    assert.deepEqual(await readdir(dir), ["src"]);
  });
});

test("a credential revoked mid-transfer fails the next chunk and the partial is removed", async () => {
  await withLocalDir(async (dir) => {
    await writeFile(join(dir, "src"), randomBytes(CHUNK * 5));
    const { ops, projects, resolver } = createOps();
    const own = projects.own;
    // the first resolves succeed, then the credential is revoked
    resolver.failFrom = 3;
    await assert.rejects(
      ops.projectFilePutFileData({
        ctx: {},
        src: join(dir, "src"),
        dest: "dest",
        parents: false,
      }),
      /revoked/,
    );
    assert.equal(
      own.calls.filter((c) => c.startsWith("writeFileChunk:")).length,
      2,
    );
    assert.equal(own.files.has("dest"), false);
    assert.deepEqual(partials(own.files), []);

    own.files.set("remote", randomBytes(CHUNK * 5));
    resolver.calls = 0;
    resolver.failFrom = 3;
    await assert.rejects(
      ops.projectFileGetFileData({
        ctx: {},
        src: "remote",
        dest: join(dir, "remote"),
        parents: false,
      }),
      /revoked/,
    );
    assert.deepEqual(await readdir(dir), ["src"]);
  });
});

test("a download fails cleanly when the file changes size mid-transfer", async () => {
  await withLocalDir(async (dir) => {
    const { ops, projects } = createOps();
    const own = projects.own;
    own.files.set("grows", randomBytes(CHUNK * 3));
    own.hooks.beforeReadRange = (n) => {
      if (n === 1) {
        own.files.set("grows", randomBytes(CHUNK * 4));
      }
    };
    await assert.rejects(
      ops.projectFileGetFileData({
        ctx: {},
        src: "grows",
        dest: join(dir, "grows"),
        parents: false,
      }),
      /changed during the download/,
    );
    assert.deepEqual(await readdir(dir), []);
  });
});

test("aborting a put stops between chunks and removes the partial file", async () => {
  await withLocalDir(async (dir) => {
    await writeFile(join(dir, "src"), randomBytes(CHUNK * 6));
    const { ops, projects } = createOps();
    const own = projects.own;
    const controller = new AbortController();
    own.hooks.beforeWriteChunk = (n) => {
      if (n === 1) controller.abort();
    };
    await assert.rejects(
      ops.projectFilePutFileData({
        ctx: {},
        src: join(dir, "src"),
        dest: "dest",
        parents: false,
        signal: controller.signal,
      }),
      /aborted/,
    );
    assert.equal(
      own.calls.filter((c) => c.startsWith("writeFileChunk:")).length,
      2,
    );
    assert.equal(own.files.has("dest"), false);
    assert.deepEqual(partials(own.files), []);
  });
});

test("a project host without chunk support falls back to one whole-file call", async () => {
  await withLocalDir(async (dir) => {
    const { ops, projects } = createOps();
    const own = projects.own;
    const notDefined = (name: string) => () => {
      throw new Error(`${name} not defined`);
    };
    own.fs.writeFileChunk = notDefined("writeFileChunk");
    own.fs.readFileRange = notDefined("readFileRange");
    const content = randomBytes(CHUNK * 3);
    await writeFile(join(dir, "src"), content);
    const put = await ops.projectFilePutFileData({
      ctx: {},
      src: join(dir, "src"),
      dest: "dest",
      parents: false,
    });
    assert.equal(put.sha256, sha256(content));
    assert.deepEqual(own.files.get("dest"), content);
    const got = await ops.projectFileGetFileData({
      ctx: {},
      src: "dest",
      dest: join(dir, "back"),
      parents: false,
    });
    assert.equal(got.sha256, sha256(content));
    assert.deepEqual(await readFile(join(dir, "back")), content);
  });
});

// Local file handles with injected short or failing I/O.
function shortIo({
  maxRead = Infinity,
  maxWrite = Infinity,
  readLimit,
  write,
}: {
  maxRead?: number;
  maxWrite?: number;
  // the source "ends" after this many bytes, whatever its size
  readLimit?: number;
  // replaces each write: returns the bytes it reports written
  write?: (
    real: LocalFileHandle,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<number>;
} = {}): NonNullable<FileTransferOptions["openLocal"]> {
  return async (path, flags) => {
    const real = (await open(path, flags)) as unknown as LocalFileHandle;
    return {
      read: async (buffer, offset, length, position) => {
        let n = Math.min(length, maxRead);
        if (readLimit != null)
          n = Math.max(0, Math.min(n, readLimit - position));
        return await real.read(buffer, offset, n, position);
      },
      write: async (buffer, offset, length, position) => {
        if (write) {
          return {
            bytesWritten: await write(real, buffer, offset, length, position),
          };
        }
        return await real.write(
          buffer,
          offset,
          Math.min(length, maxWrite),
          position,
        );
      },
      stat: () => real.stat(),
      close: () => real.close(),
    };
  };
}

test("get writes every byte despite short local writes, on the chunked and the legacy path", async () => {
  await withLocalDir(async (dir) => {
    const content = randomBytes(8);
    for (const legacy of [false, true]) {
      const { ops, projects } = createOps({
        openLocal: shortIo({ maxWrite: 2 }),
      });
      projects.own.files.set("src", content);
      if (legacy) {
        projects.own.fs.readFileRange = () => {
          throw new Error("readFileRange not defined");
        };
      }
      const out = join(dir, `out-${legacy}`);
      const got = await ops.projectFileGetFileData({
        ctx: {},
        src: "src",
        dest: out,
        parents: false,
      });
      assert.equal(got.bytes, 8);
      assert.equal(got.sha256, sha256(content));
      assert.deepEqual(await readFile(out), content, `legacy=${legacy}`);
    }
  });
});

test("get refuses a local write without progress and a local file of the wrong size, keeping dest", async () => {
  await withLocalDir(async (dir) => {
    const content = randomBytes(8);
    const dest = join(dir, "dest");
    for (const [label, write] of [
      ["no progress", async () => 0],
      [
        // writes 2 bytes but claims the whole buffer (a hole or a short file)
        "lying writer",
        async (
          real: LocalFileHandle,
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          await real.write(buffer, offset, Math.min(length, 2), position);
          return length;
        },
      ],
    ] as const) {
      for (const legacy of [false, true]) {
        await writeFile(dest, "old");
        const { ops, projects } = createOps({
          openLocal: shortIo({ write: write as any }),
        });
        projects.own.files.set("src", content);
        if (legacy) {
          projects.own.fs.readFileRange = () => {
            throw new Error("readFileRange not defined");
          };
        }
        await assert.rejects(
          ops.projectFileGetFileData({
            ctx: {},
            src: "src",
            dest,
            parents: false,
          }),
          /no progress|incomplete/,
          `${label} legacy=${legacy}`,
        );
        assert.equal(await readFile(dest, "utf8"), "old");
        assert.deepEqual(await readdir(dir), ["dest"]);
      }
    }
  });
});

test("put reads to the real end despite short local reads", async () => {
  await withLocalDir(async (dir) => {
    const content = randomBytes(8);
    await writeFile(join(dir, "src"), content);
    const { ops, projects } = createOps({ openLocal: shortIo({ maxRead: 2 }) });
    const put = await ops.projectFilePutFileData({
      ctx: {},
      src: join(dir, "src"),
      dest: "dest",
      parents: false,
    });
    assert.equal(put.bytes, 8);
    assert.equal(put.sha256, sha256(content));
    assert.deepEqual(projects.own.files.get("dest"), content);
  });
});

test("put refuses a source that ends early, leaving an existing dest untouched", async () => {
  await withLocalDir(async (dir) => {
    await writeFile(join(dir, "src"), randomBytes(8));
    for (const legacy of [false, true]) {
      const { ops, projects } = createOps({
        openLocal: shortIo({ readLimit: 2 }),
      });
      const own = projects.own;
      own.files.set("dest", Buffer.from("old"));
      if (legacy) {
        own.fs.writeFileChunk = () => {
          throw new Error("writeFileChunk not defined");
        };
      }
      await assert.rejects(
        ops.projectFilePutFileData({
          ctx: {},
          src: join(dir, "src"),
          dest: "dest",
          parents: false,
        }),
        /changed during the upload/,
      );
      assert.deepEqual(own.files.get("dest"), Buffer.from("old"));
      assert.deepEqual(partials(own.files), []);
      assert.ok(!own.calls.some((c) => c.startsWith("rename:")));
      assert.ok(!own.calls.some((c) => c.startsWith("writeFile:")));
    }
  });
});

test("a cancellation during the last step never replaces dest", async () => {
  await withLocalDir(async (dir) => {
    // get: abort while the last ranged read is in flight
    {
      const { ops, projects } = createOps();
      const own = projects.own;
      own.files.set("src", randomBytes(CHUNK * 2));
      const controller = new AbortController();
      own.hooks.beforeReadRange = (n) => {
        if (n === 1) controller.abort();
      };
      const dest = join(dir, "dest");
      await writeFile(dest, "old");
      await assert.rejects(
        ops.projectFileGetFileData({
          ctx: {},
          src: "src",
          dest,
          parents: false,
          signal: controller.signal,
        }),
        /aborted/,
      );
      assert.equal(await readFile(dest, "utf8"), "old");
      assert.deepEqual(await readdir(dir), ["dest"]);
    }
    // put: abort while the server hashes the partial file
    {
      await writeFile(join(dir, "src"), randomBytes(CHUNK * 2));
      const { ops, projects } = createOps();
      const own = projects.own;
      own.files.set("dest", Buffer.from("old"));
      const controller = new AbortController();
      own.hooks.sha256 = () => {
        controller.abort();
        return undefined;
      };
      await assert.rejects(
        ops.projectFilePutFileData({
          ctx: {},
          src: join(dir, "src"),
          dest: "dest",
          parents: false,
          signal: controller.signal,
        }),
        /aborted/,
      );
      assert.deepEqual(own.files.get("dest"), Buffer.from("old"));
      assert.deepEqual(partials(own.files), []);
      assert.ok(!own.calls.some((c) => c.startsWith("rename:")));
    }
  });
});

test("a put aborted after the hash, or during a rename retry, never renames", async () => {
  await withLocalDir(async (dir) => {
    await writeFile(join(dir, "src"), randomBytes(CHUNK * 2));
    // (1) abort while the connection for the rename is being resolved
    {
      const controller = new AbortController();
      let hashed = false;
      const { ops, projects } = createOps({
        onResolve: () => {
          if (hashed) controller.abort();
        },
      });
      const own = projects.own;
      own.files.set("dest", Buffer.from("old"));
      own.hooks.sha256 = () => {
        hashed = true;
        return undefined;
      };
      await assert.rejects(
        ops.projectFilePutFileData({
          ctx: {},
          src: join(dir, "src"),
          dest: "dest",
          parents: false,
          signal: controller.signal,
        }),
        /aborted/,
      );
      assert.deepEqual(own.files.get("dest"), Buffer.from("old"));
      assert.deepEqual(partials(own.files), []);
      assert.ok(!own.calls.some((c) => c.startsWith("rename:")));
    }
    // (2) the rename is refused as busy, and the abort comes during the backoff
    {
      const controller = new AbortController();
      const { ops, projects } = createOps({
        onSleep: () => controller.abort(),
      });
      const own = projects.own;
      own.files.set("dest", Buffer.from("old"));
      own.hooks.beforeRename = () => {
        throw errnoError("EBUSY", "file transfer busy");
      };
      await assert.rejects(
        ops.projectFilePutFileData({
          ctx: {},
          src: join(dir, "src"),
          dest: "dest",
          parents: false,
          signal: controller.signal,
        }),
        /aborted/,
      );
      own.hooks.beforeRename = undefined;
      assert.deepEqual(own.files.get("dest"), Buffer.from("old"));
      assert.deepEqual(partials(own.files), []);
      assert.ok(!own.calls.some((c) => c.startsWith("rename:")));
    }
  });
});

test("get detects a same-size change of a writable source by sha256; read-only sources are not hashed", async () => {
  await withLocalDir(async (dir) => {
    const { ops, projects } = createOps();
    const own = projects.own;
    own.files.set("src", randomBytes(CHUNK * 3));
    own.hooks.beforeReadRange = (n) => {
      if (n === 1) own.files.set("src", randomBytes(CHUNK * 3));
    };
    await assert.rejects(
      ops.projectFileGetFileData({
        ctx: {},
        src: "src",
        dest: join(dir, "torn"),
        parents: false,
      }),
      /changed during the download/,
    );
    assert.deepEqual(await readdir(dir), []);

    const viewer = fakeProject({ readOnly: true });
    viewer.files.set("r", randomBytes(CHUNK * 2));
    const { ops: viewerOps } = createOps({ projects: { viewer } });
    await viewerOps.projectFileGetFileData({
      ctx: {},
      projectIdentifier: "viewer",
      src: "r",
      dest: join(dir, "r"),
      parents: false,
    });
    assert.ok(!viewer.calls.some((c) => c.startsWith("sha256File:")));
  });
});
