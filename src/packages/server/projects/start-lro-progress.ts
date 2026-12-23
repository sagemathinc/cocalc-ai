/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import type { LroEvent } from "@cocalc/conat/hub/api/lro";
import { get as getLroStream } from "@cocalc/conat/lro/client";
import { getLroClient } from "@cocalc/server/lro/route";
import { publishLroSummary } from "@cocalc/server/lro/stream";
import type { DStream } from "@cocalc/conat/sync/dstream";
import { updateLro } from "@cocalc/server/lro/lro-db";

const log = getLogger("server:projects:start-lro-progress");
const OPEN_START_LRO_PROGRESS_STREAM_TIMEOUT_MS = Math.max(
  1,
  Number(process.env.COCALC_START_LRO_PROGRESS_STREAM_TIMEOUT_MS) || 2000,
);

type CloseFn = () => Promise<void>;

const TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "canceled",
  "expired",
]);

function toProgressSummary(event: Extract<LroEvent, { type: "progress" }>) {
  return {
    phase: event.phase,
    message: event.message,
    ...(event.progress != null ? { progress: event.progress } : {}),
    ...(event.detail !== undefined ? { detail: event.detail } : {}),
  };
}

export async function mirrorStartLroProgress({
  project_id,
  op_id,
}: {
  project_id: string;
  op_id?: string;
}): Promise<CloseFn> {
  if (!op_id) {
    return async () => {};
  }

  let stream: DStream<LroEvent> | undefined;
  let abandoned = false;
  const open = async (): Promise<DStream<LroEvent>> => {
    const client = await getLroClient({
      scope_type: "project",
      scope_id: project_id,
    });
    if (abandoned) {
      throw new Error("timeout looking up the project route");
    }
    return await getLroStream({
      op_id,
      scope_type: "project",
      scope_id: project_id,
      client,
      // Progress mirroring is optional. An unavailable project-local persist
      // route must not leave an abandoned infinite bootstrap retry in the hub.
      bootstrapRetry: false,
    });
  };
  // The timeout covers looking up the route as well as opening the stream.
  const opening = open();
  try {
    stream = await withTimeout(
      opening,
      OPEN_START_LRO_PROGRESS_STREAM_TIMEOUT_MS,
      "timeout opening project-start lro stream",
    );
  } catch (err) {
    // Promise.race does not cancel the losing operation. Close a stream that
    // finishes opening after our timeout so it cannot outlive this mirror.
    abandoned = true;
    void opening.then((lateStream) => lateStream.close()).catch(() => {});
    log.warn("unable to open project-start lro stream", {
      project_id,
      op_id,
      err: `${err}`,
    });
    return async () => {};
  }

  let lastIndex = 0;
  let lastProgressTs = -1;
  let lastSummaryKey = "";
  let closed = false;
  let pending = Promise.resolve();

  const closeStream = (): void => {
    if (closed) return;
    closed = true;
    stream?.removeListener("change", onChange);
    stream?.removeListener("reset", onReset);
    stream?.removeListener("closed", onClosed);
    stream?.close();
  };

  const persistProgress = (
    event: Extract<LroEvent, { type: "progress" }>,
  ): void => {
    if (closed || event.ts <= lastProgressTs) {
      return;
    }
    lastProgressTs = event.ts;
    const progress_summary = toProgressSummary(event);
    const nextKey = JSON.stringify(progress_summary);
    if (nextKey === lastSummaryKey) {
      return;
    }
    lastSummaryKey = nextKey;
    pending = pending
      .then(async () => {
        const updated = await updateLro({
          op_id,
          progress_summary,
        });
        if (updated) {
          await publishLroSummary({
            scope_type: updated.scope_type,
            scope_id: updated.scope_id,
            summary: updated,
          });
        }
      })
      .catch((err) => {
        log.warn("unable to persist project-start progress", {
          project_id,
          op_id,
          err: `${err}`,
        });
      });
  };

  const drain = (): void => {
    if (!stream || closed) {
      return;
    }
    let events: LroEvent[];
    try {
      events = stream.getAll();
    } catch (err) {
      log.warn("unable to read project-start lro stream", {
        project_id,
        op_id,
        err: `${err}`,
      });
      return;
    }
    if (events.length < lastIndex) {
      lastIndex = 0;
    }
    for (let i = lastIndex; i < events.length; i += 1) {
      const event = events[i];
      if (event.type === "progress") {
        persistProgress(event);
      }
      if (
        event.type === "summary" &&
        TERMINAL_STATUSES.has(event.summary.status)
      ) {
        lastIndex = events.length;
        closeStream();
        return;
      }
    }
    lastIndex = events.length;
  };

  const onChange = () => drain();
  const onReset = () => drain();
  const onClosed = () => {
    closed = true;
  };

  stream.on("change", onChange);
  stream.on("reset", onReset);
  stream.on("closed", onClosed);
  drain();

  return async () => {
    closeStream();
    try {
      await pending;
    } catch {
      // already logged
    }
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
