/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Optional read-only verification of the installed helper over ssh, through an
// operator-supplied, sha-pinned ssh config with an already-trusted host key.
// Every prod ssh read needs its own per-use approval; this code only keeps the
// read narrow:
// - one host per invocation, never on by default;
// - the config and its known_hosts file are pinned by sha256;
// - configs with Include/Match, global options or several matching blocks are
//   refused, so only the exact Host block applies;
// - ssh is spawned with an argv array (no local shell), BatchMode=yes and
//   StrictHostKeyChecking=yes, and the remote command is one fixed constant;
// - nothing that could install keys, trust new keys or edit the config exists.
// A pinned config may carry a ProxyCommand; it is accepted as reviewed operator
// config because the sha pin covers the whole file.

import { createHash } from "node:crypto";

import { HELPER_PATH, RUNTIME_USER_RE } from "./helper-sha";

export const REMOTE_READ = `sha256sum ${HELPER_PATH}; grep -E '^(RUNTIME_USER|ALLOW_LOOPBACK_RUSTIC_REST) = ' ${HELPER_PATH}`;
export const HOST_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TEMPLATE_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\{host_id\}[A-Za-z0-9._-]*$|^\{host_id\}[A-Za-z0-9._-]*$/;

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function buildAlias(template: string, hostId: string): string {
  if (!HOST_ID_RE.test(hostId)) {
    throw new Error("host id is not a lowercase uuid");
  }
  if (!TEMPLATE_RE.test(template) || template.split("{host_id}").length !== 2) {
    throw new Error(
      "--ssh-alias must use only [A-Za-z0-9._-], start with a letter or digit, and contain {host_id} exactly once",
    );
  }
  return template.replace("{host_id}", hostId);
}

function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(
    `^${pattern
      .split("")
      .map((c) =>
        c === "*"
          ? ".*"
          : c === "?"
            ? "."
            : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
      )
      .join("")}$`,
  );
  return re.test(value);
}

// The only keywords the pinned Host block may use (a strict allowlist; anything
// else is refused). Refused examples: KnownHostsCommand or GlobalKnownHostsFile
// (would bypass the pinned known_hosts), LocalCommand/PermitLocalCommand (runs
// a local command), ProxyJump, ControlMaster/ControlPath, forwarding,
// SendEnv/SetEnv, RemoteCommand, UpdateHostKeys. ProxyCommand is allowed as
// reviewed operator config: the sha pin covers the whole file. HostKeyAlias
// only selects which entry of the pinned known_hosts file is used.
export const ALLOWED_BLOCK_KEYWORDS = new Set([
  "hostname",
  "user",
  "port",
  "identityfile",
  "identitiesonly",
  "userknownhostsfile",
  "stricthostkeychecking",
  "proxycommand",
  "hostkeyalias",
  "connecttimeout",
  "serveraliveinterval",
  "serveralivecountmax",
  "loglevel",
]);

export type SshConfigCheck =
  | { ok: true; knownHostsFile: string }
  | { ok: false; reason: string };

