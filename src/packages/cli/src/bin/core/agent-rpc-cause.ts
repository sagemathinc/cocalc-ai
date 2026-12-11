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
  // A transport error may quote a URL; its query string or credentials
  // could hold a token, so a URL is kept only up to its path.
  const text =
    raw
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, (url) => {
        try {
          const u = new URL(url);
          return `${u.protocol}//${u.host}${u.pathname}`;
        } catch {
          return "[url]";
        }
      })
      .replace(/\s+/g, " ")
      .trim() || "no error message";
  const line = code && !text.includes(code) ? `${text} [${code}]` : text;
  return line.length > MAX_CAUSE ? `${line.slice(0, MAX_CAUSE - 1)}…` : line;
}
