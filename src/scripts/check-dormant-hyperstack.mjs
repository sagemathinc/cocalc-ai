// The Hyperstack managed-VM library (packages/cloud/hyperstack/managed-vm.ts
// and shared.ts) is merged as dormant code: the first reachable Hyperstack
// managed VM and volume operations ship with or after the reviewed
// fresh-proof fixes. Until then, nothing outside packages/cloud/ may use it.
//
// Every code file outside packages/cloud/ that names the class or imports
// either module must be in ALLOWED below, the only list. Adding an entry is
// a reviewed change: the server adapter for managed VMs adds itself when it
// lands. This runs in the always-run static checks (`pnpm test:checks`),
// whatever packages a change touches.
//
// A text scan, not a parser: it's a seatbelt against an accidental import.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** paths, relative to src/, allowed to use the library */
export const ALLOWED = Object.freeze([
  // the managed-VM adapter, blocked in code (hyperstack-block.ts) until the
  // reviewed fresh-proof fixes ship, and its tests
  "packages/server/compute/providers/hyperstack.ts",
  "packages/server/compute/providers/hyperstack.test.ts",
  "packages/server/compute/provider-inventory-isolation.test.ts",
]);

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
// (this check and its test name the library on purpose)
const SELF = new Set([
  join("scripts", "check-dormant-hyperstack.mjs"),
  join("scripts", "check-dormant-hyperstack.test.mjs"),
]);

/** does this source text use the dormant library? */
export function usesDormantHyperstackLibrary(text) {
  return (
    /\bHyperstackManagedVmCloud\b/.test(text) ||
    /["'`][^"'`\n]*hyperstack\/(?:managed-vm|shared)(?:\.[cm]?[jt]s)?["'`]/.test(
      text,
    )
  );
}

function* codeFiles(src, dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    const rel = relative(src, path);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (rel === join("packages", "cloud")) continue;
      yield* codeFiles(src, path);
    } else if (entry.isFile() && CODE.test(entry.name) && !SELF.has(rel)) {
      yield rel;
    }
  }
}

/** the files under src/ that use the library, and the allowlist's problems */
export function scanDormantHyperstack(src, allowed = ALLOWED) {
  const users = [];
  for (const root of ROOTS) {
    if (!existsSync(join(src, root))) continue;
    for (const rel of codeFiles(src, join(src, root))) {
      if (usesDormantHyperstackLibrary(readFileSync(join(src, rel), "utf8"))) {
        users.push(rel.split(sep).join("/"));
      }
    }
  }
  const disallowed = users.filter((path) => !allowed.includes(path));
  // (a stale entry fails too, so the list stays exact)
  const stale = allowed.filter((path) => !users.includes(path));
  return { users, disallowed, stale };
}
