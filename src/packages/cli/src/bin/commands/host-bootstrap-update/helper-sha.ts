/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The expected sha256 of /usr/local/libexec/cocalc-runtime-storage-path-helper,
// computed from a bootstrap.py the same way bootstrap.py writes it: the
// RUNTIME_STORAGE_PATH_HELPER raw string with two placeholder substitutions.
// A test checks that HELPER_SUBSTITUTIONS matches the .replace() calls in the
// repository's bootstrap.py, so the two cannot drift apart silently.

import { createHash } from "node:crypto";

export const HELPER_PATH =
  "/usr/local/libexec/cocalc-runtime-storage-path-helper";
const HELPER_START = "RUNTIME_STORAGE_PATH_HELPER = r'''";
export const HELPER_SUBSTITUTIONS = [
  "__ALLOW_LOOPBACK_RUSTIC_REST__",
  "__RUNTIME_USER__",
] as const;
export const RUNTIME_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

export function extractHelperTemplate(bootstrapPy: string): string {
  const start = bootstrapPy.indexOf(HELPER_START);
  if (start < 0) {
    throw new Error("RUNTIME_STORAGE_PATH_HELPER not found in bootstrap.py");
  }
  const from = start + HELPER_START.length;
  // A raw triple-quoted string ends at the first ''' not preceded by a backslash.
  let end = bootstrapPy.indexOf("'''", from);
  while (end > 0 && bootstrapPy[end - 1] === "\\") {
    end = bootstrapPy.indexOf("'''", end + 1);
  }
  if (end < 0) {
    throw new Error("RUNTIME_STORAGE_PATH_HELPER is not terminated");
  }
  return bootstrapPy.slice(from, end);
}

export function renderHelper(
  template: string,
  {
    runtimeUser,
    allowLoopbackRusticRest,
  }: { runtimeUser: string; allowLoopbackRusticRest: boolean },
): string {
  if (!RUNTIME_USER_RE.test(runtimeUser)) {
    throw new Error(`invalid runtime user '${runtimeUser}'`);
  }
  // Python's str.replace replaces every occurrence, in this order.
  return template
    .split("__ALLOW_LOOPBACK_RUSTIC_REST__")
    .join(allowLoopbackRusticRest ? "1" : "0")
    .split("__RUNTIME_USER__")
    .join(runtimeUser);
}

export function expectedHelperSha(
  bootstrapPy: string,
  opts: { runtimeUser: string; allowLoopbackRusticRest: boolean },
): string {
  const text = renderHelper(extractHelperTemplate(bootstrapPy), opts);
  return createHash("sha256").update(text, "utf8").digest("hex");
}
