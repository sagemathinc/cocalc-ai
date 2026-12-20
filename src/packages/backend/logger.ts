/*
Debug logger for any node.js server.

There is used both by the hub(s) and project(s).

This is an implementation of basically how winston works for us,
but using the vastly simpler super-popular debug module.
*/

// setting env var must come *BEFORE* debug is loaded the first time
process.env.DEBUG_HIDE_DATE = "yes"; // since we supply it ourselves
// otherwise, maybe stuff like this works: (debug as any).inspectOpts["hideDate"] = true;

import debug, { Debugger } from "debug";
import {
  closeSync,
  createWriteStream,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
  type WriteStream,
} from "fs";
import { format, inspect } from "util";
import { dirname, join } from "path";
import { logs } from "./data";

// The debug log file is rotated when it grows past this size: the current
// file is renamed to "<file>.1" (replacing an older one) and a new file is
// started, so a long-running process keeps at most about twice this on disk.
// Override with COCALC_DEBUG_FILE_MAX_BYTES: a whole number of bytes, 0
// disables rotation, and a blank or invalid value also disables it (an
// explicit setting never silently selects the default). Only an unset
// variable selects the default.
const DEFAULT_MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100MB

export function parseDebugFileMaxBytes(raw: string | undefined): number {
  if (raw == null) return DEFAULT_MAX_FILE_SIZE_BYTES;
  const value = raw.trim();
  if (!/^[0-9]+$/.test(value)) return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : 0;
}

function maxFileSizeBytes(): number {
  return parseDebugFileMaxBytes(process.env.COCALC_DEBUG_FILE_MAX_BYTES);
}

// A rotation lock is reported as stuck when the writer that holds it is gone
// (its pid, written into the lock, no longer exists), or when it has no
// readable pid and is older than this (its writer died between creating it
// and writing the pid). It is never removed automatically.
const UNOWNED_ROTATE_LOCK_MS = 60_000;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

const COCALC = debug("cocalc");

function isTestRuntime(): boolean {
  const globals = globalThis as Record<string, unknown>;
  return (
    process.env.SMC_TEST != null ||
    process.env.COCALC_TEST_MODE != null ||
    process.env.NODE_ENV === "test" ||
    process.env.JEST_WORKER_ID != null ||
    process.argv.some((arg) => arg.includes("jest")) ||
    globals.jest != null ||
    (globals.expect != null && globals.describe != null)
  );
}

// An append-mode log file that several processes may share (on a project
// host, the daemon and the host-agent both write DEBUG_FILE=<data>/log).
//
// - Each writer checks the path at most once per checkIntervalMs (on a write,
//   or when check() is called). If the path is no longer the file this writer
//   has open (another writer rotated it, or it was removed), the writer
//   reopens the path, so it never keeps writing into a renamed file.
// - A writer that sees the path's size past maxBytes takes the rotation lock
//   ("<file>.rotate-lock", O_EXCL), re-checks there that the path is still
//   the file it has open and still too large, renames it to "<file>.1"
//   (replacing an older one) and recreates the path with the old file's
//   mode. A writer that finds the lock taken follows at its next check.
// - Lines still buffered in a replaced stream land in the renamed file in
//   order. A writer checks before it writes once a check is due, so a writer
//   that was idle follows the path before its next line. Between two checks
//   (at most one interval) a writer's lines go to the file it has open: after
//   another writer's rotation that is "<file>.1", and if the path rotates a
//   second time within that interval, those lines are in the rotated-away
//   generation, which is replaced. With the 100MB default that needs two
//   rotations within a second.
// - maxBytes <= 0 disables rotation (writers still follow a rotated path).
//
// Child process stdout/stderr must NOT be opened on this path: an inherited
// fd cannot follow a rename. The project-host daemon gives them their own
// "<file>.stdio".
export class RotatingLogFile {
  private stream?: WriteStream;
  private ino?: number;
  private dev?: number;
  private mode = 0o600;
  private lastCheck = 0;
  // the stuck lock (dev:ino) already reported, so it is reported once
  private reportedStuckLock?: string;
  private readonly checkIntervalMs: number;
  private readonly now: () => number;
  // test-only: beforeLock runs when a rotation starts, before the lock;
  // beforeRename runs inside the lock, just before the rename;
  // fstatLock replaces fstat of the lock fd (to test its failure)
  private readonly hooks: {
    beforeLock?: () => void;
    beforeRename?: () => void;
    fstatLock?: (fd: number) => Stats;
  };

  constructor(
    public readonly file: string,
    private readonly maxBytes: number,
    private readonly onError: (err: Error) => void = () => {},
    opts: {
      checkIntervalMs?: number;
      now?: () => number;
      hooks?: {
        beforeLock?: () => void;
        beforeRename?: () => void;
        fstatLock?: (fd: number) => Stats;
      };
    } = {},
  ) {
    this.checkIntervalMs = opts.checkIntervalMs ?? 1000;
    this.now = opts.now ?? Date.now;
    this.hooks = opts.hooks ?? {};
    this.open();
  }