// Parse an ssh config and require that exactly one block applies to alias:
// a "Host <alias>" line with that single pattern, no global options, no other
// block whose patterns match, and no Include or Match anywhere.
export function checkSshConfig(text: string, alias: string): SshConfigCheck {
  type Block = { patterns: string[]; options: Array<[string, string]> };
  const blocks: Block[] = [];
  let current: Block | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(\S+?)(?:\s*=\s*|\s+)(.*)$/);
    if (!match)
      return { ok: false, reason: `unparsable line: ${line.slice(0, 60)}` };
    const keyword = match[1].toLowerCase();
    const value = match[2].trim();
    if (keyword === "include" || keyword === "match") {
      return { ok: false, reason: `the config uses ${match[1]}` };
    }
    if (keyword === "host") {
      const patterns = value.split(/\s+/).filter(Boolean);
      if (patterns.some((p) => p.startsWith("!"))) {
        return { ok: false, reason: "negated Host patterns are not supported" };
      }
      current = { patterns, options: [] };
      blocks.push(current);
      continue;
    }
    if (!current) {
      return {
        ok: false,
        reason: `global option ${match[1]} before the first Host`,
      };
    }
    current.options.push([keyword, value]);
  }
  const exact = blocks.filter(
    (b) => b.patterns.length === 1 && b.patterns[0] === alias,
  );
  if (exact.length !== 1) {
    return {
      ok: false,
      reason: `expected exactly one "Host ${alias}" block, found ${exact.length}`,
    };
  }
  const matching = blocks.filter((b) =>
    b.patterns.some((p) => globMatch(p, alias)),
  );
  if (matching.length !== 1) {
    return {
      ok: false,
      reason: `${matching.length} Host blocks match ${alias}`,
    };
  }
  const known = exact[0].options.filter(([k]) => k === "userknownhostsfile");
  if (known.length !== 1) {
    return {
      ok: false,
      reason: "the Host block must set UserKnownHostsFile exactly once",
    };
  }
  const files = known[0][1].split(/\s+/).filter(Boolean);
  if (files.length !== 1 || !files[0].startsWith("/")) {
    return {
      ok: false,
      reason: "UserKnownHostsFile must be one absolute path",
    };
  }
  const unknown = exact[0].options
    .map(([k]) => k)
    .filter((k) => !ALLOWED_BLOCK_KEYWORDS.has(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `the Host block uses keywords outside the allowlist: ${[...new Set(unknown)].join(", ")}`,
    };
  }
  const strict = exact[0].options.find(([k]) => k === "stricthostkeychecking");
  if (strict && strict[1].toLowerCase() !== "yes") {
    return {
      ok: false,
      reason: "the Host block weakens StrictHostKeyChecking",
    };
  }
  return { ok: true, knownHostsFile: files[0] };
}

// Command-line -o options take precedence over the config file, so the staged
// known_hosts copy is the only file ssh consults.
export function sshArgv(
  configPath: string,
  alias: string,
  knownHostsPath: string,
): string[] {
  return [
    "-F",
    configPath,
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${knownHostsPath}`,
    // trust only the Host block's pinned UserKnownHostsFile, not the system file
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "--",
    alias,
    REMOTE_READ,
  ];
}

export interface SshOutput {
  helperSha?: string;
  runtimeUser?: string;
  allowLoopbackRusticRest?: boolean;
}

export function parseSshOutput(stdout: string): SshOutput {
  const out: SshOutput = {};
  for (const line of stdout.split("\n")) {
    const sha = line.match(/^([0-9a-f]{64}) {2}(\S+)$/);
    if (sha && sha[2] === HELPER_PATH) out.helperSha = sha[1];
    const user = line.match(/^RUNTIME_USER = "([^"]*)"$/);
    if (user && RUNTIME_USER_RE.test(user[1])) out.runtimeUser = user[1];
    const allow = line.match(/^ALLOW_LOOPBACK_RUSTIC_REST = "([01])" == "1"$/);
    if (allow) out.allowLoopbackRusticRest = allow[1] === "1";
  }
  return out;
}

export type HelperVerdict =
  | { result: "verified"; expected: string; rule: "row" | "either-row" }
  | { result: "mismatch"; expected: string[]; observed: string }
  | { result: "not-observed"; reason: string };

// RUNTIME_USER unreadable = NOT OBSERVED (there is no row to select). Only when
// RUNTIME_USER was read and ONLY the ALLOW line is unreadable, a sha equal to
// either row for that user passes.
export function judgeHelper(
  output: SshOutput,
  expectedFor: (runtimeUser: string, allow: boolean) => string,
): HelperVerdict {
  if (!output.helperSha) {
    return { result: "not-observed", reason: "helper sha not read" };
  }
  if (!output.runtimeUser) {
    return { result: "not-observed", reason: "RUNTIME_USER line not read" };
  }
  if (output.allowLoopbackRusticRest !== undefined) {
    const expected = expectedFor(
      output.runtimeUser,
      output.allowLoopbackRusticRest,
    );
    return output.helperSha === expected
      ? { result: "verified", expected, rule: "row" }
      : {
          result: "mismatch",
          expected: [expected],
          observed: output.helperSha,
        };
  }
  const rows = [
    expectedFor(output.runtimeUser, false),
    expectedFor(output.runtimeUser, true),
  ];
  return rows.includes(output.helperSha)
    ? { result: "verified", expected: output.helperSha, rule: "either-row" }
    : { result: "mismatch", expected: rows, observed: output.helperSha };
}
