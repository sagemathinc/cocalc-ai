/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RotatingLogFile } from "./logger";

function waitForFlush(log: RotatingLogFile): Promise<void> {
  // A write queued after the earlier ones finishes after them.
  return new Promise((resolve) => {
    (log as any).stream.write("", () => resolve());
  });
}

describe("RotatingLogFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cocalc-logger-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("rotates to <file>.1 past the limit and keeps every line in order", async () => {
    const file = join(dir, "log");
    const log = new RotatingLogFile(file, 25);
    log.write("line-1 0123456789\n"); // 18 bytes: no rotation
    log.write("line-2 0123456789\n"); // 36 bytes: rotate after this line
    log.write("line-3 0123456789\n");
    await waitForFlush(log);
    log.end();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(`${file}.1`, "utf8")).toBe(
      "line-1 0123456789\nline-2 0123456789\n",
    );
    expect(readFileSync(file, "utf8")).toBe("line-3 0123456789\n");
  });

  test("counts an existing file's size and replaces an older <file>.1", async () => {
    const file = join(dir, "log");
    writeFileSync(file, "x".repeat(20));
    writeFileSync(`${file}.1`, "old generation\n");
    const log = new RotatingLogFile(file, 25);
    log.write("0123456789\n"); // 31 bytes in the file: rotate
    log.write("after\n");
    await waitForFlush(log);
    log.end();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(`${file}.1`, "utf8")).toBe(
      `${"x".repeat(20)}0123456789\n`,
    );
    expect(readFileSync(file, "utf8")).toBe("after\n");
  });

  test("a limit of 0 disables rotation", async () => {
    const file = join(dir, "log");
    const log = new RotatingLogFile(file, 0);
    for (let i = 0; i < 10; i++) log.write("0123456789\n");
    await waitForFlush(log);
    log.end();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(file, "utf8")).toBe("0123456789\n".repeat(10));
    expect(() => readFileSync(`${file}.1`)).toThrow();
  });
});
