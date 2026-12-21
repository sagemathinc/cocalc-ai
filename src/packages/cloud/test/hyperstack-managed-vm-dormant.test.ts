/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The Hyperstack managed-VM library (../hyperstack/managed-vm.ts and
// ../hyperstack/shared.ts) is merged as dormant code: nothing outside this
// package may use it until the first reachable Hyperstack managed VM and
// volume operations ship, with or after the reviewed fresh-proof fixes.
//
// Every file outside src/packages/cloud/ that names the class or imports
// either module must be in ALLOWED below. Adding an entry is a reviewed
// change: the server adapter for managed VMs adds itself when it lands.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** repo-relative paths (from src/) allowed to use the library */
const ALLOWED: readonly string[] = [];

const SRC = resolve(__dirname, "../../..");
const ROOTS = ["packages", "scripts"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  "coverage",
  ".git",
]);
const CODE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

/** does this source text use the dormant library? */
function usesDormantHyperstackLibrary(text: string): boolean {
  return (
    /\bHyperstackManagedVmCloud\b/.test(text) ||
    /["'`][^"'`\n]*hyperstack\/(?:managed-vm|shared)(?:\.[cm]?[jt]s)?["'`]/.test(
      text,
    )
  );
}

function* codeFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (relative(SRC, path) === join("packages", "cloud")) continue;
      yield* codeFiles(path);
    } else if (entry.isFile() && CODE.test(entry.name)) {
      yield path;
    }
  }
}

describe("the dormant Hyperstack managed-VM library", () => {
  it("the scanner recognizes each way of reaching it", () => {
    for (const text of [
      `import { HyperstackManagedVmCloud } from "@cocalc/cloud";`,
      `const c = new Hyperstack.HyperstackManagedVmCloud();`,
      `import { hyperstackManagedStatus } from "@cocalc/cloud/hyperstack/managed-vm";`,
      `import { selectUbuntuImage } from "@cocalc/cloud/hyperstack/shared";`,
      `const m = await import("../../cloud/hyperstack/managed-vm.js");`,
      `const s = require('@cocalc/cloud/dist/hyperstack/shared');`,
    ]) {
      expect(usesDormantHyperstackLibrary(text)).toBe(true);
    }
    for (const text of [
      `import { Hyperstack } from "@cocalc/cloud";`,
      `import { getClient } from "@cocalc/cloud/hyperstack/client";`,
      `const name = "hyperstack shared settings";`,
    ]) {
      expect(usesDormantHyperstackLibrary(text)).toBe(false);
    }
  });

  it("no file outside the cloud package uses it, except the allowed ones", () => {
    const users: string[] = [];
    for (const root of ROOTS) {
      for (const path of codeFiles(join(SRC, root))) {
        if (usesDormantHyperstackLibrary(readFileSync(path, "utf8"))) {
          users.push(relative(SRC, path));
        }
      }
    }
    expect(users.filter((path) => !ALLOWED.includes(path))).toEqual([]);
  });

  it("every allowed entry exists and still uses it (the list stays exact)", () => {
    for (const path of ALLOWED) {
      const full = join(SRC, path);
      expect(existsSync(full)).toBe(true);
      expect(usesDormantHyperstackLibrary(readFileSync(full, "utf8"))).toBe(
        true,
      );
    }
  });
});
