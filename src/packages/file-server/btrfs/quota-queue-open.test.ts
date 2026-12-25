/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Another process holds the file's exclusive lock and lets go after a second.
async function holdLock(filename: string): Promise<{ exited: Promise<void> }> {
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("CREATE TABLE held (x)");
       db.exec("BEGIN EXCLUSIVE");
       process.stdout.write("locked\\n");
       setTimeout(() => { db.exec("COMMIT"); db.close(); }, 1000);`,
      filename,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = new Promise<void>((resolve) =>
    holder.once("exit", () => resolve()),
  );
  await new Promise<void>((resolve, reject) => {
    holder.stdout!.once("data", () => resolve());
    holder.once("exit", () => reject(new Error("the lock holder exited")));
  });
  return { exited };
}

describe("the quota queue's SQLite file", () => {
  const saved = { ...process.env };
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "quota-queue-open-"));
    process.env.COCALC_LITE_SQLITE_FILENAME = join(dir, "sqlite.db");
    delete process.env.COCALC_DISABLE_BTRFS_QUOTAS;
    process.env.COCALC_BTRFS_QUOTA_MODE = "simple";
  });
  afterEach(() => {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it("is opened once another process lets go of its lock", async () => {
    const { startBtrfsQuotaQueue, getBtrfsQuotaQueueStatus } =
      await import("./quota-queue");
    const filename = join(dir, "sqlite.db");
    const { exited } = await holdLock(filename);
    try {
      const started = Date.now();
      startBtrfsQuotaQueue();
      // It did meet the lock.
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      expect(getBtrfsQuotaQueueStatus()).toMatchObject({ queued_count: 0 });
      const db = new DatabaseSync(filename);
      expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({
        journal_mode: "wal",
      });
      db.close();
    } finally {
      await exited;
    }
  });
});
