/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The canonical form and SHA-256 of a release plan document.

A release record stores its full resolved plan. The hub, the CLI, the
/admin/releases page and a release runner must all compute the same plan
hash, so an admin approves exactly the plan they were shown ("what you see is
what you sign"). Canonical JSON: object keys sorted at every level, no
whitespace, and only JSON values (no undefined, functions, NaN or Infinity).

Pure (no node:crypto), so the browser uses the same implementation.
*/

import { sha256Utf8 } from "./sha256-utf8";

export const RELEASE_PLAN_MAX_BYTES = 1024 * 1024;
const MAX_DEPTH = 32;

function canonical(value: unknown, depth: number): string {
  if (depth > MAX_DEPTH) throw Error("release plan is nested too deeply");
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw Error("release plan numbers must be finite");
      }
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((v) => canonical(v, depth + 1)).join(",")}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw Error("release plan values must be plain JSON");
      }
      const keys = Object.keys(value as object).sort();
      return `{${keys
        .map(
          (k) =>
            `${JSON.stringify(k)}:${canonical((value as any)[k], depth + 1)}`,
        )
        .join(",")}}`;
    }
    default:
      throw Error(`release plan values must be JSON, not ${typeof value}`);
  }
}

// Canonical JSON of a plan document, which must be a JSON object.
export function canonicalReleasePlan(plan: unknown): string {
  if (plan == null || typeof plan !== "object" || Array.isArray(plan)) {
    throw Error("a release plan must be a JSON object");
  }
  return canonical(plan, 0);
}

// SHA-256 of the canonical plan, prefixed by a format version.
export function releasePlanSha256(plan: unknown): string {
  const prefix = "cocalc-release-plan-v1\n";
  const text = `${prefix}${canonicalReleasePlan(plan)}`;
  // the limit applies to the canonical plan itself (the prefix is ASCII)
  const hashed = sha256Utf8(text, {
    maxBytes: RELEASE_PLAN_MAX_BYTES + prefix.length,
  });
  if (hashed == null) {
    throw Error(
      `a release plan must be at most ${RELEASE_PLAN_MAX_BYTES} bytes`,
    );
  }
  return hashed.sha256;
}

// The site a binding names: the hostname of the site's configured DNS name,
// lowercased, without scheme, port or path. Returns undefined if unset.
export function releaseSiteFromDns(dns: unknown): string | undefined {
  let s = `${dns ?? ""}`.trim().toLowerCase();
  if (!s) return undefined;
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = `https://${s}`;
  let host: string;
  try {
    host = new URL(s).hostname;
  } catch {
    return undefined;
  }
  // IPv6 literals keep their brackets in URL.hostname; drop them.
  host = host.replace(/^\[(.*)\]$/, "$1");
  return host || undefined;
}
