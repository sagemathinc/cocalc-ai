const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  PATCHES,
  patchSource,
  patchedFiles,
  patchDist,
} = require("./patch-claude-agent-acp.cjs");

const byName = (name) => PATCHES.find((patch) => patch.name.startsWith(name));
const steerPriority = byName("steer delivery");
const protocolDefault = byName("ACP protocol default");

// Each target file's pinned text, as the adapter ships it.
const before = (file) =>
  PATCHES.filter((patch) => patch.file === file)
    .map(({ original }) => original)
    .join("\n// ...\n");

test("is idempotent and refuses an unknown adapter version", () => {
  for (const file of patchedFiles()) {
    const once = patchSource(file, before(file));
    assert.equal(patchSource(file, once), once);
    assert.throws(() => patchSource(file, "switch (x) {}"), /not found exactly once/);
    assert.throws(
      () => patchSource(file, before(file) + before(file)),
      /not found exactly once/,
    );
  }
  for (const { file, original } of PATCHES) {
    assert.throws(
      () => patchSource(file, before(file).replace(original, "")),
      /not found exactly once/,
    );
  }
  assert.throws(() => patchSource("acp-agent.js", ""), /no CoCalc patch targets/);
});

test("delivers guidance at the next step instead of aborting Claude", () => {
  const source = patchSource(steerPriority.file, before(steerPriority.file));
  const steeringPriority = new Function(
    "hasOpenRequests",
    `${source}\n`,
  );
  assert.equal(steeringPriority(false), "next");
  // A pending permission prompt still defers guidance until it settles.
  assert.equal(steeringPriority(true), "later");
});

test("serves ACP v1 only, whatever CLAUDE_AGENT_ACP_PROTOCOL says", () => {
  const source = patchSource(protocolDefault.file, before(protocolDefault.file));
  // The adapter's own next line throws for every value the patch does not accept.
  const protocols = new Function(
    "value",
    `${source}\n    throw new Error("refused " + value);\n`,
  );
  assert.equal(protocols(undefined), "v1");
  assert.equal(protocols(""), "v1");
  assert.equal(protocols("v1"), "v1");
  assert.throws(() => protocols("auto"), /refused auto/);
  assert.throws(() => protocols("v2"), /refused v2/);
});

test("patches every target file under a dist directory", () => {
  const dist = mkdtempSync(join(tmpdir(), "claude-agent-acp-dist-"));
  try {
    for (const file of patchedFiles()) writeFileSync(join(dist, file), before(file));
    const written = patchDist(dist);
    assert.deepEqual(
      written,
      patchedFiles().map((file) => join(dist, file)),
    );
    assert.ok(
      readFileSync(join(dist, steerPriority.file), "utf8").includes(
        steerPriority.patched,
      ),
    );
    assert.ok(
      readFileSync(join(dist, protocolDefault.file), "utf8").includes(
        protocolDefault.patched,
      ),
    );
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});
