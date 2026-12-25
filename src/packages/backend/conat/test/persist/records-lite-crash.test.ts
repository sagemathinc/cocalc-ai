/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
CoCalc Lite is killed in the middle of a write and started again: the next
process finds the record of that write, checks the file, and serves it.
Each process is a real one that loads the built backend (dist), with the calls of
lite/main.ts and nothing of the test environment.

pnpm test ./records-lite-crash.test.ts
*/

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evictionIt, probeEvictable } from "./evictable-probe";

const PACKAGES = join(__dirname, "..", "..", "..", "..");
const BACKEND_DIST = join(PACKAGES, "backend", "dist");
const CONAT_DIST = join(PACKAGES, "conat", "dist");
// (the check after a crash can't be done on tmpfs)
const itEvicts = evictionIt(probeEvictable(tmpdir()));

// argv: backend dist, conat dist, data folder, what to do
const CHILD = `
const [dist, conatDist, dataDir, mode] = process.argv.slice(2);
const persist = require(dist + "/conat/persist.js");
const durability = require(dist + "/conat/persist-durability.js");
const storage = require(conatDist + "/persist/storage.js");
persist.installPersistExitGuard();
durability.usePersistRecordsForLite({ dataDir });
const path = dataDir + "/sync/hub/notebook";
const write = (stream, text) =>
  stream.setQueued({ encoding: 1, raw: Buffer.from(text) });
(async () => {
  const out = {
    problem: durability.litePersistProblem(),
    role: durability.persistRecordsGate().role,
    before: durability.persistDurabilityRecords().check(path),
  };
  await storage.prepareDurableOpen(path, "host");
  const stream = persist.pstream({ path });
  out.found = Array.from(stream.getAll(), ({ raw }) => Buffer.from(raw).toString());
  await write(stream, mode + "-1");
  if (mode !== "all") {
    storage.setFaultPhaseCallback((phase) => {
      if (phase === mode) process.kill(process.pid, "SIGKILL");
    });
  }
  await write(stream, mode + "-2");
  out.after = durability.persistDurabilityRecords().check(path);
  process.stdout.write("RESULT " + JSON.stringify(out) + "\\n", () => process.exit(0));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

let root: string;
beforeEach(() => {
  if (!existsSync(join(BACKEND_DIST, "conat", "persist.js"))) {
    throw Error(`build the backend first: no ${BACKEND_DIST}`);
  }
  root = realpathSync(mkdtempSync(join(tmpdir(), "persist-lite-crash-")));
  mkdirSync(join(root, "data", "sync", "hub"), { recursive: true });
  writeFileSync(join(root, "child.js"), CHILD);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function lite(mode: "commit" | "acked" | "all") {
  const data = join(root, "data");
  const { signal, status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(root, "child.js"), BACKEND_DIST, CONAT_DIST, data, mode],
    {
      env: { PATH: process.env.PATH, HOME: root, COCALC_DATA_DIR: data },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  const line = stdout.split("\n").find((x) => x.startsWith("RESULT "));
  return {
    signal,
    status,
    stderr,
    result: line && JSON.parse(line.slice("RESULT ".length)),
  };
}

// the records of writes that didn't end
function unfinished(): string[] {
  const records = join(root, "data", "persist-durability", "records");
  const [boot] = readdirSync(records);
  const dirty = join(records, boot, "dirty");
  return readdirSync(dirty).flatMap((key) => readdirSync(join(dirty, key)));
}

for (const [mode, kept] of [
  ["commit", ["commit-1"]],
  // on disk, though nobody was told
  ["acked", ["acked-1", "acked-2"]],
] as const) {
  itEvicts(
    `killed at "${mode}": the next start finds everything that was stored`,
    () => {
      expect(lite(mode)).toMatchObject({ signal: "SIGKILL" });
      expect(unfinished()).toHaveLength(1);
      const next = lite("all");
      expect(next).toMatchObject({
        status: 0,
        result: { role: "lite", before: "leftover", found: kept, after: "ok" },
      });
      expect(next.result.problem).toBeUndefined();
      expect(unfinished()).toHaveLength(0);
      expect(lite("all").result).toMatchObject({
        before: "ok",
        found: [...kept, "all-1", "all-2"],
      });
    },
    120_000,
  );
}
