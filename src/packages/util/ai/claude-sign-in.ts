/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Whether Claude refused a subscription's sign-in, from the error the Claude
// ACP adapter fails a request with. Only then does reconnecting help.

// The adapter's error for "run /login" (ACP authRequired).
const AUTH_REQUIRED = -32000;
const SIGN_IN_ERROR_KINDS = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
]);

// CoCalc's own relay answers 401 too (project-host/codex/site-funded-proxy.ts),
// about its session on the host: it says nothing about the subscription.
const RELAY_SESSION_REFUSED =
  /relay session is suspended|invalid or expired funded proxy credential/i;

/**
 * Claude Code reports `authentication_failed` for a 403 as for a 401, but a
 * 403 also comes from a gateway, a firewall or CoCalc's relay (this project may
 * not use it). As the adapter does, only a 403 that says "revoked" counts.
 */
export function claudeSignInRefusal(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, data, message } = error as {
    code?: unknown;
    data?: { errorKind?: unknown } | null;
    message?: unknown;
  };
  const text = typeof message === "string" ? message : "";
  if (RELAY_SESSION_REFUSED.test(text)) return false;
  if (code === AUTH_REQUIRED) return true;
  if (!SIGN_IN_ERROR_KINDS.has(`${data?.errorKind ?? ""}`)) return false;
  return !/\b403\b/.test(text) || /\brevoked\b/i.test(text);
}