  // Open the path for appending. createMode is the mode a newly created file
  // gets (umask is not applied, so a rotation keeps the old file's mode); an
  // existing file keeps its own mode.
  private open(createMode?: number): boolean {
    // Open synchronously, so the identity we record is the file this stream
    // writes to (createWriteStream alone opens the path later).
    let fd: number | undefined;
    let st: Stats;
    try {
      let existed = true;
      try {
        statSync(this.file);
      } catch (_) {
        existed = false;
      }
      fd = openSync(this.file, "a", createMode ?? this.mode);
      if (!existed && createMode != null) {
        fchmodSync(fd, createMode);
      }
      st = fstatSync(fd);
    } catch (err) {
      // do not leak the fd when fchmod or fstat fails after the open
      if (fd != null) {
        try {
          closeSync(fd);
        } catch (_) {
          // ignore
        }
      }
      this.onError(err as Error);
      return false;
    }
    const stream = createWriteStream(this.file, { fd });
    stream.on("error", (err) => {
      if (this.stream === stream) this.stream = undefined;
      this.onError(err);
    });
    this.stream = stream;
    this.ino = st.ino;
    this.dev = st.dev;
    this.mode = st.mode & 0o777;
    return true;
  }

  // Switch to a fresh open of the path; the old stream flushes what it holds
  // into the file it already has open.
  private reopen(createMode?: number): void {
    const old = this.stream;
    if (!this.open(createMode)) {
      // Could not open the path: keep the old stream rather than lose lines.
      return;
    }
    old?.end();
  }

  get closed(): boolean {
    return this.stream == null;
  }

  write(line: string): void {
    if (this.stream == null) return;
    // Check BEFORE writing when a check is due: a writer that was idle while
    // another rotated (possibly twice, unlinking the file it still holds)
    // must reopen the path first, or its line goes into a removed file.
    if (this.now() - this.lastCheck >= this.checkIntervalMs) {
      this.check();
    }
    this.stream?.write(line);
  }

  // Follow a rotation done by another writer, and rotate if the path is too
  // large. Safe to call at any time (the hub calls it on a timer).
  check(): void {
    if (this.stream == null) return;
    this.lastCheck = this.now();
    let st: Stats;
    try {
      st = statSync(this.file);
    } catch (_) {
      // Removed, or another writer is between its rename and its recreate.
      this.reopen(this.mode);
      return;
    }
    if (st.ino !== this.ino || st.dev !== this.dev) {
      this.reopen(this.mode);
      return;
    }
    if (this.maxBytes > 0 && st.size > this.maxBytes) {
      this.rotate(st.mode & 0o777);
    }
  }

  // Rotation is serialized between writers by an O_EXCL lock file next to the
  // log. Inside the lock the writer re-checks that the path is still its own
  // file and still past the limit, then renames. Without the lock, a writer
  // that checked before another writer's rename could rename that writer's
  // NEW file over "<file>.1" and lose the rotated log.
  private rotate(mode: number): void {
    const lock = `${this.file}.rotate-lock`;
    this.hooks.beforeLock?.();
    let lockFd: number;
    try {
      lockFd = openSync(lock, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        // Another writer is rotating: follow it at the next check. A lock
        // is never taken away from its holder (see reportStuckLock).
        this.reportStuckLock(lock);
        return;
      }
      this.onError(err as Error);
      return;
    }
    try {
      writeSync(lockFd, `${process.pid}\n`);
    } catch (_) {
      // a lock without a pid is reported as stuck once it is old (never
      // removed automatically); this holder still releases it below
    }
    let lockId: { ino: number; dev: number };
    try {
      const lst = (this.hooks.fstatLock ?? fstatSync)(lockFd);
      lockId = { ino: lst.ino, dev: lst.dev };
    } catch (err) {
      // Without its identity this holder could not release the lock later.
      // Nothing else removes a lock automatically, so the lock it just
      // created (O_EXCL) is still its own: give up this rotation and
      // remove it now rather than pause rotation for good.
      try {
        closeSync(lockFd);
      } catch (_) {
        // ignore
      }
      try {
        unlinkSync(lock);
      } catch (_) {
        // ignore
      }
      this.onError(err as Error);
      return;
    }
    try {
      let st: Stats;
      try {
        st = statSync(this.file);
      } catch (_) {
        this.reopen(this.mode);
        return;
      }
      if (st.ino !== this.ino || st.dev !== this.dev) {
        // rotated by another writer since this writer's check: follow it
        this.reopen(this.mode);
        return;
      }
      if (!(this.maxBytes > 0 && st.size > this.maxBytes)) return;
      this.hooks.beforeRename?.();
      try {
        renameSync(this.file, `${this.file}.1`);
      } catch (err) {
        // Keep logging to the current file; try again at the next check.
        this.onError(err as Error);
        return;
      }
      this.reopen(mode);
    } finally {
      try {
        closeSync(lockFd);
      } catch (_) {
        // ignore
      }
      // release only the lock this writer created (never a newer holder's)
      try {
        const cur = statSync(lock);
        if (cur.ino === lockId.ino && cur.dev === lockId.dev) {
          unlinkSync(lock);
        }
      } catch (_) {
        // ignore
      }
    }
  }

