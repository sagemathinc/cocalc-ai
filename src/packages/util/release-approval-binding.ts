/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The binding of a release approval: exactly what an approval allows to run.

An approval is created by a human admin and consumed once by a release runner.
Both sides compute the same canonical form of the binding, so a runner can only
consume an approval for the exact site, action, resolved plan, source commits
and build digests that the admin approved. Nothing in a binding is secret: the
approval is authorized by the creator's fresh-auth session and by the hub-side
single-use consume, never by possession of a token.

This module is pure (no node:crypto), so the hub, the CLI and a release runner
share one implementation.
*/

import { sha256Utf8 } from "./sha256-utf8";

export interface ReleaseApprovalBinding {
  // A label for the deployment the approval is for, e.g. "prod" or "staging".
  site: string;
  // What the approval allows, e.g. "release.run" or "release.rollback".
  action: string;
  // SHA-256 of the resolved release plan the runner will execute.
  plan_sha256: string;
  // Git commits the plan was built from, by name (e.g. "tooling").
  commits: Record<string, string>;
  // SHA-256 digests of the executables that will run, by name.
  digests: Record<string, string>;
}

export const RELEASE_APPROVAL_MAX_ENTRIES = 16;

const NAME = /^[a-z][a-z0-9._-]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;
// SHA-1 or SHA-256 object names.
const GIT_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function text(value: unknown, label: string): string {
  if (typeof value !== "string") throw Error(`${label} must be a string`);
  return value.trim();
}

function name(value: unknown, label: string): string {
  const s = text(value, label);
  if (!NAME.test(s)) {
    throw Error(
      `${label} must be 1-64 characters: a lowercase letter, then lowercase letters, digits, '.', '_' or '-'`,
    );
  }
  return s;
}

function hex(value: unknown, pattern: RegExp, label: string): string {
  const s = text(value, label).toLowerCase();
  if (!pattern.test(s)) throw Error(`${label} must be a full hex digest`);
  return s;
}

function entries(
  value: unknown,
  pattern: RegExp,
  label: string,
): Record<string, string> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw Error(`${label} must be an object of name: digest`);
  }
  const keys = Object.keys(value);
  if (keys.length === 0) throw Error(`${label} must not be empty`);
  if (keys.length > RELEASE_APPROVAL_MAX_ENTRIES) {
    throw Error(
      `${label} must have at most ${RELEASE_APPROVAL_MAX_ENTRIES} entries`,
    );
  }
  const result: Record<string, string> = {};
  for (const key of keys.sort()) {
    const k = name(key, `${label} name`);
    if (k !== key) throw Error(`${label} name must be canonical: ${key}`);
    result[k] = hex(value[key], pattern, `${label}.${k}`);
  }
  return result;
}

// Validate a binding and return it in canonical form: trimmed, lowercase hex,
// entries sorted by name. Unknown fields are rejected, so a caller cannot
// believe that a field it sent was bound when it was not.
export function normalizeReleaseApprovalBinding(
  input: unknown,
): ReleaseApprovalBinding {
  if (input == null || typeof input !== "object" || Array.isArray(input)) {
    throw Error("release approval binding must be an object");
  }
  const allowed = new Set([
    "site",
    "action",
    "plan_sha256",
    "commits",
    "digests",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw Error(`unknown release approval binding field: ${key}`);
    }
  }
  const b = input as Record<string, unknown>;
  return {
    site: name(b.site, "site"),
    action: name(b.action, "action"),
    plan_sha256: hex(b.plan_sha256, SHA256, "plan_sha256"),
    commits: entries(b.commits, GIT_COMMIT, "commits"),
    digests: entries(b.digests, SHA256, "digests"),
  };
}

// Canonical JSON of a normalized binding: fixed field order, sorted entries.
export function canonicalReleaseApprovalBinding(input: unknown): string {
  const b = normalizeReleaseApprovalBinding(input);
  return JSON.stringify({
    site: b.site,
    action: b.action,
    plan_sha256: b.plan_sha256,
    commits: b.commits,
    digests: b.digests,
  });
}

// The binding's SHA-256, prefixed by a format version so the canonical form
// can change later without an old hash matching a new form.
export function releaseApprovalBindingSha256(input: unknown): string {
  const canonical = `cocalc-release-approval-binding-v1\n${canonicalReleaseApprovalBinding(input)}`;
  const hashed = sha256Utf8(canonical);
  if (hashed == null) throw Error("release approval binding is too large");
  return hashed.sha256;
}
