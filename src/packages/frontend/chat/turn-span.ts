/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// When an agent turn ended: the log and the reader both place messages that
// arrived during a turn with that turn.

import { isLanguageModelService } from "@cocalc/util/db-schema/ai-models";
import {
  dateValue,
  field,
  historyArray,
  isAcpAssistantMessage,
  parentMessageId,
} from "./access";
import type { ChatMessageTyped } from "./types";

/**
 * Whether an agent turn has started: it is running, has a start time, or the
 * agent has written its reply. Not a placeholder row for a queued prompt.
 */
export function turnHasStarted(turn: ChatMessageTyped): boolean {
  return (
    field<boolean>(turn, "generating") === true ||
    Number(field(turn, "acp_started_at_ms")) > 0 ||
    assistantFinishedAt(turn) > 0
  );
}

/**
 * Until when (ms) a turn can have been running: the start of the next started
 * turn of its thread, or Infinity. A thread's turns run one at a time, so a
 * turn whose end was never recorded (generating left on) ended by then at the
 * latest. Without this it would count as running forever: a timer counting
 * from its start, and every later message counted as arriving during it.
 */
export function turnRunningUntil(
  turn: ChatMessageTyped,
  turns: readonly ChatMessageTyped[],
): number {
  const start = dateValue(turn)?.valueOf();
  if (start == null) return Infinity;
  let until = Infinity;
  for (const other of turns) {
    const otherStart = dateValue(other)?.valueOf();
    if (otherStart == null || otherStart <= start || otherStart >= until)
      continue;
    if (turnHasStarted(other)) until = otherStart;
  }
  return until;
}

/**
 * The dates (ms, as strings) of agent turns still marked generating although
 * a newer turn of the same thread has started: they are not running.
 */
export function supersededGeneratingDates(
  messages: Iterable<[unknown, ChatMessageTyped | undefined]>,
): Set<string> {
  const newestByThread = new Map<string, number>();
  const generating: { thread: string; start: number }[] = [];
  for (const [, message] of messages) {
    if (message == null || !isAcpAssistantMessage(message)) continue;
    const thread = `${field<string>(message, "thread_id") ?? ""}`.trim();
    const start = dateValue(message)?.valueOf();
    if (!thread || start == null || !turnHasStarted(message)) continue;
    newestByThread.set(
      thread,
      Math.max(newestByThread.get(thread) ?? -Infinity, start),
    );
    if (field<boolean>(message, "generating") === true)
      generating.push({ thread, start });
  }
  const dates = new Set<string>();
  for (const { thread, start } of generating) {
    if (start < newestByThread.get(thread)!) dates.add(`${start}`);
  }
  return dates;
}

/** The time of the assistant's last edit of its reply (0 if none). */
export function assistantFinishedAt(assistant: ChatMessageTyped): number {
  return Math.max(
    0,
    ...historyArray(assistant).map((entry) => {
      const author =
        (entry as any)?.author_id ?? (entry as any)?.get?.("author_id");
      if (
        typeof author !== "string" ||
        (author !== field(assistant, "sender_id") &&
          !isLanguageModelService(author))
      )
        return 0;
      const raw = (entry as any)?.date ?? (entry as any)?.get?.("date");
      const time = new Date(raw).valueOf();
      return Number.isFinite(time) ? time : 0;
    }),
  );
}

export function isImmediateAcpSteerMessage(message: ChatMessageTyped): boolean {
  return field<string>(message, "acp_send_mode") === "immediate";
}

/**
 * The assistant turn a message's parent chain leads to (through steering,
 * and with includeMidturnMessages through any non-assistant messages).
 */
export function resolveSteerAssistantMessageId({
  message,
  byMessageId,
  includeMidturnMessages = false,
}: {
  message: ChatMessageTyped;
  byMessageId: Map<string, ChatMessageTyped>;
  includeMidturnMessages?: boolean;
}): string | undefined {
  let current: ChatMessageTyped | undefined = message;
  let guard = 0;
  while (current != null && guard < 1000) {
    const directParentId = `${parentMessageId(current) ?? ""}`.trim();
    if (!directParentId) return undefined;
    const directParent = byMessageId.get(directParentId);
    if (directParent == null) return undefined;
    if (field(message, "thread_id") !== field(directParent, "thread_id"))
      return;
    if (
      isImmediateAcpSteerMessage(directParent) ||
      (includeMidturnMessages && !isAcpAssistantMessage(directParent))
    ) {
      current = directParent;
      guard += 1;
      continue;
    }
    if (!isAcpAssistantMessage(directParent)) {
      return undefined;
    }
    const assistantMessageId =
      `${field<string>(directParent, "message_id") ?? ""}`.trim();
    return assistantMessageId || undefined;
  }
  return undefined;
}
