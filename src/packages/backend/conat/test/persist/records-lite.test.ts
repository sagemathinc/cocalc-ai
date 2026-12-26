/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
CoCalc Lite's durability records (finding 028): persist-records-root.ts, LITE.

pnpm test ./records-lite.test.ts
*/

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASE_OVERRIDE,
  evaluateRecordsGate,
  MARKER_A_NAME,
  MARKER_B_NAME,
  SENTINEL_NAME,
  TEST_PATHS_OVERRIDE,
  type GateOptions,
} from "@cocalc/backend/conat/persist-records-root";
import {
  checkNofile,
  LITE_MAX_STREAMS,
  LITE_MIN_NOFILE,
  MIN_NOFILE,
} from "@cocalc/backend/conat/persist-durability";

const BOOT = "11111111-2222-4333-8444-555555555555";
const COPY_FIRST =
  "copy out anything you typed into a text file meanwhile, and reload this page";

let root: string;
let dataDir: string;
let base: string;
let state: string;
let bootFile: string;
const bootDir = () => join(base, "records", BOOT);

const options = (): GateOptions => ({
  env: {},
  stateDir: state,
  dataDir,
  bootIdPath: bootFile,
  retries: 0,
});
const lite = (extra: Partial<GateOptions> = {}) =>
  evaluateRecordsGate({ ...options(), liteBase: base, ...extra });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "persist-lite-")));
  dataDir = join(root, "data");
  fs.mkdirSync(dataDir);
  base = join(dataDir, "persist-durability");
  state = join(dataDir, "sync", ".cocalc-persist-state");
  bootFile = join(root, "boot_id");
  fs.writeFileSync(bootFile, `${BOOT}\n`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("the folders above ours", () => {
  it("can be group-writable, sticky, or a link", () => {
    fs.chmodSync(dataDir, 0o775);
    expect(lite()).toMatchObject({ ok: true, role: "lite", root: bootDir() });
    expect(lite()).toMatchObject({ ok: true });
    const link = join(root, "link");
    fs.symlinkSync(dataDir, link);
    expect(
      lite({
        liteBase: join(link, "persist-durability"),
        stateDir: join(link, "sync", ".cocalc-persist-state"),
      }),
    ).toMatchObject({ ok: true });
  });

  it("are checked as before for a bay and a project host", () => {
    fs.chmodSync(root, 0o700);
    fs.chmodSync(dataDir, 0o775);
    for (const env of [
      { COCALC_BAY_STATE_DIR: dataDir },
      { COCALC_DATA: dataDir },
    ]) {
      expect(
        evaluateRecordsGate({ ...options(), env, walkFrom: root }),
      ).toMatchObject({ ok: false, code: "t1_failed" });
    }
  });
});

describe("our own folders", () => {
  beforeEach(() => {
    expect(lite()).toMatchObject({ ok: true });
  });

  it("have to be ours alone", () => {
    for (const dir of [base, join(base, "records"), bootDir()]) {
      for (const mode of [0o755, 0o770, 0o701]) {
        fs.chmodSync(dir, mode);
        expect(lite()).toMatchObject({ ok: false, code: "t1_failed" });
      }
      // (setgid comes from the folder above)
      fs.chmodSync(dir, 0o2700);
      expect(lite()).toMatchObject({ ok: true });
      fs.chmodSync(dir, 0o700);
      const real = `${dir}-real`;
      fs.renameSync(dir, real);
      fs.symlinkSync(real, dir);
      expect(lite()).toMatchObject({ ok: false, code: "t1_failed" });
      fs.unlinkSync(dir);
      fs.renameSync(real, dir);
      expect(lite()).toMatchObject({ ok: true });
      // another owner
      const uid = process.getuid!();
      const other = new Proxy(fs as any, {
        get: (target, op) =>
          op !== "lstatSync"
            ? target[op]
            : (path, opts) => {
                const st = fs.lstatSync(path, opts) as any;
                if (path === dir) st.uid = BigInt(uid + 1);
                return st;
              },
      });
      expect(lite({ fs: other })).toMatchObject({
        ok: false,
        code: "t1_failed",
      });
    }
    for (const mode of [0o775, 0o757]) {
      fs.chmodSync(state, mode);
      expect(lite()).toMatchObject({ ok: false, code: "t1_failed" });
    }
    fs.chmodSync(state, 0o755);
    expect(lite()).toMatchObject({ ok: true });
  });

  // a copy of the folder has another inode, as if it is mounted again
  it("can be another inode, if the token is the same", () => {
    const copy = `${bootDir()}-copy`;
    fs.cpSync(bootDir(), copy, { recursive: true });
    fs.chmodSync(copy, 0o700);
    fs.chmodSync(join(copy, SENTINEL_NAME), 0o600);
    fs.renameSync(bootDir(), join(root, "old"));
    fs.renameSync(copy, bootDir());
    expect(lite()).toMatchObject({ ok: true, moved: true });
    const sentinel = join(bootDir(), SENTINEL_NAME);
    fs.writeFileSync(
      sentinel,
      JSON.stringify({ v: 1, boot_id: BOOT, token: "0".repeat(64) }),
    );
    expect(lite()).toMatchObject({ ok: false, code: "records_root_replaced" });
  });

  it("refuse if something of them is missing", () => {
    for (const [path, code] of [
      [join(bootDir(), SENTINEL_NAME), "records_root_replaced"],
      [bootDir(), "records_root_replaced"],
      [join(base, MARKER_A_NAME), "marker_copy_missing"],
      [join(state, MARKER_B_NAME), "marker_copy_missing"],
    ]) {
      fs.renameSync(path, join(root, "away"));
      expect(lite()).toMatchObject({ ok: false, code });
      fs.renameSync(join(root, "away"), path);
      expect(lite()).toMatchObject({ ok: true });
    }
  });
});

it("doesn't depend on the environment", () => {
  const env = {
    COCALC_BAY_STATE_DIR: "/nonexistent",
    COCALC_DATA: "/nonexistent",
    COCALC_TEST_MODE: "1",
    [BASE_OVERRIDE]: "/nonexistent",
    [TEST_PATHS_OVERRIDE]: "1",
  };
  expect(lite({ env })).toMatchObject({ ok: true, base, overrides: [] });
  fs.chmodSync(base, 0o755);
  expect(lite({ env })).toMatchObject({ ok: false });
});

describe("the limit of open files", () => {
  const limits = (n: number) => () => `Max open files   ${n}   ${n}   files\n`;

  it("is smaller for Lite, and the same as before for a bay or host", () => {
    expect(LITE_MIN_NOFILE).toBe(4096);
    expect(3 * LITE_MAX_STREAMS + 1024).toBeLessThanOrEqual(LITE_MIN_NOFILE);
    expect(
      checkNofile(limits(4095), LITE_MIN_NOFILE, LITE_MAX_STREAMS),
    ).toMatch(/4095 is below 4096 .* 1,000 streams/);
    expect(checkNofile(limits(4096), LITE_MIN_NOFILE)).toBeUndefined();
    expect(MIN_NOFILE).toBe(31024);
    expect(checkNofile(limits(31023))).toMatch(
      /31023 is below 31024 .* 10,000 streams/,
    );
    expect(checkNofile(limits(31024))).toBeUndefined();
  });
});

describe("the call that chooses it", () => {
  const isolated = (fn: (durability: any) => void) =>
    jest.isolateModules(() => {
      fn(require("@cocalc/backend/conat/persist-durability"));
    });
  const oldState = process.env.COCALC_PERSIST_STATE_DIR;
  beforeEach(() => {
    process.env.COCALC_PERSIST_STATE_DIR = state;
  });
  afterEach(() => {
    process.env.COCALC_PERSIST_STATE_DIR = oldState;
  });

  it("only works before the records are used, and once", () => {
    isolated((durability) => {
      durability.usePersistRecordsForLite({ dataDir });
      expect(() => durability.usePersistRecordsForLite({ dataDir })).toThrow(
        "already decided",
      );
      expect(durability.persistRecordsGate()).toMatchObject({
        ok: true,
        role: "lite",
        base,
      });
    });
    isolated((durability) => {
      expect(durability.persistRecordsGate().role).toBe("explicit");
      expect(() => durability.usePersistRecordsForLite({ dataDir })).toThrow(
        "already decided",
      );
    });
  });

  it("tells the person why documents can't be stored", () => {
    isolated((durability) => {
      durability.usePersistRecordsForLite({ dataDir });
      fs.mkdirSync(base, { mode: 0o755 });
      fs.chmodSync(base, 0o755);
      const problem = durability.litePersistProblem();
      expect(problem).toContain("can't store changes safely");
      expect(problem).toContain("Text files look empty");
      expect(problem).toContain(COPY_FIRST);
      expect(problem).toContain(base);
      expect(durability.persistStartupCheck()).toMatchObject({
        ok: false,
        message: problem,
      });
    });
  });

  it("tells it also if a check after a crash needs python3", () => {
    isolated((durability) => {
      durability.usePersistRecordsForLite({ dataDir });
      expect(durability.litePersistProblem(() => false)).toBeUndefined();
      const records = durability.persistDurabilityRecords();
      records.arm("/x", "p");
      records.disarm("/x");
      expect(durability.litePersistProblem(() => false)).toBeUndefined();
      records.arm("/x", "p");
      expect(durability.litePersistProblem(() => true)).toBeUndefined();
      const problem = durability.litePersistProblem(() => false);
      expect(problem).toContain("python3");
      expect(problem).toContain("Text files look empty");
      expect(problem).toContain(COPY_FIRST);
    });
  });
});