  // A lock is never removed automatically: every automatic way to take a
  // lock away from its holder can race with that holder (paused, not dead)
  // or with a newer holder, and lose a rotated generation. While a lock
  // exists, rotation simply does not happen (the log keeps growing, as with
  // rotation off) and writers keep following the path. A lock whose writer
  // is gone (its pid no longer exists, or it has no pid and is old) is
  // reported once through onError; remove it by hand while no writer runs
  // (e.g. with the project-host daemon stopped).
  private reportStuckLock(lock: string): void {
    let st: Stats;
    let content: string;
    try {
      st = statSync(lock);
      content = readFileSync(lock, "utf8");
    } catch (_) {
      return; // released meanwhile
    }
    const id = `${st.dev}:${st.ino}`;
    if (this.reportedStuckLock === id) return;
    const pid = Number.parseInt(content, 10);
    const stuck =
      Number.isInteger(pid) && pid > 0
        ? !processAlive(pid)
        : Date.now() - st.mtimeMs >= UNOWNED_ROTATE_LOCK_MS;
    if (!stuck) return;
    this.reportedStuckLock = id;
    const message = `log rotation is paused: ${lock} is held by a writer that is gone; remove it while no writer runs`;
    // Into the log file itself too: onError is printed only when the console
    // transport is on, and project hosts (and many self-hosted setups) log
    // to the file only, where the report would otherwise be invisible.
    this.stream?.write(
      `${new Date().toISOString()} (${process.pid}):cocalc:error:logger ${message}\n`,
    );
    this.onError(new Error(message));
  }

  end(): void {
    this.stream?.end();
    this.stream = undefined;
  }
}

let logFile: RotatingLogFile | undefined;

// Kept for callers that check the log on a timer (the hub): follow another
// writer's rotation and rotate if the file is too large.
export function trimLogFileSize() {
  logFile?.check();
}

// Errors are logged through a strict allowlist. Library errors can carry
// sensitive enumerable fields: Stripe's signature verification error has the
// webhook's Stripe-Signature header and raw body (`header`, `payload`), and
// other SDK errors carry `raw` responses and request headers. With warn/error
// logging on in production (journald), none of that may be written.
const SAFE_ERROR_FIELDS = [
  "name",
  "message",
  "code",
  "status",
  "statusCode",
  "type",
  "requestId",
  "request_id",
  "errno",
  "syscall",
] as const;
const MAX_SANITIZE_DEPTH = 6;

// Never returns an original object that could hold an Error: repeated
// references and cycles reuse the sanitized clone, and anything deeper than
// the limit becomes a marker string.
export function sanitizeForLog(
  value: unknown,
  depth = 0,
  clones: WeakMap<object, unknown> = new WeakMap(),
): unknown {
  if (value == null || typeof value != "object") return value;
  if (clones.has(value)) return clones.get(value);
  if (value instanceof Error) {
    const safe: Record<string, unknown> = {};
    clones.set(value, safe);
    for (const key of SAFE_ERROR_FIELDS) {
      const field = (value as any)[key];
      if (field != null && typeof field != "object") safe[key] = field;
    }
    if (value.stack) safe.stack = value.stack;
    if ((value as any).cause != null) {
      safe.cause = sanitizeForLog((value as any).cause, depth + 1, clones);
    }
    return safe;
  }
  if (
    Object.getPrototypeOf(value) !== Object.prototype &&
    !Array.isArray(value)
  ) {
    return value; // Buffers, Maps, dates, class instances: as before
  }
  if (depth >= MAX_SANITIZE_DEPTH) return "[Truncated]";
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    clones.set(value, out);
    for (const x of value) out.push(sanitizeForLog(x, depth + 1, clones));
    return out;
  }
  const out: Record<string, unknown> = {};
  clones.set(value, out);
  for (const [key, x] of Object.entries(value)) {
    out[key] = sanitizeForLog(x, depth + 1, clones);
  }
  return out;
}

