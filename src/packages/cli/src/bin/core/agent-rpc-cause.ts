/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Why an agent RPC got no authoritative answer, in a few words for its
// outcome's reason: a deadline, a refusal or a broken connection call for
// different next steps, and "no response" alone hides which one it was.

const MAX_CAUSE = 160;

export function agentRpcErrorCause(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : `${(error as any)?.message ?? error ?? ""}`;
  const code =
    error && typeof error === "object" && (error as any).code != null
      ? `${(error as any).code}`
      : "";
  const text = raw.replace(/\s+/g, " ").trim() || "no error message";
  const line = code && !text.includes(code) ? `${text} [${code}]` : text;
  return line.length > MAX_CAUSE ? `${line.slice(0, MAX_CAUSE - 1)}…` : line;
}
