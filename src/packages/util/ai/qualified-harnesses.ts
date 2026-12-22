/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

export type QualifiedHarnessCandidate = {
  id: string;
  title: string;
  status: "qualification" | "enabled" | "disabled";
  protocolVersion: number;
  package: {
    name: string;
    version: string;
    integrity: string;
    gitHead: string;
    node: string;
    // Earlier pins of this harness. CoCalc installs and runs only one pin, so
    // a profile that names any revision runs the current version.
    supersededVersions?: readonly string[];
    // The revision clients put in profiles they store or send (see
    // hostCompatibleHarnessRuntime). Project hosts from before 2026-12
    // reject a revision that is neither their pin nor one of its superseded
    // versions, and hosts are upgraded after the frontend. Keep this at a
    // revision that every host still in service knows; it can follow
    // `version` once no older host remains.
    hostCompatibleRevision?: string;
  };
  launch: {
    binary: string;
    executable: string;
    requiredArgs: readonly string[];
    projectSecret?: {
      name: string;
      environmentVariable: string;
    };
  };
  authentication: {
    allowed: readonly string[];
    blocked: readonly string[];
  };
  releaseGates: readonly string[];
};

// Claude Code ships in the project tools bundle (built by
// project/sea/install-claude-code.sh), which project containers and ACP
// sidecars mount read-only at /opt/cocalc/bin2. Tools versions are immutable
// directories, so an active tree is never replaced underneath a session.
export const CLAUDE_CODE_TOOLS_DIR = "claude-code";
export const CLAUDE_CODE_INSTALL_ROOT = `/opt/cocalc/bin2/${CLAUDE_CODE_TOOLS_DIR}`;

/**
 * Pinned qualification input, not yet a user-visible catalog entry.
 *
 * `--hide-claude-auth` is mandatory while account subscription credentials
 * cannot be isolated from Claude's model-controlled built-in shell tools.
 */
export const CLAUDE_CODE_QUALIFICATION: QualifiedHarnessCandidate = {
  id: "claude-code",
  title: "Claude Code",
  status: "qualification",
  protocolVersion: 1,
  package: {
    name: "@agentclientprotocol/claude-agent-acp",
    version: "0.119.0",
    integrity:
      "sha512-WNUv2JCsADNzQMbjTCGmmVc+ToMwQ3onGBgIIEs4Jbg7hlpmi5KkJensVFef8rHbwNfGYmuyH3INEWPZgBfJ5g==",
    gitHead: "53364f570a4905c79a848e12412c83263fb5b307",
    node: ">=22",
    supersededVersions: ["0.81.1", "0.85.1", "0.93.0", "0.113.0"],
    // Hosts on the 0.93.0 pin accept only 0.81.1, 0.85.1 and 0.93.0; later
    // hosts accept any qualified revision.
    hostCompatibleRevision: "0.93.0",
  },
  launch: {
    binary: "claude-agent-acp",
    executable: `${CLAUDE_CODE_INSTALL_ROOT}/bin/claude-agent-acp`,
    requiredArgs: ["--hide-claude-auth"],
    projectSecret: {
      name: "ANTHROPIC_API_KEY",
      environmentVariable: "ANTHROPIC_API_KEY",
    },
  },
  authentication: {
    allowed: ["anthropic-api-key"],
    blocked: ["claude-pro-max-subscription"],
  },
  releaseGates: [
    "managed-install",
    "account-credential-runtime-binding",
    "credential-tool-isolation",
    "claude-live-api-key-qualification",
    "security-review",
  ],
};

export const QUALIFIED_HARNESS_CANDIDATES: readonly QualifiedHarnessCandidate[] =
  [CLAUDE_CODE_QUALIFICATION];

export function getQualifiedHarnessCandidate(
  id: string,
): QualifiedHarnessCandidate | undefined {
  return QUALIFIED_HARNESS_CANDIDATES.find((candidate) => candidate.id === id);
}

// A semantic version, as npm package versions are (e.g. 0.113.0, 1.2.3-rc.1).
const QUALIFIED_REVISION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Whether a value can name a release of a qualified harness adapter. */
export function isQualifiedHarnessRevision(revision: unknown): boolean {
  return (
    typeof revision === "string" &&
    revision.length <= 128 &&
    QUALIFIED_REVISION.test(revision)
  );
}

/**
 * The qualified Claude Code harness (a version 2 profile with its id). The
 * revision is not compared: the host runs only its own pin, and clients send
 * an older revision that older hosts accept (see hostCompatibleRevision).
 * Authority reserved for trusted runtimes, such as the managed CoCalc
 * connector, must require this, never an arbitrary ACP profile.
 */
export function isQualifiedClaudeCodeProfile(
  profile: { version?: unknown; id?: unknown; revision?: unknown } | undefined,
): boolean {
  return (
    profile?.version === 2 &&
    profile.id === CLAUDE_CODE_QUALIFICATION.id &&
    isQualifiedHarnessRevision(profile.revision) &&
    CLAUDE_CODE_QUALIFICATION.status !== "disabled"
  );
}
