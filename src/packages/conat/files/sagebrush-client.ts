/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Browser client for a project's Sagebrush file facade (plan v3.24, contract
v1.5.1): the conat service `files.project-<id>` on the project's host, reached
with a short-lived page token that grants that one subject.

This file is bundled on its own by Sagebrush (esbuild, platform browser, format
esm), so it imports nothing but socket.io-client: no Node builtins, no Buffer or
process, and none of the conat client stack.  Each call is one conat
"fast-rpc" (a socket.io acknowledgement), so no inbox or subscription is needed.

Wire: payload {p: SAGEBRUSH_FILES_PROTOCOL, m: method, a: args}; a reply is
{r: result}, or {error, code, retry_after_ms} for a refusal.  The facade
refuses another protocol id with PROTOCOL_MISMATCH.
*/

import { io, type Socket } from "socket.io-client";

export const SAGEBRUSH_FILES_PROTOCOL = "sagebrush-files-v1";

// at most this many paths per versions() request; the client splits longer
// lists itself
export const VERSIONS_BATCH = 64;

export type FilesErrorCode =
  | "ENOENT"
  | "EEXIST"
  | "EACCES"
  | "SYMLINK"
  | "PROJECT_NOT_RESIDENT"
  | "PLACEMENT_STALE"
  | "PROJECT_MOVING"
  | "RATE_LIMITED"
  | "TOKEN_EXPIRED"
  | "READ_ONLY"
  | "PROTOCOL_MISMATCH"
  | "OFFLINE"
  | "UNKNOWN_OUTCOME"
  | "TOO_LARGE"
  | "EXAM_MODE";

export class FilesError extends Error {
  code: FilesErrorCode;
  retry_after_ms?: number;
  // whether the request left the client: false means it surely had no effect
  sent: boolean;
  constructor(
    message: string,
    code: FilesErrorCode,
    { sent, retry_after_ms }: { sent: boolean; retry_after_ms?: number },
  ) {
    super(message);
    this.name = "FilesError";
    this.code = code;
    this.sent = sent;
    if (retry_after_ms != null) this.retry_after_ms = retry_after_ms;
  }
}

export interface Entry {
  name: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  version: string;
}

export type FileVersion =
  | {
      path: string;
      size: number;
      mtime_ns: string;
      ino: string;
      version: string;
    }
  | { path: string; missing: true };

export interface ProjectFiles {
  caps(): { write: boolean };
  list(dir: string): Promise<{ entries: Entry[] }>;
  versions(paths: string[]): Promise<FileVersion[]>;
  read(
    path: string,
  ): Promise<{ bytes: Uint8Array; version: string; sha256: string }>;
  writeIfUnchanged(
    path: string,
    bytes: Uint8Array,
    baseSha: string,
  ): Promise<
    | { ok: true; version: string; sha256: string }
    | { ok: false; conflict: { version: string | null; sha256: string | null } }
  >;
  create(
    path: string,
    bytes: Uint8Array,
  ): Promise<{ version: string; sha256: string }>;
  rename(
    from: string,
    to: string,
    opts?: { ifVersion?: string },
  ): Promise<
    { ok: true } | { ok: false; conflict: { version: string | null } }
  >;
  trash(
    path: string,
    opts?: { ifVersion?: string },
  ): Promise<
    | { ok: true; trashed_as: string }
    | { ok: false; conflict: { version: string | null } }
  >;
  mkdir(path: string): Promise<{}>;
  unlink(path: string): Promise<{}>;
  close(): void;
}

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

export interface ConnectProjectFilesOptions {
  // from the hub's /exchange or /renew answer: host.connect_url
  connect_url: string;
  project_id: string;
  // the page token
  token: string;
  // Optional.  When given, a call refused with TOKEN_EXPIRED or
  // PLACEMENT_STALE gets a fresh token from it and is retried once; if it
  // rejects, the call rejects with that same error.  When absent, nothing is
  // retried.
  onTokenNeeded?: () => Promise<string>;
  onStatus?: (status: ConnectionStatus) => void;
  // per call, from the call until its answer (default 20000)
  timeout_ms?: number;
  // for tests: socket.io options merged over the defaults
  socketOptions?: Record<string, unknown>;
}

const WRITE_METHODS = new Set([
  "writeIfUnchanged",
  "create",
  "rename",
  "trash",
  "mkdir",
  "unlink",
]);

const KNOWN_CODES = new Set<string>([
  "ENOENT",
  "EEXIST",
  "EACCES",
  "SYMLINK",
  "PROJECT_NOT_RESIDENT",
  "PLACEMENT_STALE",
  "PROJECT_MOVING",
  "RATE_LIMITED",
  "TOKEN_EXPIRED",
  "READ_ONLY",
  "PROTOCOL_MISMATCH",
  "TOO_LARGE",
  "EXAM_MODE",
]);

