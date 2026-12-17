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
  queueing), so a client cannot pile up buffered chunks on the host.
*/

import { ConatError } from "@cocalc/conat/util";

const MiB = 1024 * 1024;

// The chunk size clients use unless told otherwise.
export const FILE_CHUNK_DEFAULT_BYTES = 8 * MiB;

// The largest chunk the server accepts, for both reads and writes.
export const FILE_CHUNK_MAX_BYTES = 16 * MiB;

// Concurrent chunk operations (ranged reads, chunk writes, whole-file hashes)
// one host process runs at once for one project, and for one caller.
export const FILE_CHUNK_MAX_CONCURRENT_PER_PROJECT = 4;
export const FILE_CHUNK_MAX_CONCURRENT_PER_CALLER = 2;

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
// per caller, no queue.
export class FileChunkLimiter {
  private readonly active = new Map<string, number>();
  private readonly maxPerProject: number;
  private readonly maxPerCaller: number;

  constructor({
    maxPerProject = FILE_CHUNK_MAX_CONCURRENT_PER_PROJECT,
    maxPerCaller = FILE_CHUNK_MAX_CONCURRENT_PER_CALLER,
  }: { maxPerProject?: number; maxPerCaller?: number } = {}) {
    this.maxPerProject = maxPerProject;
    this.maxPerCaller = maxPerCaller;
  }

  activeFor(key: string): number {
    return this.active.get(key) ?? 0;
  }

  // subject: the fs subject the call came in on (it names the project, and for
  // per-key services the key); caller: an authenticated caller identity when
  // the server has one (e.g. an API key's mutation authority).
  run = async <T>(
    { subject, caller }: { subject?: string; caller?: string },
    fn: () => Promise<T>,
  ): Promise<T> => {
    const s = subject ?? "";
    const projectKey = `project\0${projectOfSubject(s)}`;
    const callerKey = `caller\0${s}\0${caller ?? ""}`;
    if (
      this.activeFor(projectKey) >= this.maxPerProject ||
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
    try {
      return await fn();
    } finally {
      for (const key of keys) {
        const next = this.activeFor(key) - 1;
        if (next <= 0) {
          this.active.delete(key);
        } else {
          this.active.set(key, next);
        }
      }
    }
  };
}

// One limiter for every fs service in this process, so the per-project limit
// holds across the writable, viewer, API-key viewer and share services.
export const sharedFileChunkLimiter = new FileChunkLimiter();
