// The legacy Codex 0.156.0 workflow must stay a single refusing step. It is compared byte for byte with the
// template below, so any change to it (including re-enabling a build) must also change this test, in review.
// Runs in CI through `pnpm -C src test:checks`.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..", "..");
const read = (path) => readFileSync(join(root, path), "utf8");

function consumedCodexVersion() {
  const install = read("src/packages/backend/sandbox/install.ts");
  const codex = install.match(/\n {2}codex: \{\n([\s\S]*?)\n {2}\},\n/);
  assert.ok(codex, "install.ts: SPEC.codex not found");
  const versions = [...codex[1].matchAll(/^ {4}VERSION: "([^"]+)",$/gm)];
  assert.equal(versions.length, 1, "install.ts: exactly one SPEC.codex.VERSION");
  return versions[0][1];
}

const expected = (consumed) => `name: Build patched Codex musl (LEGACY 0.156.0, disabled)

# LEGACY. This workflow built Codex 0.156.0 with the legacy local build helper in src/scripts. CoCalc installs
# Codex ${consumed} (src/packages/backend/sandbox/install.ts, SPEC.codex.VERSION and its sha256 pins), which is
# built from the sagemathinc/codex fork (see src/scripts/README.md). This workflow cannot build, publish or
# attest it, so it refuses before any checkout, download or build. src/scripts/legacy-codex-workflow.test.cjs
# compares this file byte for byte with its template (CI: pnpm -C src test:checks).

on:
  workflow_dispatch:

permissions: {}

jobs:
  refuse:
    runs-on: ubuntu-24.04
    timeout-minutes: 2
    steps:
      - name: Refuse (legacy 0.156.0 helper)
        run: |
          echo "::error::LEGACY: this workflow builds Codex 0.156.0. CoCalc consumes Codex ${consumed} (install.ts), built from the sagemathinc/codex fork. This helper cannot build, publish or attest it."
          exit 1
`;

test("the legacy Codex workflow is exactly the refusing template for the consumed version", () => {
  const consumed = consumedCodexVersion();
  assert.equal(read(".github/workflows/build-patched-codex.yml"), expected(consumed));
});
