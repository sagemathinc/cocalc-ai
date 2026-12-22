/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import {
  CLAUDE_CODE_QUALIFICATION,
  QUALIFIED_HARNESS_CANDIDATES,
} from "./qualified-harnesses";

test("Claude qualification is pinned and fails closed on subscriptions", () => {
  expect(CLAUDE_CODE_QUALIFICATION).toMatchObject({
    status: "qualification",
    protocolVersion: 1,
    package: {
      name: "@agentclientprotocol/claude-agent-acp",
      version: "0.119.0",
      integrity: expect.stringMatching(/^sha512-/),
      gitHead: expect.stringMatching(/^[a-f0-9]{40}$/),
    },
    launch: {
      binary: "claude-agent-acp",
      executable: "/opt/cocalc/bin2/claude-code/bin/claude-agent-acp",
      requiredArgs: expect.arrayContaining(["--hide-claude-auth"]),
      projectSecret: {
        name: "ANTHROPIC_API_KEY",
        environmentVariable: "ANTHROPIC_API_KEY",
      },
    },
    authentication: {
      allowed: ["anthropic-api-key"],
      blocked: ["claude-pro-max-subscription"],
    },
  });
  expect(CLAUDE_CODE_QUALIFICATION.releaseGates).toContain(
    "credential-tool-isolation",
  );
});

test("candidate IDs and package coordinates are unique", () => {
  expect(new Set(QUALIFIED_HARNESS_CANDIDATES.map(({ id }) => id)).size).toBe(
    QUALIFIED_HARNESS_CANDIDATES.length,
  );
  expect(
    new Set(
      QUALIFIED_HARNESS_CANDIDATES.map(
        ({ package: pkg }) => `${pkg.name}@${pkg.version}`,
      ),
    ).size,
  ).toBe(QUALIFIED_HARNESS_CANDIDATES.length);
});

test("the superseded versions never include the current pin", () => {
  const { version, supersededVersions = [] } = CLAUDE_CODE_QUALIFICATION.package;
  expect(supersededVersions).not.toContain(version);
  expect(supersededVersions).toContain("0.93.0");
  expect(supersededVersions).toContain("0.113.0");
});

test("the tools installer pins the catalog's version and integrity", () => {
  // The installer refuses a lockfile entry that differs from the catalog,
  // so all three must name the same package identity.
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const installer = readFileSync(
    join(__dirname, "../../project/sea/install-claude-code.sh"),
    "utf8",
  );
  const lock = JSON.parse(
    readFileSync(
      join(__dirname, "../../project/managed-harnesses/package-lock.json"),
      "utf8",
    ),
  );
  const { version, integrity } = CLAUDE_CODE_QUALIFICATION.package;
  expect(installer).toContain(`CLAUDE_VERSION="${version}"\n`);
  expect(installer).toContain(`CLAUDE_INTEGRITY="${integrity}"\n`);
  expect(
    lock.packages["node_modules/@agentclientprotocol/claude-agent-acp"],
  ).toMatchObject({ version, integrity });
});
