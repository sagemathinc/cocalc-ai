/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ArtifactCatalogJournal } from "./artifacts/journal";
import { ensureChatStore } from "./chat-store/sqlite-offload";
import { SyncFsWatchStore } from "./sandbox/sync-fs-watch";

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

function journalMode(filename: string): unknown {
  const db = new DatabaseSync(filename);
  try {
    return db.prepare("PRAGMA journal_mode").get()?.journal_mode;
  } finally {
    db.close();
  }
}

describe("opening a new SQLite file that another process has locked", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sqlite-open-waits-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each<[string, (filename: string) => (() => void) | void]>([
    [
      "the chat store",
      (filename) => {
        ensureChatStore({
          chat_path: join(dir, "a.chat"),
          db_path: filename,
        });
      },
    ],
    [
      "the artifact journal",
      (filename) => {
        const journal = new ArtifactCatalogJournal(filename);
        return () => journal.close();
      },
    ],
    [
      "the sync-fs snapshot store",
      (filename) => {
        const store = new SyncFsWatchStore(filename);
        return () => store.close();
      },
    ],
  ])("%s waits for the lock instead of failing at once", async (_, open) => {
    const filename = join(dir, "test.sqlite");
    const { exited } = await holdLock(filename);
    let close: (() => void) | void;
    try {
      const started = Date.now();
      close = open(filename);
      // It did meet the lock.
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      expect(journalMode(filename)).toBe("wal");
    } finally {
      close?.();
      await exited;
    }
  });
});
