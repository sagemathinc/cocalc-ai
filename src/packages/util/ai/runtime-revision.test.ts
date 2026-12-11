/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import {
  CLAUDE_CODE_QUALIFICATION,
  isQualifiedClaudeCodeProfile,
} from "./qualified-harnesses";
import {
  harnessHostVersionMessage,
  hostCompatibleHarnessRuntime,
  parseAcpHarnessProfile,
  parseAcpHarnessRuntime,
} from "./runtime";

const profile = {
  version: 2,
  kind: "acp",
  id: "claude-code",
  cwd: "/home/user",
  executionPolicy: "full-access",
  credentialMode: "project-managed",
};

const runtime = (revision: string) => ({
  version: 1,
  kind: "acp",
  profile: { ...profile, revision },
});

// The version 2 check of a project host on the previous pin (0.93.0),
// copied as a fixture: such hosts stay in service while the frontend moves
// ahead, and they reject any revision outside this list.
const PREVIOUS_HOST = {
  version: "0.93.0",
  supersededVersions: ["0.81.1", "0.85.1"],
};
function previousHostAccepts(p: { id: string; revision: string }): boolean {
  return (
    p.id === "claude-code" &&
    (p.revision === PREVIOUS_HOST.version ||
      PREVIOUS_HOST.supersededVersions.includes(p.revision))
  );
}

test("any revision of a known harness runs the current pin", () => {
  for (const revision of [
    ...(CLAUDE_CODE_QUALIFICATION.package.supersededVersions ?? []),
    CLAUDE_CODE_QUALIFICATION.package.version,
    "0.94.0",
    "9.9.9",
  ])
    expect(parseAcpHarnessProfile({ ...profile, revision }).revision).toBe(
      CLAUDE_CODE_QUALIFICATION.package.version,
    );
});

test("unknown harness ids and invalid revisions still fail closed", () => {
  expect(() =>
    parseAcpHarnessProfile({ ...profile, id: "other", revision: "1.0.0" }),
  ).toThrow("Unsupported qualified ACP harness or revision");
  for (const revision of ["", " ", "a\nb", "x".repeat(129), 7, "latest", "1.2"])
    expect(() => parseAcpHarnessProfile({ ...profile, revision })).toThrow(
      "Invalid ACP profile revision",
    );
});

test("the host-compatible revision is one the current code knows", () => {
  const { hostCompatibleRevision, version, supersededVersions } =
    CLAUDE_CODE_QUALIFICATION.package;
  expect(hostCompatibleRevision).toBeDefined();
  expect([version, ...(supersededVersions ?? [])]).toContain(
    hostCompatibleRevision,
  );
});

test("what this client stores and sends is accepted by hosts on the previous pin", () => {
  // Threads saved under any pin, including this release's own.
  for (const revision of [
    "0.81.1",
    "0.93.0",
    CLAUDE_CODE_QUALIFICATION.package.version,
  ]) {
    const sent = hostCompatibleHarnessRuntime(
      parseAcpHarnessRuntime(runtime(revision)),
    );
    expect(sent.profile.version).toBe(2);
    expect(previousHostAccepts(sent.profile as any)).toBe(true);
    // ...and by hosts at this release, which run their own pin.
    expect(parseAcpHarnessProfile(sent.profile).revision).toBe(
      CLAUDE_CODE_QUALIFICATION.package.version,
    );
  }
});

test("without the conversion, the parsed runtime is rejected by hosts on the previous pin", () => {
  // Guards the reason hostCompatibleHarnessRuntime exists.
  const parsed = parseAcpHarnessRuntime(runtime("0.93.0"));
  expect(parsed.profile.revision).toBe(
    CLAUDE_CODE_QUALIFICATION.package.version,
  );
  expect(previousHostAccepts(parsed.profile as any)).toBe(
    PREVIOUS_HOST.version === CLAUDE_CODE_QUALIFICATION.package.version,
  );
});

test("the conversion leaves custom profiles alone", () => {
  const custom = parseAcpHarnessRuntime({
    version: 1,
    kind: "acp",
    profile: {
      version: 1,
      kind: "acp",
      id: "my-agent",
      revision: "3",
      executable: "/usr/bin/agent",
      args: [],
      cwd: "/home/user",
      executionPolicy: "full-access",
      credentialMode: "project-managed",
    },
  });
  expect(hostCompatibleHarnessRuntime(custom)).toBe(custom);
});

test("the qualified Claude check does not depend on the revision", () => {
  for (const revision of ["0.93.0", CLAUDE_CODE_QUALIFICATION.package.version])
    expect(isQualifiedClaudeCodeProfile({ ...profile, revision })).toBe(true);
  // The trust check agrees with the parser on what a revision is.
  for (const revision of ["", "latest", "1.2", "0.93.0\n"])
    expect(isQualifiedClaudeCodeProfile({ ...profile, revision })).toBe(false);
  expect(
    isQualifiedClaudeCodeProfile({ ...profile, id: "other", revision: "1" }),
  ).toBe(false);
});

test("a host rejection reads as an older server, not a raw error", () => {
  expect(
    harnessHostVersionMessage(
      "Error: Unsupported qualified ACP harness or revision",
    ),
  ).toMatch(/older version of CoCalc/);
  expect(harnessHostVersionMessage("something else")).toBeUndefined();
  expect(harnessHostVersionMessage(undefined)).toBeUndefined();
});
