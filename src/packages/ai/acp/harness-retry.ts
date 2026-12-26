/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Claude Code's adapter passes the agent's own messages on with this method,
// for the kinds a session asks for (claudeCode.emitRawSDKMessages).
export const CLAUDE_SDK_MESSAGE_METHOD = "_claude/sdkMessage";

/** Why a model request is sent again. No other text of the agent is kept. */
const REASONS = new Set(["overloaded", "rate_limit", "server_error"]);

export interface HarnessRetry {
  attempt: number;
  maxRetries: number;
  /** Until the next attempt. */
  delayMs: number;
  /** HTTP status of the failed attempt; none when there was no response. */
  status?: number;
  reason?: string;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** The retry that an "api_retry" message of Claude Code announces. */
export function harnessRetry(message: unknown): HarnessRetry | undefined {
  if (!message || typeof message !== "object") return;
  const value = message as Record<string, unknown>;
  if (value.type !== "system" || value.subtype !== "api_retry") return;
  const attempt = count(value.attempt);
  const maxRetries = count(value.max_retries);
  if (!attempt || !maxRetries) return;
  const status = count(value.error_status);
  return {
    attempt,
    maxRetries,
    delayMs: Math.round(
      typeof value.retry_delay_ms === "number" && value.retry_delay_ms > 0
        ? value.retry_delay_ms
        : 0,
    ),
    ...(status !== undefined && status >= 100 && status <= 599
      ? { status }
      : {}),
    ...(typeof value.error === "string" && REASONS.has(value.error)
      ? { reason: value.error }
      : {}),
  };
}
