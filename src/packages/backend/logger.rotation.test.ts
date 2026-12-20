/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { spawn } from "child_process";
import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RotatingLogFile } from "./logger";

// Size and identity come from stat() of the path, which only sees flushed
// bytes, so every test flushes before it asks the writer to check.
function flush(log: RotatingLogFile): Promise<void> {
  return new Promise((resolve) => {
    const stream = (log as any).stream;
    if (stream == null) return resolve();
    stream.write("", () => resolve());
  });
}

async function close(...logs: RotatingLogFile[]): Promise<void> {
  for (const log of logs) {
    await flush(log);
    log.end();
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function lines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

// Checks only happen when the test calls check() (or advances the clock).
const MANUAL = { checkIntervalMs: Number.POSITIVE_INFINITY };

describe("RotatingLogFile", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cocalc-logger-"));
    file = join(dir, "log");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("rotates to <file>.1 past the limit and keeps every line in order", async () => {
    const log = new RotatingLogFile(file, 25, undefined, MANUAL);
    log.write("line-1 0123456789\n"); // 18 bytes
    await flush(log);
    log.check(); // 18 <= 25: no rotation
    log.write("line-2 0123456789\n"); // 36 bytes
    await flush(log);
    log.check(); // 36 > 25: rotate
    log.write("line-3 0123456789\n");
    await close(log);
    expect(lines(`${file}.1`)).toEqual([
      "line-1 0123456789",
      "line-2 0123456789",
    ]);
    expect(lines(file)).toEqual(["line-3 0123456789"]);
  });

  test("an existing file's size counts and an older <file>.1 is replaced", async () => {
    writeFileSync(file, "x".repeat(30) + "\n");
    writeFileSync(`${file}.1`, "old generation\n");
    const log = new RotatingLogFile(file, 25, undefined, MANUAL);
    log.check();
    log.write("after\n");
    await close(log);
    expect(lines(`${file}.1`)).toEqual(["x".repeat(30)]);
    expect(lines(file)).toEqual(["after"]);
  });

  test("two writers on one path: one rotates, the other follows, no line is lost", async () => {
    const a = new RotatingLogFile(file, 40, undefined, MANUAL);
    const b = new RotatingLogFile(file, 40, undefined, MANUAL);
    a.write("a1 0123456789012345\n");
    await flush(a);
    b.write("b1 0123456789012345\n");
    await flush(b);
    a.check(); // 40 bytes, not > 40: no rotation
    a.write("a2\n");
    await flush(a);
    a.check(); // 43 > 40: a rotates
    // b has not checked yet: its next line still goes to the renamed file.
    b.write("b2 (before b checks)\n");
    await flush(b);
    b.check(); // the path is a new file now: b reopens, it does not rename
    b.write("b3\n");
    a.write("a3\n");
    await flush(a);
    await flush(b);
    b.check(); // the new file is small: no second rotation
    a.check();
    await close(a, b);
    expect(lines(`${file}.1`)).toEqual([
      "a1 0123456789012345",
      "b1 0123456789012345",
      "a2",
      "b2 (before b checks)",
    ]);
    expect(lines(file).sort()).toEqual(["a3", "b3"]);
  });

  test("two writers past the limit at once: the second neither renames nor loses the rotated log", async () => {
    // The interleaving a check-then-rename would lose: B checks while the
    // path is still the old, too-large file, but only after A has started
    // its rotation. Without the rotation lock B would rename the old file
    // itself, and A would then rename B's new file over log.1.
    writeFileSync(file, "old-1\nold-2 0123456789012345678901234567890123\n");
    let b: RotatingLogFile | undefined;
    let bDuringA: string[] = [];
    const a = new RotatingLogFile(file, 20, undefined, {
      ...MANUAL,
      hooks: {
        beforeRename: () => {
          // A holds the lock; the path is still the old file, past the limit
          b!.check();
          bDuringA = lines(file);
        },
      },
    });
    b = new RotatingLogFile(file, 20, undefined, MANUAL);
    a.check(); // A rotates; B's check runs inside A's rotation
    expect(bDuringA).toEqual([
      "old-1",
      "old-2 0123456789012345678901234567890123",
    ]);
    b.check(); // B follows A's rotation instead of rotating again
    a.write("a-new\n");
    b.write("b-new\n");
    await flush(a);
    await flush(b);
    a.check();
    b.check();
    await close(a, b);
    expect(lines(`${file}.1`)).toEqual([
      "old-1",
      "old-2 0123456789012345678901234567890123",
    ]);
    expect(lines(file).sort()).toEqual(["a-new", "b-new"]);
    expect(() => statSync(`${file}.rotate-lock`)).toThrow();
  });

  test("a writer that checked before another writer's whole rotation re-checks inside the lock", async () => {
    // B checks (old file, past the limit) and starts rotating; before B takes
    // the lock, A rotates completely and A's new file is already past the
    // limit too. Inside the lock B must see that the path is no longer its
    // file and follow it, not rename A's new file over log.1.
    writeFileSync(file, "old 0123456789012345678901234567890\n");
    const a = new RotatingLogFile(file, 20, undefined, MANUAL);
    const b = new RotatingLogFile(file, 20, undefined, {
      ...MANUAL,
      hooks: {
        beforeLock: () => {
          a.check(); // A rotates: log -> log.1, a new log
          appendFileSync(file, "a-new 0123456789012345678901234567890\n");
        },
      },
    });
    b.check();
    b.write("b-after\n");
    await close(a, b);
    expect(lines(`${file}.1`)).toEqual(["old 0123456789012345678901234567890"]);
    expect(lines(file)).toEqual([
      "a-new 0123456789012345678901234567890",
      "b-after",
    ]);
  });

  test("a rotation lock left by a dead writer is removed, then rotation proceeds", async () => {
    writeFileSync(file, "x".repeat(40) + "\n");
    const lock = `${file}.rotate-lock`;
    writeFileSync(lock, "");
    const log = new RotatingLogFile(file, 20, undefined, MANUAL);
    log.check(); // a fresh lock: another writer is rotating, so back off
    expect(() => statSync(`${file}.1`)).toThrow();
    const old = Date.now() / 1000 - 120;
    utimesSync(lock, old, old);
    log.check(); // stale: removed
    expect(() => statSync(lock)).toThrow();
    log.check(); // rotates
    log.write("after\n");
    await close(log);
    expect(lines(`${file}.1`)).toEqual(["x".repeat(40)]);
    expect(lines(file)).toEqual(["after"]);
  });

  test("rotation while another process holds the file open", async () => {
    // A real second process with its own fd on the file, as a child's
    // inherited stdout would be: it keeps writing into the renamed file,
    // and the logger is not affected.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const fs=require("fs");const fd=fs.openSync(process.argv[1],"a");` +
          `process.stdin.on("data",d=>{fs.writeSync(fd,d);process.stdout.write("ok\\n")});`,
        file,
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    const said = (text: string) =>
      new Promise<void>((resolve) => {
        child.stdout!.once("data", () => resolve());
        child.stdin!.write(text);
      });
    try {
      const log = new RotatingLogFile(file, 10, undefined, MANUAL);
      await said("held-1\n");
      log.write("logger-1\n");
      await flush(log);
      log.check(); // 16 bytes > 10: rotate while the child holds the file
      await said("held-2\n");
      log.write("logger-2\n");
      await close(log);
      expect(lines(`${file}.1`)).toEqual(["held-1", "logger-1", "held-2"]);
      expect(lines(file)).toEqual(["logger-2"]);
    } finally {
      child.stdin!.end();
      child.kill();
    }
  });

  test("the new file keeps the old file's mode, whatever the umask", async () => {
    writeFileSync(file, "");
    chmodSync(file, 0o640);
    const old = process.umask(0o077);
    try {
      const log = new RotatingLogFile(file, 5, undefined, MANUAL);
      log.write("0123456789\n");
      await flush(log);
      log.check();
      log.write("next\n");
      await close(log);
      expect(statSync(`${file}.1`).mode & 0o777).toBe(0o640);
      expect(statSync(file).mode & 0o777).toBe(0o640);
      expect(lines(file)).toEqual(["next"]);
    } finally {
      process.umask(old);
    }
  });

  test("a new log file is created 0600", async () => {
    const log = new RotatingLogFile(file, 0, undefined, MANUAL);
    log.write("x\n");
    await close(log);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a limit of 0 disables rotation, but the writer still follows another's rotation", async () => {
    const off = new RotatingLogFile(file, 0, undefined, MANUAL);
    for (let i = 0; i < 10; i++) off.write("0123456789\n");
    await flush(off);
    off.check();
    expect(() => statSync(`${file}.1`)).toThrow();
    const rotator = new RotatingLogFile(file, 50, undefined, MANUAL);
    rotator.check(); // 110 > 50: rotate
    off.check(); // follows to the new file
    off.write("after\n");
    await close(off, rotator);
    expect(lines(`${file}.1`)).toHaveLength(10);
    expect(lines(file)).toEqual(["after"]);
  });

  test("a writer checks the path at most once per interval", async () => {
    let now = 1_000_000;
    const clock = { checkIntervalMs: 1000, now: () => now };
    const rotator = new RotatingLogFile(file, 5, undefined, MANUAL);
    const follower = new RotatingLogFile(file, 0, undefined, clock);
    follower.write("f1 0123456789\n"); // checks now (first write)
    await flush(follower);
    rotator.check(); // rotates
    now += 500;
    follower.write("f2 within the interval\n"); // no check: old file
    await flush(follower);
    now += 500;
    follower.write("f3 after the interval\n"); // checks after writing, follows
    follower.write("f4\n"); // new file
    await close(follower, rotator);
    expect(lines(`${file}.1`)).toEqual([
      "f1 0123456789",
      "f2 within the interval",
      "f3 after the interval",
    ]);
    expect(lines(file)).toEqual(["f4"]);
  });
});
