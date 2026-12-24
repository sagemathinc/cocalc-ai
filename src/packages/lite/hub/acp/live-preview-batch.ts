/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { AcpStreamMessage } from "@cocalc/conat/ai/acp/types";
import { jsonBytes } from "./log-save-policy";

// Joined reasoning longer than this starts a new event, so that a batch that
// is too large can lose its oldest reasoning instead of all of it.
const MAX_THINKING_LENGTH = 64 * 1024;

// An object's own size, roughly, so that many tiny events count too.
const EVENT_OVERHEAD = 200;

function isTextSnapshot(message: AcpStreamMessage): boolean {
  return (
    message.type === "event" &&
    message.event.type === "message" &&
    message.event.delta !== true
  );
}

function textLength(message: AcpStreamMessage): number {
  if (
    message.type === "event" &&
    (message.event.type === "message" || message.event.type === "thinking")
  ) {
    return message.event.text?.length ?? 0;
  }
  return 0;
}

function sizeOf(message: AcpStreamMessage): number {
  // Not jsonBytes for text: this runs often, and text can be long.
  return EVENT_OVERHEAD + (textLength(message) || jsonBytes(message));
}

// The text snapshots between other events only tell the client where to show
// those events. If the batch is too large, keep only the newest snapshot, and
// if that is not enough, the newest of the other events. Order is preserved.
function limitSize(
  batch: AcpStreamMessage[],
  maxSize: number,
): AcpStreamMessage[] {
  const sizes = batch.map(sizeOf);
  let size = sizes.reduce((sum, x) => sum + x, 0);
  if (size <= maxSize) return batch;
  const newestSnapshot = batch.map(isTextSnapshot).lastIndexOf(true);
  const drop = new Set<number>();
  for (let i = 0; i < batch.length; i++) {
    if (i !== newestSnapshot && isTextSnapshot(batch[i])) {
      drop.add(i);
      size -= sizes[i];
    }
  }
  for (let i = 0; i < batch.length - 1 && size > maxSize; i++) {
    if (i === newestSnapshot || drop.has(i)) continue;
    drop.add(i);
    size -= sizes[i];
  }
  const kept: AcpStreamMessage[] = [];
  for (let i = 0; i < batch.length; i++) {
    if (drop.has(i)) continue;
    // Reasoning that a dropped event separated is not one block: join it here
    // as paragraphs, since the next call would join it as chunks of a block.
    if (!(i > 0 && drop.has(i - 1) && joinThinking(kept, batch[i], "\n\n"))) {
      kept.push(batch[i]);
    }
  }
  return kept;
}

// Adds the message to the last event if both are reasoning and it fits.
function joinThinking(
  events: AcpStreamMessage[],
  message: AcpStreamMessage,
  separator: string,
): boolean {
  const last = events[events.length - 1];
  if (
    message.type !== "event" ||
    message.event.type !== "thinking" ||
    last?.type !== "event" ||
    last.event.type !== "thinking" ||
    textLength(last) + textLength(message) > MAX_THINKING_LENGTH
  ) {
    return false;
  }
  events[events.length - 1] = {
    ...message,
    event: {
      ...message.event,
      text: `${last.event.text ?? ""}${separator}${message.event.text ?? ""}`,
    },
  };
  return true;
}

// What of these live preview events is still worth publishing.
export function compactLivePreviewBatch(
  batch: AcpStreamMessage[],
  maxSize = Number.POSITIVE_INFINITY,
): AcpStreamMessage[] {
  const compacted: AcpStreamMessage[] = [];
  let latestProjection: AcpStreamMessage | undefined;
  const flushProjection = () => {
    if (latestProjection == null) return;
    compacted.push(latestProjection);
    latestProjection = undefined;
  };
  for (const message of batch) {
    if (
      message.type === "event" &&
      message.event.type === "message" &&
      message.event.delta !== true
    ) {
      // These are cumulative projection snapshots. Intermediate snapshots in
      // one transport batch carry no additional state and make the payload
      // grow as batch size times transcript length.
      latestProjection = message;
      continue;
    }
    flushProjection();
    // Adjacent reasoning chunks are one block; send them as one event.
    if (joinThinking(compacted, message, "")) continue;
    compacted.push(message);
  }
  flushProjection();
  return limitSize(compacted, maxSize);
}
