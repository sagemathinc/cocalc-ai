/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  closePglite,
  getPglite,
  getPgliteDataDir,
} from "@cocalc/database/pglite";

// PGlite can only be opened with node's --experimental-vm-modules, which the
// test:pglite script sets together with this variable.
const pgliteIt = process.env.COCALC_TEST_USE_PGLITE === "1" ? it : it.skip;

describe("test setup with COCALC_PGLITE_DATA_DIR set to a folder", () => {
  const originalEnv = { ...process.env };
  const originalWarn = console.warn;
  let dir: string;

  beforeEach(() => {
    // Always a new empty folder of this test, never an existing database.
    dir = mkdtempSync(join(tmpdir(), "cocalc-pglite-setup-"));
    process.env.COCALC_PGLITE_DATA_DIR = dir;
  });

  afterEach(async () => {
    await closePglite();
    process.env = { ...originalEnv };
    console.warn = originalWarn;
    rmSync(dir, { recursive: true, force: true });
  });

  function loadSetup() {
    jest.isolateModules(() => {
      require("./setup.js");
    });
  }

  it.each([
    { COCALC_DB: undefined, COCALC_TEST_USE_PGLITE: "1" },
    { COCALC_DB: "pglite", COCALC_TEST_USE_PGLITE: "1" },
    { COCALC_DB: "pglite", COCALC_TEST_USE_PGLITE: undefined },
    // some tests switch to PGlite themselves, after the setup
    { COCALC_DB: undefined, COCALC_TEST_USE_PGLITE: undefined },
  ])("uses memory with %j", (env) => {
    for (const [name, value] of Object.entries(env)) {
      if (value == null) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    loadSetup();
    expect(process.env.COCALC_PGLITE_DATA_DIR).toBe("memory://");
    expect(getPgliteDataDir()).toBe("memory://");
    expect(readdirSync(dir)).toEqual([]);
  });

  pgliteIt("leaves the folder empty when the database is used", async () => {
    loadSetup();
    const db = await getPglite();
    await db.exec("CREATE TABLE setup_test (id INT)");
    expect(readdirSync(dir)).toEqual([]);
  });
});
