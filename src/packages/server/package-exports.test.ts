/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Jest maps @cocalc/server/* straight to source, so a self-import that the
// built package cannot resolve (e.g. "@cocalc/server/foo" for a directory
// foo/index.ts, which package.json exports maps to dist/foo.js) passes every
// unit test and only fails when a hub starts from dist. Resolve each
// self-import the way Node does, through package.json "exports", and check
// that the source file that will be compiled to that dist path exists.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = __dirname;
const exportsMap: Record<string, string> = JSON.parse(
  readFileSync(join(ROOT, "package.json"), "utf8"),
).exports;

// Node's exports resolution: an exact key wins, otherwise the pattern key
// ("./x/*") with the longest prefix.
function resolveExport(subpath: string): string | undefined {
  const key = `./${subpath}`;
  if (typeof exportsMap[key] === "string") return exportsMap[key];
  let best: { prefix: string; target: string } | undefined;
  for (const [k, target] of Object.entries(exportsMap)) {
    if (!k.endsWith("*")) continue;
    const prefix = k.slice(0, -1);
    if (key.startsWith(prefix) && (!best || prefix.length > best.prefix.length))
      best = { prefix, target };
  }
  if (!best) return undefined;
  return best.target.replace("*", key.slice(best.prefix.length));
}

function sourceFor(distPath: string): string[] {
  const base = distPath.replace(/^\.\/dist\//, "").replace(/\.js$/, "");
  return [`${base}.ts`, `${base}.tsx`, `${base}.js`].map((p) => join(ROOT, p));
}

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", "build", "test"].includes(entry.name))
      continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
      yield path;
  }
}

const SELF_IMPORT =
  /(?:from\s+|import\(\s*|require\(\s*)["']@cocalc\/server\/([^"']+)["']/g;

test("every @cocalc/server self-import resolves to a built module", () => {
  const broken: string[] = [];
  let checked = 0;
  for (const file of sourceFiles(ROOT)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(SELF_IMPORT)) {
      checked += 1;
      const target = resolveExport(m[1]);
      if (target == null || !sourceFor(target).some((p) => existsSync(p))) {
        broken.push(`${relative(ROOT, file)}: @cocalc/server/${m[1]}`);
      }
    }
  }
  expect(checked).toBeGreaterThan(100);
  expect(broken).toEqual([]);
});