// The largest file read or written in one call (one conat message carries at
// most 8 MB).  Larger ones are refused with TOO_LARGE.
export const MAX_FILE_BYTES = 7 * 1024 * 1024;

// The token's claims, read without verifying them: only to show caps.  The
// host checks the signature, and caps, on every call.
function tokenClaims(token: string): any {
  try {
    const part = token.split(".")[1] ?? "";
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "===".slice((base64.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

export function capsOfToken(token: string): { write: boolean } {
  return { write: tokenClaims(token)?.page?.caps?.write === true };
}

// socket.io address and path for a conat server URL: the path is always
// <basepath>/conat
export function socketAddress(connect_url: string): {
  origin: string;
  path: string;
} {
  const url = new URL(connect_url);
  const base = url.pathname.replace(/\/+$/, "");
  return { origin: url.origin, path: `${base}/conat` };
}

// A refusal from the server as a FilesError.  The facade sends contract codes;
// conat itself refuses with numeric ones (429 admission, 503 no such service).
export function replyError(reply: any): FilesError {
  const message = `${reply?.error ?? "error"}`;
  const code = `${reply?.code ?? ""}`;
  const retry_after_ms = Number.isSafeInteger(reply?.retry_after_ms)
    ? reply.retry_after_ms
    : undefined;
  if (KNOWN_CODES.has(code)) {
    return new FilesError(message, code as FilesErrorCode, {
      sent: true,
      retry_after_ms,
    });
  }
  if (code === "429") {
    return new FilesError(message, "RATE_LIMITED", {
      sent: true,
      retry_after_ms: retry_after_ms ?? 1000,
    });
  }
  if (code === "CONNECTION_LOST" || code === "403") {
    // the host refused before running anything: the page token's lease ended,
    // or it no longer grants this subject; renewing tells which
    return new FilesError(message, "TOKEN_EXPIRED", { sent: true });
  }
  if (code === "503") {
    // no facade answering on this host: the call did not run
    return new FilesError(message, "OFFLINE", { sent: false });
  }
  // anything else (an unexpected server error): it may have run
  return new FilesError(message, "UNKNOWN_OUTCOME", { sent: true });
}

// Bytes in an answer arrive as an ArrayBuffer in browsers and a Buffer in
// node; callers always get a Uint8Array.
function toBytes(value: any): Uint8Array {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error("the facade sent no bytes");
}

// The server's refusal to sign the socket in, as a FilesError: nothing was
// sent.
function connectionRefusal(user: {
  error?: unknown;
  code?: unknown;
}): FilesError {
  const message = `connection refused: ${user.error}`;
  const code = `${user.code ?? ""}`;
  if (code === "429") {
    return new FilesError(message, "RATE_LIMITED", {
      sent: false,
      retry_after_ms: 1000,
    });
  }
  return new FilesError(
    message,
    code === "PLACEMENT_STALE" || code === "EXAM_MODE" ? code : "TOKEN_EXPIRED",
    { sent: false },
  );
}

function checkSize(bytes: Uint8Array): Uint8Array {
  if (bytes?.byteLength > MAX_FILE_BYTES) {
    throw new FilesError(
      `a file can be at most ${MAX_FILE_BYTES} bytes`,
      "TOO_LARGE",
      { sent: false },
    );
  }
  return bytes;
}

export function connectProjectFiles(
  opts: ConnectProjectFilesOptions,
): ProjectFiles {
  const timeout_ms = opts.timeout_ms ?? 20_000;
  const subject = `files.project-${opts.project_id}`;
  let token = opts.token;
  let closed = false;
  let connected = false;
  // set when the server refused the connection itself (e.g. an expired token)
  let refusal: FilesError | undefined;

  const { origin, path } = socketAddress(opts.connect_url);
  const socket: Socket = io(origin, {
    path,
    transports: ["websocket"],
    auth: (cb) => cb({ bearer: token }),
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10_000,
    ...opts.socketOptions,
  });

  const status = (s: ConnectionStatus) => {
    try {
      opts.onStatus?.(s);
    } catch {
      // a status listener's error is its own
    }
  };

  // calls waiting for the connection (not sent yet), and calls sent and
  // waiting for their answer
  const waiting = new Set<() => void>();
  const inFlight = new Set<(err: FilesError) => void>();

  const wakeWaiting = () => {
    for (const wake of [...waiting]) wake();
  };

  status("connecting");
  // the server's "info" (acknowledged) means it has signed this socket in
  socket.on("info", (info: any, ack?: () => void) => {
    if (typeof ack === "function") ack();
    if (closed) return;
    if (info?.user?.error != null) {
      // the server refused the token; it disconnects right after this
      refusal = connectionRefusal(info.user);
      wakeWaiting();
      return;
    }
    refusal = undefined;
    if (!connected) {
      connected = true;
      status("connected");
    }
    wakeWaiting();
  });
  socket.on("connect_error", (err: any) => {
    if (closed) return;
    if (!socket.active) {
      // refused by the server, not a network failure: socket.io won't retry
      refusal = connectionRefusal({
        error: err?.message ?? err,
        code: err?.data?.code ?? err?.code,
      });
      wakeWaiting();
    }
  });
  socket.on("disconnect", () => {
    if (closed) return;
    // never replay a request on the next connection
    (socket as any).sendBuffer = [];
    for (const fail of [...inFlight]) {
      fail(
        new FilesError(
          "the connection dropped during the call",
          "UNKNOWN_OUTCOME",
          {
            sent: true,
          },
        ),
      );
    }
    if (connected) {
      connected = false;
      status("disconnected");
    }
  });

  // one request: wait for the connection, send it, wait for the answer; all
  // within the deadline
  const send = async (method: string, args: unknown[]): Promise<any> => {
    const deadline = Date.now() + timeout_ms;
    if (closed) {
      throw new FilesError("closed", "OFFLINE", { sent: false });
    }
    while (!connected) {
      if (refusal != null) throw refusal;
      const left = deadline - Date.now();
      if (left <= 0 || closed) {
        throw new FilesError(closed ? "closed" : "not connected", "OFFLINE", {
          sent: false,
        });
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          waiting.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        waiting.add(wake);
      });
    }
    return await new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        inFlight.delete(fail);
        fn();
      };
      const fail = (err: FilesError) => finish(() => reject(err));
      const timer = setTimeout(
        () =>
          fail(
            new FilesError("no answer before the deadline", "UNKNOWN_OUTCOME", {
              sent: true,
            }),
          ),
        Math.max(0, deadline - Date.now()),
      );
      inFlight.add(fail);
      socket.emit(
        "fast-rpc",
        {
          subject,
          payload: { p: SAGEBRUSH_FILES_PROTOCOL, m: method, a: args },
          timeout: Math.max(1, deadline - Date.now()),
        },
        (reply: any) =>
          finish(() =>
            reply?.error != null
              ? reject(replyError(reply))
              : resolve(reply?.r),
          ),
      );
    });
  };

  // a call, with the optional single retry after a fresh token
  const call = async (method: string, args: unknown[]): Promise<any> => {
    if (WRITE_METHODS.has(method) && !capsOfToken(token).write) {
      throw new FilesError(
        "this page can't write to the project",
        "READ_ONLY",
        {
          sent: false,
        },
      );
    }
    try {
      return await send(method, args);
    } catch (err) {
      const code = (err as FilesError)?.code;
      if (
        opts.onTokenNeeded == null ||
        closed ||
        (code !== "TOKEN_EXPIRED" && code !== "PLACEMENT_STALE")
      ) {
        throw err;
      }
      token = await opts.onTokenNeeded();
      // sign in again with the new token
      refusal = undefined;
      connected = false;
      socket.disconnect();
      status("connecting");
      socket.connect();
      return await send(method, args);
    }
  };

  const files: ProjectFiles = {
    caps: () => capsOfToken(token),
    list: async (dir) => await call("list", [dir]),
    versions: async (paths) => {
      const out: FileVersion[] = [];
      for (let i = 0; i < paths.length; i += VERSIONS_BATCH) {
        out.push(
          ...(await call("versions", [paths.slice(i, i + VERSIONS_BATCH)])),
        );
      }
      return out;
    },
    read: async (path) => {
      const r = await call("read", [path]);
      return { ...r, bytes: toBytes(r?.bytes) };
    },
    writeIfUnchanged: async (path, bytes, baseSha) =>
      await call("writeIfUnchanged", [path, checkSize(bytes), baseSha]),
    create: async (path, bytes) =>
      await call("create", [path, checkSize(bytes)]),
    rename: async (from, to, o) => await call("rename", [from, to, o ?? {}]),
    trash: async (path, o) => await call("trash", [path, o ?? {}]),
    mkdir: async (path) => await call("mkdir", [path]),
    unlink: async (path) => await call("unlink", [path]),
    close: () => {
      if (closed) return;
      closed = true;
      for (const fail of [...inFlight]) {
        fail(
          new FilesError("closed during the call", "UNKNOWN_OUTCOME", {
            sent: true,
          }),
        );
      }
      wakeWaiting();
      socket.removeAllListeners();
      socket.disconnect();
      if (connected) {
        connected = false;
        status("disconnected");
      }
    },
  };
  return files;
}
