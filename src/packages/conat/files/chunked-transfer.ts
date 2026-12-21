/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Bounded chunked file transfer over the existing project fs services.

Large files move as a sequence of independent, bounded RPCs on the fs service a
credential already reaches (fs.project-<id>, or a read-only viewer fs):

- readFileRange(path, {offset, length}) -> {data, size, eof}
- writeFileChunk(path, {offset, data}) -> {size}   (writable services only)
- sha256File(path) -> {sha256, size}                (writable services only)

Bounds are enforced by the server, never only by the client:

- every chunk (read length or write payload) is at most FILE_CHUNK_MAX_BYTES;
- offsets and lengths must be non-negative safe integers;
- a write may not start beyond the file's current size (no sparse holes);
- each process allows only a few chunk operations at once per project and per
  caller; over that, a call fails fast with a retryable EBUSY error (no
  queueing), so a client cannot pile up buffered chunks on the host;
- a chunk operation that does not settle in time fails the call with a
  retryable ETIMEDOUT, but keeps its slots until it actually settles, so a
  hung disk shows up as EBUSY instead of growing in-flight work.
*/

import { ConatError } from "@cocalc/conat/util";

const MiB = 1024 * 1024;

// The chunk size clients use unless told otherwise.
export const FILE_CHUNK_DEFAULT_BYTES = 8 * MiB;

// The largest chunk the server accepts, for both reads and writes.
export const FILE_CHUNK_MAX_BYTES = 16 * MiB;

// Concurrent chunk operations (ranged reads, chunk writes, whole-file hashes)
// one host process runs at once for one project, and for one caller.
//
// Each service class has its own per-project budget: the writable service
// (the project's own users and full-access keys) has FILE_CHUNK_MAX_CONCURRENT
// _PER_PROJECT, and all read-only services together (viewer, API-key viewer,
// share) have FILE_CHUNK_MAX_CONCURRENT_PER_PROJECT_READ_ONLY.  So read-only
// callers can never take the writable service's slots: viewers looping ranged
// reads cannot make the owner's put or get fail as busy.
export const FILE_CHUNK_MAX_CONCURRENT_PER_PROJECT = 4;
export const FILE_CHUNK_MAX_CONCURRENT_PER_PROJECT_READ_ONLY = 2;
// The per-caller budget is keyed on the fs subject plus, when the server
// stamps one, the API key's file mutation authority.  The fs services get no
// other authenticated principal, so on the writable subject fs.project-<id>
// all account and agent sessions share one caller budget; the viewer and
// API-key viewer subjects name their account or key, so there it is per
// account or key.
export const FILE_CHUNK_MAX_CONCURRENT_PER_CALLER = 2;

// How long a caller waits for a chunk operation before it gets a retryable
// ETIMEDOUT: ranged reads and chunk writes, and whole-file hashes (which read
// the whole file).  The operation keeps its slots until it settles.
export const FILE_CHUNK_OP_TIMEOUT_MS = 60_000;
export const FILE_HASH_TIMEOUT_MS = 30 * 60_000;

export type FileChunkServiceClass = "writable" | "read-only";

// Code of the fail-fast refusal over those limits; clients back off and retry.
export const FILE_CHUNK_BUSY_CODE = "EBUSY";

export interface FileRangeOptions {
  offset: number;
  length: number;
}

export interface FileRangeResult {
  data: Buffer;
  // the file's total size when the chunk was read
  size: number;
  // true if the chunk reaches the end of the file
  eof: boolean;
}

export interface FileChunkWriteOptions {
  offset: number;
  data: Buffer | Uint8Array;
}

export interface FileChunkWriteResult {
  // the file's size after the write
  size: number;
}

export interface FileHashResult {
  sha256: string;
  size: number;
}

function invalid(message: string): NodeJS.ErrnoException {
  const err = new Error(`EINVAL: ${message}`) as NodeJS.ErrnoException;
  err.code = "EINVAL";
  return err;
}

function validOffset(offset: unknown): number {
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw invalid("offset must be a non-negative safe integer");
  }
  return offset;
}

// Validate a ranged read request; returns the offset and length to read.
export function validateFileRange(
  options: unknown,
  maxBytes: number = FILE_CHUNK_MAX_BYTES,
): FileRangeOptions {
  if (options == null || typeof options !== "object") {
    throw invalid("range must be an object {offset, length}");
  }
  const { offset, length } = options as Record<string, unknown>;
  const start = validOffset(offset);
  if (
    typeof length !== "number" ||
    !Number.isSafeInteger(length) ||
    length < 0
  ) {
    throw invalid("length must be a non-negative safe integer");
  }
  if (length > maxBytes) {
    throw invalid(`length ${length} exceeds the chunk limit of ${maxBytes}`);
  }
  if (!Number.isSafeInteger(start + length)) {
    throw invalid("offset + length overflows");
  }
  return { offset: start, length };
}

