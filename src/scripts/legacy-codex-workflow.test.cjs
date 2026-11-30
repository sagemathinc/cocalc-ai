// The legacy Codex workflow must refuse while its helper builds another version than the one CoCalc installs.
// Run: node --test src/scripts/legacy-codex-workflow.test.cjs
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..", "..");
const read = (path) => readFileSync(join(root, path), "utf8");

function consumedCodexVersion() {
  const install = read("src/packages/backend/sandbox/install.ts");
  const codex = install.match(/\bcodex:\s*\{([\s\S]*?)\n\s{2}\}/);
  assert.ok(codex, "install.ts: SPEC.codex not found");
  const version = codex[1].match(/VERSION:\s*"([^"]+)"/);
  assert.ok(version, "install.ts: SPEC.codex.VERSION not found");
  return version[1];
}

function legacyHelperVersion() {
  const script = read("src/scripts/build-local-codex-binaries.sh");
  const version = script.match(/^CODEX_VERSION="\$\{CODEX_VERSION:-([^}]+)\}"$/m);
  assert.ok(version, "build-local-codex-binaries.sh: CODEX_VERSION default not found");
  return version[1];
}

test("the legacy Codex workflow refuses while it cannot build the consumed version", () => {
  const consumed = consumedCodexVersion();
  const legacy = legacyHelperVersion();
  if (legacy === consumed) {
    return; // the helper builds what install.ts consumes; re-enabling the workflow is a reviewed change
  }
  const workflow = read(".github/workflows/build-patched-codex.yml");
  const steps = workflow.split("\n").filter((line) => /^\s+- (name|uses|run):/.test(line));
  assert.equal(steps.length, 1, "the legacy workflow must have exactly one step");
  assert.match(workflow, /^\s+exit 1$/m, "the only step must exit 1");
  for (const forbidden of ["actions/checkout", "upload-artifact", "build-local-codex-binaries", "git clone", "curl ", "cargo "]) {
    assert.ok(!workflow.includes(forbidden), `the legacy workflow must not contain ${forbidden}`);
  }
  assert.ok(workflow.includes(`CoCalc consumes Codex ${consumed}`), "the refusal must name the consumed version");
});
