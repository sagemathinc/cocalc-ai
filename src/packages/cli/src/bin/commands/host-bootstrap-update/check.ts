/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The lifecycle check with re-reads: ANY read that is not in_sync is re-read
// every interval until the timeout; only an in_sync read is judged, and it is
// judged exactly once. An in_sync read on the wrong (e.g. old) values fails.

import type { HostBootstrapLifecycle } from "@cocalc/conat/hub/api/hosts";

import { classifyError, errorMessage, type ErrorClass } from "./errors";
import { lifecycleItems } from "./gates";

export interface LifecycleWant {
  // the 12-hex installed bootstrap prefix
  bootstrap12: string;
  // the exact helper schema, or undefined for "any non-empty value"
  helperSchema?: string;
}

export type CheckOutcome =
  | { kind: "pass"; lifecycle: HostBootstrapLifecycle; reads: number }
  | {
      kind: "fail";
      why: "wrong-values" | "timeout";
      detail: string;
      reads: number;
    }
  | { kind: "unobservable"; reads: number }
  | {
      kind: "read-error";
      errorClass: ErrorClass;
      message: string;
      reads: number;
    };

export interface CheckDeps {
  readLifecycle: () => Promise<HostBootstrapLifecycle | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  record: (name: string, data: unknown) => void;
}

export function judgeInSync(
  lifecycle: HostBootstrapLifecycle,
  want: LifecycleWant,
): { ok: true } | { ok: false; detail: string } {
  const items = lifecycleItems(lifecycle);
  if (!items) {
    return { ok: false, detail: "lifecycle items missing" };
  }
  const { bootstrap, helperSchema } = items;
  const problems: string[] = [];
  if (
    bootstrap.installed !== want.bootstrap12 ||
    bootstrap.status !== "match"
  ) {
    problems.push(
      `bootstrap installed=${bootstrap.installed} status=${bootstrap.status} (want ${want.bootstrap12} match)`,
    );
  }
  const schemaOk =
    want.helperSchema === undefined
      ? typeof helperSchema.installed === "string" && !!helperSchema.installed
      : helperSchema.installed === want.helperSchema;
  if (!schemaOk || helperSchema.status !== "match") {
    problems.push(
      `helper_schema installed=${helperSchema.installed} status=${helperSchema.status} (want ${want.helperSchema ?? "non-empty"} match)`,
    );
  }
  return problems.length === 0
    ? { ok: true }
    : { ok: false, detail: problems.join("; ") };
}

export async function checkWithRereads({
  deps,
  want,
  intervalMs,
  timeoutMs,
  label,
}: {
  deps: CheckDeps;
  want: LifecycleWant;
  intervalMs: number;
  timeoutMs: number;
  label: string;
}): Promise<CheckOutcome> {
  const start = deps.now();
  let anyObservable = false;
  for (let k = 0; ; k++) {
    if (k > 0) {
      if (deps.now() - start + intervalMs > timeoutMs) {
        // "unobservable" only when NO read in the loop was observable; a
        // lifecycle that was readable and then vanished is a timeout failure.
        return anyObservable
          ? {
              kind: "fail",
              why: "timeout",
              detail: `no in_sync read within ${timeoutMs} ms`,
              reads: k,
            }
          : { kind: "unobservable", reads: k };
      }
      await deps.sleep(intervalMs);
    }
    let lifecycle: HostBootstrapLifecycle | null;
    try {
      lifecycle = await deps.readLifecycle();
    } catch (error) {
      deps.record(`${label}-r${k}-error`, { error: errorMessage(error) });
      return {
        kind: "read-error",
        errorClass: classifyError(error),
        message: errorMessage(error),
        reads: k + 1,
      };
    }
    deps.record(`${label}-r${k}`, { bootstrap_lifecycle: lifecycle });
    const observable = lifecycleItems(lifecycle) != null;
    if (observable) anyObservable = true;
    if (lifecycle && observable && lifecycle.summary_status === "in_sync") {
      const judged = judgeInSync(lifecycle, want);
      return judged.ok
        ? { kind: "pass", lifecycle, reads: k + 1 }
        : {
            kind: "fail",
            why: "wrong-values",
            detail: judged.detail,
            reads: k + 1,
          };
    }
  }
}
