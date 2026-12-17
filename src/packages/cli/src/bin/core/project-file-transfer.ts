/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/**
 * Chunked `project file put` / `get`.
 *
 * Files move in bounded chunks over the project's own fs service (the one the
 * credential already reaches), streamed from/to local disk, so neither side
 * ever holds a whole file:
 *
 * - put: write the chunks, strictly one after another, to
 *   `<dest>.partial-<random>`, have the server hash the result, compare size
 *   and sha256 with what was sent, and only then rename it onto dest.  On any
 *   failure (or abort) the partial file is removed (best effort).
 * - get: ranged reads (at most a few in flight), written to a local partial
 *   file that is renamed onto the destination once the size received matches
 *   the size the server reported throughout.
 *
 * Every chunk is its own RPC on a freshly resolved filesystem, so a reconnect
 * (e.g. a renewed short-lived host token) between chunks is harmless, and a
 * revoked credential fails the next chunk.  Transient disconnects and the
 * server's fail-fast "busy" refusals are retried with bounded exponential
 * backoff.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";

import {
  FILE_CHUNK_DEFAULT_BYTES,
  FILE_CHUNK_MAX_BYTES,
  isFileChunkBusyError,
} from "@cocalc/conat/files/chunked-transfer";

// Largest number of ranged reads a download keeps in flight.
export const FILE_TRANSFER_MAX_IN_FLIGHT = 4;

type RangeResult = { data: Uint8Array; size: number; eof: boolean };

export type TransferFilesystem = {
  readFile: (path: string, encoding?: string) => Promise<any>;
  writeFile?: (path: string, data: Buffer) => Promise<void>;
  mkdir?: (path: string, options?: { recursive?: boolean }) => Promise<void>;
  rm?: (
    path: string,
    options: { recursive?: boolean; force?: boolean },
  ) => Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  readFileRange?: (
    path: string,
    options: { offset: number; length: number },
  ) => Promise<RangeResult>;
  writeFileChunk?: (
    path: string,
    options: { offset: number; data: Buffer },
  ) => Promise<{ size: number }>;
  sha256File?: (path: string) => Promise<{ sha256: string; size: number }>;
};

export type TransferResolver<Ctx> = (
  ctx: Ctx,
  projectIdentifier?: string,
  cwd?: string,
) => Promise<{
  project: { project_id: string; title: string };
  fs: TransferFilesystem;
  readOnly?: boolean;
}>;

export type FileTransferOptions = {
  // bytes per chunk (default FILE_CHUNK_DEFAULT_BYTES, at most
  // FILE_CHUNK_MAX_BYTES)
  chunkBytes?: number;
  // ranged reads in flight during a download (default 1, at most
  // FILE_TRANSFER_MAX_IN_FLIGHT); uploads always send one chunk at a time
  maxInFlight?: number;
  // retries of one chunk after a "busy" refusal / a transient disconnect
  busyRetries?: number;
  transientRetries?: number;
  retryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

function chunkSizeOf(options: FileTransferOptions): number {
  const n = options.chunkBytes ?? FILE_CHUNK_DEFAULT_BYTES;
  if (!Number.isSafeInteger(n) || n < 1 || n > FILE_CHUNK_MAX_BYTES) {
    throw new Error(
      `chunk size must be an integer between 1 and ${FILE_CHUNK_MAX_BYTES}`,
    );
  }
  return n;
}

function inFlightOf(options: FileTransferOptions): number {
  const n = options.maxInFlight ?? 1;
  if (!Number.isSafeInteger(n) || n < 1) return 1;
  return Math.min(n, FILE_TRANSFER_MAX_IN_FLIGHT);
}

function isTransientError(err: any): boolean {
  const code = `${err?.code ?? ""}`;
  if (
    [
      "CONNECTION_LOST",
      "408",
      "503",
      "ECONNRESET",
      "EPIPE",
      "ETIMEDOUT",
    ].includes(code)
  ) {
    return true;
  }
  return /timeout|timed out|disconnect|connection (lost|closed)|socket (closed|hang up)|client closed/i.test(
    `${err?.message ?? ""}`,
  );
}

// A project host (or filesystem) without chunked transfer: older services
// answer "<method> not defined", newer ones without support ENOSYS.
function isNotDefined(err: any, method: string): boolean {
  const message = `${err?.message ?? err ?? ""}`;
  return (
    message.includes(`${method} not defined`) ||
    (err?.code === "ENOSYS" && message.includes(method))
  );
}

function abortedError(): Error {
  const err = new Error("transfer aborted") as Error & { code?: string };
  err.code = "ABORT_ERR";
  return err;
}

function randomSuffix(): string {
  return randomBytes(6).toString("hex");
}

export function createFileTransfer<Ctx>({
  resolveProjectFilesystem,
  options = {},
}: {
  resolveProjectFilesystem: TransferResolver<Ctx>;
  options?: FileTransferOptions;
}) {
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const busyRetries = options.busyRetries ?? 5;
  const transientRetries = options.transientRetries ?? 3;
  const baseDelayMs = options.retryBaseDelayMs ?? 250;

  // The project, resolved once and then pinned by id, so every later chunk
  // goes to the same project with the access it started with.
  async function openSession({
    ctx,
    projectIdentifier,
    cwd,
    write,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    cwd?: string;
    write: boolean;
  }) {
    const first = await resolveProjectFilesystem(ctx, projectIdentifier, cwd);
    if (write && first.readOnly) {
      throw new Error(
        "viewer project access is read-only; this command requires collaborator access",
      );
    }
    const project = first.project;
    let cached: TransferFilesystem | undefined = first.fs;
    // the filesystem of the last chunk, for best-effort cleanup when the
    // resolver fails
    let last: TransferFilesystem = first.fs;
    const current = async (): Promise<TransferFilesystem> => {
      if (cached) {
        const fs = cached;
        cached = undefined;
        return fs;
      }
      const next = await resolveProjectFilesystem(ctx, project.project_id, cwd);
      if (
        `${next.project.project_id}`.toLowerCase() !==
        `${project.project_id}`.toLowerCase()
      ) {
        throw new Error("project changed during the transfer");
      }
      if (write && next.readOnly) {
        throw new Error("write access to the project was lost");
      }
      last = next.fs;
      return next.fs;
    };

    // One chunk operation, on a freshly resolved filesystem; busy refusals and
    // transient disconnects are retried with bounded exponential backoff.
    // A resolver failure (e.g. a revoked credential) is never retried.
    const call = async <T>(
      op: (fs: TransferFilesystem) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> => {
      let busy = 0;
      let transient = 0;
      for (;;) {
        if (signal?.aborted) throw abortedError();
        const fs = await current();
        try {
          return await op(fs);
        } catch (err) {
          let attempt: number;
          if (isFileChunkBusyError(err) && busy < busyRetries) {
            attempt = busy++;
          } else if (isTransientError(err) && transient < transientRetries) {
            attempt = transient++;
          } else {
            throw err;
          }
          const delay = Math.min(10_000, baseDelayMs * 2 ** attempt);
          await sleep(delay + Math.floor(Math.random() * baseDelayMs));
        }
      }
    };
    // Remove a partial file (best effort): on a freshly resolved filesystem,
    // else on the last one used (the server still decides).
    const removePartial = async (partial: string): Promise<void> => {
      let fs: TransferFilesystem;
      try {
        fs = await current();
      } catch {
        fs = last;
      }
      try {
        await fs.rm?.(partial, { force: true });
      } catch {
        // best effort: the credential may be gone
      }
    };
    return { project, call, removePartial };
  }

  async function putFile({
    ctx,
    projectIdentifier,
    src,
    dest,
    parents,
    cwd,
    signal,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    src: string;
    dest: string;
    parents: boolean;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    const chunkBytes = chunkSizeOf(options);
    const { project, call, removePartial } = await openSession({
      ctx,
      projectIdentifier,
      cwd,
      write: true,
    });
    const info = await stat(src);
    if (!info.isFile()) {
      throw new Error(`'${src}' is not a regular file`);
    }
    if (parents) {
      await call(async (fs) => {
        if (typeof fs.mkdir !== "function") {
          throw new Error("project filesystem does not support mkdir");
        }
        await fs.mkdir(posix.dirname(dest), { recursive: true });
      }, signal);
    }
    const partial = `${dest}.partial-${randomSuffix()}`;
    const hash = createHash("sha256");
    const local = await open(src, "r");
    let bytes = 0;
    let chunks = 0;
    let renamed = false;
    try {
      for (;;) {
        if (signal?.aborted) throw abortedError();
        const data = Buffer.alloc(chunkBytes);
        const { bytesRead } = await local.read(data, 0, chunkBytes, bytes);
        if (bytesRead === 0 && chunks > 0) break;
        const chunk = data.subarray(0, bytesRead);
        const offset = bytes;
        try {
          await call(async (fs) => {
            if (typeof fs.writeFileChunk !== "function") {
              throw new Error("project filesystem does not support chunks");
            }
            await fs.writeFileChunk(partial, { offset, data: chunk });
          }, signal);
        } catch (err) {
          if (chunks === 0 && isNotDefined(err, "writeFileChunk")) {
            // a project host without chunked transfer: one whole-file write
            return await legacyPut({ call, project, src, dest, signal });
          }
          throw err;
        }
        hash.update(chunk);
        bytes += bytesRead;
        chunks += 1;
        if (bytesRead < chunkBytes) break;
      }
      const sha256 = hash.digest("hex");
      const remote = await call(async (fs) => {
        if (typeof fs.sha256File !== "function") {
          throw new Error("project filesystem does not support sha256File");
        }
        return await fs.sha256File(partial);
      }, signal);
      if (remote?.size !== bytes || remote?.sha256 !== sha256) {
        throw new Error(
          `upload verification failed for '${dest}': sent ${bytes} bytes (sha256 ${sha256}), the project has ${remote?.size} bytes (sha256 ${remote?.sha256})`,
        );
      }
      if (signal?.aborted) throw abortedError();
      await call(async (fs) => {
        if (typeof fs.rename !== "function") {
          throw new Error("project filesystem does not support rename");
        }
        await fs.rename(partial, dest);
      });
      renamed = true;
      return {
        project_id: project.project_id,
        src,
        dest,
        bytes,
        sha256,
        chunks,
        status: "uploaded",
      };
    } catch (err) {
      if (!renamed) {
        await removePartial(partial);
      }
      throw err;
    } finally {
      await local.close().catch(() => {});
    }
  }

  async function legacyPut({
    call,
    project,
    src,
    dest,
    signal,
  }: {
    call: <T>(
      op: (fs: TransferFilesystem) => Promise<T>,
      signal?: AbortSignal,
    ) => Promise<T>;
    project: { project_id: string };
    src: string;
    dest: string;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    const local = await open(src, "r");
    let data: Buffer;
    try {
      data = await local.readFile();
    } finally {
      await local.close().catch(() => {});
    }
    await call(async (fs) => {
      if (typeof fs.writeFile !== "function") {
        throw new Error("project filesystem does not support writeFile");
      }
      await fs.writeFile(dest, data);
    }, signal);
    return {
      project_id: project.project_id,
      src,
      dest,
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      chunks: 1,
      status: "uploaded",
    };
  }

  async function getFile({
    ctx,
    projectIdentifier,
    src,
    dest,
    parents,
    cwd,
    signal,
  }: {
    ctx: Ctx;
    projectIdentifier?: string;
    src: string;
    dest: string;
    parents: boolean;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    const chunkBytes = chunkSizeOf(options);
    const maxInFlight = inFlightOf(options);
    const { project, call } = await openSession({
      ctx,
      projectIdentifier,
      cwd,
      write: false,
    });
    if (parents) {
      await mkdir(dirname(dest), { recursive: true });
    }
    const partial = join(
      dirname(dest),
      `${basename(dest)}.partial-${randomSuffix()}`,
    );
    const local = await open(partial, "wx");
    const hash = createHash("sha256");
    let localClosed = false;
    let bytes = 0;
    let chunks = 0;
    try {
      const readChunk = async (offset: number): Promise<RangeResult> => {
        const result = await call(async (fs) => {
          if (typeof fs.readFileRange !== "function") {
            throw new Error("project filesystem does not support ranges");
          }
          return await fs.readFileRange(src, { offset, length: chunkBytes });
        }, signal);
        if (!(result?.data instanceof Uint8Array)) {
          throw new Error("invalid chunk received");
        }
        return result;
      };
      const accept = async (
        offset: number,
        result: RangeResult,
        size: number,
      ) => {
        if (result.size !== size) {
          throw new Error(`'${src}' changed during the download`);
        }
        const expected = Math.min(chunkBytes, size - offset);
        if (result.data.length !== expected) {
          throw new Error(
            `'${src}' changed during the download (short chunk at ${offset})`,
          );
        }
        const data = Buffer.from(
          result.data.buffer,
          result.data.byteOffset,
          result.data.length,
        );
        hash.update(data);
        await local.write(data, 0, data.length, offset);
        bytes += data.length;
        chunks += 1;
      };

      let first: RangeResult;
      try {
        first = await readChunk(0);
      } catch (err) {
        if (isNotDefined(err, "readFileRange")) {
          // a project host without chunked transfer: one whole-file read
          const data = await call(async (fs) => await fs.readFile(src));
          const buffer = Buffer.isBuffer(data)
            ? data
            : Buffer.from(String(data));
          await local.write(buffer, 0, buffer.length, 0);
          hash.update(buffer);
          bytes = buffer.length;
          chunks = 1;
          first = { data: buffer, size: buffer.length, eof: true };
        } else {
          throw err;
        }
      }
      const size = first.size;
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error("invalid file size received");
      }
      if (chunks === 0) {
        await accept(0, first, size);
      }
      // the rest in batches of at most maxInFlight concurrent ranged reads
      let next = bytes;
      while (next < size) {
        if (signal?.aborted) throw abortedError();
        const offsets: number[] = [];
        for (let i = 0; i < maxInFlight && next < size; i++) {
          offsets.push(next);
          next += chunkBytes;
        }
        const results = await Promise.all(offsets.map(readChunk));
        for (let i = 0; i < offsets.length; i++) {
          await accept(offsets[i], results[i], size);
        }
      }
      if (bytes !== size) {
        throw new Error(
          `download of '${src}' is incomplete: received ${bytes} of ${size} bytes`,
        );
      }
      await local.close();
      localClosed = true;
      await rename(partial, dest);
      return {
        project_id: project.project_id,
        src,
        dest,
        bytes,
        sha256: hash.digest("hex"),
        chunks,
        status: "downloaded",
      };
    } catch (err) {
      if (!localClosed) {
        await local.close().catch(() => {});
        localClosed = true;
      }
      await unlink(partial).catch(() => {});
      throw err;
    } finally {
      if (!localClosed) await local.close().catch(() => {});
    }
  }

  return { putFile, getFile };
}