export function myFormat(...rawArgs): string {
  const args = rawArgs.map((x) => sanitizeForLog(x));
  if (args.length > 1 && typeof args[0] == "string" && !args[0].includes("%")) {
    const v: string[] = [];
    for (const x of args) {
      try {
        // Use util.inspect for better object representation
        v.push(
          typeof x == "object"
            ? inspect(x, { depth: 4, breakLength: 120 })
            : `${x}`,
        );
      } catch (_) {
        v.push(`${x}`);
      }
    }
    return v.join(" ");
  }
  return format(...args);
}

function defaultTransports(): { console?: boolean; file?: string } {
  if (isTestRuntime()) {
    return {};
  } else if (process.env.NODE_ENV == "production") {
    return { console: true };
  } else {
    return { file: join(logs, "log") };
  }
}

function initTransports() {
  if (!process.env.DEBUG) {
    // console.log("DEBUG is not set, so not setting up debug logging transport");
    return;
  }
  const transports = defaultTransports();
  if (!isTestRuntime()) {
    if (process.env.DEBUG_CONSOLE) {
      transports.console =
        process.env.DEBUG_CONSOLE != "no" &&
        process.env.DEBUG_CONSOLE != "false";
    }
    if (process.env.DEBUG_FILE != null) {
      transports.file = process.env.DEBUG_FILE;
    }
  }
  if (transports.file) {
    const { file } = transports;
    // ensure directory exists
    mkdirSync(dirname(file), { recursive: true });
    // Using a stream ensures that everything is written in the right order
    // with no corruption/collision between different logging. We use append
    // mode because we mainly watch the file log when doing dev, and nextjs
    // constantly restarts the process.
    logFile = new RotatingLogFile(file, maxFileSizeBytes(), (err) => {
      if (transports.console && !isTestRuntime()) {
        console.warn(`CoCalc debug file logging error for "${file}":`, err);
      }
      if (logFile?.closed) {
        transports.file = undefined;
        logFile = undefined;
      }
    });
  }
  let firstLog: boolean = true;
  COCALC.log = (...args) => {
    if (isTestRuntime()) return;
    if (!transports.file && !transports.console) return;
    if (firstLog && transports.file) {
      const announce = `***\n\nLogging to "${transports.file}"${
        transports.console ? " and console.log" : ""
      } via the debug module\nwith  DEBUG='${
        process.env.DEBUG
      }'.\nUse   DEBUG_FILE='path' and DEBUG_CONSOLE=[yes|no] to override.\nUsing e.g., something like DEBUG='cocalc:*,-cocalc:silly:*' to control log levels.\n\n***`;
      console.log(announce);
      if (transports.file) {
        // the file transport
        logFile?.write(announce);
      }
      firstLog = false;
    }
    // Similar as in debug source code, except I stuck a timestamp
    // at the beginning, which I like... except also aware of
    // non-printf formatting.
    const line = `${new Date().toISOString()} (${process.pid}):${myFormat(...args)}\n`;

    if (transports.console) {
      // the console transport:
      console.log(line);
    }
    if (transports.file) {
      // the file transport
      logFile?.write(line);
    }
  };
}

initTransports();

const DEBUGGERS = {
  error: COCALC.extend("error"),
  warn: COCALC.extend("warn"),
  info: COCALC.extend("info"),
  http: COCALC.extend("http"),
  verbose: COCALC.extend("verbose"),
  debug: COCALC.extend("debug"),
  silly: COCALC.extend("silly"),
};

type Level = keyof typeof DEBUGGERS;

const LEVELS: Level[] = [
  "error",
  "warn",
  "info",
  "http",
  "verbose",
  "debug",
  "silly",
];

class Logger {
  private name: string;
  private debuggers: { [level: string]: Debugger } = {};

  constructor(name: string) {
    this.name = name;
    for (const level of LEVELS) {
      this.debuggers[level] = DEBUGGERS[level].extend(name);
      this[level] = (...args) => {
        this.counter(level);
        // @ts-ignore
        this.debuggers[level](...args);
      };
    }
  }

  public isEnabled(level: Level): boolean {
    return this.debuggers[level].enabled;
  }

  public extend(name: string) {
    return new Logger(`${this.name}:${name}`);
  }

  private counter(level: Level): void {
    if (counter == null) return;
    counter.labels(this.name, level).inc(1);
  }
}

export interface WinstonLogger {
  error: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  http: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  silly: (...args: unknown[]) => void;
  verbose: Function;
  extend: (name: string) => WinstonLogger;
  isEnabled: (level: Level) => boolean;
}

const cache: { [name: string]: WinstonLogger } = {};
export default function getLogger(name: string): WinstonLogger {
  if (cache[name] != null) {
    return cache[name];
  }
  // smash it over since we build Logger pretty generically so typescript
  // doesn't get it.  But we care that all *client* code uses the WinstonLogger
  // interface.
  return (cache[name] = new Logger(name) as unknown as WinstonLogger);
}

export { getLogger };

let counter: any = undefined;
export function setCounter(f) {
  counter = f;
}