// Validate a chunk write request; returns the offset and the payload.
export function validateFileChunkWrite(
  options: unknown,
  maxBytes: number = FILE_CHUNK_MAX_BYTES,
): { offset: number; data: Buffer } {
  if (options == null || typeof options !== "object") {
    throw invalid("chunk must be an object {offset, data}");
  }
  const { offset, data } = options as Record<string, unknown>;
  const start = validOffset(offset);
  if (!(data instanceof Uint8Array)) {
    throw invalid("chunk data must be binary");
  }
  if (data.length > maxBytes) {
    throw invalid(
      `chunk of ${data.length} bytes exceeds the chunk limit of ${maxBytes}`,
    );
  }
  if (!Number.isSafeInteger(start + data.length)) {
    throw invalid("offset + length overflows");
  }
  const buffer = Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.length);
  return { offset: start, data: buffer };
}

export function isFileChunkBusyError(err: unknown): boolean {
  return (err as any)?.code === FILE_CHUNK_BUSY_CODE;
}

function projectOfSubject(subject: string): string {
  return subject.match(/\.project-([^.]+)/)?.[1] ?? subject;
}

// Fail-fast concurrency limit for chunk operations: a counter per project and
// service class, and per caller, no queue.  An operation that outlives its
// timeout fails the call with a retryable ETIMEDOUT, but keeps its slots until
// the underlying fs call actually settles (it is not cancelled), so a hung
// disk shows up as EBUSY rather than as more and more in-flight work.
export class FileChunkLimiter {
  private readonly active = new Map<string, number>();
  private readonly maxPerProject: number;
  private readonly maxPerProjectReadOnly: number;
  private readonly maxPerCaller: number;

  constructor({
    maxPerProject = FILE_CHUNK_MAX_CONCURRENT_PER_PROJECT,
    maxPerProjectReadOnly = FILE_CHUNK_MAX_CONCURRENT_PER_PROJECT_READ_ONLY,
    maxPerCaller = FILE_CHUNK_MAX_CONCURRENT_PER_CALLER,
  }: {
    maxPerProject?: number;
    maxPerProjectReadOnly?: number;
    maxPerCaller?: number;
  } = {}) {
    this.maxPerProject = maxPerProject;
    this.maxPerProjectReadOnly = maxPerProjectReadOnly;
    this.maxPerCaller = maxPerCaller;
  }

  activeFor(key: string): number {
    return this.active.get(key) ?? 0;
  }

  // subject: the fs subject the call came in on (it names the project, and for
  // per-account/per-key services the account or key); caller: the API key's
  // mutation authority when the server stamped one; serviceClass: which
  // per-project budget the call counts against.
  run = async <T>(
    {
      subject,
      caller,
      serviceClass = "writable",
      timeoutMs = FILE_CHUNK_OP_TIMEOUT_MS,
    }: {
      subject?: string;
      caller?: string;
      serviceClass?: FileChunkServiceClass;
      timeoutMs?: number;
    },
    fn: () => Promise<T>,
  ): Promise<T> => {
    const s = subject ?? "";
    const projectKey = `project\0${serviceClass}\0${projectOfSubject(s)}`;
    const callerKey = `caller\0${s}\0${caller ?? ""}`;
    const maxPerProject =
      serviceClass === "read-only"
        ? this.maxPerProjectReadOnly
        : this.maxPerProject;
    if (
      this.activeFor(projectKey) >= maxPerProject ||
      this.activeFor(callerKey) >= this.maxPerCaller
    ) {
      throw new ConatError(
        "file transfer busy: too many concurrent chunk operations for this project; retry",
        { code: FILE_CHUNK_BUSY_CODE },
      );
    }
    const keys = [projectKey, callerKey];
    for (const key of keys) {
      this.active.set(key, this.activeFor(key) + 1);
    }
    // The slots are freed only when the operation itself settles, never when
    // the caller's timeout fires: the cap counts real in-flight work, so a
    // hung disk surfaces as EBUSY past the cap instead of unbounded growth.
    const release = () => {
      for (const key of keys) {
        const next = this.activeFor(key) - 1;
        if (next <= 0) {
          this.active.delete(key);
        } else {
          this.active.set(key, next);
        }
      }
    };
    let op: Promise<T>;
    try {
      op = fn();
    } catch (err) {
      release();
      throw err;
    }
    // a late failure of a timed-out operation is not unhandled
    op.then(release, release);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(
          "ETIMEDOUT: file chunk operation timed out",
        ) as Error & { code?: string };
        err.code = "ETIMEDOUT";
        reject(err);
      }, timeoutMs);
      (timer as any)?.unref?.();
    });
    try {
      return await Promise.race([op, timeout]);
    } finally {
      if (timer != null) clearTimeout(timer);
    }
  };
}

// One limiter for every fs service in this process, so the per-project limit
// holds across the writable, viewer, API-key viewer and share services.
export const sharedFileChunkLimiter = new FileChunkLimiter();
