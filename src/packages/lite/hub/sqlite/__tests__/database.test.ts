import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeAcpDatabase, initAcpDatabase } from "../acp-database";
import { closeDatabase, initDatabase } from "../database";

describe.each([
  ["initDatabase", initDatabase],
  ["initAcpDatabase", initAcpDatabase],
] as const)("%s", (_name, open) => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cocalc-lite-sqlite-"));
  });
  afterEach(() => {
    closeDatabase();
    closeAcpDatabase();
    rmSync(dir, { recursive: true, force: true });
  });

  it("waits for another connection's lock instead of failing at once", async () => {
    const filename = path.join(dir, "sqlite.db");
    // another process holds an exclusive lock for a moment, as a second
    // jest process (or the running host) can
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.exec("CREATE TABLE IF NOT EXISTS t (x)");
         db.exec("BEGIN EXCLUSIVE");
         process.stdout.write("locked\\n");
         setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);`,
        filename,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = new Promise((resolve) => holder.once("exit", resolve));
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.on("data", (chunk) => {
        if (`${chunk}`.includes("locked")) resolve();
      });
      holder.once("exit", () => reject(new Error("the lock holder exited")));
    });
    const started = Date.now();
    // blocks until the holder lets go (busy_timeout), then succeeds
    const db = open({ filename });
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({
      journal_mode: "wal",
    });
    await exited;
  });
});

describe("initAcpDatabase after a failure", () => {
  it("opens the file again, instead of keeping a handle without its settings", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cocalc-lite-sqlite-"));
    try {
      const filename = path.join(dir, "acp.sqlite");
      writeFileSync(filename, "this is not a database file. ".repeat(100));
      expect(() => initAcpDatabase({ filename })).toThrow();
      rmSync(filename);
      const db = initAcpDatabase({ filename });
      expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({
        journal_mode: "wal",
      });
      expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({
        timeout: 5000,
      });
    } finally {
      closeAcpDatabase();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
