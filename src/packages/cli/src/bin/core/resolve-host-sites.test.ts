import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// Which host lookup each command file uses, by call count. A strict row
// lookup (resolveHost) is required wherever a command reads host row fields
// other than the name; an id-only target (resolveHostTarget) is used only
// where every hub call is routed by host id or the hub resolves the host
// itself (project create/move). dev trace-url reads its project's host for
// display only (resolveHostForDisplay).
const EXPECTED: Record<string, Record<string, number>> = {
  "bin/commands/dev.js": {
    resolveHost: 3,
    resolveHostTarget: 2,
    resolveHostForDisplay: 2,
  },
  "bin/commands/host-exam.js": { resolveHost: 8 },
  "bin/commands/host.js": { resolveHost: 20, resolveHostTarget: 19 },
  "bin/commands/op.js": { resolveHost: 1 },
  "bin/commands/project/basic.js": { resolveHost: 1, resolveHostTarget: 1 },
  "bin/commands/project/ops.js": { resolveHostTarget: 1 },
  "bin/core/host-helpers.js": { resolveHost: 1 },
};

const FUNCTIONS = ["resolveHost", "resolveHostTarget", "resolveHostForDisplay"];

// Files that define or wrap the resolvers rather than call them for a site.
const DEFINITIONS = new Set(["bin/main.js", "bin/core/project-resolve.js"]);

test("every host lookup call site uses the function its table row names", () => {
  // Compiled sources: build/test/cli/src/bin/core -> build/test/cli/src
  const srcRoot = join(__dirname, "..", "..");
  const found: Record<string, Record<string, number>> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!path.endsWith(".js") || path.endsWith(".test.js")) continue;
      const rel = path
        .slice(srcRoot.length + 1)
        .split("\\")
        .join("/");
      if (DEFINITIONS.has(rel)) continue;
      const text = readFileSync(path, "utf8");
      for (const fn of FUNCTIONS) {
        const count = (text.match(new RegExp(`\\b${fn}\\(`, "g")) ?? []).length;
        if (count) {
          found[rel] ??= {};
          found[rel][fn] = count;
        }
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(found, EXPECTED);
});

test("the project proxy URL resolves its host only through the project", () => {
  const main = readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const start = main.indexOf("async function resolveProxyUrl(");
  assert.ok(start >= 0);
  const end = main.indexOf("\nfunction ", start + 1);
  const asyncEnd = main.indexOf("\nasync function ", start + 1);
  const body = main.slice(
    start,
    Math.min(...[end, asyncEnd, main.length].filter((i) => i > start)),
  );
  assert.equal(
    (body.match(/resolveProjectHostProxyBase\)?\(/g) ?? []).length,
    1,
  );
  assert.equal(/\bresolveHost(Target)?\(/.test(body), false);
});
