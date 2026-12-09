/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Typed error classes for host bootstrap-update. Only "op-failed" (a reconcile
// operation that finished with status "failed") may lead to an automatic
// rollback; "auth" and "unclassified" always stop with no further write.

export type ErrorClass = "auth" | "op-failed" | "unclassified";

const AUTH_CODES = new Set([
  "fresh_auth_required",
  "agent_grant_required",
  "unauthorized",
  "forbidden",
  "not_authorized",
]);

export class OpFailedError extends Error {
  readonly opId: string;
  readonly opStatus: string;
  constructor(opId: string, opStatus: string, detail?: string) {
    super(
      `operation ${opId} finished with status ${opStatus}${detail ? `: ${detail}` : ""}`,
    );
    this.opId = opId;
    this.opStatus = opStatus;
  }
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const direct = `${(error as any).code ?? ""}`;
    if (direct) return direct;
  }
  // The hub serializes structured codes into messages as code='...'; this is
  // the same convention as errorCode() in core/cli-output.ts.
  const message = errorMessage(error);
  return message.match(/\bcode='([^']+)'/)?.[1] ?? "";
}

function httpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  for (const key of ["status", "statusCode"]) {
    const value = (error as any)[key];
    if (typeof value === "number") return value;
  }
  return undefined;
}

export function classifyError(error: unknown): ErrorClass {
  if (error instanceof OpFailedError) return "op-failed";
  if (AUTH_CODES.has(errorCode(error))) return "auth";
  const status = httpStatus(error);
  if (status === 401 || status === 403) return "auth";
  return "unclassified";
}

export function errorMessage(error: unknown): string {
  return `${(error as any)?.message ?? error ?? ""}`;
}
