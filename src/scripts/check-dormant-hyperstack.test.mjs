import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALLOWED,
  scanDormantHyperstack,
  usesDormantHyperstackLibrary,
} from "./check-dormant-hyperstack.mjs";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

test("the scanner recognizes each way of reaching the library", () => {
  for (const text of [
    `import { HyperstackManagedVmCloud } from "@cocalc/cloud";`,
    `const c = new Hyperstack.HyperstackManagedVmCloud();`,
    `import { hyperstackManagedStatus } from "@cocalc/cloud/hyperstack/managed-vm";`,
    `import { selectUbuntuImage } from "@cocalc/cloud/hyperstack/shared";`,
    `const m = await import("../../cloud/hyperstack/managed-vm.js");`,
    `const s = require('@cocalc/cloud/dist/hyperstack/shared');`,
  ]) {
    assert.equal(usesDormantHyperstackLibrary(text), true, text);
  }
  for (const text of [
    `import { Hyperstack } from "@cocalc/cloud";`,
    `import { getClient } from "@cocalc/cloud/hyperstack/client";`,
    `const name = "hyperstack shared settings";`,
  ]) {
    assert.equal(usesDormantHyperstackLibrary(text), false, text);
  }
});

test("no file outside packages/cloud uses it, except the allowed ones; the list is exact", () => {
  const { disallowed, stale } = scanDormantHyperstack(SRC);
  assert.deepEqual(disallowed, [], "files using the dormant library");
  assert.deepEqual(stale, [], "allowlist entries that don't use it");
});

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "dormant-hyperstack-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("a planted user in another package is found; the cloud package and node_modules are not scanned", () => {
  const root = fixture({
    "packages/server/compute/x.ts": `import { HyperstackManagedVmCloud } from "@cocalc/cloud";\n`,
    "packages/cli/src/y.ts": `import { selectUbuntuImage } from "@cocalc/cloud/hyperstack/shared";\n`,
    "packages/cloud/hyperstack/index.ts": `export { HyperstackManagedVmCloud } from "./managed-vm";\n`,
    "packages/server/node_modules/z/index.js": `HyperstackManagedVmCloud`,
    "packages/server/compute/clean.ts": `import { Hyperstack } from "@cocalc/cloud";\n`,
  });
  try {
    assert.deepEqual(scanDormantHyperstack(root, []).disallowed.sort(), [
      "packages/cli/src/y.ts",
      "packages/server/compute/x.ts",
    ]);
    const allowed = scanDormantHyperstack(root, [
      "packages/cli/src/y.ts",
      "packages/server/compute/x.ts",
    ]);
    assert.deepEqual(allowed.disallowed, []);
    assert.deepEqual(allowed.stale, []);
    assert.deepEqual(
      scanDormantHyperstack(root, [
        "packages/cli/src/y.ts",
        "packages/server/compute/x.ts",
        "packages/server/compute/clean.ts",
      ]).stale,
      ["packages/server/compute/clean.ts"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the allowlist is a frozen list of paths", () => {
  assert.ok(Object.isFrozen(ALLOWED));
  for (const path of ALLOWED) assert.match(path, /^(packages|scripts)\//);
});
