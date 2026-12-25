/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Which Claude subscription a request was sent with, kept only in this
// browser tab's memory. The conversation's current choice may have changed
// since, and the chat file must not say who paid with what.

const MAX_TURNS = 200;
const turns = new Map<string, string>();

type Turn = { accountId?: string; projectId?: string; messageId?: string };

function key({ accountId, projectId, messageId }: Turn): string | undefined {
  if (!accountId || !projectId || !messageId) return;
  return JSON.stringify([accountId, projectId, messageId]);
}

/** Call when sending; without a credentialId an earlier note is dropped. */
export function rememberClaudeTurnCredential(
  turn: Turn & { credentialId?: string },
): void {
  const k = key(turn);
  if (!k) return;
  turns.delete(k);
  if (!turn.credentialId) return;
  turns.set(k, turn.credentialId);
  while (turns.size > MAX_TURNS) turns.delete(turns.keys().next().value!);
}

/** Undefined unless this tab sent exactly this request with a subscription. */
export function claudeTurnCredential(turn: Turn): string | undefined {
  const k = key(turn);
  return k ? turns.get(k) : undefined;
}
